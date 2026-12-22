import { prepareWorkspaceTestRole } from './workspace-test-role'
import { holdGoalsTestLock } from './goals-test-lock'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma, PrismaClient } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import type { DataScope } from '../src/lib/dataScope'

const url = process.env.WORKSPACE_TEST_DATABASE_URL
if (url && url !== 'postgresql://postgres@127.0.0.1:55443/postgres') throw new Error('Use only the isolated tenancy container')
const suite = url ? describe : describe.skip

suite('goals use cases (restricted role)', () => {
  const admin = new PrismaClient({ datasourceUrl: url || 'postgresql://unused:5432/unused' })
  const env = { database: process.env.DATABASE_URL, enabled: process.env.WORKSPACES_ENABLED }
  const tag = 'ga-' + randomUUID().replaceAll('-', '').slice(0, 10)
  let db: PrismaClient
  let scopes: typeof import('../src/lib/dataScope')
  let reconcile: typeof import('../src/goals/reconcile')
  let hooks: typeof import('../src/goals/hooks')
  let service: typeof import('../src/goals/service')
  let flags: typeof import('../src/lib/featureFlags')
  let access: typeof import('../src/workspaces/requestScope')
  let alpha = '', beta = '', owner = '', learner = '', other = '', outsider = '', betaLearner = ''
  const members: Record<string, string> = {}
  let flagBefore: { enabled: boolean; hidden: boolean; disabled: boolean } | null = null
  const scope = (workspaceId: string, actorId: string, reader?: 'manager'): DataScope => ({
    actorId, workspaceId, membershipId: members[`${workspaceId}:${actorId}`] ?? 'none', role: 'LEARNER', slug: '', timeZone: 'Asia/Kolkata',
    features: { goals: true, elevate: true, progress_pulse: true }, reader, origin: 'request',
  })
  const asScope = <T>(s: DataScope, work: () => Promise<T>) => scopes.runWithDataScope(s, work)
  const manager = () => scope(alpha, owner, 'manager')
  const learnerScope = () => scope(alpha, learner)
  const dueIn = (days: number) => new Date(Date.now() + days * 86_400_000)
  let counter = 0
  const scores = (over: Record<string, number | null> = {}) => ({ scores: { clarity: 8, confidence: 8, engagement: 8, structure: 8, conciseness: 8, pacing: 6.5, delivery: null, emotionalControl: null, ...over } })
  /** Sessions start a little after "now" so they fall after the assignment instant, strictly ordered. */
  const mkSession = async (userId: string, over: Record<string, unknown> = {}, metrics: unknown = scores(), workspaceId = alpha) => {
    counter += 1
    const startedAt = new Date(Date.now() + 5_000 + counter * 1_000)
    const session = await admin.session.create({ data: { userId, workspaceId, workspaceKind: 'ORGANIZATION', module: 'elevate', purpose: 'COMMUNICATION',
      focusArea: 'clarity', startedAt, endedAt: new Date(startedAt.getTime() + 600_000), durationSec: 600, progressPulseStatus: 'tracked', ...over } as never })
    if (metrics) await admin.sessionMetrics.create({ data: { sessionId: session.id, skillScores: metrics as never } })
    return session
  }
  const adminGoal = (over: Record<string, unknown> = {}) => asScope(manager(), () => db.goal.create({ data: {
    title: 'Clear speaking', focusArea: 'clarity', targetSessions: 3, minMinutes: 5, dueDate: dueIn(30), source: 'admin', createdById: owner,
    audienceMode: 'individual', timeZone: 'x', ...over } as never }))
  const assign = (goalId: string, userId = learner) => asScope(manager(), () => db.goalAssignment.create({ data: { goalId, userId, via: 'individual' } }))
  const credits = (assignmentId: string) => admin.goalSessionCredit.findMany({ where: { assignmentId }, orderBy: [{ sessionStartedAt: 'asc' }, { sessionId: 'asc' }] })
  const reconcileAs = (sessionId: string, user = learner) => asScope(scope(alpha, user), () => reconcile.reconcileSessionCredits(sessionId))
  const assignmentRow = (id: string) => admin.goalAssignment.findUniqueOrThrow({ where: { id } })
  async function setFlag(open: boolean) {
    await admin.platformFeatureFlag.update({ where: { feature: 'goals' }, data: { enabled: open, hidden: !open, disabled: !open } })
    flags.invalidateFeatureFlagCache()
  }

  let releaseLock: () => Promise<void> = async () => undefined
  beforeAll(async () => {
    releaseLock = await holdGoalsTestLock(admin)
    await prepareWorkspaceTestRole(admin)
    process.env.DATABASE_URL = 'postgresql://tenancy_test_app@127.0.0.1:55443/postgres'
    process.env.WORKSPACES_ENABLED = 'true'
    db = (await import('../src/lib/prisma')).prisma
    scopes = await import('../src/lib/dataScope')
    reconcile = await import('../src/goals/reconcile')
    hooks = await import('../src/goals/hooks')
    service = await import('../src/goals/service')
    flags = await import('../src/lib/featureFlags')
    access = await import('../src/workspaces/requestScope')
    flagBefore = await admin.platformFeatureFlag.findUnique({ where: { feature: 'goals' }, select: { enabled: true, hidden: true, disabled: true } })
    await setFlag(true)
    const user = async (suffix: string) => (await admin.user.create({ data: { email: `${tag}-${suffix}@example.invalid`, emailVerified: true } })).id
    owner = await user('owner'); learner = await user('learner'); other = await user('other'); outsider = await user('outsider'); betaLearner = await user('beta')
    for (const name of ['alpha', 'beta']) {
      const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name, slug: `${tag}-${name}`, isolationStage: 'FOUNDATION_ONLY',
        enrollmentSettings: { fields: [{ id: 'branch', type: 'dropdown', label: 'Branch', required: false, options: ['CSE', 'ECE'], filterable: true }], email: {} } } })
      if (name === 'alpha') alpha = ws.id; else beta = ws.id
      // Beta is not entitled to goals: its learners must never be credited.
      await admin.workspaceFeature.createMany({ data: ['elevate', 'progress_pulse', ...(name === 'alpha' ? ['goals'] : [])].map(feature => ({ workspaceId: ws.id, feature, entitled: true, enabled: true })) })
    }
    const join = async (workspaceId: string, userId: string, role: 'OWNER' | 'LEARNER', responses: object = {}) => {
      members[`${workspaceId}:${userId}`] = (await admin.workspaceMember.create({ data: { workspaceId, userId, role, state: 'ACTIVE', acceptedAt: new Date(), enrollmentResponses: responses } })).id
    }
    await join(alpha, owner, 'OWNER'); await join(alpha, learner, 'LEARNER', { branch: 'CSE' }); await join(alpha, other, 'LEARNER', { branch: 'ECE' })
    await join(beta, betaLearner, 'LEARNER'); await join(beta, owner, 'OWNER')
  }, 30000)

  // Each test starts with no goals, assignments or credits in the fixture workspaces (replica mode skips the permanence triggers).
  beforeEach(async () => {
    await admin.$transaction([
      admin.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
      admin.$executeRaw`DELETE FROM "GoalSessionCredit" WHERE "workspaceId" IN (${alpha}, ${beta})`,
      admin.$executeRaw`DELETE FROM "GoalAssignment" WHERE "workspaceId" IN (${alpha}, ${beta})`,
      admin.$executeRaw`DELETE FROM "Goal" WHERE "workspaceId" IN (${alpha}, ${beta})`,
    ])
    await admin.session.deleteMany({ where: { workspaceId: { in: [alpha, beta] } } })
    await admin.workspaceMemberFeature.deleteMany({ where: { workspaceId: alpha } })
    flags.invalidateFeatureFlagCache()
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    const ids = [owner, learner, other, outsider, betaLearner].filter(Boolean)
    await admin.$executeRawUnsafe('DROP TRIGGER IF EXISTS goalcredit_m_fail ON "GoalSessionCredit"').catch(() => undefined)
    await admin.workspace.deleteMany({ where: { OR: [{ id: { in: [alpha, beta].filter(Boolean) } }, { personalOwnerId: { in: ids } }] } })
    await admin.user.deleteMany({ where: { id: { in: ids } } })
    if (flagBefore) await admin.platformFeatureFlag.update({ where: { feature: 'goals' }, data: flagBefore as never })
    flags?.invalidateFeatureFlagCache()
    await db?.$disconnect(); await releaseLock(); await admin.$disconnect()
    for (const [key, value] of Object.entries({ DATABASE_URL: env.database, WORKSPACES_ENABLED: env.enabled })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })

  const fields = [{ id: 'branch', type: 'dropdown', label: 'Branch', required: false, options: ['CSE', 'ECE'], filterable: true }]
  const criteria = (over: Record<string, unknown> = {}) => ({ title: 'Speak clearly', focusArea: 'clarity', targetSessions: 3, minMinutes: 5, thresholdScore: null, dueDate: dueIn(30).toISOString().slice(0, 10), ...over })
  const asLearner = <T>(user: string, work: (tx: Prisma.TransactionClient) => Promise<T>) => asScope(scope(alpha, user), () => db.$transaction(work))
  const asAdmin = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => asScope(manager(), () => db.$transaction(work))
  const createAdmin = (audience: unknown, over: Record<string, unknown> = {}, auto = false) =>
    asAdmin(tx => service.createAdminGoal(tx, alpha, owner, 'Asia/Kolkata', fields, { goal: criteria(over), audience, autoAssignNew: auto }))

  it('creates a self goal with its assignment atomically, copying the workspace time zone', async () => {
    const id = await asLearner(learner, tx => service.createSelfGoal(tx, learner, criteria({ thresholdScore: 7.5 }), 'Asia/Kolkata'))
    const cards = await asLearner(learner, tx => service.listMyGoals(tx, learner))
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ goalId: id, source: 'self', timeZone: 'Asia/Kolkata', status: 'not_started', thresholdScore: 7.5, thresholdType: 'skill', onTime: 0, total: 0, locked: false })
    // Invalid input creates nothing: a threshold on Filler Words, two decimals, past the limits.
    for (const bad of [{ focusArea: 'filler_words', thresholdScore: 5 }, { thresholdScore: 7.55 }, { targetSessions: 0 }, { minMinutes: 500 }]) {
      await expect(asLearner(learner, tx => service.createSelfGoal(tx, learner, criteria(bad)))).rejects.toThrow()
    }
    expect(await admin.goal.count({ where: { ownerId: learner } })).toBe(1)
    // Any focus + threshold is an overall-score threshold, labelled as such.
    await asLearner(learner, tx => service.createSelfGoal(tx, learner, criteria({ focusArea: null, thresholdScore: 6 })))
    expect((await asLearner(learner, tx => service.listMyGoals(tx, learner))).map(c => c.thresholdType).sort()).toEqual(['overall', 'skill'])
  })

  it('keeps self goals private to their owner and lets only the owner edit or delete them', async () => {
    const id = await asLearner(learner, tx => service.createSelfGoal(tx, learner, criteria()))
    expect(await asLearner(other, tx => service.listMyGoals(tx, other))).toHaveLength(0)
    await expect(asLearner(other, tx => service.updateSelfGoal(tx, other, id, criteria({ title: 'Mine now' })))).rejects.toMatchObject({ code: 'GOAL_NOT_FOUND' })
    await expect(asLearner(other, tx => service.deleteSelfGoal(tx, other, id))).rejects.toMatchObject({ code: 'GOAL_NOT_FOUND' })
    await asLearner(learner, tx => service.updateSelfGoal(tx, learner, id, criteria({ title: 'Renamed', targetSessions: 4 })))
    expect((await admin.goal.findUniqueOrThrow({ where: { id } })).criteriaVersion).toBe(2)
    // After a counted session the criteria lock; deleting is still the owner's right.
    const s = await mkSession(learner, {}, scores())
    await reconcileAs(s.id)
    await expect(asLearner(learner, tx => service.updateSelfGoal(tx, learner, id, criteria({ targetSessions: 9 })))).rejects.toMatchObject({ code: 'GOAL_LOCKED' })
    await asLearner(learner, tx => service.deleteSelfGoal(tx, learner, id))
    expect(await admin.goal.count({ where: { id } })).toBe(0)
  })

  it('assigns admin goals to everyone, to a field rule, or to chosen learners, and previews the same count', async () => {
    expect(await asAdmin(tx => service.audiencePreview(tx, alpha, fields, { mode: 'everyone' }))).toEqual({ count: 2 })
    const rule = { mode: 'rule', selections: [{ fieldId: 'branch', values: ['CSE'] }] }
    expect(await asAdmin(tx => service.audiencePreview(tx, alpha, fields, rule))).toEqual({ count: 1 })
    const created = await createAdmin(rule, {}, true)
    expect(created.assigned).toBe(1)
    const assignments = await admin.goalAssignment.findMany({ where: { goalId: created.id } })
    expect(assignments.map(a => [a.userId, a.via])).toEqual([[learner, 'rule']])
    expect((await asLearner(learner, tx => service.listMyGoals(tx, learner)))[0]).toMatchObject({ source: 'admin', timeZone: 'Asia/Kolkata' })
    expect(await asLearner(other, tx => service.listMyGoals(tx, other))).toHaveLength(0)
    // Chosen learners must be active learners of this workspace (an outsider and the owner are refused).
    await expect(createAdmin({ mode: 'individual', userIds: [outsider] })).rejects.toMatchObject({ code: 'LEARNER_NOT_FOUND' })
    await expect(createAdmin({ mode: 'individual', userIds: [owner] })).rejects.toMatchObject({ code: 'LEARNER_NOT_FOUND' })
    await expect(createAdmin({ mode: 'individual', userIds: [other] }, {}, true)).rejects.toMatchObject({ code: 'AUTO_ASSIGN_NOT_ALLOWED' })
    // A rule over an unknown field or option fails closed.
    await expect(createAdmin({ mode: 'rule', selections: [{ fieldId: 'branch', values: ['MECH'] }] })).rejects.toMatchObject({ code: 'AUDIENCE_INVALID' })
    await expect(createAdmin({ mode: 'rule', selections: [{ fieldId: 'nope', values: ['CSE'] }] })).rejects.toMatchObject({ code: 'AUDIENCE_INVALID' })
    const everyone = await createAdmin({ mode: 'everyone' }, { title: 'All hands' })
    expect(everyone.assigned).toBe(2)
  })

  it('shows completion, extends due dates for one learner, removes and re-adds, and locks after progress', async () => {
    const g = await createAdmin({ mode: 'everyone' }, { targetSessions: 1 })
    const [mine, theirs] = await Promise.all([learner, other].map(u => admin.goalAssignment.findFirstOrThrow({ where: { goalId: g.id, userId: u } })))
    const s = await mkSession(learner)
    await reconcileAs(s.id)
    const detail = await asAdmin(tx => service.goalDetail(tx, alpha, g.id, { limit: 100, offset: 0 }))
    expect(detail.goal).toMatchObject({ assigned: 2, completed: 1, locked: true })
    expect(detail.rows.map(r => [r.userId, r.status, r.onTime]).sort()).toEqual([[learner, 'completed', 1], [other, 'not_started', 0]].sort())
    const drawer = await asAdmin(tx => service.countedSessions(tx, alpha, g.id, mine.id))
    expect(drawer.sessions.map(x => [x.sessionId, x.onTime])).toEqual([[s.id, true]])
    // Extending is per learner, only later than the goal's due date, never earlier than an existing extension.
    const later = dueIn(45).toISOString().slice(0, 10)
    await asAdmin(tx => service.extendDueDate(tx, alpha, g.id, theirs.id, owner, { dueDate: later }))
    await expect(asAdmin(tx => service.extendDueDate(tx, alpha, g.id, theirs.id, owner, { dueDate: later }))).rejects.toMatchObject({ code: 'EXTENSION_REJECTED' })
    await expect(asAdmin(tx => service.extendDueDate(tx, alpha, g.id, theirs.id, owner, { dueDate: criteria().dueDate }))).rejects.toMatchObject({ code: 'EXTENSION_NOT_LATER' })
    expect((await asLearner(other, tx => service.listMyGoals(tx, other)))[0]).toMatchObject({ extended: true, effectiveDueDate: later })
    // A learner with progress cannot be removed; one without can, stays out of the table, and is re-added only explicitly.
    await expect(asAdmin(tx => service.setLearnerRemoved(tx, alpha, g.id, mine.id, owner, true))).rejects.toMatchObject({ code: 'LEARNER_HAS_PROGRESS' })
    await asAdmin(tx => service.setLearnerRemoved(tx, alpha, g.id, theirs.id, owner, true))
    expect(await asLearner(other, tx => service.listMyGoals(tx, other))).toHaveLength(0)
    expect((await asAdmin(tx => service.goalDetail(tx, alpha, g.id, { limit: 100, offset: 0 }))).removed).toBe(1)
    const assignedAgain = await asAdmin(tx => service.assignAudience(tx, alpha, g.id, fields, { mode: 'everyone' }, owner))
    expect(assignedAgain.assigned).toBe(0)                                           // tombstones are not re-added by audience refresh
    await asAdmin(tx => service.setLearnerRemoved(tx, alpha, g.id, theirs.id, owner, false))
    expect(await asLearner(other, tx => service.listMyGoals(tx, other))).toHaveLength(1)
    // Criteria are locked after the first counted session; the goal can only be archived, never deleted.
    await expect(asAdmin(tx => service.updateAdminGoal(tx, alpha, g.id, { goal: criteria({ targetSessions: 9 }) }), owner)).rejects.toMatchObject({ code: 'GOAL_LOCKED' })
    await expect(asAdmin(tx => service.deleteAdminGoal(tx, alpha, g.id, owner))).rejects.toMatchObject({ code: 'GOAL_LOCKED' })
  })

  it('archives (live results remain), restores, duplicates, recalculates and deletes untouched goals', async () => {
    const g = await createAdmin({ mode: 'individual', userIds: [learner] }, { targetSessions: 2 })
    await asAdmin(tx => service.updateAdminGoal(tx, alpha, g.id, { goal: criteria({ targetSessions: 2, title: 'Edited before progress' }) }, owner))
    const s = await mkSession(learner)
    await reconcileAs(s.id)
    await asAdmin(tx => service.setGoalArchived(tx, alpha, g.id, true, owner))
    const archived = (await asLearner(learner, tx => service.listMyGoals(tx, learner)))[0]
    expect(archived).toMatchObject({ archived: true, total: 1, status: 'closed' })
    await expect(asAdmin(tx => service.updateAdminGoal(tx, alpha, g.id, { goal: criteria() }), owner)).rejects.toMatchObject({ code: 'GOAL_ARCHIVED' })
    // Archived results are current, not frozen: a later skip changes them once reconciled.
    await admin.session.update({ where: { id: s.id }, data: { progressPulseStatus: 'skipped' } })
    await reconcileAs(s.id)
    expect((await asLearner(learner, tx => service.listMyGoals(tx, learner)))[0]).toMatchObject({ total: 0 })
    await asAdmin(tx => service.setGoalArchived(tx, alpha, g.id, false, owner))
    const copy = await asAdmin(tx => service.duplicateAdminGoal(tx, alpha, owner, g.id, { dueDate: dueIn(60).toISOString().slice(0, 10) }))
    expect(await admin.goalAssignment.count({ where: { goalId: copy.id } })).toBe(0)
    expect(await asAdmin(tx => service.assignAudience(tx, alpha, copy.id, fields, { mode: 'everyone' }, owner))).toEqual({ assigned: 2 })
    expect(await asAdmin(tx => service.recalculateGoal(tx, alpha, copy.id, owner))).toEqual({ queued: 2 })
    await asAdmin(tx => service.deleteAdminGoal(tx, alpha, copy.id, owner))
    expect(await admin.goal.count({ where: { id: copy.id } })).toBe(0)
  })

  it('refuses admin work on another workspace\'s goal and a learner\'s admin attempts', async () => {
    const g = await createAdmin({ mode: 'everyone' })
    await expect(asAdmin(tx => service.goalDetail(tx, beta, g.id, { limit: 10, offset: 0 }))).rejects.toMatchObject({ code: 'GOAL_NOT_FOUND' })
    await expect(asLearner(learner, tx => service.createAdminGoal(tx, alpha, learner, 'Asia/Kolkata', fields, { goal: criteria(), audience: { mode: 'everyone' }, autoAssignNew: false }))).rejects.toThrow()
    expect(await admin.goal.count({ where: { createdById: learner } })).toBe(0)
  })

  it('explains per goal whether a session counted and why not', async () => {
    const g = await createAdmin({ mode: 'everyone' }, { focusArea: 'clarity', minMinutes: 5, thresholdScore: 8 })
    const good = await mkSession(learner, {}, scores({ clarity: 8.5 }))
    await reconcileAs(good.id)
    const weak = await mkSession(learner, {}, scores({ clarity: 6 }))
    await reconcileAs(weak.id)
    const short = await mkSession(learner, { durationSec: 90 })
    await reconcileAs(short.id)
    const skipped = await mkSession(learner, { progressPulseStatus: 'skipped' })
    const reasons = async (id: string) => (await asLearner(learner, tx => service.goalsForSession(tx, learner, id)))[0]
    expect(await reasons(good.id)).toMatchObject({ goalId: g.id, counted: true, reason: 'counted', total: 1, completedNow: false })
    expect(await reasons(weak.id)).toMatchObject({ counted: false, reason: 'below_threshold' })
    expect(await reasons(short.id)).toMatchObject({ counted: false, reason: 'too_short' })
    expect(await reasons(skipped.id)).toMatchObject({ counted: false, reason: 'skipped' })
    // Not mine: no information about another learner's session.
    await expect(asLearner(other, tx => service.goalsForSession(tx, other, good.id))).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })
  })

  it('accepts the exact self-goal payload the browser sends (contract fixture), with and without optional fields', async () => {
    const fixture = JSON.parse((await import('node:fs')).readFileSync(new URL('./fixtures/goals-self-goal-contract.json', import.meta.url), 'utf8')) as { cases: Array<{ name: string; body: Record<string, unknown> }> }
    expect(fixture.cases.length).toBeGreaterThan(2)
    for (const c of fixture.cases) {
      await expect(asLearner(learner, tx => service.createSelfGoal(tx, learner, c.body, 'Asia/Kolkata')), c.name).resolves.toEqual(expect.any(String))
    }
  })

  it('keeps suspended learners out of the assigned total and reports them separately', async () => {
    const g = await createAdmin({ mode: 'everyone' })
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:${other}`] }, data: { state: 'SUSPENDED' } })
    try {
      const row = (await asAdmin(tx => service.listAdminGoals(tx, alpha))).find(r => r.id === g.id)
      expect(row).toMatchObject({ assigned: 1, suspended: 1 })
    } finally { await admin.workspaceMember.update({ where: { id: members[`${alpha}:${other}`] }, data: { state: 'ACTIVE' } }) }
  })

  it('does not call a session on an archived goal "pending analysis": it cannot count', async () => {
    const g = await createAdmin({ mode: 'everyone' })
    await asAdmin(tx => service.setGoalArchived(tx, alpha, g.id, true, owner))
    const s = await mkSession(learner)
    await reconcileAs(s.id)
    const [result] = await asLearner(learner, tx => service.goalsForSession(tx, learner, s.id))
    expect(result).toMatchObject({ counted: false, reason: 'goal_archived' })
  })

  it('pages the completion table with a stable order and a total', async () => {
    const g = await createAdmin({ mode: 'everyone' })
    const first = await asAdmin(tx => service.goalDetail(tx, alpha, g.id, { limit: 1, offset: 0 }))
    const second = await asAdmin(tx => service.goalDetail(tx, alpha, g.id, { limit: 1, offset: 1 }))
    expect(first.totalRows).toBe(2)
    expect([first.rows.length, second.rows.length]).toEqual([1, 1])
    expect(first.rows[0].userId).not.toBe(second.rows[0].userId)
  })

  it('selects individual learners by search, and extends several (or the whole goal) with an audit trail', async () => {
    const found = await asAdmin(tx => service.searchLearners(tx, alpha, 'ga-'))
    expect(found.map(l => l.userId).sort()).toEqual([learner, other].sort())
    expect(await asAdmin(tx => service.searchLearners(tx, alpha, 'no-such-person'))).toEqual([])
    const g = await createAdmin({ mode: 'individual', userIds: [learner, other] })
    const rows = await admin.goalAssignment.findMany({ where: { goalId: g.id } })
    const later = dueIn(50).toISOString().slice(0, 10)
    const result = await asAdmin(tx => service.extendDueDates(tx, alpha, g.id, rows.map(r => r.id), owner, { dueDate: later }))
    expect(result).toEqual({ extended: 2 })
    expect((await asLearner(learner, tx => service.listMyGoals(tx, learner)))[0]).toMatchObject({ extended: true, effectiveDueDate: later })
    const audits = await admin.workspaceAudit.findMany({ where: { workspaceId: alpha, subjectId: g.id }, orderBy: { createdAt: 'asc' } })
    expect(audits.map(a => a.action)).toEqual(['goal_created', 'goal_due_extended'])
    expect(JSON.stringify(audits.map(a => a.metadata))).not.toMatch(/@|title/)       // content-free
  })

  it('after a session counted, title, description and a later due date stay editable; criteria do not', async () => {
    const g = await createAdmin({ mode: 'individual', userIds: [learner] }, { targetSessions: 2 })
    const s = await mkSession(learner)
    await reconcileAs(s.id)
    const later = dueIn(60).toISOString().slice(0, 10)
    await asAdmin(tx => service.updateAdminGoal(tx, alpha, g.id, { goal: criteria({ targetSessions: 2, title: 'Renamed after progress', description: 'Now with details', dueDate: later }) }, owner))
    const row = await admin.goal.findUniqueOrThrow({ where: { id: g.id } })
    expect([row.title, row.description, row.dueDate.toISOString().slice(0, 10)]).toEqual(['Renamed after progress', 'Now with details', later])
    await expect(asAdmin(tx => service.updateAdminGoal(tx, alpha, g.id, { goal: criteria({ targetSessions: 5, dueDate: later }) }), owner)).rejects.toMatchObject({ code: 'GOAL_LOCKED' })
    await expect(asAdmin(tx => service.updateAdminGoal(tx, alpha, g.id, { goal: criteria({ targetSessions: 2, dueDate: criteria().dueDate }) }), owner)).rejects.toMatchObject({ code: 'GOAL_LOCKED' })   // shortening
  })
})
