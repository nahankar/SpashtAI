import { currentDataScope, runOutsideDataScope } from '../lib/dataScope'
import { getFeatureFlagsMap } from '../lib/featureFlags'
import { logger } from '../lib/logger'
import { prisma } from '../lib/prisma'
import { sweepAllScopes } from '../workspaces/jobScopes'
import { ASSIGNMENTS_PER_RUN, PERSONAL_ASSIGNMENTS_PER_SWEEP, VERIFY_INTERVAL_HOURS } from './constants'
import { goalsEnabledHere } from './hooks'
import { verifyAssignment } from './reconcile'

export interface GoalSweepStats { assignments: number; processed: number; unfinished: number; failures: number; membershipsApplied: number }
const stats = (): GoalSweepStats => ({ assignments: 0, processed: 0, unfinished: 0, failures: 0, membershipsApplied: 0 })

/**
 * Due when a newer request exists (reconcileGen > reconciledGen) or the last full verification is older than
 * VERIFY_INTERVAL_HOURS (or never happened). In a learner scope RLS limits rows to that learner; the Personal sweep runs
 * unscoped and is limited to Personal rows.
 *
 * Fairness: rows are taken least-recently-touched first ("updatedAt", id) and every row a run visits is touched, whether it
 * succeeded, failed or was denied. A permanently failing or member-disabled row therefore goes to the back of the line
 * instead of consuming the per-run cap every cycle, and later rows are reached on the next cycles.
 */
async function dueAssignmentIds(limit: number, skip: string[]): Promise<Array<{ id: string; userId: string }>> {
  const scope = currentDataScope()
  const interval = `${VERIFY_INTERVAL_HOURS} hours`
  return scope
    ? prisma.$queryRaw<Array<{ id: string; userId: string }>>`SELECT id, "userId" FROM "GoalAssignment"
        WHERE "userId" = ${scope.actorId} AND "workspaceId" = ${scope.workspaceId} AND "removedAt" IS NULL
          AND ("reconcileGen" > "reconciledGen" OR "verifiedAt" IS NULL OR "verifiedAt" < now() - ${interval}::interval)
          AND NOT (id = ANY(${skip}::text[]))
        ORDER BY "updatedAt", id LIMIT ${limit}`
    : prisma.$queryRaw<Array<{ id: string; userId: string }>>`SELECT id, "userId" FROM "GoalAssignment"
        WHERE "workspaceKind" = 'PERSONAL' AND "removedAt" IS NULL
          AND ("reconcileGen" > "reconciledGen" OR "verifiedAt" IS NULL OR "verifiedAt" < now() - ${interval}::interval)
          AND NOT (id = ANY(${skip}::text[]))
        ORDER BY "updatedAt", id LIMIT ${limit}`
}
/** Moves a visited row to the back of the queue without changing anything else (seenCreditCount is learner-writable; updatedAt is bumped). */
const touch = (id: string) => prisma.goalAssignment.updateMany({ where: { id }, data: { seenCreditCount: { increment: 0 } } }).catch(() => undefined)

/** One learner scope (or the Personal pass): verify due assignments, bounded per run. */
async function reconcileDueInCurrentScope(total: GoalSweepStats, limitOverride?: number): Promise<void> {
  const scope = currentDataScope()
  if (scope && !(await goalsEnabledHere())) return
  const limit = limitOverride ?? (scope ? ASSIGNMENTS_PER_RUN : PERSONAL_ASSIGNMENTS_PER_SWEEP)
  const allowed = new Map<string, boolean>()
  const visited: string[] = []
  while (visited.length < limit) {
    const rows = await dueAssignmentIds(Math.min(50, limit - visited.length), visited)
    if (!rows.length) break
    for (const row of rows) {
      visited.push(row.id)
      if (!scope) {
        if (!allowed.has(row.userId)) allowed.set(row.userId, await goalsEnabledHere(row.userId))
        if (!allowed.get(row.userId)) { await touch(row.id); continue }
      }
      total.assignments += 1
      try {
        const result = await verifyAssignment(row.id)
        total.processed += result.processed
        if (!result.finished) total.unfinished += 1
      } catch (error) {
        total.failures += 1
        await touch(row.id)
        logger.error({ err: error, assignmentId: row.id }, 'Goals: verification of one assignment failed; it goes to the back of the queue and retries on a later cycle')
      }
    }
  }
}

/** Recovery sweep (every 15 minutes): Personal pass, then once per organization learner with due work. */
export async function runGoalReconciliationSweep(options: { limit?: number } = {}): Promise<GoalSweepStats> {
  const total = stats()
  await sweepAllScopes('goal_reconciliation', () => reconcileDueInCurrentScope(total, options.limit))
  if (total.assignments || total.failures) logger.info({ ...total }, 'Goals: reconciliation sweep finished')
  return total
}

/**
 * Membership sync (every 15 minutes): learners who match an open auto-assign goal but have no assignment row, including
 * members with no sessions and no assignments at all. Discovery is organization-only (workspace_job_scopes); the hook
 * runs as the learner, so the SQL function's own actor check applies.
 */
export async function runGoalMembershipSync(): Promise<GoalSweepStats> {
  const total = stats()
  await sweepAllScopes('goal_membership_sync', async () => {
    const scope = currentDataScope()
    if (!scope || !(await goalsEnabledHere())) return
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT public.goal_apply_membership(${scope.workspaceId}::text, ${scope.actorId}::text, 'late_join'::text) AS n`
    total.membershipsApplied += Number(rows[0]?.n ?? 0)
  })
  if (total.membershipsApplied) logger.info({ ...total }, 'Goals: membership sync assigned learners')
  return total
}

let timer: NodeJS.Timeout | undefined
let running = false
/** Starts the 15-minute sweeps. Errors are logged and never reach the process. Safe to call once at startup. */
export function startGoalJobs(intervalMs = 15 * 60_000): void {
  if (timer) return
  const tick = async () => {
    if (running) return
    running = true
    try {
      await runOutsideDataScope(async () => {
        if (!(await goalsPlatformOn())) return
        await runGoalMembershipSync()
        await runGoalReconciliationSweep()
      })
    } catch (error) {
      logger.error({ err: error }, 'Goals: sweep failed')
    } finally { running = false }
  }
  timer = setInterval(() => { void tick() }, intervalMs)
  timer.unref?.()
}

/** The global kill switch, read through the cached flag map; when it is off the sweeps do nothing at all. */
async function goalsPlatformOn(): Promise<boolean> {
  const flags = await getFeatureFlagsMap()
  return !flags.goals.hidden && !flags.goals.disabled
}

export function stopGoalJobs(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}
