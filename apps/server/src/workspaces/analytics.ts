import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { PULSE_SKILLS } from '../analytics/adminAnalyticsFilters'
import { establishWorkspace, requireWorkspaceManager, type WorkspaceTx } from './context'
import { idSchema, WorkspaceError } from './contracts'
import { addDays, daysBetween, workspaceDay } from './time'
import { fieldQuerySchema, resolveFieldSelections, fieldMemberQuery, fieldMemberWhere, type FieldSelection } from './fieldFilters'
import { elevateReportScore, replayReportScore, learnerScoreSummaries } from './scoreSummaries'

type Scope = Awaited<ReturnType<typeof establishWorkspace>>

export const WORKSPACE_PRODUCTS = ['elevate', 'interviews', 'replay', 'prepare'] as const
export type WorkspaceProduct = typeof WORKSPACE_PRODUCTS[number]
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const workspaceFiltersSchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(30),
  from: day.optional(),
  to: day.optional(),
  learner: idSchema.optional(),
  product: z.enum(WORKSPACE_PRODUCTS).optional(),
  skill: z.enum(PULSE_SKILLS).optional(),
  field: fieldQuerySchema,
}).strict()
export type WorkspaceFilters = z.infer<typeof workspaceFiltersSchema>

export interface ResolvedFilters {
  from: string
  to: string
  timeZone: string
  learner: { memberId: string; userId: string } | null
  product: WorkspaceProduct | null
  skill: string | null
  workspaceId: string
  fields: FieldSelection[]
}

/**
 * Aggregate usage reads use the manager reader. Best-score summaries separately use
 * existing read-only practice review permissions in scoreSummaries, returning only scores.
 */
export async function asWorkspaceManager(tx: WorkspaceTx, scope: Scope) {
  requireWorkspaceManager(scope)
  await tx.$executeRaw`SELECT set_config('app.workspace_reader', 'manager', true)`
}

export async function resolveFilters(tx: WorkspaceTx, scope: Scope, input: unknown): Promise<ResolvedFilters> {
  const filters = workspaceFiltersSchema.parse(input ?? {})
  const timeZone = scope.workspace.timeZone
  const to = filters.to ?? workspaceDay(timeZone)
  const from = filters.from ?? addDays(to, -(filters.days - 1))
  if (from > to) throw new WorkspaceError(400, 'INVALID_RANGE', 'The start date must be on or before the end date')
  if (daysBetween(from, to).length > 90) throw new WorkspaceError(400, 'INVALID_RANGE', 'Choose a period of at most 90 days')
  let learner: ResolvedFilters['learner'] = null
  if (filters.learner) {
    const member = await tx.workspaceMember.findFirst({ where: { id: filters.learner, workspaceId: scope.workspace.id }, select: { id: true, userId: true } })
    if (!member) throw new WorkspaceError(404, 'LEARNER_NOT_FOUND', 'Learner not found in this workspace')
    learner = { memberId: member.id, userId: member.userId }
  }
  return { from, to, timeZone, learner, product: filters.product ?? null, skill: filters.skill ?? null,
    workspaceId: scope.workspace.id, fields: resolveFieldSelections(scope, filters.field) }
}

/** Timestamps are stored as UTC without zone; this is their calendar day in the organization. */
const localDay = (column: string) => Prisma.raw(`(("${column}" AT TIME ZONE 'UTC') AT TIME ZONE`)
function inRange(column: string, f: ResolvedFilters) {
  return Prisma.sql`${localDay(column)} ${f.timeZone})::date BETWEEN ${f.from}::date AND ${f.to}::date`
}
function dayOf(column: string, f: ResolvedFilters) {
  return Prisma.sql`to_char(${localDay(column)} ${f.timeZone}), 'YYYY-MM-DD')`
}
const learnerClause = (f: ResolvedFilters) => Prisma.sql`
  ${f.learner ? Prisma.sql`AND "userId" = ${f.learner.userId}` : Prisma.empty}
  ${f.fields.length ? Prisma.sql`AND "userId" IN (${fieldMemberQuery(f.workspaceId, f.fields)})` : Prisma.empty}`

