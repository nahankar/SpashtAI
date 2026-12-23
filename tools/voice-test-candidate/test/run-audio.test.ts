import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { InterviewAdapter } from '../src/adapters/interview.js'
import { encodeWav } from '../src/audio/pcm.js'
import { providerConfig, type RunConfig } from '../src/config.js'
import { Budget } from '../src/providers/http.js'
import * as providers from '../src/providers/index.js'
import { runSession } from '../src/run.js'

const dirs: string[] = []
const keepEvidence = process.env.VTC_KEEP_TEST_EVIDENCE === '1'
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tone = (count: number) => Int16Array.from({ length: count }, (_, i) => Math.round(8000 * Math.sin(i / 30)))

/** Real RunSession and Playwright binding; no application or provider requests. */
function fixture(failure: 'first' | 'later' | 'delivery' | 'no-completion' | 'closed' | 'none') {
  const root = keepEvidence ? fileURLToPath(new URL('../runs/', import.meta.url)) : tmpdir()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(root, `fixture-audio-${failure}-`))
  if (!keepEvidence) dirs.push(dir)
  const authFile = join(dir, 'auth.json')
  writeFileSync(authFile, JSON.stringify({ cookies: [], origins: [] }))
  const cfg: RunConfig = {
    targetUrl: 'http://localhost:5173', targetKind: 'local', apiUrl: 'http://localhost:4000',
    experience: 'interview', scenario: 'confident-interview', profile: 'qa-engineer', authFile,
    headed: false, muteSpeakers: true, maxDurationMs: 60_000, maxTurns: 3, outputDir: join(dir, 'runs'), trace: false, traceFull: false, video: false,
    seed: 1, interviewMinutes: 5, elevateFocus: 'clarity', closeUnfinished: false, verifyTimeoutMs: 1000, runTimeoutMs: 8000,
    providers: providerConfig({ VTC_STT_PROVIDER: 'none', VTC_LLM_PROVIDER: 'scripted', VTC_TTS_PROVIDER: 'macos-say' }),
  }
  const wav = encodeWav({ sampleRate: 16_000, channels: 1, samples: tone(16_000) })
  let requests = 0
  const tts = vi.spyOn(providers, 'createTts').mockReturnValue({
    budget: new Budget('fixture', 5), description: 'fixture',
    synthesize: async () => {
      requests++
      if (failure === 'first' || (failure === 'later' && requests === 2)) throw new Error(`${failure} synthesis chunk failed`)
      return wav
    },
  })
  vi.spyOn(providers, 'createStt').mockReturnValue({
    budget: new Budget('fixture', 1), transcribe: async () => 'How do you approach testing?',
  })
  vi.spyOn(InterviewAdapter.prototype, 'scriptedReply').mockReturnValue(
    'I start with a concrete description of what the feature is meant to do. Then I verify a normal case and a boundary case before I check failures.')
  vi.spyOn(InterviewAdapter.prototype, 'prepare').mockImplementation(async ({ page }) => {
    const input = new Int16Array(48_000 * 3)
    input.set(tone(48_000), 48_000 / 2)
    if (failure === 'closed') await page.exposeFunction('fixtureClose', () => page.close())
    await page.evaluate(async ({ incoming, mic, failure }) => {
      const fixtureWindow = window as typeof window & {
        __vtc: object
        __vtcAudio(chunk: object): Promise<void>
        __vtcEvent(event: object): Promise<void>
        fixtureClose(): Promise<void>
      }
      const track = [{ id: 'mic', enabled: true, readyState: 'live', muted: false }]
      const capture = (kind: string, frames: number, epochMs: number, b64: string) =>
        fixtureWindow.__vtcAudio({ kind, trackId: kind, sampleRate: 48_000, enabled: true, frames, epochMs, b64 })
      const now = Date.now()
      let start = 0
      fixtureWindow.__vtc = {
        state: () => ({ mic: track }),
        async play() {
          if (start && failure === 'delivery') throw new Error('browser delivery failed')
          if (!start) {
            start = Date.now()
            await capture('mic', 72_000, start + 1500, mic)
          }
          return { startEpoch: start, durationMs: 1000, ctxState: 'running', mic: track }
        },
        close: (id: string) => {
          if (failure === 'no-completion') return
          if (failure === 'closed') { void fixtureWindow.fixtureClose().catch(() => undefined); return }
          return fixtureWindow.__vtcEvent({ type: 'mic_play_end', id, epochMs: start + 1500, stopped: false })
        },
        stop: () => failure === 'no-completion' ? new Promise(() => undefined) : undefined,
        release: () => undefined,
      }
      await capture('incoming', 144_000, now, incoming)
    }, { incoming: Buffer.from(input.buffer).toString('base64'), mic: Buffer.from(tone(72_000).buffer).toString('base64'), failure })
  })

  vi.spyOn(InterviewAdapter.prototype, 'completion').mockResolvedValue({ complete: false })
  vi.spyOn(InterviewAdapter.prototype, 'afterCandidateTurn').mockResolvedValue({ action: 'stop', reason: { kind: 'plan_complete', detail: 'fixture' } })
  vi.spyOn(InterviewAdapter.prototype, 'finish').mockResolvedValue({ ended: true, detail: 'fixture' })
  vi.spyOn(InterviewAdapter.prototype, 'verify').mockResolvedValue([{ name: 'fixture_saved_result', status: 'passed', required: true, basis: 'tool', detail: 'fixture' }])
  return { cfg, tts, requests: () => requests }
}

