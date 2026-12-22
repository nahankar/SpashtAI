import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { WorkspaceError } from '../workspaces/contracts'
import { GOAL_FOCUS_AREAS, MAX_MIN_MINUTES, MAX_TARGET_SESSIONS, thresholdAllowed } from './constants'
import { qualifySession, type CreditReason } from './qualification'
import { goalFacts, loadSessionFacts } from './reconcile'

/**
 * Goals use cases. Every function takes a transaction that already carries the caller's tenant scope (a request scope
 * through the scoped prisma proxy for learners, withWorkspaceAccess + manager reader for admins), so row policies, not
 * these functions, decide what is visible. Failures a person can act on are WorkspaceError (status, code, message).
 */
type Tx = Prisma.TransactionClient

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime()), 'Enter a valid date')
const focus = z.enum(GOAL_FOCUS_AREAS).nullable()
const timeZoneName = z.string().max(64).refine(zone => { try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true } catch { return false } }, 'Unknown time zone')

const criteriaShape = {
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullish().transform(value => value || null),
  focusArea: focus.default(null),
  targetSessions: z.number().int().min(1).max(MAX_TARGET_SESSIONS),
  minMinutes: z.number().int().min(1).max(MAX_MIN_MINUTES).nullish().transform(value => value ?? null),
  // One decimal place: stored as DECIMAL(3,1) and compared in tenths.
  thresholdScore: z.number().min(0).max(10).refine(value => Math.abs(value * 10 - Math.round(value * 10)) < 1e-9, 'Use at most one decimal place').nullish().transform(value => value ?? null),
  dueDate: dateOnly,
}
const thresholdRule = (value: { focusArea: string | null; thresholdScore: number | null }, ctx: z.RefinementCtx) => {
  if (value.thresholdScore !== null && !thresholdAllowed(value.focusArea)) {
    ctx.addIssue({ code: 'custom', path: ['thresholdScore'], message: 'A score threshold is not available for Filler Words or Action Items' })
  }
}
export const criteriaSchema = z.object(criteriaShape).strict().superRefine(thresholdRule)
/** The complete body the browser sends for a self goal: criteria plus the viewer's time zone (used only outside organizations). */
export const selfGoalSchema = z.object({ ...criteriaShape, timeZone: timeZoneName.optional() }).strict().superRefine(thresholdRule)
export const selectionSchema = z.object({ fieldId: z.string().min(1).max(80), values: z.array(z.string().min(1).max(160)).min(1).max(10) }).strict()
export const audienceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('everyone') }).strict(),
  z.object({ mode: z.literal('rule'), selections: z.array(selectionSchema).min(1).max(10) }).strict(),
  z.object({ mode: z.literal('individual'), userIds: z.array(z.string().min(1).max(64)).min(1).max(500) }).strict(),
])
export const adminGoalSchema = z.object({ goal: criteriaSchema, audience: audienceSchema, autoAssignNew: z.boolean().default(false) }).strict()

function mapDatabaseError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  if (/locked|first credit|criteria|shortened|first counted/i.test(message)) throw new WorkspaceError(409, 'GOAL_LOCKED', 'This goal already has a counted session, so its criteria can no longer change. Duplicate it to start a new goal.')
  if (/audience/i.test(message)) throw new WorkspaceError(409, 'AUDIENCE_INVALID', 'This audience no longer matches the workspace fields. Choose the audience again.')
  throw error
}
const guarded = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work() } catch (error) { if (error instanceof WorkspaceError) throw error; return mapDatabaseError(error) } }

/** Content-free audit of administrative goal actions: ids and counts only, never titles, names or emails. */
async function audit(tx: Tx, workspaceId: string, actorId: string, action: string, goalId: string, metadata: Record<string, string | number | boolean | null> = {}) {
  await tx.workspaceAudit.create({ data: { workspaceId, actorUserId: actorId, action, subjectId: goalId, metadata } })
}