/** One row per practice activity (Elevate, Interviews, Replay), with only who, when and which product. */
function activities(workspaceId: string, f: ResolvedFilters, learnersOnly = false) {
  const parts: Prisma.Sql[] = []
  if (!f.product || f.product === 'elevate' || f.product === 'interviews') {
    const purposes = f.product === 'elevate' ? ['COMMUNICATION'] : f.product === 'interviews' ? ['INTERVIEW'] : ['COMMUNICATION', 'INTERVIEW']
    parts.push(Prisma.sql`SELECT "userId", ${dayOf('startedAt', f)} AS day,
      CASE WHEN purpose = 'INTERVIEW' THEN 'interviews' ELSE 'elevate' END AS product, "durationSec" AS seconds
      FROM "Session" WHERE "workspaceId" = ${workspaceId} AND "discardedAt" IS NULL
      AND purpose::text IN (${Prisma.join(purposes)}) AND ${inRange('startedAt', f)} ${learnerClause(f)}`)
  }
  if (!f.product || f.product === 'replay') {
    parts.push(Prisma.sql`SELECT "userId", ${dayOf('createdAt', f)} AS day, 'replay' AS product, NULL::int AS seconds
      FROM "ReplaySession" WHERE "workspaceId" = ${workspaceId} AND purpose = 'COMMUNICATION'
      AND ${inRange('createdAt', f)} ${learnerClause(f)}`)
  }
  if (!f.product || f.product === 'prepare') {
    parts.push(Prisma.sql`SELECT "userId", day, 'prepare' AS product, NULL::int AS seconds
      FROM public.workspace_prepare_usage(${workspaceId}, ${f.from}::date, ${f.to}::date, ${f.timeZone})
      WHERE true ${learnerClause(f)}`)
  }
  const union = Prisma.join(parts, ' UNION ALL ')
  return learnersOnly ? Prisma.sql`WITH current_learners AS MATERIALIZED (
      SELECT "userId" FROM "WorkspaceMember" WHERE "workspaceId"=${workspaceId} AND role='LEARNER'
    ) SELECT usage.* FROM (${union}) usage JOIN current_learners USING ("userId")` : union
}

type Identity = { memberId: string | null; name: string; email: string | null; role: string | null }
async function identities(tx: WorkspaceTx, workspaceId: string, userIds: string[]) {
  const fetch = (ids: string[]) => tx.workspaceMember.findMany({ where: { workspaceId, userId: { in: ids } },
    select: { id: true, userId: true, role: true, user: { select: { firstName: true, lastName: true, email: true } } } })
  const rows: Awaited<ReturnType<typeof fetch>> = []
  for (let i = 0; i < userIds.length; i += 500) rows.push(...await fetch(userIds.slice(i, i + 500)))
  const map = new Map<string, Identity>(rows.map(row => [row.userId, {
    memberId: row.id, role: row.role, email: row.user.email,
    name: [row.user.firstName, row.user.lastName].filter(Boolean).join(' ') || row.user.email,
  }]))
  return (userId: string): Identity => map.get(userId) ?? { memberId: null, name: 'Former member', email: null, role: null }
}

function presentRange(f: ResolvedFilters) {
  return { from: f.from, to: f.to, timeZone: f.timeZone, learner: f.learner?.memberId ?? null, product: f.product, skill: f.skill, fields: f.fields }
}

