import { currentDataScope } from '../lib/dataScope'
import { getFeatureFlagsMap, isFeatureAccessible } from '../lib/featureFlags'
import { logger } from '../lib/logger'
import { prisma } from '../lib/prisma'
import type { WorkspaceTx } from '../workspaces/context'
import { reconcileSessionCredits, requestReconcile } from './reconcile'

/**
 * Global kill switch plus workspace and member access. Cheap when Goals is off: the flag map is cached, so a disabled
 * platform costs no query at all. Inside an organization the scope already carries the member's effective decision.
 */
export async function goalsEnabledHere(userId?: string): Promise<boolean> {
  const flags = await getFeatureFlagsMap()
  if (flags.goals.hidden || flags.goals.disabled) return false
  const scope = currentDataScope()
  if (scope) return Boolean(scope.features.goals)
  return userId ? isFeatureAccessible('goals', userId) : false
}

/**
 * Immediate hook for every writer that changes a session's tracked, ended or discarded state, its scores or its pace
 * evidence. Call it AFTER the writer's own transaction has committed, in the same scope. It never throws: Goals must not
 * fail session completion, tracking, analysis or acceptance. A failure is logged and flags the learner's assignments for
 * the recovery job (reconcileGen), which also verifies everything every 24 hours, so a miss is recoverable.
 */
export async function goalsAfterSessionChange(sessionId: string, context: { source: string; userId?: string }): Promise<void> {
  try {
    const scope = currentDataScope()
    let userId = scope?.actorId ?? context.userId
    if (!scope && !userId) {
      const owner = await prisma.session.findUnique({ where: { id: sessionId }, select: { userId: true } })
      userId = owner?.userId
    }
    if (!(await goalsEnabledHere(userId))) return
    await reconcileSessionCredits(sessionId)
  } catch (error) {
    logger.error({ err: error, sessionId, source: context.source }, 'Goals: immediate reconcile failed; the recovery job will retry')
    try {
      const scope = currentDataScope()
      const owner = scope?.actorId ?? context.userId ?? (await prisma.session.findUnique({ where: { id: sessionId }, select: { userId: true } }))?.userId
      if (owner) {
        const open = await prisma.goalAssignment.findMany({ where: { userId: owner, removedAt: null }, select: { id: true }, take: 100 })
        await requestReconcile(open.map(a => a.id))
      }
    } catch (flagError) {
      logger.error({ err: flagError, sessionId }, 'Goals: could not flag assignments after a failed reconcile; the 24-hour verification will heal them')
    }
  }
}

/**
 * Late-join hook for membership acceptance, reactivation and profile edits. Runs inside the caller's transaction, so it
 * is wrapped in a savepoint: even a failure the SQL function does not swallow (for example the function missing before
 * the migration) cannot abort the acceptance. The function itself checks the feature, the actor and the audience.
 */
export async function goalsApplyMembership(tx: WorkspaceTx, workspaceId: string, userId: string, via: 'late_join' | 'rule'): Promise<number> {
  try {
    await tx.$executeRawUnsafe('SAVEPOINT goals_apply_membership')
    try {
      const rows = await tx.$queryRaw<Array<{ n: number }>>`SELECT public.goal_apply_membership(${workspaceId}::text, ${userId}::text, ${via}::text) AS n`
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT goals_apply_membership')
      return Number(rows[0]?.n ?? 0)
    } catch (error) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT goals_apply_membership')
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT goals_apply_membership')
      throw error
    }
  } catch (error) {
    logger.error({ err: error, workspaceId, via }, 'Goals: late-join hook failed; the membership sync job will assign the learner')
    return 0
  }
}