// ---------------------------------------------------------------------------
// Read model
// ---------------------------------------------------------------------------
export interface GoalCard {
  assignmentId: string
  goalId: string
  source: 'self' | 'admin'
  title: string
  description: string | null
  focusArea: string | null
  targetSessions: number
  minMinutes: number | null
  thresholdScore: number | null
  /** Plain-language threshold kind: 'skill' (the focus skill's score), 'overall' (Any focus, overall score) or null. */
  thresholdType: 'skill' | 'overall' | null
  dueDate: string
  effectiveDueDate: string
  extended: boolean
  timeZone: string
  archived: boolean
  locked: boolean
  status: string
  onTime: number
  total: number
  lastCountedAt: Date | null
  completedAt: Date | null
  assignedAt: Date
  via: string
}
type CardRow = Omit<GoalCard, 'dueDate' | 'effectiveDueDate' | 'thresholdScore' | 'archived' | 'locked' | 'thresholdType'> & { dueDate: Date; effectiveDueDate: Date; thresholdScore: Prisma.Decimal | null; goalStatus: string; goalLocked: boolean }
const day = (value: Date) => value.toISOString().slice(0, 10)
function toCard(row: CardRow): GoalCard {
  const { goalStatus, goalLocked, ...rest } = row
  const threshold = row.thresholdScore === null ? null : Number(row.thresholdScore)
  return { ...rest, dueDate: day(row.dueDate), effectiveDueDate: day(row.effectiveDueDate), thresholdScore: threshold,
    thresholdType: threshold === null ? null : row.focusArea ? 'skill' : 'overall', archived: goalStatus === 'archived', locked: goalLocked }
}

/** The signed-in learner's live goals. RLS limits rows to the caller; the userId filter keeps Personal exact. */
export async function listMyGoals(tx: Tx, userId: string, includeArchived = true): Promise<GoalCard[]> {
  const rows = await tx.$queryRaw<CardRow[]>`
    SELECT a.id AS "assignmentId", g.id AS "goalId", g.source, g.title, g.description, g."focusArea", g."targetSessions", g."minMinutes",
      g."thresholdScore", g."dueDate", s."effectiveDueDate", s.extended, g."timeZone", g.status AS "goalStatus", (g."firstCreditAt" IS NOT NULL) AS "goalLocked",
      s.status, s."onTime", s.total, s."lastCountedAt", s."completedAt", a."assignedAt", a.via
    FROM "GoalAssignment" a
    JOIN "Goal" g ON g.id = a."goalId"
    CROSS JOIN LATERAL public.goal_assignment_summary(g.id, a."userId") s
    WHERE a."userId" = ${userId} AND a."removedAt" IS NULL AND s."assignmentId" = a.id
      AND (${includeArchived}::boolean OR g.status = 'active')
    ORDER BY (g.status = 'archived'), s."effectiveDueDate", g.title, a.id
    LIMIT 100`
  return rows.map(toCard)
}

// ---------------------------------------------------------------------------
// Learner: self goals
// ---------------------------------------------------------------------------
export async function createSelfGoal(tx: Tx, userId: string, input: unknown, scopeTimeZone?: string) {
  const body = selfGoalSchema.parse(input)
  const { timeZone, ...criteria } = body
  return guarded(async () => {
    // The goal and its assignment are created together, or not at all: the caller's transaction.
    const goal = await tx.goal.create({ data: { ...criteria, dueDate: new Date(`${criteria.dueDate}T00:00:00Z`), thresholdScore: criteria.thresholdScore,
      source: 'self', ownerId: userId, audienceMode: 'self', timeZone: scopeTimeZone ?? timeZone ?? 'Asia/Kolkata' } as never })
    await tx.goalAssignment.create({ data: { goalId: goal.id, userId, via: 'self' } })
    return goal.id
  })
}

