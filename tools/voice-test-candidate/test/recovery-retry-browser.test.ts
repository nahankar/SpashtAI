import { chromium } from 'playwright'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalRecoveryProbe } from '../src/adapters/local-recovery-probe.js'
import type { AdapterContext } from '../src/adapters/types.js'

afterEach(() => vi.unstubAllEnvs())

it('retries pending speech using the enabled recovery control while main Finish stays disabled', async () => {
  vi.stubEnv('VTC_LOCAL_RECOVERY_PROBE', 'finish-pending')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    // The pending-state contract from InterviewControls: Retry saves normally;
    // accepting unconfirmed speech is a separate explicit action.
    await page.setContent(`<p>Your final speech is still being transcribed.</p>
      <button disabled>Finish answer</button><button id="retry">Retry saving speech</button>
      <button id="confirmed">Save confirmed speech only</button><output></output>
      <script>for (const id of ['retry','confirmed']) document.getElementById(id).onclick = () => {
        document.querySelector('output').textContent = id;
      };</script>`)
    vi.spyOn(page, 'waitForTimeout').mockResolvedValue(undefined)
    const ctx = { page, cfg: { targetUrl: 'http://localhost:5683' }, evidence: { event: vi.fn() }, screenshot: vi.fn() } as unknown as AdapterContext
    const probe = new LocalRecoveryProbe()
    probe.prepare(ctx, 'interview', true)
    await probe.afterFinish(ctx, 1)
    expect(await page.locator('output').innerText()).toBe('retry')
    expect(await page.getByRole('button', { name: 'Finish answer', exact: true }).isEnabled()).toBe(false)
  } finally { await browser.close() }
})
