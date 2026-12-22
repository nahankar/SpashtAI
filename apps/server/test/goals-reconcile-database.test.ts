import { prepareWorkspaceTestRole } from './workspace-test-role'
import { holdGoalsTestLock } from './goals-test-lock'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma, PrismaClient } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import type { DataScope } from '../src/lib/dataScope'

const url = process.env.WORKSPACE_TEST_DATABASE_URL
if (url && url !== 'postgresql://postgres@127.0.0.1:55443/postgres') throw new Error('Use only the isolated tenancy container')
const suite = url ? describe : describe.skip

suite('goals counting and recovery (restricted role)', () => {
  const admin = new PrismaClient({ datasourceUrl: url || 'postgresql://unused:5432/unused' })
  const env = { database: process.env.DATABASE_URL, enabled: process.env.WORKSPACES_ENABLED }
  const tag = 'gr-' + randomUUID().replaceAll('-', '').slice(0, 10)
  let db: PrismaClient
  let scopes: typeof import('../src/lib/dataScope')
  let reconcile: typeof import('../src/goals/reconcile')
  let hooks: typeof import('../src/goals/hooks')
  let job: typeof import('../src/goals/job')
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
    job = await import('../src/goals/job')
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

  it('credits a qualifying session once, idempotently, in the learner\'s own scope', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    const s = await mkSession(learner)
    expect(await reconcileAs(s.id)).toMatchObject({ added: 1, removed: 0, kept: 0, deferred: [] })
    expect(await reconcileAs(s.id)).toMatchObject({ added: 0, kept: 1 })
    const [credit] = await credits(a.id)
    expect([credit.minutes, credit.goalVersion, credit.sessionId]).toEqual([10, 1, s.id])
    expect((await admin.goal.findUniqueOrThrow({ where: { id: g.id } })).firstCreditAt).not.toBeNull()
    // Another learner's session is not credited to this learner's assignment.
    const foreign = await mkSession(other)
    expect(await reconcileAs(foreign.id, other)).toMatchObject({ added: 0 })
    expect(await credits(a.id)).toHaveLength(1)
  })

  it('follows track, skip, discard, score and focus changes, and keeps the permanent lock', async () => {
    const g = await adminGoal({ thresholdScore: 7.5 }); const a = await assign(g.id)
    const s = await mkSession(learner, {}, scores({ clarity: 7.4 }))
    await reconcileAs(s.id)
    expect(await credits(a.id)).toHaveLength(0)                                   // 7.4 < 7.5
    await admin.sessionMetrics.update({ where: { sessionId: s.id }, data: { skillScores: scores({ clarity: 7.5 }) as never } })
    await reconcileAs(s.id)
    expect(await credits(a.id)).toHaveLength(1)                                   // updated scores now qualify
    await admin.sessionMetrics.update({ where: { sessionId: s.id }, data: { skillScores: scores({ clarity: 6 }) as never } })
    expect(await reconcileAs(s.id)).toMatchObject({ removed: 1 })                 // scores later drop: the credit goes
    await admin.sessionMetrics.update({ where: { sessionId: s.id }, data: { skillScores: scores({ clarity: 9 }) as never } })
    await reconcileAs(s.id)
    await admin.session.update({ where: { id: s.id }, data: { progressPulseStatus: 'skipped' } })
    expect(await reconcileAs(s.id)).toMatchObject({ removed: 1 })                 // Skip
    await admin.session.update({ where: { id: s.id }, data: { progressPulseStatus: 'tracked' } })
    await reconcileAs(s.id)
    await admin.session.update({ where: { id: s.id }, data: { discardedAt: new Date() } })
    expect(await reconcileAs(s.id)).toMatchObject({ removed: 1 })                 // discard
    expect(await credits(a.id)).toHaveLength(0)
    // The marker survived every removal, so criteria stay locked.
    expect((await assignmentRow(a.id)).firstCreditAt).not.toBeNull()
    await expect(asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { targetSessions: 5 } }))).rejects.toThrow(/locked/)
    // A session with a different focus, a short one and an untracked one never count.
    for (const over of [{ focusArea: 'pacing' }, { durationSec: 120 }, { progressPulseStatus: null }]) {
      const bad = await mkSession(learner, over, scores({ clarity: 9 }))
      await reconcileAs(bad.id)
    }
    expect(await credits(a.id)).toHaveLength(0)
  })

  it('uses segment minutes when segments exist and replaces a credit whose minutes changed', async () => {
    const g = await adminGoal({ minMinutes: 5 }); const a = await assign(g.id)
    const s = await mkSession(learner)
    await admin.sessionSegment.create({ data: { id: `${tag}-seg-1`, sessionId: s.id, segmentIndex: 0, roomName: 'r', startedAt: s.startedAt, endedAt: s.endedAt, activeDurationSec: 200 } })
    await reconcileAs(s.id)
    expect(await credits(a.id)).toHaveLength(0)                                   // segments say 3 minutes though durationSec says 10
    await admin.sessionSegment.update({ where: { id: `${tag}-seg-1` }, data: { activeDurationSec: 420 } })
    await reconcileAs(s.id)
    expect((await credits(a.id)).map(c => c.minutes)).toEqual([7])
    await admin.sessionSegment.update({ where: { id: `${tag}-seg-1` }, data: { activeDurationSec: 540 } })
    expect(await reconcileAs(s.id)).toMatchObject({ added: 1, removed: 1 })
    expect((await credits(a.id)).map(c => c.minutes)).toEqual([9])
  })

  it('keeps archived goals\' counted sessions, adds none, and still removes a credit whose session was skipped', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    const s1 = await mkSession(learner); await reconcileAs(s1.id)
    await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { status: 'archived' } }))
    const s2 = await mkSession(learner)
    expect(await reconcileAs(s2.id)).toMatchObject({ added: 0 })
    expect((await credits(a.id)).map(c => c.sessionId)).toEqual([s1.id])
    await admin.session.update({ where: { id: s1.id }, data: { progressPulseStatus: 'skipped' } })
    expect(await reconcileAs(s1.id)).toMatchObject({ removed: 1 })
    expect(await credits(a.id)).toHaveLength(0)
  })

  it('is scoped: another workspace, a removed learner and a disabled workspace never gain credits', async () => {
    const g = await adminGoal(); const a = await assign(g.id, other)
    await asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { removedAt: new Date(), removedById: owner } }))
    const s = await mkSession(other)
    expect(await reconcileAs(s.id, other)).toMatchObject({ added: 0 })
    expect(await credits(a.id)).toHaveLength(0)
    // The same learner in a workspace without the entitlement is not touched (the hook checks the scope's features).
    const betaSession = await mkSession(betaLearner, {}, scores(), beta)
    await asScope({ ...scope(beta, betaLearner), features: { elevate: true } }, () => hooks.goalsAfterSessionChange(betaSession.id, { source: 'test' }))
    expect(await admin.goalSessionCredit.count({ where: { sessionId: betaSession.id } })).toBe(0)
  })

  it('heals old sessions changed by an unknown writer: the 24-hour verification walks every tracked session since assignment', async () => {
    const g = await adminGoal({ thresholdScore: 8 }); const a = await assign(g.id)
    const sessions = [await mkSession(learner), await mkSession(learner), await mkSession(learner)]
    for (const s of sessions) await reconcileAs(s.id)
    expect(await credits(a.id)).toHaveLength(3)
    // No hook runs for these writes (an unknown or future writer, long after any recent-session window).
    await admin.sessionMetrics.update({ where: { sessionId: sessions[0].id }, data: { skillScores: scores({ clarity: 5 }) as never } })
    await admin.session.update({ where: { id: sessions[1].id }, data: { progressPulseStatus: 'skipped' } })
    await admin.session.update({ where: { id: sessions[2].id }, data: { discardedAt: new Date() } })
    const missed = await mkSession(learner)               // eligible, never reconciled (a parallel suite's sweep may heal it first; the end state is what matters)
    const result = await asScope(learnerScope(), () => reconcile.verifyAssignment(a.id))
    expect(result).toMatchObject({ finished: true })
    expect((await credits(a.id)).map(c => c.sessionId)).toEqual([missed.id])
    const after = await assignmentRow(a.id)
    expect([after.reconciledGen, after.verifyCursor]).toEqual([after.reconcileGen, null])
    expect(after.verifiedAt).not.toBeNull()
  })

  it('acknowledges only the generation it read: a request made during the job survives, one made before is covered', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    await mkSession(learner)
    // Interleaving 1: the request arrives AFTER the job read generation G (between read and acknowledgement).
    const before = await assignmentRow(a.id)
    await asScope(learnerScope(), () => reconcile.verifyAssignment(a.id, {
      afterRead: async () => { await asScope(learnerScope(), () => reconcile.requestReconcile([a.id])) } }))
    const mid = await assignmentRow(a.id)
    expect(mid.reconcileGen).toBe(before.reconcileGen + 1)
    expect(mid.reconciledGen).toBe(before.reconcileGen)                           // acknowledged the old generation only
    expect(mid.reconcileGen).toBeGreaterThan(mid.reconciledGen)                   // so it is still due
    const due = async () => (await admin.$queryRaw<Array<{ userId: string }>>`SELECT "userId" FROM public.workspace_job_scopes('goal_reconciliation', ${alpha}, NULL, 100)`)
      .some(row => row.userId === learner)
    expect(await due()).toBe(true)
    // Interleaving 2: the request arrives BEFORE the job reads: the job reads the newer generation and clears it.
    await asScope(learnerScope(), () => reconcile.requestReconcile([a.id]))
    await asScope(learnerScope(), () => reconcile.verifyAssignment(a.id))
    const done = await assignmentRow(a.id)
    expect(done.reconciledGen).toBe(done.reconcileGen)
    // Two overlapping jobs for one assignment never move the acknowledgement backwards.
    await asScope(learnerScope(), () => reconcile.requestReconcile([a.id]))
    const [first, second] = await Promise.all([asScope(learnerScope(), () => reconcile.verifyAssignment(a.id)), asScope(learnerScope(), () => reconcile.verifyAssignment(a.id))])
    expect([first.finished, second.finished]).toEqual([true, true])
    const final = await assignmentRow(a.id)
    expect(final.reconciledGen).toBe(final.reconcileGen)
  })

  it('pages full verification with progress across cycles and restarts when a new request arrives mid-pass', async () => {
    const g = await adminGoal({ targetSessions: 20 }); const a = await assign(g.id)
    const made = []
    for (let i = 0; i < 7; i += 1) made.push(await mkSession(learner))
    const limits = { pageSize: 2, budget: 3 }
    const run = () => asScope(learnerScope(), () => reconcile.verifyAssignment(a.id, limits))
    const first = await run()
    expect([first.finished, first.processed]).toEqual([false, 4])                  // two pages of two (budget reached after the second)
    const mid = await assignmentRow(a.id)
    expect(mid.verifyCursor).not.toBeNull()
    expect(mid.reconciledGen).toBeLessThan(mid.reconcileGen + 1)
    expect(mid.verifiedAt).toBeNull()                                              // not acknowledged: still due next cycle
    expect((await credits(a.id)).length).toBe(4)
    const second = await run()
    expect([second.finished, second.processed]).toEqual([true, 3])                 // resumed from the cursor, finished
    expect((await credits(a.id)).map(c => c.sessionId)).toEqual(made.map(s => s.id))
    const done = await assignmentRow(a.id)
    expect([done.verifyCursor, done.reconciledGen, done.verifiedAt === null]).toEqual([null, done.reconcileGen, false])
    // A new generation arrives mid-pass: the next run restarts from the beginning.
    await admin.sessionMetrics.update({ where: { sessionId: made[0].id }, data: { skillScores: null as never } }).catch(() => undefined)
    await asScope(learnerScope(), () => reconcile.requestReconcile([a.id]))
    const restart = await asScope(learnerScope(), () => reconcile.verifyAssignment(a.id, { pageSize: 2, budget: 2 }))
    expect(restart.finished).toBe(false)
    await asScope(learnerScope(), () => reconcile.requestReconcile([a.id]))
    const afterBump = await assignmentRow(a.id)
    expect(afterBump.verifyGen).toBeLessThan(afterBump.reconcileGen)               // cursor belongs to an older generation
    const restarted = await asScope(learnerScope(), () => reconcile.verifyAssignment(a.id, { pageSize: 50, budget: 50 }))
    expect(restarted.finished).toBe(true)
    expect(restarted.processed).toBe(7)                                            // walked all seven again, not just the tail
  }, 30000)

  it('isolates a partial failure: the other goal still counts, the failed one is flagged and healed on retry', async () => {
    const good = await adminGoal({ title: 'Good' }); const bad = await adminGoal({ title: 'Bad' })
    const goodAssignment = await assign(good.id); const badAssignment = await assign(bad.id)
    await admin.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.goal_test_credit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."goalId" = '${bad.id}' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$`)
    await admin.$executeRawUnsafe(`CREATE TRIGGER goalcredit_m_fail BEFORE INSERT ON "GoalSessionCredit" FOR EACH ROW EXECUTE FUNCTION public.goal_test_credit_fail()`)
    const s = await mkSession(learner)
    try {
      const result = await reconcileAs(s.id)
      expect(result.added).toBe(1)
      expect(result.deferred).toEqual([badAssignment.id])
      expect(await credits(goodAssignment.id)).toHaveLength(1)
      expect(await credits(badAssignment.id)).toHaveLength(0)
      const flagged = await assignmentRow(badAssignment.id)
      expect(flagged.reconcileGen).toBeGreaterThan(flagged.reconciledGen)         // flagged for the job, not swallowed silently
    } finally {
      await admin.$executeRawUnsafe('DROP TRIGGER IF EXISTS goalcredit_m_fail ON "GoalSessionCredit"')
    }
    // Retry: the job heals it and clears the flag.
    expect((await asScope(learnerScope(), () => reconcile.verifyAssignment(badAssignment.id))).finished).toBe(true)
    expect(await credits(badAssignment.id)).toHaveLength(1)
    const healed = await assignmentRow(badAssignment.id)
    expect(healed.reconciledGen).toBe(healed.reconcileGen)
  })

  it('retries with the new criteria version when an admin edit lands between evaluation and insert (controlled interleaving)', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    const s = await mkSession(learner)
    // A BEFORE INSERT trigger fires before the row policy's version check. It waits on an advisory lock the test holds,
    // so the reconcile has already evaluated (version 1) and is parked at the insert while the edit commits.
    await admin.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.goal_test_insert_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      PERFORM pg_advisory_lock(7270032); PERFORM pg_advisory_unlock(7270032); RETURN NEW; END $$`)
    await admin.$executeRawUnsafe(`CREATE TRIGGER goalcredit_m_pause_before BEFORE INSERT ON "GoalSessionCredit" FOR EACH ROW EXECUTE FUNCTION public.goal_test_insert_pause()`)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let held!: () => void
    const holding = new Promise<void>(resolve => { held = resolve })
    const holder = admin.$transaction(async tx => { await tx.$executeRaw`SELECT pg_advisory_xact_lock(7270032)`; held(); await gate }, { timeout: 60_000, maxWait: 60_000 })
    await holding
    try {
      const reconciling = reconcileAs(s.id)
      await new Promise(resolve => setTimeout(resolve, 400))                                   // it is now parked at the insert
      await asScope(manager(), () => db.goal.update({ where: { id: g.id }, data: { dueDate: dueIn(40) } }))   // commits version 2
      release(); await holder
      const result = await reconciling
      expect(result).toMatchObject({ added: 1, deferred: [] })
      const [credit] = await credits(a.id)
      expect(credit.goalVersion).toBe(2)                                                       // the stale version-1 insert was refused and retried
      expect((await admin.goal.findUniqueOrThrow({ where: { id: g.id } })).criteriaVersion).toBe(2)
    } finally {
      release(); await holder.catch(() => undefined)
      await admin.$executeRawUnsafe('DROP TRIGGER IF EXISTS goalcredit_m_pause_before ON "GoalSessionCredit"')
    }
  })

  it('full verification removes a credit whose session focus no longer matches the goal', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    const s = await mkSession(learner)
    await reconcileAs(s.id)
    expect(await credits(a.id)).toHaveLength(1)
    await admin.session.update({ where: { id: s.id }, data: { focusArea: 'confidence' } })
    await asScope(learnerScope(), () => reconcile.verifyAssignment(a.id))
    expect(await credits(a.id)).toHaveLength(0)
  })

  it('sweeps fairly: persistent failures and denials do not starve other assignments under the per-run cap', async () => {
    const goalsMade = await Promise.all([1, 2, 3].map(n => adminGoal({ title: `Fair ${n}` })))
    const assigned = [] as Array<{ id: string }>
    for (const g of goalsMade) assigned.push(await assign(g.id))
    const failing = assigned.map(a => a.id).sort()[0]                                         // the one the old id-ordered queue would always pick first
    const real = reconcile.verifyAssignment
    const spy = vi.spyOn(reconcile, 'verifyAssignment').mockImplementation(async (id, options) => {
      if (id === failing) throw new Error('persistent failure')
      return real(id, options)
    })
    try {
      for (let cycle = 0; cycle < 3; cycle += 1) await job.runGoalReconciliationSweep({ limit: 1 })
    } finally { spy.mockRestore() }
    const rows = await admin.goalAssignment.findMany({ where: { id: { in: assigned.map(a => a.id) } } })
    const verified = rows.filter(r => r.verifiedAt !== null).map(r => r.id).sort()
    expect(verified).toEqual(assigned.map(a => a.id).filter(id => id !== failing).sort())                         // both healthy ones were reached despite cap 1 and a failing first row
  })

  it('assigns learners who match an open goal but have no assignment, sessions or history (membership sync)', async () => {
    const g = await adminGoal({ audienceMode: 'rule', audience: { selections: [{ fieldId: 'branch', values: ['CSE'] }] }, autoAssignNew: true, targetSessions: 2 })
    expect(await admin.goalAssignment.count({ where: { goalId: g.id } })).toBe(0)
    await job.runGoalMembershipSync()                                              // (a parallel suite's sweep may have done it first)
    const rows = await admin.goalAssignment.findMany({ where: { goalId: g.id } })
    expect(rows.map(r => [r.userId, r.via])).toEqual([[learner, 'late_join']])      // CSE only: not the ECE learner, not the owner, not beta
    await job.runGoalMembershipSync()                                                // idempotent
    expect(await admin.goalAssignment.count({ where: { goalId: g.id } })).toBe(1)
  })

  it('runs the recovery sweep for due assignments through job scopes, and does nothing when Goals is off', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    const s = await mkSession(learner)
    await setFlag(false)
    const off = await job.runGoalReconciliationSweep()
    expect(off.assignments).toBe(0)
    await hooks.goalsAfterSessionChange(s.id, { source: 'test', userId: learner })
    await asScope(learnerScope(), () => hooks.goalsAfterSessionChange(s.id, { source: 'test' }))
    expect(await credits(a.id)).toHaveLength(0)                                       // the kill switch stops every write
    await setFlag(true)
    const on = await job.runGoalReconciliationSweep()
    expect(on.assignments).toBeGreaterThanOrEqual(1)
    expect(on.failures).toBe(0)
    expect((await credits(a.id)).map(c => c.sessionId)).toEqual([s.id])
    const swept = await assignmentRow(a.id)
    expect([swept.reconciledGen, swept.verifiedAt === null]).toEqual([swept.reconcileGen, false])
    await job.runGoalReconciliationSweep()                                            // nothing of ours is due any more: untouched
    expect((await assignmentRow(a.id)).verifiedAt).toEqual(swept.verifiedAt)
    // Member-level override: a learner denied Goals in their own scope is skipped even when the workspace is entitled.
    await admin.workspaceMemberFeature.create({ data: { workspaceId: alpha, memberId: members[`${alpha}:${learner}`], feature: 'goals', allowed: false } })
    await asScope(manager(), () => db.goalAssignment.update({ where: { id: a.id }, data: { reconcileGen: { increment: 1 } } }))
    await job.runGoalReconciliationSweep()
    const skipped = await assignmentRow(a.id)
    expect(skipped.reconcileGen).toBeGreaterThan(skipped.reconciledGen)               // still due: the denied member was not processed
    await admin.workspaceMemberFeature.deleteMany({ where: { workspaceId: alpha, memberId: members[`${alpha}:${learner}`] } })
  })

  it('never lets a Goals failure fail the writer: hooks swallow, log, and flag for recovery', async () => {
    const g = await adminGoal(); const a = await assign(g.id)
    const s = await mkSession(learner)
    const genBefore = (await assignmentRow(a.id)).reconcileGen
    const spy = vi.spyOn(reconcile, 'reconcileSessionCredits').mockRejectedValue(new Error('database unavailable'))
    try {
      await expect(asScope(learnerScope(), () => hooks.goalsAfterSessionChange(s.id, { source: 'test' }))).resolves.toBeUndefined()
    } finally { spy.mockRestore() }
    // Flagged for the job (a parallel suite's sweep may already have healed it, so compare with the generation before).
    expect((await assignmentRow(a.id)).reconcileGen).toBeGreaterThan(genBefore)
    // The late-join wrapper survives a failing statement and leaves the caller's transaction usable.
    const outcome = await asScope(learnerScope(), () => db.$transaction(async tx => {
      const real = tx.$queryRaw.bind(tx)
      const broken = vi.spyOn(tx, '$queryRaw').mockImplementation(((...args: unknown[]) => {
        const text = String((args[0] as TemplateStringsArray)?.[0] ?? '')
        if (text.includes('goal_apply_membership')) throw new Error('function missing')
        return (real as (...a: unknown[]) => unknown)(...args)
      }) as never)
      const n = await hooks.goalsApplyMembership(tx, alpha, learner, 'late_join')
      broken.mockRestore()
      const alive = await tx.$queryRaw<Array<{ ok: number }>>(Prisma.sql`SELECT 1 AS ok`)
      return { n, alive: alive[0].ok }
    }))
    expect(outcome).toEqual({ n: 0, alive: 1 })
  })

  it('verifies scope before job work: a learner scope cannot reconcile another learner\'s session', async () => {
    const g = await adminGoal(); const a = await assign(g.id, other)
    const theirs = await mkSession(other)
    expect(await reconcileAs(theirs.id, learner)).toMatchObject({ sessionFound: false, added: 0 })
    expect(await credits(a.id)).toHaveLength(0)
    const stray = await access.withJobScope(alpha, outsider, async () => 'ran')
    expect(stray).toBeNull()                                                        // not a member: no job scope at all
  })
})