async function ownSelfGoal(tx: Tx, userId: string, goalId: string) {
  const goal = await tx.goal.findFirst({ where: { id: goalId, source: 'self', ownerId: userId } })
  if (!goal) throw new WorkspaceError(404, 'GOAL_NOT_FOUND', 'Goal not found')
  return goal
}
export async function updateSelfGoal(tx: Tx, userId: string, goalId: string, input: unknown) {
  const goal = await ownSelfGoal(tx, userId, goalId)
  if (goal.status !== 'active') throw new WorkspaceError(409, 'GOAL_ARCHIVED', 'Archived goals cannot be edited')
  const body = criteriaSchema.parse(input)
  await guarded(() => tx.goal.update({ where: { id: goalId }, data: { ...body, dueDate: new Date(`${body.dueDate}T00:00:00Z`) } as never }))
  await tx.goalAssignment.updateMany({ where: { goalId, userId, removedAt: null }, data: { reconcileGen: { increment: 1 } } })
}
export async function deleteSelfGoal(tx: Tx, userId: string, goalId: string) {
  await ownSelfGoal(tx, userId, goalId)
  await tx.goal.delete({ where: { id: goalId } })
}

// ---------------------------------------------------------------------------
// Learner: what does this session do for my goals? (results page)
// ---------------------------------------------------------------------------
export interface SessionGoalOutcome {
  goalId: string
  assignmentId: string
  title: string
  counted: boolean
  reason: CreditReason
  /** Counted so far including this session, and the target. */
  total: number
  targetSessions: number
  completedLate: boolean
  completedNow: boolean
  score?: { value: number | null; threshold: number; basis: string }
}
export async function goalsForSession(tx: Tx, userId: string, sessionId: string): Promise<SessionGoalOutcome[]> {
  const facts = await loadSessionFacts(tx, sessionId)
  if (!facts || facts.userId !== userId) throw new WorkspaceError(404, 'SESSION_NOT_FOUND', 'Session not found')
  const cards = await listMyGoals(tx, userId, true)
  const credits = await tx.goalSessionCredit.findMany({ where: { sessionId, userId }, select: { assignmentId: true } })
  const credited = new Set(credits.map(credit => credit.assignmentId))
  const assignments = await tx.goalAssignment.findMany({ where: { userId, removedAt: null, id: { in: cards.map(card => card.assignmentId) } }, include: { goal: true } })
  return cards.map(card => {
    const assignment = assignments.find(a => a.id === card.assignmentId)!
    const q = qualifySession(facts, goalFacts(assignment.goal), { id: assignment.id, assignedAt: assignment.assignedAt, removedAt: assignment.removedAt })
    const counted = credited.has(card.assignmentId)
    return { goalId: card.goalId, assignmentId: card.assignmentId, title: card.title, counted,
      reason: counted ? 'counted' : q.qualifies ? (assignment.goal.status === 'active' ? 'pending_analysis' : 'goal_archived') : q.reason, total: card.total, targetSessions: card.targetSessions,
      completedLate: card.status === 'completed_late', completedNow: card.total >= card.targetSessions && counted, score: q.score }
  })
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------
export interface AdminGoalRow {
  id: string; title: string; description: string | null; focusArea: string | null; targetSessions: number; minMinutes: number | null
  thresholdScore: number | null; dueDate: string; timeZone: string; status: string; audienceMode: string; autoAssignNew: boolean
  locked: boolean; assigned: number; completed: number; completedLate: number; atRisk: number; overdue: number; suspended: number; createdAt: Date
}
export async function listAdminGoals(tx: Tx, workspaceId: string): Promise<AdminGoalRow[]> {
  const rows = await tx.$queryRaw<Array<Omit<AdminGoalRow, 'dueDate' | 'thresholdScore' | 'locked'> & { dueDate: Date; thresholdScore: Prisma.Decimal | null; firstCreditAt: Date | null }>>`
    SELECT g.id, g.title, g.description, g."focusArea", g."targetSessions", g."minMinutes", g."thresholdScore", g."dueDate", g."timeZone", g.status,
      g."audienceMode", g."autoAssignNew", g."firstCreditAt", g."createdAt",
      count(s."assignmentId") FILTER (WHERE s.status <> 'suspended')::int AS assigned,
      count(*) FILTER (WHERE s.status = 'completed')::int AS completed,
      count(*) FILTER (WHERE s.status = 'completed_late')::int AS "completedLate",
      count(*) FILTER (WHERE s.status = 'at_risk')::int AS "atRisk",
      count(*) FILTER (WHERE s.status = 'overdue')::int AS overdue,
      count(*) FILTER (WHERE s.status = 'suspended')::int AS suspended
    FROM "Goal" g
    LEFT JOIN LATERAL public.goal_assignment_summary(g.id) s ON true
    WHERE g."workspaceId" = ${workspaceId} AND g.source = 'admin'
    GROUP BY g.id
    ORDER BY (g.status = 'archived'), g."dueDate", g."createdAt" DESC
    LIMIT 200`
  return rows.map(({ firstCreditAt, thresholdScore, dueDate, ...rest }) => ({ ...rest, locked: firstCreditAt !== null, thresholdScore: thresholdScore === null ? null : Number(thresholdScore), dueDate: day(dueDate) }))
}

async function adminGoal(tx: Tx, workspaceId: string, goalId: string) {
  const goal = await tx.goal.findFirst({ where: { id: goalId, workspaceId, source: 'admin' } })
  if (!goal) throw new WorkspaceError(404, 'GOAL_NOT_FOUND', 'Goal not found')
  return goal
}

/** Active learners matching an audience right now. Individual picks must be active learners of this workspace. */
export async function resolveAudience(tx: Tx, workspaceId: string, fields: unknown, audience: z.infer<typeof audienceSchema>): Promise<string[]> {
  if (audience.mode === 'individual') {
    const rows = await tx.workspaceMember.findMany({ where: { workspaceId, state: 'ACTIVE', role: 'LEARNER', userId: { in: audience.userIds } }, select: { userId: true } })
    if (rows.length !== new Set(audience.userIds).size) throw new WorkspaceError(400, 'LEARNER_NOT_FOUND', 'Choose active learners of this workspace')
    return rows.map(row => row.userId)
  }
  if (audience.mode === 'everyone') {
    return (await tx.workspaceMember.findMany({ where: { workspaceId, state: 'ACTIVE', role: 'LEARNER' }, select: { userId: true } })).map(row => row.userId)
  }
  const selections = JSON.stringify({ selections: audience.selections })
  const valid = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT public.goal_audience_valid(${selections}::jsonb, ${JSON.stringify(fields)}::jsonb) AS ok`
  if (!valid[0]?.ok) throw new WorkspaceError(400, 'AUDIENCE_INVALID', 'Choose currently enabled workspace fields and options')
  const rows = await tx.$queryRaw<Array<{ userId: string }>>`SELECT m."userId" FROM "WorkspaceMember" m
    WHERE m."workspaceId" = ${workspaceId} AND m.state = 'ACTIVE' AND m.role = 'LEARNER'
      AND public.goal_audience_matches(${selections}::jsonb, m."enrollmentResponses", ${JSON.stringify(fields)}::jsonb)`
  return rows.map(row => row.userId)
}
export async function audiencePreview(tx: Tx, workspaceId: string, fields: unknown, input: unknown) {
  const audience = audienceSchema.parse(input)
  const users = await resolveAudience(tx, workspaceId, fields, audience)
  return { count: users.length }
}

export async function createAdminGoal(tx: Tx, workspaceId: string, actorId: string, timeZone: string, fields: unknown, input: unknown) {
  const body = adminGoalSchema.parse(input)
  if (body.autoAssignNew && body.audience.mode === 'individual') throw new WorkspaceError(400, 'AUTO_ASSIGN_NOT_ALLOWED', 'Automatic assignment needs an audience of everyone or a rule')
  const users = await resolveAudience(tx, workspaceId, fields, body.audience)
  return guarded(async () => {
    const goal = await tx.goal.create({ data: { ...body.goal, dueDate: new Date(`${body.goal.dueDate}T00:00:00Z`), source: 'admin', createdById: actorId,
      audienceMode: body.audience.mode, audience: body.audience.mode === 'rule' ? { selections: body.audience.selections } : {},
      autoAssignNew: body.autoAssignNew, timeZone } as never })
    const via = body.audience.mode === 'individual' ? 'individual' : 'rule'
    if (users.length) await tx.goalAssignment.createMany({ data: users.map(userId => ({ goalId: goal.id, userId, via })) })
    await audit(tx, workspaceId, actorId, 'goal_created', goal.id, { audienceMode: body.audience.mode, assigned: users.length, autoAssignNew: body.autoAssignNew })
    return { id: goal.id, assigned: users.length }
  })
}

const patchSchema = z.object({ goal: criteriaSchema, autoAssignNew: z.boolean().optional() }).strict()
export async function updateAdminGoal(tx: Tx, workspaceId: string, goalId: string, input: unknown, actorId: string) {
  const goal = await adminGoal(tx, workspaceId, goalId)
  if (goal.status !== 'active') throw new WorkspaceError(409, 'GOAL_ARCHIVED', 'Restore this goal before editing it')
  const body = patchSchema.parse(input)
  await guarded(() => tx.goal.update({ where: { id: goalId }, data: { ...body.goal, dueDate: new Date(`${body.goal.dueDate}T00:00:00Z`),
    ...(body.autoAssignNew === undefined ? {} : { autoAssignNew: body.autoAssignNew }) } as never }))
  // A due-date or criteria edit changes what counts: have every assignment re-verified (the job does the work in the learner's scope).
  await recalculateGoal(tx, workspaceId, goalId)
  await audit(tx, workspaceId, actorId, 'goal_updated', goalId, { locked: goal.firstCreditAt !== null })
}
export async function setGoalArchived(tx: Tx, workspaceId: string, goalId: string, archived: boolean, actorId: string) {
  await adminGoal(tx, workspaceId, goalId)
  await tx.goal.update({ where: { id: goalId }, data: archived ? { status: 'archived', archivedAt: new Date() } : { status: 'active', archivedAt: null } })
  await recalculateGoal(tx, workspaceId, goalId)
  await audit(tx, workspaceId, actorId, archived ? 'goal_archived' : 'goal_restored', goalId)
}
export async function deleteAdminGoal(tx: Tx, workspaceId: string, goalId: string, actorId: string) {
  const goal = await adminGoal(tx, workspaceId, goalId)
  if (goal.firstCreditAt) throw new WorkspaceError(409, 'GOAL_LOCKED', 'A learner has already counted a session toward this goal, so it can only be archived')
  const removed = await tx.goal.deleteMany({ where: { id: goalId, firstCreditAt: null } })
  if (!removed.count) throw new WorkspaceError(409, 'GOAL_LOCKED', 'A learner has already counted a session toward this goal, so it can only be archived')
  await audit(tx, workspaceId, actorId, 'goal_deleted', goalId)
}
export async function duplicateAdminGoal(tx: Tx, workspaceId: string, actorId: string, goalId: string, input: unknown) {
  const source = await adminGoal(tx, workspaceId, goalId)
  const due = z.object({ dueDate: dateOnly }).strict().parse(input)
  const copy = await tx.goal.create({ data: { title: source.title, description: source.description, focusArea: source.focusArea, targetSessions: source.targetSessions,
    minMinutes: source.minMinutes, thresholdScore: source.thresholdScore, dueDate: new Date(`${due.dueDate}T00:00:00Z`), source: 'admin', createdById: actorId,
    audienceMode: 'individual', audience: {}, autoAssignNew: false, timeZone: source.timeZone, duplicatedFromId: source.id } as never })
  await audit(tx, workspaceId, actorId, 'goal_duplicated', copy.id, { fromGoal: source.id })
  return { id: copy.id }
}
/** Duplicates start with no learners: the admin picks the audience next (and edits the goal while it has no counted sessions). */
export async function assignAudience(tx: Tx, workspaceId: string, goalId: string, fields: unknown, input: unknown, actorId: string) {
  const goal = await adminGoal(tx, workspaceId, goalId)
  if (goal.status !== 'active') throw new WorkspaceError(409, 'GOAL_ARCHIVED', 'Restore this goal before assigning learners')
  const audience = audienceSchema.parse(input)
  const users = await resolveAudience(tx, workspaceId, fields, audience)
  if (!users.length) return { assigned: 0 }
  // Never re-adds a removed learner: tombstones keep their row, so skipDuplicates leaves them excluded until an explicit re-add.
  const created = await tx.goalAssignment.createMany({ data: users.map(userId => ({ goalId, userId, via: audience.mode === 'individual' ? 'individual' : 'rule' })), skipDuplicates: true })
  await audit(tx, workspaceId, actorId, 'goal_assigned', goalId, { audienceMode: audience.mode, assigned: created.count })
  return { assigned: created.count }
}

export interface CompletionRow {
  assignmentId: string; userId: string; name: string; email: string; via: string; assignedAt: Date; effectiveDueDate: string; extended: boolean
  onTime: number; total: number; lastCountedAt: Date | null; completedAt: Date | null; status: string
}
export async function goalDetail(tx: Tx, workspaceId: string, goalId: string, page: { limit: number; offset: number }) {
  const goal = await adminGoal(tx, workspaceId, goalId)
  const rows = await tx.$queryRaw<Array<Omit<CompletionRow, 'effectiveDueDate' | 'name'> & { effectiveDueDate: Date; firstName: string | null; lastName: string | null }>>`
    SELECT s."assignmentId", s."userId", u."firstName", u."lastName", u.email, s.via, s."assignedAt", s."effectiveDueDate", s.extended,
      s."onTime", s.total, s."lastCountedAt", s."completedAt", s.status
    FROM public.goal_assignment_summary(${goalId}) s JOIN "User" u ON u.id = s."userId"
    ORDER BY s.status = 'completed' DESC, s."completedAt" NULLS LAST, u.email, s."assignmentId"
    LIMIT ${page.limit} OFFSET ${page.offset}`
  const totalRows = await tx.goalAssignment.count({ where: { goalId, removedAt: null } })
  const removedRows = await tx.$queryRaw<Array<{ assignmentId: string; userId: string; email: string; firstName: string | null; lastName: string | null; removedAt: Date }>>`
    SELECT a.id AS "assignmentId", a."userId", u.email, u."firstName", u."lastName", a."removedAt"
    FROM "GoalAssignment" a JOIN "User" u ON u.id = a."userId" WHERE a."goalId" = ${goalId} AND a."removedAt" IS NOT NULL ORDER BY a."removedAt" DESC LIMIT 200`
  const [summary] = await listAdminGoals(tx, workspaceId).then(list => list.filter(row => row.id === goalId))
  return { goal: { ...summary, audience: goal.audience, criteriaVersion: goal.criteriaVersion }, removed: removedRows.length, totalRows,
    removedLearners: removedRows.map(({ firstName, lastName, ...rest }) => ({ ...rest, name: [firstName, lastName].filter(Boolean).join(' ') })),
    rows: rows.map(({ firstName, lastName, effectiveDueDate, ...rest }) => ({ ...rest, name: [firstName, lastName].filter(Boolean).join(' '), effectiveDueDate: day(effectiveDueDate) })) }
}
export async function countedSessions(tx: Tx, workspaceId: string, goalId: string, assignmentId: string) {
  await adminGoal(tx, workspaceId, goalId)
  const rows = await tx.$queryRaw<Array<{ sessionId: string; sessionStartedAt: Date; minutes: number; onTime: boolean; goalVersion: number }>>`
    SELECT c."sessionId", c."sessionStartedAt", c.minutes, c."goalVersion",
      public.goal_credit_on_time(c."sessionStartedAt", GREATEST(g."dueDate", coalesce(a."dueDateOverride", g."dueDate")), g."timeZone") AS "onTime"
    FROM "GoalSessionCredit" c JOIN "GoalAssignment" a ON a.id = c."assignmentId" JOIN "Goal" g ON g.id = c."goalId"
    WHERE c."assignmentId" = ${assignmentId} AND c."goalId" = ${goalId}
    ORDER BY c."sessionStartedAt", c."sessionId" LIMIT 200`
  return { sessions: rows }
}

const extendSchema = z.object({ dueDate: dateOnly }).strict()
/** Extends the due date for chosen learners. A later date only; an existing later extension is never shortened. */
export async function extendDueDates(tx: Tx, workspaceId: string, goalId: string, assignmentIds: string[], actorId: string, input: unknown) {
  const goal = await adminGoal(tx, workspaceId, goalId)
  const { dueDate } = extendSchema.parse(input)
  const ids = [...new Set(assignmentIds)]
  if (!ids.length || ids.length > 500) throw new WorkspaceError(400, 'INVALID_SELECTION', 'Choose between 1 and 500 learners')
  const next = new Date(`${dueDate}T00:00:00Z`)
  if (next <= goal.dueDate) throw new WorkspaceError(400, 'EXTENSION_NOT_LATER', 'An extension must be later than the goal\'s due date')
  // Lock order: Goal, then Assignment (see goal_credit_permitted).
  await tx.$queryRaw`SELECT id FROM "Goal" WHERE id = ${goalId} FOR SHARE`
  const updated = await tx.goalAssignment.updateMany({ where: { id: { in: ids }, goalId, removedAt: null, OR: [{ dueDateOverride: null }, { dueDateOverride: { lt: next } }] },
    data: { dueDateOverride: next, extendedById: actorId, extendedAt: new Date() } })
  if (!updated.count) throw new WorkspaceError(409, 'EXTENSION_REJECTED', 'These learners already have an equal or later due date, or were removed from the goal')
  await audit(tx, workspaceId, actorId, 'goal_due_extended', goalId, { learners: updated.count, until: dueDate })
  return { extended: updated.count }
}
export const extendDueDate = (tx: Tx, workspaceId: string, goalId: string, assignmentId: string, actorId: string, input: unknown) =>
  extendDueDates(tx, workspaceId, goalId, [assignmentId], actorId, input).then(() => undefined)
/** Active learners to pick for an individual audience. Searches name and email; never returns more than 25. */
export async function searchLearners(tx: Tx, workspaceId: string, query: string) {
  const q = z.string().trim().max(80).parse(query)
  const rows = await tx.workspaceMember.findMany({
    where: { workspaceId, state: 'ACTIVE', role: 'LEARNER', ...(q ? { user: { OR: [{ email: { contains: q, mode: 'insensitive' } }, { firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }] } } : {}) },
    select: { userId: true, user: { select: { email: true, firstName: true, lastName: true } } }, orderBy: [{ user: { email: 'asc' } }], take: 25,
  })
  return rows.map(row => ({ userId: row.userId, email: row.user.email, name: [row.user.firstName, row.user.lastName].filter(Boolean).join(' ') }))
}
export async function setLearnerRemoved(tx: Tx, workspaceId: string, goalId: string, assignmentId: string, actorId: string, removed: boolean) {
  await adminGoal(tx, workspaceId, goalId)
  const result = await guarded(() => removed
    ? tx.goalAssignment.updateMany({ where: { id: assignmentId, goalId, removedAt: null, firstCreditAt: null }, data: { removedAt: new Date(), removedById: actorId } })
    : tx.goalAssignment.updateMany({ where: { id: assignmentId, goalId, removedAt: { not: null } }, data: { removedAt: null, removedById: null, assignedAt: new Date() } }))
  if (result.count) await audit(tx, workspaceId, actorId, removed ? 'goal_learner_removed' : 'goal_learner_readded', goalId)
  if (!result.count) {
    throw new WorkspaceError(409, removed ? 'LEARNER_HAS_PROGRESS' : 'LEARNER_NOT_REMOVED',
      removed ? 'This learner has already counted a session toward the goal, so they cannot be removed' : 'This learner is not removed from the goal')
  }
}
export async function recalculateGoal(tx: Tx, workspaceId: string, goalId: string, actorId?: string) {
  await adminGoal(tx, workspaceId, goalId)
  const updated = await tx.goalAssignment.updateMany({ where: { goalId, removedAt: null }, data: { reconcileGen: { increment: 1 } } })
  if (actorId) await audit(tx, workspaceId, actorId, 'goal_recalculated', goalId, { queued: updated.count })
  return { queued: updated.count }
}
