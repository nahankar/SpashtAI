import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { abortable } from './abortable.js'
import { AppApi, AttributedError, BlockedError, type AdapterContext, type Check, type ExperienceAdapter } from './adapters/types.js'
import { InterviewAdapter } from './adapters/interview.js'
import { ElevateAdapter } from './adapters/elevate.js'
import { durationMs as pcmDuration, encodeWav } from './audio/pcm.js'
import { AudioBridge } from './browser/bridge.js'
import { transcribeUtterance } from './audio/recognition.js'
import { browserArgs } from './browser/launch.js'
import { boundedCleanup, cancelledLocalRead } from './browser/cleanup.js'
import { apiOriginGuard } from './browser/guard.js'
import { CandidateBrain } from './candidate/brain.js'
import { getProfile } from './candidate/profiles.js'
import { between, getScenario, seededRandom } from './candidate/scenarios.js'
import { streamReply, type SpeechStream } from './candidate/speech.js'
import { assertTargetAllowed, classifyTarget, expectedApiOrigin, knownSecrets, type RunConfig } from './config.js'
import { ConversationEngine, type StopReason } from './engine/conversation.js'
import { createChat, createStt, createTts, probe } from './providers/index.js'
import { Evidence, newRunId } from './report/evidence.js'
import { classify, LIMITATIONS, renderMarkdown, stats, type FailureSource, type RunReport } from './report/report.js'
import { redactTraceArchive } from './report/trace.js'
import { safeUrl } from './redact.js'
import { inspectStack, type ComponentProvenance } from './provenance.js'

const TOOL_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string

export function gitInfo(cwd = process.cwd()): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', cwd }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain', '--', '.'], { encoding: 'utf8', cwd }).trim().length > 0
    return { commit, dirty }
  } catch { return { commit: 'unknown', dirty: true } }
}

export function createAdapter(experience: RunConfig['experience'], scenario?: string): ExperienceAdapter {
  return experience === 'interview' ? new InterviewAdapter(scenario) : new ElevateAdapter()
}