export async function workspaceOverview(tx: WorkspaceTx, scope: Scope, input: unknown) {
  await asWorkspaceManager(tx, scope)
  const f = await resolveFilters(tx, scope, input)
  const workspaceId = scope.workspace.id
  const memberWhere = await fieldMemberWhere(tx, scope, f.fields)
  const [states, products, learners, budget, voice] = await Promise.all([
    tx.workspaceMember.groupBy({ by: ['state'], where: { workspaceId, ...memberWhere, ...(f.learner ? { userId: f.learner.userId } : {}) }, _count: { _all: true } }),
    tx.$queryRaw<Array<{ product: string; count: bigint }>>`SELECT product, count(*) AS count FROM (${activities(workspaceId, f, true)}) a GROUP BY product`,
    tx.$queryRaw<Array<{ count: bigint }>>`SELECT count(DISTINCT "userId") AS count FROM (${activities(workspaceId, f, true)}) a`,
    tx.interviewEvaluatorBudget.findUnique({ where: { scope_day: { scope: `workspace-${workspaceId}`, day: workspaceDay(f.timeZone) } } }),
    tx.$queryRaw<Array<{ open: bigint | null }>>`SELECT public.workspace_open_voice_segments(${workspaceId}) AS open`,
  ])
  const count = (state: string) => states.find(row => row.state === state)?._count._all ?? 0
  return {
    range: presentRange(f),
    members: { active: count('ACTIVE'), invited: count('INVITED'), suspended: count('SUSPENDED'), seats: scope.workspace.maxMembers },
    activeLearners: Number(learners[0]?.count ?? 0),
    activity: Object.fromEntries(WORKSPACE_PRODUCTS.map(p => [p, Number(products.find(row => row.product === p)?.count ?? 0)])),
    evaluations: { day: workspaceDay(f.timeZone), used: budget?.used ?? 0, limit: scope.workspace.dailyEvaluations },
    voice: { inUse: Number(voice[0]?.open ?? 0), limit: scope.workspace.concurrentVoice },
  }
}

export async function workspaceDailyActivity(tx: WorkspaceTx, scope: Scope, input: unknown) {
  await asWorkspaceManager(tx, scope)
  const f = await resolveFilters(tx, scope, input)
  const rows = await tx.$queryRaw<Array<{ day: string; product: string; count: bigint; learners: bigint; seconds: bigint | null }>>`
    SELECT day, product, count(*) AS count, count(DISTINCT "userId") AS learners, sum(seconds) AS seconds
    FROM (${activities(scope.workspace.id, f, true)}) a GROUP BY day, product`
  const active = await tx.$queryRaw<Array<{ day: string; learners: bigint }>>`
    SELECT day, count(DISTINCT "userId") AS learners FROM (${activities(scope.workspace.id, f, true)}) a GROUP BY day`
  // Every day in the period is present, so an empty day reads as zero rather than missing.
  const days = daysBetween(f.from, f.to).map(d => ({
    day: d,
    activeLearners: Number(active.find(row => row.day === d)?.learners ?? 0),
    ...Object.fromEntries(WORKSPACE_PRODUCTS.map(p => [p, Number(rows.find(row => row.day === d && row.product === p)?.count ?? 0)])),
    practiceMinutes: Math.round(rows.filter(row => row.day === d).reduce((sum, row) => sum + Number(row.seconds ?? 0), 0) / 60),
  }))
  return { range: presentRange(f), days }
}

export async function workspaceLearnerActivity(tx: WorkspaceTx, scope: Scope, input: unknown) {
  // Dashboard and AI use the same learner counts and exclusions as Feature usage.
  return workspaceFeatureUsage(tx, scope, input)
}

