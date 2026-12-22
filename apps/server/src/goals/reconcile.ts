import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { logger } from '../lib/logger'
import { VERIFY_PAGE_SIZE, VERIFY_SESSIONS_PER_RUN } from './constants'
import { qualifySession, type AssignmentFacts, type GoalFacts, type SessionFacts } from './qualification'

/**
 * The one writer of GoalSessionCredit. It runs as the learner (request scope, job scope or Personal), is idempotent and
 * recomputes from current state. Qualification (qualification.ts) and reconciliation live together here on purpose:
 * the results screen, the immediate hooks and the recovery job all call this same rule.
 *
 * Lock order (see goal_credit_permitted): Session (here, FOR UPDATE), then Goal, then GoalAssignment, then the credit.
 * Inserts are issued in goalId order so two sessions of one learner cannot take goals in opposite order.
 */
type Tx = Prisma.TransactionClient

export interface ReconcileResult {
  sessionFound: boolean
  added: number
  removed: number
  kept: number
  /** Assignments whose insert was refused twice (stale version, removal or archive racing us). The caller flags them for the job. */
  deferred: string[]
}
const empty = (sessionFound: boolean): ReconcileResult => ({ sessionFound, added: 0, removed: 0, kept: 0, deferred: [] })

const toNumber = (value: unknown) => (value === null || value === undefined ? null : Number(value))

export async function loadSessionFacts(tx: Tx, sessionId: string): Promise<SessionFacts | null> {
  const session = await tx.session.findUnique({
    where: { id: sessionId },
    select: {
      id: true, userId: true, module: true, purpose: true, focusArea: true, startedAt: true, endedAt: true, durationSec: true,
      discardedAt: true, progressPulseStatus: true,
      preparationPractice: { select: { id: true } },
      metrics: { select: { skillScores: true, processingStatus: true } },
    },
  })
  if (!session) return null
  const segments = await tx.sessionSegment.aggregate({
    where: { sessionId, endedAt: { not: null } }, _sum: { activeDurationSec: true }, _count: { _all: true },
  })
  const anySegments = await tx.sessionSegment.count({ where: { sessionId } })
  return {
    id: session.id, userId: session.userId, module: session.module, purpose: session.purpose, focusArea: session.focusArea,
    startedAt: session.startedAt, endedAt: session.endedAt, durationSec: session.durationSec,
    discardedAt: session.discardedAt, progressPulseStatus: session.progressPulseStatus,
    preparationOwned: Boolean(session.preparationPractice),
    segmentSeconds: anySegments > 0 ? (segments._sum.activeDurationSec ?? 0) : null,
    skillScores: session.metrics?.skillScores ?? null, processingStatus: session.metrics?.processingStatus ?? null,
    hasMetrics: Boolean(session.metrics),
  }
}

export const goalFacts = (goal: { id: string; status: string; focusArea: string | null; targetSessions: number; minMinutes: number | null;
  thresholdScore: unknown; criteriaVersion: number }): GoalFacts => ({
  id: goal.id, status: goal.status, focusArea: goal.focusArea, targetSessions: goal.targetSessions, minMinutes: goal.minMinutes,
  thresholdScore: toNumber(goal.thresholdScore), criteriaVersion: goal.criteriaVersion,
})

/** A failed statement aborts a PostgreSQL transaction; a savepoint lets one refused credit not poison the rest. */
async function attempt<T>(tx: Tx, name: string, work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`)
  try {
    const value = await work()
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`)
    return { ok: true, value }
  } catch (error) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`)
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`)
    return { ok: false, error }
  }
}

