import { prepareWorkspaceTestRole } from './workspace-test-role'
import { holdGoalsTestLock } from './goals-test-lock'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma, PrismaClient } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DataScope } from '../src/lib/dataScope'

const url = process.env.WORKSPACE_TEST_DATABASE_URL
if (url && url !== 'postgresql://postgres@127.0.0.1:55443/postgres') throw new Error('Use only the isolated tenancy container')
const suite = url ? describe : describe.skip

suite('goals HTTP contract (restricted role)', () => {
  const admin = new PrismaClient({ datasourceUrl: url || 'postgresql://unused:5432/unused' })
  const env = { database: process.env.DATABASE_URL, enabled: process.env.WORKSPACES_ENABLED }
  const tag = 'gh-' + randomUUID().replaceAll('-', '').slice(0, 10)
  let db: PrismaClient
  let scopes: typeof import('../src/lib/dataScope')
  let reconcile: typeof import('../src/goals/reconcile')
  let hooks: typeof import('../src/goals/hooks')
  let api: typeof import('../src/goals/routes')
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
    api = await import('../src/goals/routes')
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

  /** A stand-in identity in front of the real handlers: same JSON body parsing, error mapping and scoped database access. */
  async function appFor(user: string) {
    const express = (await import('express')).default
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { userId: user }; scopes.runWithDataScope(scope(alpha, user), () => next()) })
    app.use('/api/goals', api.goalsApi)
    return app
  }
  const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/goals-self-goal-contract.json', import.meta.url), 'utf8')) as { cases: Array<{ name: string; body: Record<string, unknown> }> }

  it('creates a self goal from every browser payload in the contract fixture (201) and lists it', async () => {
    const request = (await import('supertest')).default
    const app = await appFor(learner)
    for (const c of fixture().cases) {
      const created = await request(app).post('/api/goals').send(c.body)
      expect(created.status, `${c.name}: ${JSON.stringify(created.body)}`).toBe(201)
    }
    const list = await request(app).get('/api/goals')
    expect(list.status).toBe(200)
    expect(list.body.goals).toHaveLength(fixture().cases.length)
    expect(list.body.goals.every((g: { timeZone: string }) => g.timeZone === 'Asia/Kolkata')).toBe(true)     // the workspace zone wins over the browser's
  })

  it('answers 400 with field issues for bad bodies, and 404 for another learner\'s goal', async () => {
    const request = (await import('supertest')).default
    const app = await appFor(learner)
    const bad = await request(app).post('/api/goals').send({ ...fixture().cases[0].body, targetSessions: 0, surprise: true })
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe('INVALID_INPUT')
    const created = await request(app).post('/api/goals').send(fixture().cases[0].body)
    const stranger = await appFor(other)
    expect((await request(stranger).patch(`/api/goals/${created.body.id}`).send(fixture().cases[0].body)).status).toBe(404)
    expect((await request(stranger).delete(`/api/goals/${created.body.id}`)).status).toBe(404)
    expect((await request(app).delete(`/api/goals/${created.body.id}`)).status).toBe(200)
  })
})