export async function runSession(cfg: RunConfig): Promise<RunReport> {
  const targetKind = classifyTarget(cfg.targetUrl)
  assertTargetAllowed(targetKind, cfg.allowProduction === true)
  const apiUrl = expectedApiOrigin(cfg.apiUrl, targetKind, cfg.allowProduction === true)
  cfg = { ...cfg, targetKind, apiUrl }
  const secrets = knownSecrets()
  const runId = newRunId()
  const evidence = new Evidence(cfg.outputDir, runId, secrets)
  const startedAt = new Date(evidence.t0).toISOString()
  const scenario = getScenario(cfg.scenario)
  const profile = getProfile(cfg.profile)
  const rand = seededRandom(cfg.seed)
  const errors: string[] = []
  const missing: string[] = []
  const artifacts: RunReport['artifacts'] = []
  const checks: Check[] = []
  const partialReplies = new Map<number, SpeechStream['partial']>()
  const adapter = createAdapter(cfg.experience, cfg.scenario)
  const stt = createStt(cfg.providers.stt)
  const tts = createTts(cfg.providers.tts)
  const chat = cfg.providers.llm.provider === 'scripted' ? null : createChat(cfg.providers.llm)
  const brain = new CandidateBrain(profile, scenario, chat)
  const providers: Record<string, string> = {
    'Speech recognition (listening)': cfg.providers.stt.provider === 'none' ? 'disabled' : `${cfg.providers.stt.model} via ${cfg.providers.stt.baseUrl}`,
    'Response generation': chat ? chat.description : 'scripted profile answers (provider-free)',
    'Speech synthesis': tts.description,
  }
  // Inspected once at the start: the application revision is independent of the tool revision.
  let application: ComponentProvenance[] = []
  try { application = inspectStack({ targetUrl: cfg.targetUrl, apiUrl: cfg.apiUrl, livekitUrl: cfg.livekitUrl, declaredSource: cfg.appSource }) }
  catch (error) { application = [{ component: 'web', status: 'unknown', basis: `inspection failed: ${error instanceof Error ? error.message : error}` }] }
  if (cfg.appSource) for (const a of application) if (a.status === 'unknown' && !a.sourceDir) { a.sourceDir = cfg.appSource; a.basis += '; source directory declared by the operator, not verified' }
  evidence.writeJson('manifest.json', {
    runId, startedAt, target: safeUrl(cfg.targetUrl), targetKind: cfg.targetKind, workspace: cfg.workspace ?? 'Personal', experience: cfg.experience, scenario: scenario.id,
    profile: profile.id, tool: { version: TOOL_VERSION, ...gitInfo(), note: 'test tool revision only; see application' }, application, providers, seed: cfg.seed,
    limits: { maxDurationMs: cfg.maxDurationMs, maxTurns: cfg.maxTurns, verifyTimeoutMs: cfg.verifyTimeoutMs,
      requests: { stt: cfg.providers.stt.maxRequests, llm: cfg.providers.llm.maxRequests, tts: cfg.providers.tts.maxRequests } },
    candidateSystemPrompt: brain.systemPrompt(),
  })
  evidence.event('tool', 'run_started', { runId, experience: cfg.experience, scenario: scenario.id, profile: profile.id, target: safeUrl(cfg.targetUrl) })

  let blocked: string | undefined
  let blockedSource: FailureSource = 'setup'
  let stopSource: FailureSource | undefined
  let originViolation: string | null = null
  let atStop: Record<string, unknown> | undefined
  let stop: StopReason | null = null
  let finish: RunReport['finish'] = null
  let browser: Browser | null = null
  let context: BrowserContext | null = null
  let page: Page | null = null
  let engine: ConversationEngine | null = null
  const lifetime = new AbortController()
  const runStep = <T>(work: Promise<T>) => abortable(work, lifetime.signal)
  const bridge = new AudioBridge(evidence, { endSilenceMs: 900, thresholdDb: -48, minSpeechMs: 120 })
  let unsubscribe: (() => void) | undefined
  let conversationRunning = false
  let operatorGrace: ReturnType<typeof setTimeout> | undefined
  let browserClose: Promise<void> | undefined
  const closeBrowser = () => {
    if (!browser) return Promise.resolve()
    return browserClose ??= browser.close().catch(error => {
      evidence.event('tool', 'browser_close_error', { error: String(error) })
      throw error
    })
  }
  const abortBrowser = (detail: string) => {
    lifetime.abort(new Error(detail))
    void closeBrowser().catch(() => undefined)
  }
  const onInterrupt = (reason: StopReason) => {
    if (lifetime.signal.aborted) return
    evidence.event('tool', reason.kind === 'timeout' ? 'whole_run_timeout' : 'interrupted_by_operator', { detail: reason.detail })
    if (!stop || (stop.kind !== 'error' && stop.kind !== 'cancelled')) stop = reason
    engine?.stop(reason)
    bridge.stop()
    // Let an operator interruption try the normal UI end path without waiting out verification.
    if (reason.kind === 'cancelled' && conversationRunning) operatorGrace = setTimeout(() => abortBrowser(reason.detail), 3000)
    else abortBrowser(reason.detail)
  }
  const onSignal = () => onInterrupt({ kind: 'cancelled', detail: 'operator interrupted the run (SIGINT/SIGTERM)' })
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal)
  const watchdog = setTimeout(() => onInterrupt({ kind: 'timeout', detail: `whole run exceeded ${cfg.runTimeoutMs / 1000} s (setup, conversation, ending and verification)` }), cfg.runTimeoutMs)

  const report = (): RunReport => {
    const turns = engine?.turns ?? []
    const audioErrors = turns.filter(t => t.audioError !== undefined)
    const reportChecks: Check[] = [...checks, ...audioErrors.map(t => ({
      name: 'candidate_audio_stream_completed', status: 'failed' as const, required: true, basis: 'tool' as const, area: 'live-audio' as const,
      detail: evidence.sanitize(`turn ${t.turn}: ${t.audioError}`),
    }))]
    const reportStop = stop && { ...stop, detail: evidence.sanitize(stop.detail) }
    const verdict = classify({ blocked: audioErrors.length ? undefined : blocked ?? originViolation ?? undefined, blockedSource, stop: reportStop, stopSource, finish, checks: reportChecks })
    return {
      runId, outcome: verdict.outcome, outcomeReasons: verdict.reasons, failureSources: verdict.sources, application,
      interviewMode: adapter.mode?.(), atStop, startedAt, endedAt: new Date().toISOString(),
      durationMs: Date.now() - evidence.t0, target: safeUrl(cfg.targetUrl), targetKind: cfg.targetKind, workspace: cfg.workspace ?? 'Personal', experience: cfg.experience,
      scenario: scenario.id, profile: profile.id, tool: { version: TOOL_VERSION, ...gitInfo() }, providers, identifiers: adapter.identifiers(),
      stop: reportStop, finish, checks: reportChecks, turns,
      independentTranscript: (engine?.transcripts ?? []).sort((a, b) => a.startEpoch - b.startEpoch).map(t => ({ id: t.id, tMs: evidence.rel(t.startEpoch), text: t.text, ...(t.error ? { error: t.error } : {}) })),
      timings: {
        'SpashtAI speech end → candidate audio start': stats(turns.map(t => t.responseGapMs)),
        'Candidate audio end → next SpashtAI speech start': stats(turns.map(t => t.appResponseLatencyMs)),
        'Candidate reply generation': stats(turns.map(t => t.generationMs)),
        'Candidate speech synthesis': stats(turns.map(t => t.synthesisMs)),
      },
      providerRequests: { 'speech recognition': stt.budget.count, 'response generation': chat?.budget.count ?? 0, 'speech synthesis': tts.budget.count },
      artifacts, missingEvidence: missing, errors, limitations: LIMITATIONS,
    }
  }

  try {
    if (!existsSync(cfg.authFile)) throw new BlockedError(`No browser session file at ${cfg.authFile}. Run the login command first.`)
    for (const [name, base, key, enabled] of [
      ['speech recognition', cfg.providers.stt.baseUrl, cfg.providers.stt.apiKey, cfg.providers.stt.provider === 'openai-compatible'],
      ['response generation', cfg.providers.llm.baseUrl, cfg.providers.llm.apiKey, cfg.providers.llm.provider === 'openai-compatible'],
      ['speech synthesis', cfg.providers.tts.baseUrl, cfg.providers.tts.apiKey, cfg.providers.tts.provider === 'openai-compatible'],
    ] as const) {
      if (!enabled) continue
      const p = await runStep(probe(base, key))
      evidence.event('tool', 'provider_probe', { provider: name, ok: p.ok, detail: p.detail })
      if (!p.ok) throw new BlockedError(`${name} provider at ${base} is unreachable (${p.detail})`)
    }

    const launchedBrowser = await runStep(chromium.launch({ headless: !cfg.headed, channel: cfg.browserChannel, args: browserArgs({ muteSpeakers: cfg.muteSpeakers }) }).then(launched => {
      browser = launched
      if (lifetime.signal.aborted) void closeBrowser().catch(() => undefined)
      return launched
    }))
    context = await runStep(launchedBrowser.newContext({
      storageState: cfg.authFile, viewport: { width: 1360, height: 900 }, serviceWorkers: 'block',
      ...(cfg.video ? { recordVideo: { dir: evidence.path('browser'), size: { width: 1360, height: 900 } } } : {}),
    }))
    await runStep(context.route('**/*', apiOriginGuard(cfg, origin => {
      originViolation ??= `frontend sent an app request to ${origin} instead of ${apiUrl}; request refused. Fix the frontend API binding (VITE_API_BASE_URL).`
      errors.push(`Refused app request to unexpected API origin ${origin}`)
      engine?.stop({ kind: 'error', detail: 'API origin violation' })
    })))
    await runStep(context.grantPermissions(['microphone'], { origin: new URL(cfg.targetUrl).origin }))
    if (cfg.trace) await runStep(context.tracing.start({ screenshots: cfg.traceFull, snapshots: cfg.traceFull, sources: false }))
    await runStep(bridge.install(context))
    page = await runStep(context.newPage())
    bridge.attach(page)
    page.on('console', msg => { if (msg.type() === 'error') errors.push(evidence.sanitize(`console: ${msg.text()}`)) })
    page.on('pageerror', err => errors.push(evidence.sanitize(`pageerror: ${err.message}`)))
    // Media elements routinely abort range requests while seeking; those are not errors.
    page.on('requestfailed', req => {
      if (/livekit|rtc/.test(req.url())) return
      const failure = req.failure()?.errorText ?? ''
      if (cancelledLocalRead(req.method(), req.url(), failure, [new URL(cfg.targetUrl).origin, new URL(apiUrl).origin])) {
        evidence.event('browser', 'read_request_cancelled', { method: req.method(), url: safeUrl(req.url()), failure })
      } else errors.push(evidence.sanitize(`requestfailed: ${req.method()} ${safeUrl(req.url())} ${failure}`))
    })
    page.on('response', res => { if (res.status() >= 500) errors.push(evidence.sanitize(`HTTP ${res.status()} ${res.request().method()} ${safeUrl(res.url())}`)) })
    let shot = 0
    const ctx: AdapterContext = {
      page, context, evidence, bridge, cfg, api: new AppApi(page, context, apiUrl, cfg.workspace),
      transcribe: async pcm => (await transcribeUtterance(stt, pcm)).text,
      screenshot: async name => {
        const file = `screenshots/${String(++shot).padStart(2, '0')}-${name}.png`
        await page!.screenshot({ path: evidence.path(file), fullPage: true }).then(() => evidence.event('browser', 'screenshot', { file }), () => undefined)
      },
    }

    engine = new ConversationEngine({
      now: () => Date.now(),
      sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(error => {
        throw signal?.aborted ? signal.reason : error
      }),
      transcribe: async (u, signal) => {
        const result = await transcribeUtterance(stt, u.pcm, signal)
        evidence.event('candidate', 'recognition_request', { id: u.id, audioMs: Math.round((u.pcm.samples.length / u.pcm.sampleRate) * 1000), parts: result.parts })
        return result.text
      },
      decide: (heard, signal) => brain.decide(heard, signal),
      commit: (heard, spoken) => brain.commit(heard, spoken),
      synthesize: async (text, turn, signal) => {
        const stream = streamReply(tts, text, scenario, rand, signal)
        partialReplies.set(turn, stream.partial)
        const iterator = stream.chunks[Symbol.asyncIterator]()
        const first = await iterator.next()
        if (first.done) throw new Error('Speech synthesis produced no audio')
        const audio = (async function* () {
          try {
            yield first.value
            for (let next = await iterator.next(); !next.done; next = await iterator.next()) yield next.value
          } finally {
            await iterator.return?.()
          }
        })()
        const meta = stream.done.then(reply => {
          const file = `audio/candidate-${String(turn).padStart(3, '0')}.wav`
          evidence.writeBinary(file, reply.wav)
          partialReplies.delete(turn)
          return { file, durationMs: Math.round(pcmDuration(reply.pcm)), chunks: reply.pieces.length, insertedPausesMs: reply.insertedPausesMs, measuredPausesMs: reply.measuredPausesMs }
        })
        return { audio, meta }
      },
      play: async (id, audio) => {
        const { started, finished } = await bridge.play(id, audio)
        return { startEpoch: started.startEpoch, micOpenAtStart: started.mic.some(m => m.enabled && m.readyState === 'live'), finished }
      },
      stop: id => bridge.stop(id),
      micOpen: async () => (await bridge.micState()).some(m => m.enabled && m.readyState === 'live'),
      appSpeaking: () => bridge.appSpeaking(),
      completion: () => adapter.completion(ctx),
      log: (kind, data, epochMs) => { evidence.event('candidate', kind, data, epochMs) },
      ...(adapter.scriptedReply ? { scriptedReply: (turn: number) => adapter.scriptedReply!(turn) } : {}),
      ...(adapter.afterCandidateTurn ? { afterSpeech: (turn: number) => adapter.afterCandidateTurn!(ctx, turn) } : {}),
    }, {
      replyAfterSilenceMs: 1400,
      thinkDelayMs: () => between(rand, scenario.thinkDelayMs),
      micGateMs: 8000,
      yieldAfterMs: 1200,
      maxTurns: cfg.maxTurns,
      maxDurationMs: cfg.maxDurationMs,
      appSilenceTimeoutMs: 90_000,
      silentTurns: scenario.silentTurns ?? [],
      silenceMs: scenario.silenceMs ?? 0,
      completionPollMs: 1000,
      decideTimeoutMs: (cfg.providers.llm.timeoutMs + 750) * 2 + 15_000,
    })
    const eng = engine
    adapter.attach?.(eng)
    unsubscribe = bridge.on({ speechStart: s => eng.onSpeechStart(s.epochMs), utterance: u => eng.onUtterance(u) })

    await runStep(adapter.prepare(ctx))
    evidence.event('tool', 'conversation_started')
    conversationRunning = true
    try { stop = await eng.run() } finally { conversationRunning = false }
    evidence.event('tool', 'conversation_stopped', { ...stop, candidateTurns: eng.spokenTurns, candidateThinksComplete: eng.candidateThinksComplete })
    lifetime.signal.throwIfAborted()
    try { await runStep(ctx.page.locator('body').innerText()).then(t => evidence.writeText('browser/page-text-at-stop.txt', t)) } catch { /* diagnostic only */ }
    lifetime.signal.throwIfAborted()
    finish = await runStep(adapter.finish(ctx, stop, eng))
    evidence.event('tool', 'session_finish', finish)

    for (const t of eng.turns) if (t.candidateStartEpoch && t.candidateEndEpoch) t.micTrackVoicedMs = bridge.voicedMs('mic', t.candidateStartEpoch, t.candidateEndEpoch + 300)
    atStop = stopState(eng, bridge, evidence, await runStep(bridge.micState()))
    stopSource = attributeStop(stop, eng, originViolation)
    for (const c of liveAudioChecks(eng, bridge.incomingStreamCount(), stop)) checks.push(c)
    if (stop?.kind !== 'natural' && stop?.kind !== 'plan_complete') missing.push('The session did not reach its natural (or, for manual scenarios, planned) end before the tool stopped; completion-dependent evidence may be partial.')

    for (const c of await runStep(adapter.verify(ctx, eng))) checks.push(c)
  } catch (error) {
    if (error instanceof BlockedError) blocked = error.message
    else if (stop?.kind === 'timeout' || stop?.kind === 'cancelled') {
      missing.push(`steps after the ${stop.kind === 'timeout' ? 'whole-run timeout' : 'interruption'} did not complete: ${evidence.sanitize(error instanceof Error ? error.message : String(error))}`)
    } else {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(evidence.sanitize(`run: ${message}`))
      stop ??= { kind: 'error', detail: message }
      checks.push({ name: 'run_completed_without_exception', status: 'failed', required: true, basis: 'tool', detail: evidence.sanitize(message),
        attribution: error instanceof AttributedError ? error.source : 'tool' })
      if (error instanceof AttributedError) stopSource = error.source
    }
    evidence.event('tool', blocked ? 'blocked' : 'run_error', { message: blocked ?? (error instanceof Error ? error.message : String(error)) })
    if (page && !lifetime.signal.aborted) await runStep(page.screenshot({ path: evidence.path('screenshots/99-failure.png'), fullPage: true, timeout: 2000 })).catch(failure => {
      missing.push(`Failure screenshot unavailable: ${evidence.sanitize(String(failure))}`)
    })
  } finally {
    engine?.stop({ kind: 'cancelled', detail: 'run finished' })
    bridge.stop()
    if (lifetime.signal.aborted || stop?.kind === 'cancelled') unsubscribe?.()
    bridge.flush()
    unsubscribe?.()
    if (engine && !lifetime.signal.aborted && stop?.kind !== 'cancelled') {
      await engine.settleLate(20_000, lifetime.signal).catch(error => {
        missing.push(`Late recognition was interrupted: ${evidence.sanitize(String(error))}`)
      })
    }
    let cleanupFailed = false
    const cleanupStep = async <T>(name: string, work: () => Promise<T>) => {
      try { return await boundedCleanup(name, work) }
      catch (error) {
        cleanupFailed = true
        const detail = evidence.sanitize(String(error))
        missing.push(`${name}: ${detail}`)
        evidence.event('tool', 'cleanup_step_error', { name, detail })
      }
    }
    try {
      if (page && !page.isClosed() && !lifetime.signal.aborted) {
        const state = await cleanupStep('Browser audio state unavailable', () => bridge.state())
        if (state) evidence.writeJson('browser/audio-state.json', state)
        await cleanupStep('Browser audio release incomplete', () => page!.evaluate(() => (window as any).__vtc?.release()))
      }
      const audio = bridge.writeEvidence()
      for (const f of audio.files) artifacts.push({ file: f.file, description: f.kind === 'incoming' ? `SpashtAI audio as received by the browser (${f.label}, 16 kHz mono, ${(f.durationMs / 1000).toFixed(1)} s)` : `the app's microphone track as the app captured it — candidate speech, silent while the app disabled it (${f.label}, 16 kHz mono)` })
      if (audio.stereo) artifacts.push({ file: audio.stereo, description: 'combined conversation aligned to run start: left = SpashtAI (received), right = candidate (app mic track), 16 kHz' })
      else missing.push('No audio streams were captured.')
      for (const [turn, partial] of partialReplies) {
        const pcm = partial()
        if (!pcm.samples.length) continue
        const file = `audio/candidate-${String(turn).padStart(3, '0')}-partial.wav`
        evidence.writeBinary(file, encodeWav(pcm))
        artifacts.push({ file, description: 'partial synthesized candidate audio; not proof of delivery to the app microphone' })
      }
      artifacts.push({ file: 'audio/candidate-NNN.wav', description: 'complete synthesized candidate utterances; app microphone tracks show actual delivery' })
      artifacts.push({ file: 'audio/app-utterance-NNN.wav', description: 'each detected SpashtAI utterance, as sent to speech recognition' })
      if (context && cfg.trace && !lifetime.signal.aborted) {
        const tracePath = evidence.path('browser/trace.zip')
        const trace = context.tracing.stop({ path: tracePath })
        try {
          await boundedCleanup('Trace export', () => trace)
          const changed = redactTraceArchive(tracePath, secrets)
          evidence.event('tool', 'trace_redacted', { entriesChanged: changed })
          artifacts.push({ file: 'browser/trace.zip', description: `Playwright trace (actions and network${cfg.traceFull ? ', screencast, DOM snapshots' : ''}) with tokens redacted; open with \`npx playwright show-trace\`` })
        } catch (e) {
          cleanupFailed = true
          // A timed-out trace export can still finish later; discard that copy too.
          rmSync(tracePath, { force: true })
          void trace.then(() => rmSync(tracePath, { force: true }), () => undefined).catch(error => {
            evidence.event('tool', 'late_trace_discard_error', { error: String(error) })
          })
          missing.push(`trace discarded (could not be saved and redacted: ${e instanceof Error ? e.message : e})`)
        }
      }
    } finally {
      if (context && !browserClose) await cleanupStep('Browser context close incomplete', () => context!.close())
      await cleanupStep('Browser close incomplete', closeBrowser)
      clearTimeout(operatorGrace)
      clearTimeout(watchdog)
      process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal)
    }
    checks.push({ name: 'browser_cleanup_completed', status: cleanupFailed ? 'failed' : 'passed', required: true, basis: 'tool',
      detail: cleanupFailed ? 'One or more cleanup operations failed or exceeded their individual 5 s deadline' : 'Browser evidence finalized and context/browser closed within their individual 5 s deadlines' })
    if (cfg.video) artifacts.push({ file: 'browser/*.webm', description: 'browser video — contains NO audio' })
  }

  const final = report()
  evidence.writeJson('conversation.json', { turns: final.turns, independentTranscript: final.independentTranscript, candidateHistory: brain.transcript })
  evidence.writeJson('errors.json', errors)
  evidence.writeJson('report.json', final)
  evidence.writeText('report.md', renderMarkdown(final, evidence.t0))
  evidence.event('tool', 'run_finished', { outcome: final.outcome, reasons: final.outcomeReasons, dir: evidence.dir })
  evidence.lockDown()
  try { chmodSync(cfg.authFile, 0o600) } catch { /* best effort */ }
  return final
}