/** Evaluate one session against the learner's assignments (optionally only some) and make credits match. Caller holds the session lock. */
export async function applySessionToAssignments(tx: Tx, facts: SessionFacts, onlyAssignmentIds?: string[]): Promise<ReconcileResult> {
  const result = empty(true)
  const assignments = await tx.goalAssignment.findMany({
    where: { userId: facts.userId, removedAt: null, ...(onlyAssignmentIds ? { id: { in: onlyAssignmentIds } } : {}) },
    include: { goal: true }, orderBy: [{ goalId: 'asc' }],
  })
  const existing = await tx.goalSessionCredit.findMany({
    where: { sessionId: facts.id, ...(onlyAssignmentIds ? { assignmentId: { in: onlyAssignmentIds } } : {}) },
  })
  const known = new Set(assignments.map(a => a.id))
  // Credits whose assignment is not live (removed or filtered out of this pass) never stay.
  const orphans = existing.filter(c => !known.has(c.assignmentId) && !onlyAssignmentIds).map(c => c.id)
  if (orphans.length) result.removed += (await tx.goalSessionCredit.deleteMany({ where: { id: { in: orphans } } })).count

  for (const [index, assignment] of assignments.entries()) {
    const goal = goalFacts(assignment.goal)
    const facts_a: AssignmentFacts = { id: assignment.id, assignedAt: assignment.assignedAt, removedAt: assignment.removedAt }
    const credit = existing.find(c => c.assignmentId === assignment.id)
    const q = qualifySession(facts, goal, facts_a)
    if (!q.qualifies) {
      if (credit) { await tx.goalSessionCredit.delete({ where: { id: credit.id } }); result.removed += 1 }
      continue
    }
    if (credit && credit.minutes === q.minutes) { result.kept += 1; continue }
    if (goal.status !== 'active') { result.kept += credit ? 1 : 0; continue }       // archived: keep what counted, add nothing
    if (credit) { await tx.goalSessionCredit.delete({ where: { id: credit.id } }); result.removed += 1 }
    let version = goal.criteriaVersion
    let written = false
    for (let tries = 0; tries < 2 && !written; tries += 1) {
      const outcome = await attempt(tx, `goal_credit_${index}_${tries}`, () => tx.goalSessionCredit.create({ data: {
        assignmentId: assignment.id, goalId: assignment.goalId, userId: facts.userId, sessionId: facts.id,
        sessionStartedAt: facts.startedAt, minutes: q.minutes, goalVersion: version } }))
      if (outcome.ok) { written = true; result.added += 1; break }
      // Refused: an admin edited, archived or removed concurrently. Re-read once with fresh state, then give up to the job.
      const fresh = await tx.goalAssignment.findUnique({ where: { id: assignment.id }, include: { goal: true } })
      if (!fresh || fresh.removedAt || fresh.goal.status !== 'active') break
      const again = qualifySession(facts, goalFacts(fresh.goal), { id: fresh.id, assignedAt: fresh.assignedAt, removedAt: fresh.removedAt })
      if (!again.qualifies || fresh.goal.criteriaVersion === version) break
      version = fresh.goal.criteriaVersion
    }
    if (!written && assignment.goal.status === 'active') result.deferred.push(assignment.id)
  }
  return result
}

/** Make credits for one session match current state. Locks the session row, so concurrent writers serialize. */
export async function reconcileSessionCredits(sessionId: string, options: { assignmentIds?: string[] } = {}): Promise<ReconcileResult> {
  const outcome = await prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Session" WHERE id = ${sessionId} FOR UPDATE`
    if (!locked.length) return empty(false)
    const facts = await loadSessionFacts(tx, sessionId)
    if (!facts) return empty(false)
    return applySessionToAssignments(tx, facts, options.assignmentIds)
  }, { timeout: 20_000 })
  if (outcome.deferred.length) await requestReconcile(outcome.deferred)
  return outcome
}

/** Any request to reconcile bumps the generation; a job acknowledges only the generation it read at its start. */
export async function requestReconcile(assignmentIds: string[]): Promise<void> {
  if (!assignmentIds.length) return
  try {
    await prisma.goalAssignment.updateMany({ where: { id: { in: assignmentIds }, removedAt: null }, data: { reconcileGen: { increment: 1 } } })
  } catch (error) {
    logger.error({ err: error, assignments: assignmentIds.length }, 'Goals: could not flag assignments for reconciliation; the 24-hour verification will heal them')
  }
}

// ---------------------------------------------------------------------------
// Full verification of one assignment: bounded, paged, resumable.
// ---------------------------------------------------------------------------
const cursorOf = (startedAt: Date, id: string) => `${startedAt.toISOString()}|${id}`
function parseCursor(value: string | null): { startedAt: Date; id: string } | null {
  if (!value) return null
  const split = value.indexOf('|')
  const startedAt = new Date(value.slice(0, split))
  return split > 0 && Number.isFinite(startedAt.getTime()) ? { startedAt, id: value.slice(split + 1) } : null
}