it.each([['no-completion', 'timeout'], ['closed', 'error']] as const)('settles after playback starts but the browser supplies no completion (%s)', async (mode, stop) => {
  const { cfg } = fixture(mode)
  cfg.runTimeoutMs = 3000
  const start = Date.now()
  const report = await runSession(cfg)
  expect(Date.now() - start).toBeLessThan(8000)
  expect(report.stop?.kind).toBe(stop)
  expect(report.outcome).toBe('failed')
  expect(report.turns[0].candidateStartEpoch).toBeGreaterThan(0)
  expect(report.turns[0].stoppedEarly).toBe(true)
  const dir = join(cfg.outputDir, report.runId)
  expect(existsSync(join(dir, 'audio/mic-1.wav'))).toBe(true)
  expect(readFileSync(join(dir, 'timeline.jsonl'), 'utf8')).not.toContain('"kind":"mic_play_end"')
  expect(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'))).toMatchObject({ outcome: 'failed', stop: { kind: stop } })
})

it.each(['first', 'later', 'delivery', 'none'] as const)('reports audio fixture %s correctly, even when UI finish and saved results succeed', async failure => {
  const f = fixture(failure)
  const report = await runSession(f.cfg)
  expect(report.tool.commit).toMatch(/^[a-f0-9]{40}$/)
  const dir = join(f.cfg.outputDir, report.runId)
  expect(f.tts).toHaveBeenCalledOnce()
  expect(f.requests()).toBe(failure === 'first' ? 1 : 2)
  expect(report.finish?.ended).toBe(true)
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'fixture_saved_result', status: 'passed' }))
  if (failure === 'none') {
    expect(report.outcome).toBe('passed')
    expect(report.turns[0].spoken).toMatch(/I start/)
  } else {
    expect(report.outcome).toBe('failed')
    expect(report.stop?.kind).toBe('error')
    expect(report.turns[0].spoken).toBeNull()
    expect(report.checks).toContainEqual(expect.objectContaining({ name: 'candidate_audio_stream_completed', status: 'failed', required: true }))
    expect(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).outcome).toBe('failed')
    if (failure !== 'first') {
      expect(report.turns[0].stoppedEarly).toBe(true)
      expect(existsSync(join(dir, 'audio/mic-1.wav'))).toBe(true)
      expect(existsSync(join(dir, 'audio/candidate-001-partial.wav'))).toBe(true)
    }
  }
})

it('retains a full report after slow trace export without borrowing the browser close budget', async () => {
  const f = fixture('none')
  f.cfg.trace = true
  f.cfg.runTimeoutMs = 30_000
  const prepare = vi.mocked(InterviewAdapter.prototype.prepare).getMockImplementation()!
  vi.mocked(InterviewAdapter.prototype.prepare).mockImplementation(async ctx => {
    await prepare.call(new InterviewAdapter(), ctx)
    const stop = ctx.context.tracing.stop.bind(ctx.context.tracing)
    vi.spyOn(ctx.context.tracing, 'stop').mockImplementation(async options => {
      await new Promise(resolve => setTimeout(resolve, 2500))
      return stop(options)
    })
    const close = ctx.context.close.bind(ctx.context)
    vi.spyOn(ctx.context, 'close').mockImplementation(async options => {
      await new Promise(resolve => setTimeout(resolve, 3000))
      return close(options)
    })
  })
  const report = await runSession(f.cfg)
  expect(report.outcome).toBe('passed')
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'browser_cleanup_completed', required: true, status: 'passed' }))
  expect(report.missingEvidence).toEqual([])
  expect(existsSync(join(f.cfg.outputDir, report.runId, 'browser/trace.zip'))).toBe(true)
}, 30_000)

it('reports a hung context close as failed and still forces browser close within a bound', async () => {
  const f = fixture('none')
  f.cfg.runTimeoutMs = 30_000
  const prepare = vi.mocked(InterviewAdapter.prototype.prepare).getMockImplementation()!
  vi.mocked(InterviewAdapter.prototype.prepare).mockImplementation(async ctx => {
    await prepare.call(new InterviewAdapter(), ctx)
    vi.spyOn(ctx.context, 'close').mockImplementation(() => new Promise(() => undefined))
  })
  const started = Date.now()
  const report = await runSession(f.cfg)
  expect(Date.now() - started).toBeLessThan(15_000)
  expect(report.outcome).toBe('failed')
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'browser_cleanup_completed', required: true, status: 'failed' }))
  expect(report.missingEvidence.join(' ')).toMatch(/context close.*exceeded 5 s/)
  expect(JSON.parse(readFileSync(join(f.cfg.outputDir, report.runId, 'report.json'), 'utf8')).outcome).toBe('failed')
}, 25_000)