/** Current learner practices, one row per saved session; telemetry is never practice usage. */
export async function workspaceFeatureUsage(tx: WorkspaceTx, scope: Scope, input: unknown, exporting = false) {
  await asWorkspaceManager(tx, scope)
  const f = await resolveFilters(tx, scope, input)
  const features = f.product ? [f.product] : [...WORKSPACE_PRODUCTS]
  // activities excludes discarded voice sessions and reads Replay's surviving rows.
  // Membership is workspace-local: owners/admins and former members are not learners.
  // Materialize the matching practices once. All totals use one database snapshot,
  // so a concurrent deletion cannot leave the chart and learner table disagreeing.
  const [counts] = await tx.$queryRaw<Array<{
    features: Array<{ feature: string; practices: number; learners: number }>
    daily: Array<{ day: string; product: string; practices: number }>
    learners: Array<{ userId: string; practices: number; elevate: number; interviews: number; replay: number; prepare: number; lastDay: string | null }>
    totalLearners: number
  }>>`WITH matching_learners AS MATERIALIZED (
    SELECT "userId" FROM "WorkspaceMember" WHERE "workspaceId" = ${scope.workspace.id} AND role = 'LEARNER'
      ${learnerClause(f)}
  ), practices AS MATERIALIZED (
    SELECT a."userId", a.product, a.day FROM (${activities(scope.workspace.id, f)}) a
    JOIN matching_learners m ON m."userId" = a."userId"
  ) SELECT
    COALESCE((SELECT jsonb_agg(r ORDER BY r.practices DESC, r.feature) FROM (
      SELECT product AS feature, count(*) AS practices, count(DISTINCT "userId") AS learners
      FROM practices GROUP BY product
    ) r), '[]'::jsonb) AS features,
    COALESCE((SELECT jsonb_agg(r) FROM (
      SELECT day, product, count(*) AS practices FROM practices GROUP BY day, product
    ) r), '[]'::jsonb) AS daily,
    COALESCE((SELECT jsonb_agg(r ORDER BY r.practices DESC, r."userId") FROM (
      SELECT m."userId", count(p.product) AS practices, max(p.day) AS "lastDay",
        count(*) FILTER (WHERE p.product='elevate') AS elevate,
        count(*) FILTER (WHERE p.product='interviews') AS interviews,
        count(*) FILTER (WHERE p.product='replay') AS replay,
        count(*) FILTER (WHERE p.product='prepare') AS prepare
      FROM matching_learners m LEFT JOIN practices p ON p."userId"=m."userId"
      GROUP BY m."userId" ORDER BY count(p.product) DESC, m."userId" LIMIT ${exporting ? 10001 : 500}
    ) r), '[]'::jsonb) AS learners,
    (SELECT count(*)::int FROM matching_learners) AS "totalLearners"`
  if (exporting && counts.totalLearners > 10000) throw new WorkspaceError(422, 'EXPORT_TOO_LARGE', 'Export supports at most 10,000 learners. Narrow the filters and retry.')
  const who = await identities(tx, scope.workspace.id, counts.learners.map(row => row.userId))
  const scores = await learnerScoreSummaries(tx, f, counts.learners.map(row => row.userId))
  return {
    range: presentRange(f),
    features: counts.features,
    days: daysBetween(f.from, f.to).map((d): Record<string, string | number> => ({ day: d,
      ...Object.fromEntries(features.map(feature => [feature, counts.daily.find(row => row.day === d && row.product === feature)?.practices ?? 0])) })),
    learners: counts.learners.map(({ userId, lastDay, ...usage }) => ({ ...who(userId), ...usage, lastActiveDay: lastDay, scores: scores.get(userId)! })),
    totalLearners: counts.totalLearners,
    learnersTruncated: counts.totalLearners > counts.learners.length,
  }
}

function progressPulseBase(scope: Scope, f: ResolvedFilters) {
  const sources = f.product ? [f.product] : ['elevate', 'replay']
  return Prisma.sql`FROM (WITH members AS MATERIALIZED (
      SELECT "userId" FROM "WorkspaceMember" WHERE "workspaceId"=${scope.workspace.id} AND role='LEARNER'
    ) SELECT p.* FROM "ProgressPulse" p JOIN members m ON m."userId"=p."userId" WHERE p."workspaceId"=${scope.workspace.id}) pulse WHERE "workspaceId" = ${scope.workspace.id} AND source IN (${Prisma.join(sources)})
    ${f.skill ? Prisma.sql`AND skill = ${f.skill}` : Prisma.empty} AND ${inRange('recordedAt', f)} ${learnerClause(f)}`
}

