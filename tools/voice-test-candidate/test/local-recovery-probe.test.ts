import { afterEach, expect, it, vi } from 'vitest'
import { LocalRecoveryProbe } from '../src/adapters/local-recovery-probe.js'
import type { AdapterContext } from '../src/adapters/types.js'

afterEach(() => vi.unstubAllEnvs())

function context(body = 'Your final speech is still being transcribed. Your microphone is muted; retry saving in a moment.') {
  const finish = { isEnabled: vi.fn().mockResolvedValue(true), click: vi.fn() }
  const mainFinish = { isEnabled: vi.fn().mockResolvedValue(false), click: vi.fn() }
  const ctx = {
    cfg: { targetUrl: 'http://localhost:5683' },
    page: { locator: () => ({ innerText: async () => body }), getByRole: (_role: string, options: { name: string }) => {
      if (options.name === 'Retry saving speech') return finish
      if (options.name === 'Finish answer') return mainFinish
      throw new Error(`Unexpected control: ${options.name}`)
    }, waitForTimeout: vi.fn() },
    evidence: { event: vi.fn() }, screenshot: vi.fn(),
  } as unknown as AdapterContext
  return { ctx, finish, mainFinish }
}

it('refuses remote targets and the wrong interaction mode before starting', () => {
  vi.stubEnv('VTC_LOCAL_RECOVERY_PROBE', 'finish-pending')
  const p = new LocalRecoveryProbe(), { ctx } = context()
  expect(() => p.prepare(ctx, 'interview', false)).toThrow(/manual Interview/)
  ctx.cfg.targetUrl = 'https://spasht.ai'
  expect(() => p.prepare(ctx, 'interview', true)).toThrow(/local target/)
})

it('fails the probe if first Finish already saved, instead of accepting an ordinary scenario pass', async () => {
  vi.stubEnv('VTC_LOCAL_RECOVERY_PROBE', 'finish-pending')
  const p = new LocalRecoveryProbe(), { ctx, finish } = context('Your answer is saved. Continue with another question')
  p.prepare(ctx, 'interview', true)
  await expect(p.afterFinish(ctx, 1)).rejects.toThrow(/did not engage/)
  expect(finish.click).not.toHaveBeenCalled()
  expect(p.checks()[0].status).toBe('failed')
})

it('requires pending before a bounded ordinary Finish retry and never chooses confirmed-only saving', async () => {
  vi.stubEnv('VTC_LOCAL_RECOVERY_PROBE', 'finish-pending')
  const p = new LocalRecoveryProbe(), { ctx, finish, mainFinish } = context()
  p.prepare(ctx, 'interview', true)
  await p.afterFinish(ctx, 1)
  expect(ctx.page.waitForTimeout).toHaveBeenCalledWith(25_000)
  expect(finish.click).toHaveBeenCalledOnce()
  expect(mainFinish.click).not.toHaveBeenCalled()
  expect(p.checks()[0].status).toBe('passed')
})

it('uses the same safe retry if the question-scoped fault repeats on the later manual answer', async () => {
  vi.stubEnv('VTC_LOCAL_RECOVERY_PROBE', 'finish-pending')
  const p = new LocalRecoveryProbe(), { ctx, finish } = context()
  await p.afterFinish(ctx, 3)
  expect(finish.click).toHaveBeenCalledOnce()
})

it('holds candidate speech for 18 seconds without using the mute button and records its proof limit', async () => {
  vi.stubEnv('VTC_LOCAL_RECOVERY_PROBE', 'aws-idle')
  const p = new LocalRecoveryProbe(), { ctx, finish } = context()
  p.prepare(ctx, 'elevate')
  await p.afterSpeech(ctx, 2)
  expect(p.checks()[0].status).toBe('failed')
  await p.afterSpeech(ctx, 1)
  expect(ctx.page.waitForTimeout).toHaveBeenCalledWith(18_000)
  expect(finish.click).not.toHaveBeenCalled()
  expect(p.checks()[0].detail).toContain('independently prove fault engagement')
})