/** Observable state when the conversation stopped: what a person debugging the session would ask first. */
function stopState(eng: ConversationEngine, bridge: AudioBridge, evidence: Evidence, mic: Array<{ enabled: boolean; readyState: string }>): Record<string, unknown> {
  const now = Date.now()
  const at = (epoch: number | null | undefined) => (epoch ? `${(evidence.rel(epoch) / 1000).toFixed(1)} s into the run (${((now - epoch) / 1000).toFixed(1)} s before the stop)` : 'none')
  const lastWords = [...eng.transcripts].filter(t => t.text).sort((a, b) => a.endEpoch - b.endEpoch).at(-1)
  const lastSpoken = eng.turns.filter(t => t.spoken).at(-1)
  return {
    'last SpashtAI speech received (audio)': at(bridge.lastVoicedEpoch('incoming')),
    'last recognized SpashtAI words': lastWords ? `"${lastWords.text.slice(0, 200)}" (ended ${at(lastWords.endEpoch)})` : 'none',
    'last candidate speech on the app microphone track': at(bridge.lastVoicedEpoch('mic')),
    'last candidate reply': lastSpoken ? `turn ${lastSpoken.turn}, ${lastSpoken.micTrackVoicedMs ?? 0} ms voiced on the app microphone track; ended ${at(lastSpoken.candidateEndEpoch)}` : 'none',
    'app microphone track at stop': mic.length ? mic.map(m => `${m.enabled ? 'enabled' : 'disabled'} (${m.readyState})`).join(', ') : 'no microphone track',
    'candidate heard a closing': eng.candidateThinksComplete,
  }
}

