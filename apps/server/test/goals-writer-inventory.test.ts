import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * Inventory of the writers that change a session's counting state or a learner's audience membership.
 * Each must call the isolated Goals hook. A new writer that changes tracked/ended/discarded state, skill scores or pace
 * evidence must be added here and call goalsAfterSessionChange (or rely on the 24-hour verification, which is documented
 * in docs/GOALS.md as the safety net for writers inside another transaction, such as requestDeliveryAlignment).
 */
const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const SESSION_WRITERS: Array<[string, string]> = [
  ['analytics/progressPulse.ts', 'pulse_track'],
  ['routes/analytics.ts', "'analytics'"],
  ['routes/progress-pulse.ts', 'pulse_skip'],
  ['routes/progress-pulse.ts', 'pulse_legacy'],
  ['routes/progress-pulse.ts', 'pulse_track'],
  ['routes/sessions.ts', 'session_end'],
  ['routes/sessions.ts', 'session_discard'],
  ['routes/metrics.ts', "'metrics'"],
  ['lib/paceReconciliationWorker.ts', 'pace_reconciliation'],
  ['lib/deliveryAlignmentWorker.ts', 'delivery_alignment'],
  ['lib/sessionInactivityWorker.ts', 'session_inactivity'],
  ['analytics/audioEnrichment.ts', 'audio_enrichment'],
]
const MEMBERSHIP_WRITERS = ['workspaces/invitationMembership.ts', 'workspaces/service.ts', 'workspaces/memberProfiles.ts']

describe('goals writer inventory', () => {
  it.each(SESSION_WRITERS)('%s calls the session hook (%s)', (file, source) => {
    const text = read(file)
    expect(text).toContain("from '../goals/hooks'")
    expect(text).toMatch(new RegExp(`goalsAfterSessionChange\\([^)]*source: '${source.replaceAll("'", '')}'`))
  })
  it.each(MEMBERSHIP_WRITERS)('%s calls the membership hook', file => {
    expect(read(file)).toContain('goalsApplyMembership(')
  })
  it('only the reconciler (and member erasure) writes credits', () => {
    const { execSync } = require('node:child_process') as typeof import('node:child_process')
    const out = execSync("grep -rlE 'goalSessionCredit\\.(create|createMany|upsert|update|updateMany|delete|deleteMany)|INSERT INTO \"GoalSessionCredit\"|DELETE FROM \"GoalSessionCredit\"' src || true", { cwd: new URL('..', import.meta.url).pathname }).toString().trim().split('\n').filter(Boolean)
    // The reconciler is the only counting writer; member erasure is the only other (privacy deletion).
    expect(out.sort()).toEqual(['src/goals/reconcile.ts', 'src/workspaces/memberDeletion.ts'])
  })
  it('hooks never throw: the exported hook functions catch their own errors', () => {
    const hooks = read('goals/hooks.ts')
    expect(hooks.match(/export async function goals(AfterSessionChange|ApplyMembership)/g)).toHaveLength(2)
    expect(hooks).toMatch(/goalsAfterSessionChange[\s\S]*?try \{[\s\S]*?\} catch \(error\)/)
    expect(hooks).toMatch(/goalsApplyMembership[\s\S]*?try \{[\s\S]*?\} catch \(error\)/)
  })
})
