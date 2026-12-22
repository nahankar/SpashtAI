import { prepareWorkspaceTestRole } from './workspace-test-role'
import { holdGoalsTestLock } from './goals-test-lock'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Prisma, PrismaClient } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import type { DataScope } from '../src/lib/dataScope'

const url = process.env.WORKSPACE_TEST_DATABASE_URL
if (url && url !== 'postgresql://postgres@127.0.0.1:55443/postgres') throw new Error('Use only the isolated tenancy container')
const suite = url ? describe : describe.skip
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

suite('workspace goals database foundation', () => {
  const admin = new PrismaClient({ datasourceUrl: url || 'postgresql://unused:5432/unused' })
  const env = { database: process.env.DATABASE_URL, enabled: process.env.WORKSPACES_ENABLED }
  const tag = 'gl-' + randomUUID().replaceAll('-', '').slice(0, 10)
  let db: PrismaClient
  let fieldMemberQuery: typeof import('../src/workspaces/fieldFilters').fieldMemberQuery
  let scopes: typeof import('../src/lib/dataScope')
  let alpha = '', beta = '', owner = '', betaOwner = '', learner = '', other = '', third = '', suspended = '', personalUser = '', personalOther = ''
  const members: Record<string, string> = {}
  let flagBefore: { hidden: boolean; disabled: boolean } | null = null
  const fields = [
    { id: 'branch', type: 'dropdown', label: 'Branch', required: false, options: ['CSE', 'ECE', 'ME'], filterable: true },
    { id: 'skills', type: 'checkbox', label: 'Skills', required: false, options: ['a', 'b'], filterable: true },
    { id: 'note', type: 'text', label: 'Note', required: false, options: [], filterable: false },
  ]
  const scope = (workspaceId: string, actorId: string, reader?: 'manager'): DataScope => ({
    actorId, workspaceId, membershipId: members[`${workspaceId}:${actorId}`] ?? 'none', role: 'LEARNER', slug: '', timeZone: 'Asia/Kolkata',
    features: {}, reader, origin: 'request',
  })
  const asScope = <T>(s: DataScope, work: () => Promise<T>) => scopes.runWithDataScope(s, work)
  const manager = (workspaceId = alpha, actor = owner) => scope(workspaceId, actor, 'manager')
  const day = (offset: number) => new Date(Date.UTC(2099, 0, 10 + offset))
  const dueIn = (days: number) => new Date(Date.now() + days * 86_400_000)

  const goalInput = (over: Record<string, unknown> = {}) => ({ title: 'Clear speaking', focusArea: 'clarity', targetSessions: 3, minMinutes: 5,
    dueDate: dueIn(30), ...over })
  /** A learner's self goal and its assignment in one transaction (the production path). */
  const selfGoal = (workspaceId: string | null, userId: string, over: Record<string, unknown> = {}) => {
    const run = () => db.$transaction(async tx => {
      const g = await tx.goal.create({ data: { ...goalInput(over), source: 'self', ownerId: userId, audienceMode: 'self', timeZone: 'x' } as never })
      const a = await tx.goalAssignment.create({ data: { goalId: g.id, userId, via: 'self' } })
      return { goal: g, assignment: a }
    })
    return workspaceId ? asScope(scope(workspaceId, userId), run) : run()
  }
  const adminGoal = (over: Record<string, unknown> = {}, ws = alpha, actor = owner) => asScope(manager(ws, actor), () => db.goal.create({ data: {
    ...goalInput(), source: 'admin', createdById: actor, audienceMode: 'individual', timeZone: 'x', ...over } as never }))
  const assign = (goalId: string, userId: string, via = 'individual', ws = alpha) =>
    asScope(manager(ws), () => db.goalAssignment.create({ data: { goalId, userId, via } }))
  const mkSession = (userId: string, over: Record<string, unknown> = {}, workspaceId = alpha) => admin.session.create({ data: {
    userId, workspaceId, workspaceKind: workspaceId.startsWith('personal') ? 'PERSONAL' : 'ORGANIZATION', module: 'elevate', purpose: 'COMMUNICATION',
    focusArea: 'clarity', startedAt: new Date(Date.now() + 1000 + Math.floor(Math.random() * 1000)), endedAt: new Date(Date.now() + 700_000), durationSec: 600,
    progressPulseStatus: 'tracked', ...over } as never })
  const credit = (ws: string, userId: string, a: { id: string; goalId: string }, sessionId: string, version = 1, started = new Date(Date.now() + 2000)) =>
    asScope(scope(ws, userId), () => db.goalSessionCredit.create({ data: { assignmentId: a.id, goalId: a.goalId, userId, sessionId,
      sessionStartedAt: started, minutes: 10, goalVersion: version } }))
  const goalRow = (id: string) => admin.goal.findUniqueOrThrow({ where: { id } })
  const assignmentRow = (id: string) => admin.goalAssignment.findUniqueOrThrow({ where: { id } })
  /** Fixture writes to manager-only columns need the manager reader, exactly like production admin requests. */
  const asManagerAdmin = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => admin.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'manager', true)`
    return work(tx)
  })
  async function openFlag(open: boolean) {
    await admin.platformFeatureFlag.update({ where: { feature: 'goals' }, data: { hidden: !open, disabled: !open } })
  }

  let releaseLock: () => Promise<void> = async () => undefined
  beforeAll(async () => {
    releaseLock = await holdGoalsTestLock(admin)
    await prepareWorkspaceTestRole(admin)
    process.env.DATABASE_URL = 'postgresql://tenancy_test_app@127.0.0.1:55443/postgres'
    process.env.WORKSPACES_ENABLED = 'true'
    db = (await import('../src/lib/prisma')).prisma
    scopes = await import('../src/lib/dataScope')
    // Imported only now: the module loads the Prisma client, which must see the restricted role URL.
    fieldMemberQuery = (await import('../src/workspaces/fieldFilters')).fieldMemberQuery
    flagBefore = await admin.platformFeatureFlag.findUnique({ where: { feature: 'goals' }, select: { hidden: true, disabled: true } })
    await openFlag(true)
    const user = async (suffix: string) => (await admin.user.create({ data: { email: `${tag}-${suffix}@example.invalid`, emailVerified: true } })).id
    owner = await user('owner'); betaOwner = await user('betaowner'); learner = await user('learner'); other = await user('other')
    third = await user('third'); suspended = await user('suspended'); personalUser = await user('personal'); personalOther = await user('personal2')
    for (const name of ['alpha', 'beta']) {
      const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name, slug: `${tag}-${name}`, isolationStage: 'FOUNDATION_ONLY',
        enrollmentSettings: { fields, email: {} } } })
      if (name === 'alpha') alpha = ws.id; else beta = ws.id
      await admin.workspaceFeature.createMany({ data: ['elevate', 'goals', 'progress_pulse'].map(feature => ({ workspaceId: ws.id, feature, entitled: true, enabled: true })) })
    }
    const join = async (workspaceId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'LEARNER', state: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE', responses: object = {}) => {
      members[`${workspaceId}:${userId}`] = (await admin.workspaceMember.create({ data: { workspaceId, userId, role, state, acceptedAt: new Date(), enrollmentResponses: responses } })).id
    }
    await join(alpha, owner, 'OWNER'); await join(alpha, learner, 'LEARNER', 'ACTIVE', { branch: 'CSE' })
    await join(alpha, other, 'LEARNER', 'ACTIVE', { branch: 'ECE', skills: ['a', 'b'] }); await join(alpha, third, 'LEARNER')
    await join(alpha, suspended, 'LEARNER', 'SUSPENDED')
    await join(beta, betaOwner, 'OWNER'); await join(beta, learner, 'LEARNER')
  }, 30000)

  afterAll(async () => {
    const ids = [owner, betaOwner, learner, other, third, suspended, personalUser, personalOther].filter(Boolean)
    await admin.$executeRawUnsafe('DROP TRIGGER IF EXISTS goal_test_fail ON "GoalAssignment"').catch(() => undefined)
    await admin.$executeRawUnsafe('DROP TRIGGER IF EXISTS goalcredit_m_pause ON "GoalSessionCredit"').catch(() => undefined)
    await admin.workspace.deleteMany({ where: { OR: [{ id: { in: [alpha, beta].filter(Boolean) } }, { personalOwnerId: { in: ids } }] } })
    await admin.user.deleteMany({ where: { id: { in: ids } } })
    if (flagBefore) await admin.platformFeatureFlag.update({ where: { feature: 'goals' }, data: flagBefore })
    await db?.$disconnect(); await releaseLock(); await admin.$disconnect()
    for (const [key, value] of Object.entries({ DATABASE_URL: env.database, WORKSPACES_ENABLED: env.enabled })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })

  it('seeds the platform kill switch off and hidden', async () => {
    // The live row can be toggled by a parallel suite, so assert what the migration seeds.
    const sql = (await import('node:fs')).readFileSync(new URL('../prisma/migrations/20261222090000_goals/migration.sql', import.meta.url), 'utf8')
    expect(sql).toContain("'SELECTED_USERS',true,true,false,NOW())")
  })

  it('creates a self goal and its assignment in one transaction, and rolls both back together', async () => {
    const { goal, assignment } = await selfGoal(alpha, learner)
    expect([goal.workspaceId, goal.source, goal.timeZone, goal.criteriaVersion, goal.firstCreditAt]).toEqual([alpha, 'self', 'Asia/Kolkata', 1, null])
    expect([assignment.workspaceId, assignment.via, assignment.reconcileGen]).toEqual([alpha, 'self', 0])
    const before = await admin.goal.count({ where: { ownerId: learner } })
    await expect(asScope(scope(alpha, learner), () => db.$transaction(async tx => {
      await tx.goal.create({ data: { ...goalInput(), source: 'self', ownerId: learner, audienceMode: 'self', timeZone: 'x' } as never })
      await tx.goalAssignment.create({ data: { goalId: 'no-such-goal', userId: learner, via: 'self' } })
    }))).rejects.toThrow()
    expect(await admin.goal.count({ where: { ownerId: learner } })).toBe(before)
  })

  it('keeps organizations and Personal isolated, and hides self goals from managers and other learners', async () => {
    const mine = await selfGoal(alpha, learner)
    const theirs = await selfGoal(alpha, other)
    const personal = await selfGoal(null, personalUser)
    expect(personal.goal.workspaceKind).toBe('PERSONAL')
    const ids = async (s: DataScope) => (await asScope(s, () => db.goal.findMany())).map(g => g.id)
    expect(await ids(scope(alpha, learner))).toContain(mine.goal.id)
    expect(await ids(scope(alpha, learner))).not.toContain(theirs.goal.id)
    expect(await ids(scope(beta, learner))).not.toContain(mine.goal.id)      // same user, other workspace
    expect(await ids(manager())).not.toContain(mine.goal.id)               // managers never see self goals
    expect((await asScope(manager(), () => db.goalAssignment.findMany())).map(a => a.id)).not.toContain(mine.assignment.id)
    expect(await ids(manager(beta, betaOwner))).toEqual([])
    expect(await ids(scope(alpha, learner))).not.toContain(personal.goal.id)  // organization scope never reaches Personal
    // Writes by others change nothing.
    expect((await asScope(scope(alpha, other), () => db.goal.updateMany({ where: { id: mine.goal.id }, data: { title: 'hijack' } }))).count).toBe(0)
    expect((await asScope(manager(), () => db.goal.updateMany({ where: { id: mine.goal.id }, data: { title: 'hijack' } }))).count).toBe(0)
    expect((await asScope(manager(), () => db.goal.deleteMany({ where: { id: mine.goal.id } }))).count).toBe(0)
    expect((await goalRow(mine.goal.id)).title).toBe('Clear speaking')
    // Forged creation: someone else's self goal, another workspace, an assignment for another learner.
    await expect(asScope(scope(alpha, learner), () => db.goal.create({ data: { ...goalInput(), source: 'self', ownerId: other, audienceMode: 'self', timeZone: 'x' } as never }))).rejects.toThrow()
    await expect(asScope(scope(alpha, learner), () => db.goal.create({ data: { ...goalInput(), workspaceId: beta, source: 'self', ownerId: learner, audienceMode: 'self', timeZone: 'x' } as never }))).rejects.toThrow()
    await expect(asScope(scope(alpha, learner), () => db.goalAssignment.create({ data: { goalId: mine.goal.id, userId: other, via: 'self' } }))).rejects.toThrow()
    await expect(asScope(scope(alpha, other), () => db.goalAssignment.create({ data: { goalId: mine.goal.id, userId: other, via: 'self' } }))).rejects.toThrow()
    // A learner cannot create admin goals; an erased-but-listed suspended member cannot create anything.
    await expect(asScope(scope(alpha, learner), () => db.goal.create({ data: { ...goalInput(), source: 'admin', createdById: learner, audienceMode: 'individual', timeZone: 'x' } as never }))).rejects.toThrow()
    await expect(selfGoal(alpha, suspended)).rejects.toThrow()
    // Personal workspaces hold self goals only and never an admin goal.
    await expect(admin.goal.create({ data: { ...goalInput(), workspaceId: `personal_${personalUser}`, source: 'admin', createdById: personalUser, audienceMode: 'individual', timeZone: 'x' } as never })).rejects.toThrow()
  })

  it('lets a manager create admin goals but the timezone is copied and immutable, and the version/markers are system-owned', async () => {
    await admin.workspace.update({ where: { id: alpha }, data: { timeZone: 'America/New_York' } })
    const g = await adminGoal()
    expect(g.timeZone).toBe('America/New_York')
    await admin.workspace.update({ where: { id: alpha }, data: { timeZone: 'Asia/Kolkata' } })
    expect((await goalRow(g.id)).timeZone).toBe('America/New_York')
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { timeZone: 'UTC' } }))).rejects.toThrow()
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { criteriaVersion: 9 } }))).rejects.toThrow()
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { firstCreditAt: new Date() } }))).rejects.toThrow()
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { source: 'self', ownerId: owner, audienceMode: 'self', createdById: null } as never }))).rejects.toThrow()
    // A forged admin creator or a learner-forged marker at creation is normalised or refused.
    await expect(asScope(manager(), () => db.goal.create({ data: { ...goalInput(), source: 'admin', createdById: learner, audienceMode: 'individual', timeZone: 'x' } as never }))).rejects.toThrow()
    const forged = await adminGoal({ firstCreditAt: new Date(), criteriaVersion: 7, status: 'archived' })
    expect([forged.firstCreditAt, forged.criteriaVersion, forged.status]).toEqual([null, 1, 'active'])
    // Criteria edits bump the version before the first credit; title edits do not.
    const edited = await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { targetSessions: 4 } }))
    expect(edited.criteriaVersion).toBe(2)
    expect((await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { title: 'Renamed' } }))).criteriaVersion).toBe(2)
    // Thresholds are disabled for filler words and action items.
    await expect(adminGoal({ focusArea: 'filler_words', thresholdScore: 7 })).rejects.toThrow()
    await expect(adminGoal({ focusArea: 'action_items', thresholdScore: 7 })).rejects.toThrow()
    expect((await adminGoal({ focusArea: null, thresholdScore: 7 })).thresholdScore?.toString()).toBe('7')
    await expect(adminGoal({ thresholdScore: 10.5 })).rejects.toThrow()
  })

  it('writes a credit only for the learner\'s own tracked session and assignment, and managers cannot write credits', async () => {
    const g = await adminGoal(); const a = await assign(g.id, learner)
    const good = await mkSession(learner)
    const created = await credit(alpha, learner, a, good.id)
    expect([created.workspaceId, created.goalVersion]).toEqual([alpha, 1])
    // Not tracked, not ended, discarded, wrong focus, another learner's session, a session started before assignment.
    for (const over of [{ progressPulseStatus: 'skipped' }, { progressPulseStatus: null }, { endedAt: null }, { discardedAt: new Date() },
      { focusArea: 'pacing' }, { module: 'interview' }, { purpose: 'INTERVIEW' }, { startedAt: new Date(Date.now() - 86_400_000) }]) {
      const bad = await mkSession(learner, over)
      await expect(credit(alpha, learner, a, bad.id)).rejects.toThrow()
    }
    // Quick-try snapshots never feed Pulse, so never a goal (even an Any goal).
    const anyGoal = await adminGoal({ focusArea: null }); const anyAssignment = await assign(anyGoal.id, learner)
    await expect(credit(alpha, learner, anyAssignment, (await mkSession(learner, { focusArea: 'snapshot' })).id)).rejects.toThrow()
    await expect(credit(alpha, learner, anyAssignment, (await mkSession(learner, { focusArea: 'structure' })).id)).resolves.toBeTruthy()
    const foreign = await mkSession(other)
    await expect(credit(alpha, learner, a, foreign.id)).rejects.toThrow()
    const g2 = await adminGoal(); const a2 = await assign(g2.id, other)
    await expect(credit(alpha, learner, a2, (await mkSession(learner)).id)).rejects.toThrow()   // someone else's assignment
    // A Personal session cannot be credited to an organization goal.
    const personalSession = await mkSession(learner, {}, `personal_${learner}`).catch(() => null)
    if (personalSession) await expect(credit(alpha, learner, a, personalSession.id)).rejects.toThrow()
    // Managers never write learner credits or learner progress markers.
    const s2 = await mkSession(learner)
    await expect(asScope(manager(), () => db.goalSessionCredit.create({ data: { assignmentId: a.id, goalId: g.id, userId: learner, sessionId: s2.id,
      sessionStartedAt: new Date(), minutes: 5, goalVersion: 1 } }))).rejects.toThrow()
    expect((await asScope(manager(), () => db.goalSessionCredit.findMany({ where: { goalId: g.id } }))).length).toBe(1)   // may read counts
    expect((await asScope(manager(), () => db.goalSessionCredit.deleteMany({ where: { goalId: g.id } }))).count).toBe(0)
    for (const data of [{ reconciledGen: 1 }, { verifiedAt: new Date() }, { seenCreditCount: 3 }, { verifyCursor: 'x' }]) {
      await expect(asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data }))).rejects.toThrow()
    }
    // Credits are immutable.
    await expect(asScope(scope(alpha, learner), () => db.goalSessionCredit.update({ where: { id: created.id }, data: { minutes: 99 } }))).rejects.toThrow()
  })

  it('locks criteria permanently from the first credit: Skip, discard and removal of the last credit do not reopen it', async () => {
    const g = await adminGoal(); const a = await assign(g.id, learner)
    expect((await goalRow(g.id)).firstCreditAt).toBeNull()
    const s = await mkSession(learner)
    const c = await credit(alpha, learner, a, s.id)
    const marked = await goalRow(g.id)
    expect(marked.firstCreditAt).not.toBeNull()
    expect((await assignmentRow(a.id)).firstCreditAt).not.toBeNull()
    // Skip: the credit is deleted, the session is skipped, then discarded.
    await asScope(scope(alpha, learner), () => db.goalSessionCredit.delete({ where: { id: c.id } }))
    await admin.session.update({ where: { id: s.id }, data: { progressPulseStatus: 'skipped' } })
    await admin.session.update({ where: { id: s.id }, data: { discardedAt: new Date() } })
    expect(await admin.goalSessionCredit.count({ where: { goalId: g.id } })).toBe(0)
    expect((await goalRow(g.id)).firstCreditAt?.getTime()).toBe(marked.firstCreditAt!.getTime())
    for (const data of [{ focusArea: 'pacing' }, { targetSessions: 2 }, { minMinutes: 1 }, { thresholdScore: 5 }, { focusArea: null }]) {
      await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data }))).rejects.toThrow(/locked/)
    }
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { dueDate: dueIn(1) } }))).rejects.toThrow(/shortened/)
    const extended = await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { dueDate: dueIn(60), title: 'Still editable' } }))
    expect(extended.criteriaVersion).toBe(2)
    // The marker can never be cleared, even by the owner role.
    await expect(admin.goal.update({ where: { id: g.id }, data: { firstCreditAt: null } })).rejects.toThrow()
    await expect(admin.goalAssignment.update({ where: { id: a.id }, data: { firstCreditAt: null } })).rejects.toThrow()
    // Admin delete is refused after the first credit (no policy row matches), archive still works; self goals can be deleted by the learner.
    expect((await asScope(manager(), () => db.goal.deleteMany({ where: { id: g.id } }))).count).toBe(0)
    expect((await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { status: 'archived' } }))).archivedAt).not.toBeNull()
    expect((await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { status: 'active' } }))).archivedAt).toBeNull()
    const fresh = await adminGoal()
    expect((await asScope(manager(), () => db.goal.deleteMany({ where: { id: fresh.id } }))).count).toBe(1)
    // Hard delete of the source session cascades its credit; markers survive.
    const g3 = await adminGoal(); const a3 = await assign(g3.id, learner)
    const s3 = await mkSession(learner); await credit(alpha, learner, a3, s3.id)
    await admin.session.delete({ where: { id: s3.id } })
    expect(await admin.goalSessionCredit.count({ where: { goalId: g3.id } })).toBe(0)
    expect((await goalRow(g3.id)).firstCreditAt).not.toBeNull()
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g3.id }, data: { targetSessions: 9 } }))).rejects.toThrow(/locked/)
  })

  it('keeps the first-credit lock for self goals and lets the learner delete a self goal', async () => {
    const { goal, assignment } = await selfGoal(alpha, learner)
    await credit(alpha, learner, assignment, (await mkSession(learner)).id)
    await expect(asScope(scope(alpha, learner), () => db.goal.update({ where: { id: goal.id }, data: { targetSessions: 1 } }))).rejects.toThrow(/locked/)
    expect((await asScope(scope(alpha, learner), () => db.goal.update({ where: { id: goal.id }, data: { title: 'Renamed' } }))).title).toBe('Renamed')
    expect((await asScope(scope(alpha, learner), () => db.goal.deleteMany({ where: { id: goal.id } }))).count).toBe(1)
    expect(await admin.goalAssignment.count({ where: { goalId: goal.id } })).toBe(0)
  })

  it('removes a learner by tombstone only before a counted session, and an explicit re-add clears it', async () => {
    const g = await adminGoal({ audienceMode: 'everyone', autoAssignNew: true })
    const a = await assign(g.id, other); const b = await assign(g.id, third)
    await credit(alpha, other, a, (await mkSession(other)).id)
    const stamp = { removedAt: new Date(), removedById: owner }
    await expect(asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: stamp }))).rejects.toThrow(/counted session/)
    await asScope(manager(), () => db.goalAssignment.update({ where: { id: b.id }, data: stamp }))
    // Hidden from the learner, still visible to the manager, and no DELETE path exists for either.
    expect((await asScope(scope(alpha, third), () => db.goalAssignment.findMany({ where: { goalId: g.id } }))).length).toBe(0)
    expect((await asScope(scope(alpha, third), () => db.goal.findMany({ where: { id: g.id } }))).length).toBe(0)
    expect((await asScope(manager(), () => db.goalAssignment.findMany({ where: { goalId: g.id } }))).length).toBe(2)
    expect((await asScope(manager(), () => db.goalAssignment.deleteMany({ where: { id: b.id } }))).count).toBe(0)
    await expect(asScope(scope(alpha, third), () => db.goalAssignment.updateMany({ where: { id: b.id }, data: { removedAt: null, removedById: null } }))).resolves.toMatchObject({ count: 0 })
    // The hook and the sync job never re-add a removed learner.
    expect(await asScope(scope(alpha, third), () => db.$queryRaw<Array<{ n: number }>>`SELECT public.goal_apply_membership(${alpha}, ${third}, 'late_join') AS n`)).toEqual([{ n: 0 }])
    expect((await assignmentRow(b.id)).removedAt).not.toBeNull()
    const due = await admin.$queryRaw<Array<{ userId: string }>>`SELECT "userId" FROM public.workspace_job_scopes('goal_membership_sync', ${alpha}, NULL, 100) WHERE "workspaceId"=${alpha}`
    expect(due.map(row => row.userId)).not.toContain(third)
    // Explicit admin re-add: clears the tombstone and restarts the counting window.
    const readded = await asScope(manager(), () => db.goalAssignment.update({ where: { id: b.id }, data: { removedAt: null, removedById: null } }))
    expect([readded.removedAt, readded.removedById, readded.via]).toEqual([null, null, 'individual'])
    expect(readded.assignedAt.getTime()).toBeGreaterThan(b.assignedAt.getTime() - 1)
    expect((await asScope(scope(alpha, third), () => db.goalAssignment.findMany({ where: { goalId: g.id } }))).length).toBe(1)
  })

  it('limits who may write each assignment column, and extensions only extend', async () => {
    const g = await adminGoal(); const a = await assign(g.id, learner)
    // Learner: acknowledgement, recovery markers; never terms.
    const ok = await asScope(scope(alpha, learner), () => db.goalAssignment.update({ where: { id: a.id }, data: { seenCreditCount: 2, reconcileGen: 1, reconciledGen: 1, verifiedAt: new Date(), verifyCursor: 'c', verifyGen: 1 } }))
    expect([ok.seenCreditCount, ok.reconciledGen]).toEqual([2, 1])
    for (const data of [{ dueDateOverride: dueIn(90) }, { removedAt: new Date(), removedById: learner }, { assignedAt: new Date(0) }, { via: 'rule' }, { extendedById: learner }]) {
      await expect(asScope(scope(alpha, learner), () => db.goalAssignment.update({ where: { id: a.id }, data }))).rejects.toThrow()
    }
    await expect(asScope(scope(alpha, learner), () => db.goalAssignment.update({ where: { id: a.id }, data: { reconcileGen: 0 } }))).rejects.toThrow()
    await expect(asScope(scope(alpha, learner), () => db.goalAssignment.update({ where: { id: a.id }, data: { reconciledGen: 2 } }))).rejects.toThrow()   // above reconcileGen
    await expect(asScope(scope(alpha, learner), () => db.goalAssignment.update({ where: { id: a.id }, data: { reconciledGen: 0 } }))).rejects.toThrow()
    // Manager: extension, bump generation; shortening and clearing are refused; extension can never undo a longer one.
    const far = dueIn(60), farther = dueIn(90)
    const ext = await asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { dueDateOverride: far, extendedById: owner, extendedAt: new Date(), reconcileGen: { increment: 1 } } }))
    expect([ext.reconcileGen, ext.extendedById]).toEqual([2, owner])
    await asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { dueDateOverride: farther } }))
    await expect(asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { dueDateOverride: far } }))).rejects.toThrow(/extend/)
    await expect(asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { dueDateOverride: null } }))).rejects.toThrow(/extend/)
    await expect(asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { reconcileGen: 0 } }))).rejects.toThrow()
    await expect(asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { assignedAt: new Date(0) } }))).rejects.toThrow()
    // A manager of another workspace sees nothing and changes nothing.
    expect((await asScope(manager(beta, betaOwner), () => db.goalAssignment.updateMany({ where: { id: a.id }, data: { reconcileGen: 9 } }))).count).toBe(0)
  })

  it('erases a member\'s goal data without erasing the goal\'s permanent marker', async () => {
    const g = await adminGoal(); const a = await assign(g.id, third)
    await credit(alpha, third, a, (await mkSession(third)).id)
    const mine = await selfGoal(alpha, third)
    await credit(alpha, third, mine.assignment, (await mkSession(third)).id)
    const memberId = members[`${alpha}:${third}`]
    const assignmentCount = await admin.goalAssignment.count({ where: { workspaceId: alpha, userId: third } })
    await asScope(scope(alpha, owner), () => db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'member_erasure', true), set_config('app.workspace_erasure_member', ${memberId}, true)`
      expect((await tx.goalSessionCredit.deleteMany({ where: { workspaceId: alpha, userId: third } })).count).toBe(2)
      expect((await tx.goalAssignment.deleteMany({ where: { workspaceId: alpha, userId: third } })).count).toBe(assignmentCount)
      expect((await tx.goal.deleteMany({ where: { workspaceId: alpha, ownerId: third } })).count).toBe(1)
    }))
    expect(await admin.goalAssignment.count({ where: { userId: third } })).toBe(0)
    expect(await admin.goal.count({ where: { ownerId: third } })).toBe(0)
    expect((await goalRow(g.id)).firstCreditAt).not.toBeNull()      // the admin goal stays locked
    // Erasure permission is not available to an ordinary request.
    expect(await asScope(scope(alpha, owner), () => db.$transaction(async tx => (await tx.goalAssignment.deleteMany({ where: { userId: learner } })).count))).toBe(0)
  })

  it('deleting the creating admin\'s user unlinks the admin goal instead of deleting it', async () => {
    const extra = (await admin.user.create({ data: { email: `${tag}-extra@example.invalid`, emailVerified: true } })).id
    await admin.workspaceMember.create({ data: { workspaceId: alpha, userId: extra, role: 'ADMIN', state: 'ACTIVE', acceptedAt: new Date() } })
    const g = await adminGoal({}, alpha, extra)
    await admin.user.delete({ where: { id: extra } })
    expect((await goalRow(g.id)).createdById).toBeNull()
  })

  it('discovers members with no sessions or assignments, preserves existing branches, and honours the feature gates', async () => {
    const g = await adminGoal({ audienceMode: 'rule', audience: { selections: [{ fieldId: 'branch', values: ['CSE'] }] }, autoAssignNew: true })
    const scopesFor = (job: string) => admin.$queryRaw<Array<{ workspaceId: string; userId: string }>>`SELECT * FROM public.workspace_job_scopes(${job}, NULL, NULL, 100)`
    const sync = (await scopesFor('goal_membership_sync')).filter(r => r.workspaceId === alpha).map(r => r.userId)
    expect(sync).toContain(learner)                // matches CSE, never had a session or assignment
    expect(sync).not.toContain(other)              // ECE
    expect(sync).not.toContain(suspended)          // suspended members are not synced
    expect(sync).not.toContain(owner)              // only learners
    // Healing: the hook run in the learner's own scope creates it, then the learner leaves the due set.
    await asScope(scope(alpha, learner), () => db.$queryRaw`SELECT public.goal_apply_membership(${alpha}, ${learner}, 'late_join')`)
    expect((await admin.goalAssignment.findFirst({ where: { goalId: g.id, userId: learner } }))?.via).toBe('late_join')
    expect((await scopesFor('goal_membership_sync')).filter(r => r.workspaceId === alpha).map(r => r.userId)).not.toContain(learner)
    // Reconciliation arm: never verified -> due; verified and current -> not due; newer request -> due again; stale watermark -> due.
    const rec = async () => (await scopesFor('goal_reconciliation')).filter(r => r.workspaceId === alpha && r.userId === learner).length
    expect(await rec()).toBe(1)
    const mine = (await admin.goalAssignment.findFirst({ where: { goalId: g.id, userId: learner } }))!
    await admin.goalAssignment.update({ where: { id: mine.id }, data: { verifiedAt: new Date() } })
    await admin.$executeRaw`UPDATE "GoalAssignment" SET "reconciledGen"="reconcileGen", "verifiedAt"=now() WHERE "userId"=${learner} AND "workspaceId"=${alpha}`
    expect(await rec()).toBe(0)
    await admin.goalAssignment.update({ where: { id: mine.id }, data: { reconcileGen: 1 } })
    expect(await rec()).toBe(1)
    // Ageing a watermark is a fixture-only rewind: triggers forbid it for every normal writer, so bypass them in this transaction.
    await admin.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica')
      await tx.$executeRaw`UPDATE "GoalAssignment" SET "reconciledGen"="reconcileGen", "verifiedAt"=now() - interval '25 hours' WHERE id=${mine.id}`
    })
    expect(await rec()).toBe(1)
    // Feature gates: the global kill switch and the workspace entitlement each switch both arms off.
    await openFlag(false)
    expect((await scopesFor('goal_reconciliation')).filter(r => r.workspaceId === alpha).length).toBe(0)
    expect((await scopesFor('goal_membership_sync')).filter(r => r.workspaceId === alpha).length).toBe(0)
    expect(await asScope(scope(alpha, other), () => db.$queryRaw<Array<{ n: number }>>`SELECT public.goal_apply_membership(${alpha}, ${other}, 'late_join') AS n`)).toEqual([{ n: 0 }])
    await openFlag(true)
    await admin.workspaceFeature.update({ where: { workspaceId_feature: { workspaceId: alpha, feature: 'goals' } }, data: { enabled: false } })
    expect((await scopesFor('goal_reconciliation')).filter(r => r.workspaceId === alpha).length).toBe(0)
    await admin.workspaceFeature.update({ where: { workspaceId_feature: { workspaceId: alpha, feature: 'goals' } }, data: { enabled: true } })
    expect(await rec()).toBe(1)
    // Existing branches are intact. Fixtures live in a rolled-back transaction so no other suite's discovery ever sees them.
    const rolledBack = Symbol('rollback')
    const seen = { deletion: false, inactivity: false }
    await admin.$transaction(async tx => {
      await tx.session.create({ data: { userId: learner, workspaceId: alpha, workspaceKind: 'ORGANIZATION', module: 'elevate', discardedAt: new Date(),
        deletionStatus: 'pending', nextDeletionAttemptAt: new Date(Date.now() - 1000) } as never })
      await tx.session.create({ data: { userId: other, workspaceId: alpha, workspaceKind: 'ORGANIZATION', module: 'elevate', endedAt: null,
        startedAt: new Date(Date.now() - 30 * 3_600_000) } as never })
      const due = (job: string) => tx.$queryRaw<Array<{ workspaceId: string; userId: string }>>`SELECT * FROM public.workspace_job_scopes(${job}, ${alpha}, NULL, 100)`
      seen.deletion = (await due('session_deletion')).some(r => r.workspaceId === alpha && r.userId === learner)
      seen.inactivity = (await due('session_inactivity')).some(r => r.workspaceId === alpha && r.userId === other)
      expect((await due('definitely_unknown')).length).toBe(0)
      throw rolledBack
    }).catch(error => { if (error !== rolledBack) throw error })
    expect(seen).toEqual({ deletion: true, inactivity: true })
    const grants = await admin.$queryRaw<Array<{ one: boolean; four: boolean }>>`SELECT
      has_function_privilege('tenancy_test_app','public.workspace_job_scopes(text)','EXECUTE') AS one,
      has_function_privilege('tenancy_test_app','public.workspace_job_scopes(text,text,text,integer)','EXECUTE') AS four`
    expect(grants[0]).toEqual({ one: true, four: true })
    // The job function refuses to run inside a workspace context (content-free discovery only).
    expect(await asScope(scope(alpha, owner), () => db.$queryRaw<unknown[]>`SELECT * FROM public.workspace_job_scopes('goal_reconciliation', NULL, NULL, 10)`)).toEqual([])
    // Paging: the cursor walks past earlier rows.
    const first = await admin.$queryRaw<Array<{ workspaceId: string; userId: string }>>`SELECT * FROM public.workspace_job_scopes('goal_reconciliation', NULL, NULL, 1)`
    if (first.length) {
      const next = await admin.$queryRaw<Array<{ workspaceId: string; userId: string }>>`SELECT * FROM public.workspace_job_scopes('goal_reconciliation', ${first[0].workspaceId}, ${first[0].userId}, 100)`
      expect(next.some(r => r.workspaceId === first[0].workspaceId && r.userId === first[0].userId)).toBe(false)
    }
  })

  it('applies the late-join hook with one rule: rejects a mismatched actor and swallows its own failures', async () => {
    const g = await adminGoal({ audienceMode: 'everyone', autoAssignNew: true })
    const run = (s: DataScope, user: string) => asScope(s, () => db.$queryRaw<Array<{ n: number }>>`SELECT public.goal_apply_membership(${alpha}, ${user}, 'late_join') AS n`)
    // A learner may apply only themselves; a manager may apply a learner.
    expect(await run(scope(alpha, learner), other)).toEqual([{ n: 0 }])
    expect(await admin.goalAssignment.count({ where: { goalId: g.id, userId: other } })).toBe(0)
    expect(await admin.workspaceAudit.count({ where: { workspaceId: alpha, action: 'goal_assignment_failed', subjectId: other } })).toBeGreaterThan(0)
    expect((await run(manager(), other))[0].n).toBe(1)
    expect((await run(manager(), other))[0].n).toBe(0)       // idempotent
    // An internal failure is swallowed in a subtransaction: the surrounding transaction survives.
    await admin.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.goal_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`)
    await admin.$executeRawUnsafe(`CREATE TRIGGER goal_test_fail BEFORE INSERT ON "GoalAssignment" FOR EACH ROW EXECUTE FUNCTION public.goal_test_fail()`)
    try {
      const survived = await asScope(scope(alpha, learner), () => db.$transaction(async tx => {
        const n = await tx.$queryRaw<Array<{ n: number }>>`SELECT public.goal_apply_membership(${alpha}, ${learner}, 'late_join') AS n`
        const later = await tx.$queryRaw<Array<{ ok: number }>>`SELECT 1 AS ok`
        return { n: n[0].n, later: later[0].ok }
      }))
      expect(survived).toEqual({ n: 0, later: 1 })
      expect(await admin.workspaceAudit.count({ where: { workspaceId: alpha, action: 'goal_assignment_failed', subjectId: learner } })).toBeGreaterThan(0)
    } finally {
      await admin.$executeRawUnsafe('DROP TRIGGER goal_test_fail ON "GoalAssignment"')
    }
    // Past-due, archived and non-auto-assign goals are never applied; rule goals use the shared matcher.
    const late = await adminGoal({ audienceMode: 'everyone', autoAssignNew: true, dueDate: new Date(Date.now() - 3 * 86_400_000) })
    const manual = await adminGoal({ audienceMode: 'everyone', autoAssignNew: false })
    await run(manager(), learner)
    expect(await admin.goalAssignment.count({ where: { goalId: { in: [late.id, manual.id] } } })).toBe(0)
  })

  it('serializes simultaneous first credits without deadlock, across sessions and learners', async () => {
    const g = await adminGoal({ targetSessions: 5 })
    const a1 = await assign(g.id, learner); const a2 = await assign(g.id, other); const a3 = await assign(g.id, third)
    const sessions = await Promise.all([mkSession(learner), mkSession(learner), mkSession(other), mkSession(third)])
    const hold = (userId: string, a: { id: string; goalId: string }, sessionId: string, ms: number) => asScope(scope(alpha, userId), () => db.$transaction(async tx => {
      await tx.goalSessionCredit.create({ data: { assignmentId: a.id, goalId: a.goalId, userId, sessionId, sessionStartedAt: new Date(Date.now() + 2000), minutes: 10, goalVersion: 1 } })
      await sleep(ms)
    }))
    // A test-only AFTER trigger pauses every credit between the policy check (which took the locks) and the marker
    // trigger (which writes). That is exactly the window where a shared-lock-then-update design deadlocks.
    await admin.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.goal_test_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.4); RETURN NULL; END $$`)
    await admin.$executeRawUnsafe(`CREATE TRIGGER goalcredit_m_pause AFTER INSERT ON "GoalSessionCredit" FOR EACH ROW EXECUTE FUNCTION public.goal_test_pause()`)
    try {
    // Three different learners, first credits, overlapping; plus the same learner's second session at the same time.
    const results = await Promise.allSettled([hold(learner, a1, sessions[0].id, 300), hold(other, a2, sessions[2].id, 300),
      hold(third, a3, sessions[3].id, 300), hold(learner, a1, sessions[1].id, 300)])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
    expect(await admin.goalSessionCredit.count({ where: { goalId: g.id } })).toBe(4)
    expect((await goalRow(g.id)).firstCreditAt).not.toBeNull()
    for (const a of [a1, a2, a3]) expect((await assignmentRow(a.id)).firstCreditAt).not.toBeNull()
    // Subsequent credits (marker set) run in parallel under shared locks.
    const more = await Promise.all([mkSession(other), mkSession(third)])
    const parallel = await Promise.allSettled([hold(other, a2, more[0].id, 300), hold(third, a3, more[1].id, 300)])
    expect(parallel.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    } finally {
      await admin.$executeRawUnsafe('DROP TRIGGER IF EXISTS goalcredit_m_pause ON "GoalSessionCredit"')
    }
  }, 30000)

  it('serializes a credit against criteria edit, archive and removal in both orders', async () => {
    // 1. Edit first (holds its lock), credit arrives: stale version is rejected, the retry with the new version succeeds.
    let g = await adminGoal(); let a = await assign(g.id, learner)
    let s = await mkSession(learner)
    const editing = asScope(manager(), () => db.$transaction(async tx => { await tx.goal.update({ where: { id: g.id }, data: { targetSessions: 4 } }); await sleep(400) }))
    await sleep(100)
    const stale = credit(alpha, learner, a, s.id, 1)
    await editing
    await expect(stale).rejects.toThrow()
    await expect(credit(alpha, learner, a, s.id, 2)).resolves.toBeTruthy()
    // 2. Credit first (first credit, holds), criteria edit arrives: it waits, then sees the marker and is refused.
    g = await adminGoal(); a = await assign(g.id, learner); s = await mkSession(learner)
    const crediting = asScope(scope(alpha, learner), () => db.$transaction(async tx => {
      await tx.goalSessionCredit.create({ data: { assignmentId: a.id, goalId: g.id, userId: learner, sessionId: s.id, sessionStartedAt: new Date(Date.now() + 2000), minutes: 10, goalVersion: 1 } })
      await sleep(400)
    }))
    await sleep(100)
    const lateEdit = asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { focusArea: 'pacing' } }))
    await crediting
    await expect(lateEdit).rejects.toThrow(/locked/)
    // 3. Archive first, credit arrives: rejected; credit first, archive then succeeds (archived goals keep their credit).
    g = await adminGoal(); a = await assign(g.id, learner); s = await mkSession(learner)
    const archiving = asScope(manager(), () => db.$transaction(async tx => { await tx.goal.update({ where: { id: g.id }, data: { status: 'archived' } }); await sleep(400) }))
    await sleep(100)
    const afterArchive = credit(alpha, learner, a, s.id, 1)
    await archiving
    await expect(afterArchive).rejects.toThrow()
    await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { status: 'active' } }))
    await credit(alpha, learner, a, s.id, 1)
    // 4. Removal first, credit arrives: rejected. Credit first, removal arrives: refused.
    g = await adminGoal(); a = await assign(g.id, learner); s = await mkSession(learner)
    const removing = asScope(manager(), () => db.$transaction(async tx => {
      await tx.goalAssignment.update({ where: { id: a.id }, data: { removedAt: new Date(), removedById: owner } }); await sleep(400) }))
    await sleep(100)
    const afterRemoval = credit(alpha, learner, a, s.id, 1)
    await removing
    await expect(afterRemoval).rejects.toThrow()
    await asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { removedAt: null, removedById: null } }))
    const s4 = await mkSession(learner)
    const crediting2 = asScope(scope(alpha, learner), () => db.$transaction(async tx => {
      await tx.goalSessionCredit.create({ data: { assignmentId: a.id, goalId: g.id, userId: learner, sessionId: s4.id, sessionStartedAt: new Date(Date.now() + 2000), minutes: 10, goalVersion: 1 } })
      await sleep(400)
    }))
    await sleep(100)
    const lateRemoval = asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { removedAt: new Date(), removedById: owner } }))
    await crediting2
    await expect(lateRemoval).rejects.toThrow(/counted session/)
    // 5. Credit first, admin delete arrives: refused (credit counted).
    g = await adminGoal(); a = await assign(g.id, learner); s = await mkSession(learner)
    const crediting3 = asScope(scope(alpha, learner), () => db.$transaction(async tx => {
      await tx.goalSessionCredit.create({ data: { assignmentId: a.id, goalId: g.id, userId: learner, sessionId: s.id, sessionStartedAt: new Date(Date.now() + 2000), minutes: 10, goalVersion: 1 } })
      await sleep(400)
    }))
    await sleep(100)
    const lateDelete = asScope(manager(), () => db.goal.deleteMany({ where: { id: g.id } }))
    await crediting3
    expect((await lateDelete).count).toBe(0)
    expect(await admin.goal.count({ where: { id: g.id } })).toBe(1)
  }, 40000)

  it('computes status with one rule: every row, the 70/50 At risk rule, time zones and same-day goals', async () => {
    type Row = [string, Parameters<typeof status>[0]]
    const status = async (o: { archived?: boolean; member?: string; target?: number; onTime?: number; total?: number; due: string; assigned: string; zone?: string; now: string }) =>
      (await admin.$queryRaw<Array<{ s: string }>>`SELECT public.goal_status(${o.archived ?? false}, ${o.member ?? 'ACTIVE'}, ${o.target ?? 5}::int, ${o.onTime ?? 0}::int, ${(o.total ?? o.onTime ?? 0)}::int,
        ${o.due}::date, ${o.assigned}::timestamptz, ${o.zone ?? 'Asia/Kolkata'}, ${o.now}::timestamptz) AS s`)[0].s
    const base = { due: '2027-01-10', assigned: '2027-01-01T00:00:00+05:30' }
    const cases: Row[] = [
      ['suspended', { ...base, member: 'SUSPENDED', now: '2027-01-05T10:00:00+05:30' }],
      ['completed', { ...base, onTime: 5, now: '2027-01-05T10:00:00+05:30' }],
      ['completed', { ...base, onTime: 5, archived: true, now: '2027-03-05T10:00:00+05:30' }],
      ['completed_late', { ...base, onTime: 2, total: 5, now: '2027-02-05T10:00:00+05:30' }],
      ['closed', { ...base, onTime: 1, archived: true, now: '2027-01-05T10:00:00+05:30' }],
      ['overdue', { ...base, onTime: 1, now: '2027-01-11T00:00:01+05:30' }],
      ['at_risk', { ...base, onTime: 1, now: '2027-01-10T23:59:00+05:30' }],            // the due day itself is not overdue, and 1 < 0.5 * 5
      ['in_progress', { ...base, onTime: 3, now: '2027-01-10T23:59:00+05:30' }],
      ['not_started', { ...base, now: '2027-01-02T10:00:00+05:30' }],
      // 10-day window: elapsed >= 0.7 first on day 8 (day index 7: 7/10).
      ['not_started', { ...base, now: '2027-01-07T10:00:00+05:30' }],
      ['at_risk', { ...base, now: '2027-01-08T10:00:00+05:30' }],
      ['in_progress', { ...base, onTime: 1, target: 2, now: '2027-01-08T10:00:00+05:30' }],  // 1 >= 0.5 * 2
      ['at_risk', { ...base, onTime: 1, target: 4, now: '2027-01-08T10:00:00+05:30' }],     // 1 < 2
      ['in_progress', { ...base, onTime: 2, target: 4, now: '2027-01-10T10:00:00+05:30' }],  // 2 >= 2
    ]
    for (const [expected, input] of cases) expect(await status(input)).toBe(expected)
    // Same-day assignment on the due date: elapsed 0 (never At risk that day), Overdue the next local day.
    const same = { due: '2027-01-10', assigned: '2027-01-10T08:00:00+05:30' }
    expect(await status({ ...same, now: '2027-01-10T23:30:00+05:30' })).toBe('not_started')
    expect(await status({ ...same, now: '2027-01-11T00:10:00+05:30' })).toBe('overdue')
    // The goal's own zone decides "today": 23:30 on the 10th in New York is still the 10th, though it is the 11th in UTC.
    expect(await status({ due: '2027-01-10', assigned: '2027-01-09T09:00:00-05:00', zone: 'America/New_York', now: '2027-01-11T04:30:00Z' })).toBe('not_started')
    expect(await status({ due: '2027-01-10', assigned: '2027-01-09T09:00:00-05:00', zone: 'America/New_York', now: '2027-01-11T05:10:00Z' })).toBe('overdue')
    // On-time cutoff: the exclusive next local midnight.
    const onTime = async (started: string, zone = 'Asia/Kolkata') => (await admin.$queryRaw<Array<{ s: boolean }>>`SELECT public.goal_credit_on_time(${started}::timestamptz, '2027-01-10'::date, ${zone}) AS s`)[0].s
    expect(await onTime('2027-01-10T23:59:59+05:30')).toBe(true)
    expect(await onTime('2027-01-11T00:00:00+05:30')).toBe(false)
    expect(await onTime('2027-01-11T04:00:00Z', 'America/New_York')).toBe(true)
  })

  it('summarises a goal set-wise: ordered credits, tie-break by session id, completion date, extensions and late credits', async () => {
    const g = await adminGoal({ targetSessions: 2, dueDate: new Date(Date.UTC(2027, 0, 10)) })
    const a = await assign(g.id, learner)
    // Credits written directly: past dates are outside the structural check, so use the owner role for fixtures.
    const when = (iso: string) => new Date(iso)
    const [s1, s2, s3] = await Promise.all([mkSession(learner), mkSession(learner), mkSession(learner)])
    const put = (sessionId: string, started: Date) => admin.goalSessionCredit.create({ data: { workspaceId: alpha, workspaceKind: 'ORGANIZATION', assignmentId: a.id, goalId: g.id, userId: learner, sessionId, sessionStartedAt: started, minutes: 10, goalVersion: 1 } })
    await put(s1.id, when('2027-01-09T10:00:00Z')); await put(s2.id, when('2027-01-12T10:00:00Z'))   // one on time, one late
    const summary = async (user?: string) => admin.$queryRaw<Array<{ onTime: number; total: number; status: string; completedAt: Date | null; effectiveDueDate: Date; extended: boolean }>>`
      SELECT "onTime","total",status,"completedAt","effectiveDueDate",extended FROM public.goal_assignment_summary(${g.id}, ${user ?? learner}, '2027-02-01T00:00:00Z'::timestamptz)`
    let row = (await summary())[0]
    expect([row.onTime, row.total, row.status]).toEqual([1, 2, 'completed_late'])
    expect(row.completedAt?.toISOString()).toBe('2027-01-12T10:00:00.000Z')
    // An extension makes the late credit on time: Completed, no recomputation.
    await asManagerAdmin(tx => tx.$executeRaw`UPDATE "GoalAssignment" SET "dueDateOverride"='2027-01-20' WHERE id=${a.id}`)
    row = (await summary())[0]
    expect([row.onTime, row.status, row.extended]).toEqual([2, 'completed', true])
    // Tie-break: identical start times order by session id; the completion date is the N-th by that order.
    const g2 = await adminGoal({ targetSessions: 2, dueDate: new Date(Date.UTC(2027, 0, 10)) })
    const a2 = await assign(g2.id, other)
    const tie = when('2027-01-05T10:00:00Z')
    const t = await Promise.all([mkSession(other), mkSession(other)])
    for (const s of t) await admin.goalSessionCredit.create({ data: { workspaceId: alpha, workspaceKind: 'ORGANIZATION', assignmentId: a2.id, goalId: g2.id, userId: other, sessionId: s.id, sessionStartedAt: tie, minutes: 5, goalVersion: 1 } })
    const r2 = (await admin.$queryRaw<Array<{ completedAt: Date; status: string }>>`SELECT "completedAt",status FROM public.goal_assignment_summary(${g2.id}, ${other}, '2027-01-06T00:00:00Z'::timestamptz)`)[0]
    expect([r2.status, r2.completedAt.toISOString()]).toEqual(['completed', tie.toISOString()])
    // Removed learners return nothing; managers read admin-goal summaries but only through their own policies.
    expect((await asScope(manager(), () => db.$queryRaw<unknown[]>`SELECT * FROM public.goal_assignment_summary(${g.id})`)).length).toBe(1)
    expect((await asScope(manager(beta, betaOwner), () => db.$queryRaw<unknown[]>`SELECT * FROM public.goal_assignment_summary(${g.id})`)).length).toBe(0)
  })

  it('matches audiences with one function: parity with the report filter, arrays, __none__, stale options and invalid rules', async () => {
    const matchesSql = async (audience: object, responses: object) => (await admin.$queryRaw<Array<{ m: boolean; v: boolean }>>`
      SELECT public.goal_audience_matches(${JSON.stringify(audience)}::jsonb, ${JSON.stringify(responses)}::jsonb, ${JSON.stringify(fields)}::jsonb) AS m,
             public.goal_audience_valid(${JSON.stringify(audience)}::jsonb, ${JSON.stringify(fields)}::jsonb) AS v`)[0]
    const fixtures: Array<{ responses: object; where: string }> = [
      { responses: { branch: 'CSE' }, where: 'plain' }, { responses: { branch: 'ECE', skills: ['a', 'b'] }, where: 'array' }, { responses: {}, where: 'unanswered' },
      { responses: { branch: '' }, where: 'blank' }, { responses: { skills: [] }, where: 'empty array' }, { responses: { branch: 'GONE' }, where: 'stale answer' },
    ]
    const audiences = [
      [{ id: 'branch', values: ['CSE', 'ECE'] }], [{ id: 'branch', values: ['__none__'] }], [{ id: 'skills', values: ['a'] }],
      [{ id: 'branch', values: ['ECE'] }, { id: 'skills', values: ['b'] }], [{ id: 'skills', values: ['__none__', 'b'] }], [{ id: 'branch', values: ['CSE'] }, { id: 'skills', values: ['a'] }],
    ]
    const parityWs = (await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'parity', slug: `${tag}-parity` } })).id
    try {
      const parityUsers: string[] = []
      for (const f of fixtures) {
        const u = (await admin.user.create({ data: { email: `${tag}-p${parityUsers.length}@example.invalid`, emailVerified: true } })).id
        parityUsers.push(u)
        await admin.workspaceMember.create({ data: { workspaceId: parityWs, userId: u, role: 'LEARNER', state: 'ACTIVE', acceptedAt: new Date(), enrollmentResponses: f.responses } })
      }
      for (const sel of audiences) {
        const filterRows = await admin.$queryRaw<Array<{ userId: string }>>(fieldMemberQuery(parityWs, sel))
        const viaFilter = new Set(filterRows.map(r => r.userId))
        for (const [i, f] of fixtures.entries()) {
          const stale = f.where === 'stale answer' && sel.some(s => s.id === 'branch')
          const result = await matchesSql({ selections: sel.map(s => ({ fieldId: s.id, values: s.values })) }, f.responses)
          expect(result.v).toBe(true)
          // Same semantics as the report filter, except that stale stored answers only match values the rule still lists.
          if (!stale || !viaFilter.has(parityUsers[i])) expect({ sel, where: f.where, m: result.m }).toEqual({ sel, where: f.where, m: viaFilter.has(parityUsers[i]) })
        }
      }
      for (const u of parityUsers) await admin.user.delete({ where: { id: u } })
    } finally {
      await admin.workspace.delete({ where: { id: parityWs } })
    }
    // Removed fields, removed options, non-filterable fields, duplicates and empty rules are invalid, and an invalid rule matches nobody.
    for (const bad of [
      [{ fieldId: 'ghost', values: ['x'] }], [{ fieldId: 'branch', values: ['REMOVED'] }], [{ fieldId: 'note', values: ['x'] }],
      [{ fieldId: 'branch', values: ['CSE'] }, { fieldId: 'branch', values: ['ECE'] }], [{ fieldId: 'branch', values: [] }], [],
      [{ fieldId: 'branch', values: ['CSE'] }, { fieldId: 'ghost', values: ['x'] }],      // one bad part must not widen the audience
    ]) {
      const r = await matchesSql({ selections: bad }, { branch: 'CSE' })
      expect(r).toEqual({ m: false, v: false })
    }
    // A stale stored answer keeps matching only values the rule still lists.
    expect((await matchesSql({ selections: [{ fieldId: 'branch', values: ['CSE'] }] }, { branch: 'GONE' })).m).toBe(false)
  })

  it('enforces row security on the three tables and rejects cross-workspace credit links', async () => {
    const rows = await admin.$queryRaw<Array<{ relname: string; rls: boolean; force: boolean }>>`SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force
      FROM pg_class WHERE relname IN ('Goal','GoalAssignment','GoalSessionCredit') AND relnamespace='public'::regnamespace`
    expect(rows.length).toBe(3)
    for (const row of rows) expect([row.rls, row.force]).toEqual([true, true])
    const g = await adminGoal(); const a = await assign(g.id, learner)
    const wrong = await mkSession(learner, {}, beta).catch(() => null)
    if (wrong) await expect(credit(alpha, learner, a, wrong.id)).rejects.toThrow()
    await expect(admin.goalAssignment.update({ where: { id: a.id }, data: { userId: other } })).rejects.toThrow()
    await expect(admin.goalAssignment.update({ where: { id: a.id }, data: { goalId: (await adminGoal()).id } })).rejects.toThrow()
  })
})
