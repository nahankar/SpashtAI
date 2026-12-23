import { AttributedError, BlockedError, pollUntil, type AdapterContext, type Check } from './types.js'

/** Opt-in controls for local fault runs. Agent-log proof of fault engagement is still required separately. */
export class LocalRecoveryProbe {
  private readonly mode = process.env.VTC_LOCAL_RECOVERY_PROBE || ''
  private observed = false

  prepare(ctx: AdapterContext, experience: 'elevate' | 'interview', manual = false) {
    if (!this.mode) return
    const host = new URL(ctx.cfg.targetUrl).hostname
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw new BlockedError('Recovery probes require a local target')
    if (!['aws-idle', 'finish-pending'].includes(this.mode)) throw new BlockedError('Unknown local recovery probe')
    if (this.mode === 'aws-idle' && experience !== 'elevate') throw new BlockedError('The AWS idle probe uses Elevate')
    if (this.mode === 'finish-pending' && (experience !== 'interview' || !manual)) throw new BlockedError('The pending Finish probe needs a manual Interview plan')
    ctx.evidence.event('tool', 'local_recovery_probe', { mode: this.mode, agentLogReviewRequired: true })
  }

  async afterSpeech(ctx: AdapterContext, turn: number) {
    if (this.mode !== 'aws-idle' || turn !== 1) return
    // Leave the microphone enabled. no-audio-once drops frames at the provider boundary,
    // including keepalive frames; muting the UI does not reliably create an AWS input gap.
    ctx.evidence.event('browser', 'provider_idle_pause_started', { seconds: 18 })
    await ctx.page.waitForTimeout(18_000)
    this.observed = true
    ctx.evidence.event('browser', 'provider_idle_pause_finished', { seconds: 18 })
  }

  async afterFinish(ctx: AdapterContext, turn: number) {
    if (this.mode !== 'finish-pending') return
    const outcome = await pollUntil(async () => {
      const text = await ctx.page.locator('body').innerText()
      if (/Your answer is saved|Continue with another question/.test(text)) return 'saved'
      return /still being transcribed|transcript.*pending/i.test(text) ? 'pending' : null
    }, 15_000, 250)
    ctx.evidence.event('browser', 'finish_during_recovery_observed', { turn, pending: outcome === 'pending', saved: outcome === 'saved' })
    await ctx.screenshot('recovery-first-finish')
    if (outcome !== 'pending') {
      if (turn === 1) throw new AttributedError('Recovery probe did not engage: first Finish must show pending without saving', 'tool')
      return
    }
    this.observed = true
    // Two default 6/12-second stalls, then bounded replay. Retry through the UI;
    // never click the explicit save-only-confirmed option to obtain a passing result.
    await ctx.page.waitForTimeout(25_000)
    // Pending capture deliberately disables the main Finish button. Retry preserves
    // the original Finish action and does not accept an unresolved transcript.
    const retry = ctx.page.getByRole('button', { name: 'Retry saving speech', exact: true })
    if (!await retry.isEnabled().catch(() => false)) throw new AttributedError('Retry saving speech stayed unavailable after the recovery window', 'application')
    await retry.click()
    ctx.evidence.event('browser', 'finish_after_recovery_clicked', { turn })
  }

  checks(): Check[] {
    return this.mode ? [{ name: `local_recovery_probe_${this.mode}`, status: this.observed ? 'passed' : 'failed',
      required: true, basis: 'browser', area: 'mode', attribution: 'tool',
      detail: 'Browser control only. Matching session/worker logs must independently prove fault engagement, recovery and later saved speech.' }] : []
  }
}