export interface VerifyResult { assignmentId: string; processed: number; finished: boolean; skipped?: 'gone' | 'removed' }

/**
 * Reads the generation G at its start, walks the learner's tracked Elevate sessions since assignedAt in pages of
 * VERIFY_PAGE_SIZE (at most VERIFY_SESSIONS_PER_RUN per run), then acknowledges G. A newer request made meanwhile bumps
 * reconcileGen above G, so the assignment stays due. An unfinished pass stores a cursor and resumes next cycle while the
 * generation is unchanged; a new generation restarts it, because a request means "something changed that I cannot enumerate".
 */
export async function verifyAssignment(
  assignmentId: string,
  /** pageSize and budget default to the production limits; `afterRead` is a test seam run after the generation is read. */
  options: { pageSize?: number; budget?: number; afterRead?: () => Promise<void> } = {},
): Promise<VerifyResult> {
  const pageSize = options.pageSize ?? VERIFY_PAGE_SIZE
  const budget = options.budget ?? VERIFY_SESSIONS_PER_RUN
  const assignment = await prisma.goalAssignment.findUnique({ where: { id: assignmentId }, include: { goal: true } })
  if (!assignment) return { assignmentId, processed: 0, finished: true, skipped: 'gone' }
  if (assignment.removedAt) return { assignmentId, processed: 0, finished: true, skipped: 'removed' }
  const generation = assignment.reconcileGen
  let cursor = assignment.verifyGen === generation ? parseCursor(assignment.verifyCursor) : null
  if (!cursor) {
    // Credits of sessions that are no longer eligible (skipped, discarded, untracked) go in one set-based statement.
    await prisma.$executeRaw`DELETE FROM "GoalSessionCredit" c WHERE c."assignmentId" = ${assignmentId} AND NOT EXISTS (
      SELECT 1 FROM "Session" s WHERE s.id = c."sessionId" AND s."endedAt" IS NOT NULL AND s."discardedAt" IS NULL
        AND s."progressPulseStatus" = 'tracked' AND s.module = 'elevate' AND s.purpose = 'COMMUNICATION'
        AND s."focusArea" IS DISTINCT FROM 'snapshot' AND NOT EXISTS (SELECT 1 FROM "PreparationPractice" pp WHERE pp."sessionId" = s.id)
        AND (${assignment.goal.focusArea}::text IS NULL OR s."focusArea" = ${assignment.goal.focusArea}::text))`
  }
  await options.afterRead?.()
  let processed = 0
  let finished = false
  while (processed < budget) {
    const page = await prisma.session.findMany({
      where: {
        userId: assignment.userId, module: 'elevate', purpose: 'COMMUNICATION', discardedAt: null, endedAt: { not: null },
        progressPulseStatus: 'tracked', startedAt: { gte: assignment.assignedAt },
        ...(assignment.goal.focusArea ? { focusArea: assignment.goal.focusArea } : {}),
        ...(cursor ? { OR: [{ startedAt: { gt: cursor.startedAt } }, { startedAt: cursor.startedAt, id: { gt: cursor.id } }] } : {}),
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], take: pageSize, select: { id: true, startedAt: true },
    })
    for (const session of page) {
      await reconcileSessionCredits(session.id, { assignmentIds: [assignmentId] })
      processed += 1
      cursor = { startedAt: session.startedAt, id: session.id }
    }
    if (page.length < pageSize) { finished = true; break }
  }
  if (finished) {
    // Conditional acknowledgement: never above the current generation, never below an acknowledgement a racing job made.
    await prisma.goalAssignment.updateMany({
      where: { id: assignmentId, reconciledGen: { lte: generation } },
      data: { reconciledGen: generation, verifiedAt: new Date(), verifyCursor: null, verifyGen: generation },
    })
  } else if (cursor) {
    await prisma.goalAssignment.updateMany({ where: { id: assignmentId }, data: { verifyCursor: cursorOf(cursor.startedAt, cursor.id), verifyGen: generation } })
  }
  return { assignmentId, processed, finished }
}