/** Points the conversation stop at the application only when the candidate's speech demonstrably reached it. */
export function attributeStop(stop: StopReason | null, eng: ConversationEngine, originViolation: string | null): FailureSource | undefined {
  if (!stop) return undefined
  if (stop.source) return stop.source
  if (originViolation) return 'setup'
  if (stop.kind === 'app_silent') {
    const last = eng.turns.filter(t => t.spoken).at(-1)
    if (!last) return eng.transcripts.length ? 'unknown' : 'application'
    return (last.micTrackVoicedMs ?? 0) >= 500 ? 'application' : 'tool'
  }
  if (stop.kind === 'error') return 'tool'
  if (stop.kind === 'timeout') return 'unknown'
  return undefined
}

/** Live-audio checks: what was exchanged during the session, as captured in the test browser. */
export function liveAudioChecks(eng: Pick<ConversationEngine, 'turns' | 'transcripts'>, incomingTracks: number, stop: StopReason | null): Check[] {
  const checks: Check[] = []
  const utterances = eng.transcripts.length
  checks.push({ name: 'spashtai_audio_received', status: incomingTracks && utterances ? 'passed' : 'failed', required: true, basis: 'audio', area: 'live-audio',
    attribution: incomingTracks ? 'application' : 'setup',
    detail: `${incomingTracks} incoming track(s), ${utterances} SpashtAI utterance(s) detected${incomingTracks ? '' : ' — no agent audio track arrived (agent worker, dispatch or LiveKit targeting)'}` })
  const recognized = eng.transcripts.filter(t => t.text).length
  checks.push({ name: 'spashtai_speech_recognized', status: recognized ? 'passed' : 'failed', required: true, basis: 'audio', area: 'live-audio', attribution: 'tool',
    detail: `${recognized}/${utterances} utterances independently recognized` })
  const spoken = eng.turns.filter(t => t.spoken)
  const spokenOpen = spoken.filter(t => t.micOpenAtStart).length
  const suppressed = eng.turns.filter(t => t.suppressed?.includes('microphone stayed closed')).length
  checks.push({ name: 'candidate_spoke_into_open_mic', status: spokenOpen ? 'passed' : 'failed', required: true, basis: 'audio', area: 'live-audio',
    attribution: !spokenOpen && suppressed ? 'application' : 'tool',
    detail: `${spokenOpen} candidate utterance(s) started while the app's microphone track was enabled (${spoken.length} spoken; ${suppressed} withheld because the app kept its microphone closed)` })
  // The reply must actually be on the app's own track, not only played into the virtual device.
  const short = spoken.filter(t => (t.micTrackVoicedMs ?? 0) < Math.min(1000, 0.3 * Number((t.audioMeta as { durationMs?: number } | undefined)?.durationMs ?? 3000)))
  checks.push({ name: 'candidate_speech_on_app_mic_track', status: spoken.length && !short.length ? 'passed' : 'failed', required: true, basis: 'audio', area: 'live-audio',
    attribution: short.some(t => t.micOpenAtStart) ? 'application' : 'tool',
    detail: spoken.length ? spoken.map(t => `turn ${t.turn}: ${((t.micTrackVoicedMs ?? 0) / 1000).toFixed(1)} s voiced`).join('; ') + (short.length ? ` — turn(s) ${short.map(t => t.turn).join(', ')} barely reached the app track` : '') : 'no candidate speech' })
  checks.push({ name: 'natural_completion', status: stop?.kind === 'natural' || stop?.kind === 'plan_complete' ? 'passed' : 'failed', required: false, basis: 'browser', area: 'live-audio',
    detail: stop ? `${stop.kind}: ${stop.detail}` : 'conversation did not run' })
  return checks
}