export async function workspaceProgressPulse(tx: WorkspaceTx, scope: Scope, input: unknown, exporting = false) {
  await asWorkspaceManager(tx, scope)
  const f = await resolveFilters(tx, scope, input)
  if (f.product === 'interviews' || f.product === 'prepare') throw new WorkspaceError(400, 'PULSE_SOURCE_UNSUPPORTED', 'Progress Pulse covers Elevate and Replay communication practice')
  // Communication Pulse only: technical interview grading is reported separately and never mixed in.
  const base = progressPulseBase(scope, f)
  const [skills, daily, byLearner] = await Promise.all([
    tx.$queryRaw<Array<{ skill: string; average: number; samples: bigint; learners: bigint }>>`
      SELECT skill, avg(score)::float8 AS average, count(*) AS samples, count(DISTINCT "userId") AS learners ${base} GROUP BY skill ORDER BY skill`,
    tx.$queryRaw<Array<{ day: string; average: number; samples: bigint }>>`
      SELECT ${dayOf('recordedAt', f)} AS day, avg(score)::float8 AS average, count(*) AS samples ${base} GROUP BY 1`,
    tx.$queryRaw<Array<{ userId: string; average: number; samples: bigint; sessions: bigint; lastDay: string }>>`
      SELECT "userId", avg(score)::float8 AS average, count(*) AS samples, count(DISTINCT (source,"sessionId")) FILTER (WHERE "sessionId" IS NOT NULL) AS sessions, max(${dayOf('recordedAt', f)}) AS "lastDay" ${base} GROUP BY "userId" ORDER BY avg(score) DESC, "userId" LIMIT ${exporting ? 10001 : 500}`,
  ])
  const who = await identities(tx, scope.workspace.id, byLearner.map(row => row.userId))
  const learnerSkills = await tx.$queryRaw<Array<{userId: string; skill: string; average: number}>>`
    SELECT "userId", skill, avg(score)::float8 AS average ${base} GROUP BY "userId", skill ORDER BY average DESC, skill`
  // Compare first/latest rated sessions within each product using only their shared skills.
  const changes = await tx.$queryRaw<Array<{userId: string; source: string; change: number | null; sessions: bigint; comparableSkills: bigint}>>`
    WITH ratings AS MATERIALIZED (
      SELECT "userId", source, "sessionId", skill, avg(score)::float8 AS score, max("recordedAt") AS at
      ${base} AND "sessionId" IS NOT NULL GROUP BY "userId", source, "sessionId", skill
    ), sessions AS (
      SELECT "userId", source, "sessionId", max(at) AS at FROM ratings GROUP BY "userId", source, "sessionId"
    ), ranked AS (
      SELECT *, first_value("sessionId") OVER (PARTITION BY "userId", source ORDER BY at, "sessionId") AS first,
        first_value("sessionId") OVER (PARTITION BY "userId", source ORDER BY at DESC, "sessionId" DESC) AS last,
        count(*) OVER (PARTITION BY "userId", source) AS sessions FROM sessions
    ), pairs AS (SELECT DISTINCT "userId", source, first, last, sessions FROM ranked)
    SELECT p."userId", p.source, p.sessions,
      CASE WHEN p.sessions > 1 THEN avg(b.score-a.score)::float8 ELSE NULL END AS change,
      count(b.skill) AS "comparableSkills"
    FROM pairs p LEFT JOIN ratings a ON a."userId"=p."userId" AND a.source=p.source AND a."sessionId"=p.first
    LEFT JOIN ratings b ON b."userId"=p."userId" AND b.source=p.source AND b."sessionId"=p.last AND b.skill=a.skill
    GROUP BY p."userId", p.source, p.sessions ORDER BY p."userId", p.source`
  const changeMap = new Map<string, Array<{source: string; change: number | null; sessions: number; comparableSkills: number}>>()
  for (const row of changes) {
    const rows = changeMap.get(row.userId) ?? []
    rows.push({ source: row.source, change: row.change === null ? null : Math.round(row.change * 10) / 10,
      sessions: Number(row.sessions), comparableSkills: Number(row.comparableSkills) })
    changeMap.set(row.userId, rows)
  }
  const skillMap = new Map<string, typeof learnerSkills>()
  for (const row of learnerSkills) { const rows = skillMap.get(row.userId) ?? []; rows.push(row); skillMap.set(row.userId, rows) }
  const extremes = (userId: string) => {
    const rows = skillMap.get(userId) ?? []
    const summary = (r: typeof rows[number] | undefined) => r ? { skill: r.skill, average: round(r.average) } : null
    return { strongestSkill: summary(rows[0]), focusSkill: summary(rows.at(-1)) }
  }
  const round = (value: number) => Math.round(value * 10) / 10
  return {
    range: presentRange(f),
    skills: skills.map(row => ({ skill: row.skill, average: round(row.average), samples: Number(row.samples), learners: Number(row.learners) })),
    days: daysBetween(f.from, f.to).map(d => {
      const row = daily.find(r => r.day === d)
      return { day: d, average: row ? round(row.average) : null, samples: Number(row?.samples ?? 0) }
    }),
    learners: byLearner.map(row => ({ ...who(row.userId), average: round(row.average), samples: Number(row.samples), scoredSessions: Number(row.sessions), progress: changeMap.get(row.userId) ?? [], ...extremes(row.userId), lastActiveDay: row.lastDay })),
  }
}

const feedbackQuerySchema = z.object({
  after: idSchema.optional(),
  status: z.enum(['OPEN', 'ACKNOWLEDGED', 'CONSIDERED', 'IMPLEMENTED', 'PARKED']).optional(),
  type: z.enum(['FEEDBACK', 'ISSUE', 'FEATURE_REQUEST']).optional(),
  learner: idSchema.optional(),
}).strict()

/** Learner feedback submitted inside this organization; attachments and session links stay with platform staff. */
export async function workspaceFeedback(tx: WorkspaceTx, scope: Scope, input: unknown) {
  await asWorkspaceManager(tx, scope)
  const query = feedbackQuerySchema.parse(input ?? {})
  let userId: string | undefined
  if (query.learner) {
    const member = await tx.workspaceMember.findFirst({ where: { id: query.learner, workspaceId: scope.workspace.id }, select: { userId: true } })
    if (!member) throw new WorkspaceError(404, 'LEARNER_NOT_FOUND', 'Learner not found in this workspace')
    userId = member.userId
  }
  const where = { workspaceId: scope.workspace.id, ...(query.status ? { status: query.status } : {}), ...(query.type ? { type: query.type } : {}), ...(userId ? { userId } : {}) }
  const [rows, byStatus] = await Promise.all([
    tx.userFeedback.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51,
      ...(query.after ? { cursor: { id: query.after }, skip: 1 } : {}),
      select: { id: true, feedbackNumber: true, userId: true, type: true, subject: true, body: true, status: true, sessionModule: true, createdAt: true } }),
    tx.userFeedback.groupBy({ by: ['status'], where: { workspaceId: scope.workspace.id }, _count: { _all: true } }),
  ])
  const who = await identities(tx, scope.workspace.id, [...new Set(rows.map(row => row.userId))])
  const items = rows.slice(0, 50).map(({ userId: owner, ...row }) => ({ ...row, learner: who(owner) }))
  return { items, nextCursor: rows.length > 50 ? items.at(-1)!.id : null,
    counts: Object.fromEntries(byStatus.map(row => [row.status, row._count._all])) }
}

/** Metadata-only drill-down; product result routes independently enforce read-only review access. */
export async function workspacePracticeAttempts(tx: WorkspaceTx, scope: Scope, input: unknown) {
  await asWorkspaceManager(tx, scope)
  const { after, best, ...filters } = z.object({ after: idSchema.optional(), best: z.enum(['true', 'false']).optional() }).passthrough().parse(input)
  const f = await resolveFilters(tx, scope, filters)
  if (!f.learner || !f.product) throw new WorkspaceError(400, 'ATTEMPT_FILTER_REQUIRED', 'Choose a learner and product')
  const memberWhere = await fieldMemberWhere(tx, scope, f.fields)
  const member = await tx.workspaceMember.findFirst({ where: { ...memberWhere, id: f.learner.memberId, workspaceId: scope.workspace.id, role: 'LEARNER' } })
  if (!member) throw new WorkspaceError(404, 'LEARNER_NOT_FOUND', 'Learner not found in this workspace')
  if (best === 'true' && !['elevate', 'replay'].includes(f.product)) throw new WorkspaceError(400, 'BEST_SCORE_UNSUPPORTED', 'This product has no overall score')
  let bestAttemptId: string | null = null
  if (best === 'true') {
    const ids = new Map<string, Partial<Record<'elevate' | 'replay', string>>>()
    await learnerScoreSummaries(tx, f, [member.userId], ids)
    bestAttemptId = ids.get(member.userId)?.[f.product as 'elevate' | 'replay'] ?? null
    if (!bestAttemptId) return { range: presentRange(f), items: [], nextCursor: null, bestAttemptId: null }
  }
  const cursor = Prisma.sql`${after ? Prisma.sql`AND id < ${after}` : Prisma.empty} ${bestAttemptId ? Prisma.sql`AND id = ${bestAttemptId}` : Prisma.empty}`
  const owner = Prisma.sql`"workspaceId"=${scope.workspace.id} AND "userId"=${member.userId} ${learnerClause(f)}`
  await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'practice_review', true)`
  type Attempt = { id: string; name: string | null; day: string; status: string; score: number | null }
  let items: Attempt[]
  try {
    if (f.product === 'elevate' || f.product === 'interviews') {
      const rows = await tx.$queryRaw<Array<Attempt & { endedAt: Date | null; skillScores: unknown; processingStatus: unknown }>>`
        SELECT s.id, s."sessionName" AS name, ${dayOf('startedAt', f)} AS day, s."endedAt",
          CASE WHEN s."endedAt" IS NULL THEN 'Open' ELSE 'Completed' END AS status, m."skillScores", m."processingStatus"
        FROM (SELECT * FROM "Session" WHERE ${owner} AND "discardedAt" IS NULL
          AND purpose::text=${f.product === 'elevate' ? 'COMMUNICATION' : 'INTERVIEW'} AND ${inRange('startedAt', f)} ${cursor}) s
        LEFT JOIN "SessionMetrics" m ON m."sessionId"=s.id ORDER BY s.id DESC LIMIT 51`
      items = rows.map(r => ({ id: r.id, name: r.name, day: r.day, status: r.status,
        score: f.product === 'elevate' && r.endedAt ? elevateReportScore(r.skillScores, r.processingStatus) : null }))
    } else if (f.product === 'replay') {
      const rows = await tx.$queryRaw<Array<Attempt & { learnerSelection: unknown }>>`
        SELECT s.id, s."sessionName" AS name, s."reportDay" AS day, s.status,
          s."learnerSelection", r."structuredTranscript", r."deliveryEvidence", r."skillScores", r."transcriptionSource"
        FROM (SELECT *, ${dayOf('createdAt', f)} AS "reportDay" FROM "ReplaySession" WHERE ${owner} AND purpose='COMMUNICATION' AND ${inRange('createdAt', f)} ${cursor}) s
        LEFT JOIN "ReplayResult" r ON r."replaySessionId"=s.id ORDER BY s.id DESC LIMIT 51`
      items = rows.map(r => ({ id: r.id, name: r.name, day: r.day, status: r.status,
        score: r.status === 'completed' ? replayReportScore(r, r.learnerSelection) : null }))
    } else {
      const rows = await tx.$queryRaw<Attempt[]>`SELECT id, title AS name, ${dayOf('createdAt', f)} AS day, status::text AS status, NULL::float8 AS score
        FROM "Preparation" WHERE ${owner} AND ${inRange('createdAt', f)} ${cursor} ORDER BY id DESC LIMIT 51`
      items = rows
    }
  } finally { await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'manager', true)` }
  return { range: presentRange(f), items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49].id : null, bestAttemptId }
}


/** The exact distinct source/session pairs counted in the filtered Progress Pulse report. */
export async function workspacePulseSessions(tx: WorkspaceTx, scope: Scope, input: unknown) {
  await asWorkspaceManager(tx, scope)
  const { after, ...filters } = z.object({ after: z.string().max(512).optional() }).passthrough().parse(input)
  const f = await resolveFilters(tx, scope, filters)
  if (!f.learner) throw new WorkspaceError(400, 'LEARNER_REQUIRED', 'Choose a learner')
  if (f.product && !['elevate', 'replay'].includes(f.product)) throw new WorkspaceError(400, 'PULSE_SOURCE_UNSUPPORTED', 'Progress Pulse covers Elevate and Replay')
  const where = await fieldMemberWhere(tx, scope, f.fields)
  const member = await tx.workspaceMember.findFirst({ where: { ...where, id: f.learner.memberId, workspaceId: scope.workspace.id, role: 'LEARNER' } })
  if (!member) throw new WorkspaceError(404, 'LEARNER_NOT_FOUND', 'Learner not found in this workspace')
  let cursor: {source: string; id: string} | null = null
  if (after) {
    try { cursor = z.object({ source: z.enum(['elevate', 'replay']), id: idSchema }).strict().parse(JSON.parse(Buffer.from(after, 'base64url').toString())) }
    catch { throw new WorkspaceError(400, 'INVALID_CURSOR', 'This session page is not valid. Reopen the list.') }
  }
  const base = progressPulseBase(scope, f)
  const rows = await tx.$queryRaw<Array<{ source: string; id: string; day: string; score: number; samples: bigint }>>`
    SELECT source, "sessionId" AS id, max(${dayOf('recordedAt', f)}) AS day, avg(score)::float8 AS score, count(*) AS samples
    ${base} AND "sessionId" IS NOT NULL
    ${cursor ? Prisma.sql`AND (source, "sessionId") > (${cursor.source}, ${cursor.id})` : Prisma.empty}
    GROUP BY source, "sessionId" ORDER BY source, "sessionId" LIMIT 51`
  const page = rows.slice(0, 50)
  await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'practice_review', true)`
  const metadata = new Map<string, { name: string | null; status: string }>()
  try {
    const voice = await tx.session.findMany({ where: { workspaceId: scope.workspace.id, userId: member.userId, purpose: 'COMMUNICATION', discardedAt: null, id: { in: page.filter(r => r.source === 'elevate').map(r => r.id) } }, select: { id: true, sessionName: true, endedAt: true } })
    const replay = await tx.replaySession.findMany({ where: { workspaceId: scope.workspace.id, userId: member.userId, purpose: 'COMMUNICATION', id: { in: page.filter(r => r.source === 'replay').map(r => r.id) } }, select: { id: true, sessionName: true, status: true } })
    voice.forEach(r => metadata.set(`elevate:${r.id}`, { name: r.sessionName, status: r.endedAt ? 'Completed' : 'Open' }))
    replay.forEach(r => metadata.set(`replay:${r.id}`, { name: r.sessionName, status: r.status }))
  } finally { await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'manager', true)` }
  return { range: presentRange(f), items: page.map(r => ({ id: r.id, source: r.source, day: r.day,
    name: metadata.get(`${r.source}:${r.id}`)?.name ?? null, status: metadata.get(`${r.source}:${r.id}`)?.status ?? 'Unavailable',
    available: metadata.has(`${r.source}:${r.id}`), score: Math.round(r.score * 10) / 10, samples: Number(r.samples) })),
    nextCursor: rows.length > 50 ? Buffer.from(JSON.stringify({source: page[49].source, id: page[49].id})).toString('base64url') : null }
}
