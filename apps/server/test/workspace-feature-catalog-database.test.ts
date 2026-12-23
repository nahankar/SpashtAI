import { prepareWorkspaceTestRole } from './workspace-test-role'
import { holdGoalsTestLock } from './goals-test-lock'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PrismaClient } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import express from 'express'
import supertest from 'supertest'
import { signToken, signWorkspaceToken } from '../src/lib/jwt'
import { WORKSPACE_FEATURES } from '../src/workspaces/contracts'

// Only the isolated tenancy container; never a development or production database.
const url = process.env.WORKSPACE_TEST_DATABASE_URL
if (url && url !== 'postgresql://postgres@127.0.0.1:55443/postgres') throw new Error('Use only the isolated tenancy container')
const suite = url ? describe : describe.skip

type FeatureRow = { feature: string; entitled: boolean; enabled: boolean; memberDefault: boolean; saved: boolean }

/**
 * A workspace created before a feature joined the catalog (KLSVDIT before Goals) has no saved row for it.
 * The platform admin list must still offer that feature, off, without writing anything until it is saved.
 */
suite('platform entitlements for features added after a workspace was created', () => {
  const admin = new PrismaClient({ datasourceUrl: url || 'postgresql://unused:5432/unused' })
  const env = { database: process.env.DATABASE_URL, enabled: process.env.WORKSPACES_ENABLED }
  const tag = 'fc-' + randomUUID().replaceAll('-', '').slice(0, 10)
  let api: ReturnType<typeof supertest>
  let workspaceId = '', platformAdmin = '', owner = '', learner = ''
  let ownerToken = '', learnerToken = ''
  const identityTokens: Record<string, string> = {}
  let flagBefore: { hidden: boolean; disabled: boolean } | null = null
  let releaseLock: () => Promise<void> = async () => undefined
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
  // Saved choices that differ from every default, so any accidental reset is visible.
  const saved = { elevate: { entitled: true, enabled: true, memberDefault: false }, replay: { entitled: true, enabled: false, memberDefault: true },
    interviews: { entitled: false, enabled: false, memberDefault: true } } as const

  async function platformFeatures(): Promise<FeatureRow[]> {
    const response = await api.get('/api/admin/workspaces').set(bearer(identityTokens[platformAdmin]))
    expect(response.status).toBe(200)
    const row = response.body.find((w: { id: string }) => w.id === workspaceId)
    expect(row).toBeTruthy()
    return row.features
  }
  const storedGoalsRows = () => admin.workspaceFeature.count({ where: { workspaceId, feature: 'goals' } })

  beforeAll(async () => {
    releaseLock = await holdGoalsTestLock(admin) // Goals suites toggle the global switch; keep it stable while this runs.
    await prepareWorkspaceTestRole(admin)
    process.env.DATABASE_URL = 'postgresql://tenancy_test_app@127.0.0.1:55443/postgres'
    process.env.WORKSPACES_ENABLED = 'true'
    const routes = await import('../src/workspaces/routes')
    const app = express(); app.use(express.json())
    app.use('/api/workspaces', routes.workspaceRouter); app.use('/api/admin/workspaces', routes.platformWorkspacesRouter)
    api = supertest(app)
    flagBefore = await admin.platformFeatureFlag.findUnique({ where: { feature: 'goals' }, select: { hidden: true, disabled: true } })
    const user = async (suffix: string, role: 'USER' | 'ADMIN' = 'USER') => {
      const row = await admin.user.create({ data: { email: `${tag}-${suffix}@example.test`, role, emailVerified: true } })
      identityTokens[row.id] = signToken({ userId: row.id, email: row.email, role })
      return row.id
    }
    platformAdmin = await user('platform', 'ADMIN'); owner = await user('owner'); learner = await user('learner')
    // Pre-Goals workspace: rows for the older catalog only, with no Goals row at all.
    const older = WORKSPACE_FEATURES.filter(feature => feature !== 'goals')
    const workspace = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: `Legacy ${tag}`, slug: tag, isolationStage: 'FOUNDATION_ONLY',
      features: { create: older.map(feature => ({ feature, ...(saved[feature as keyof typeof saved] ?? { entitled: false, enabled: false, memberDefault: true }) })) } } })
    workspaceId = workspace.id
    const ownerMember = await admin.workspaceMember.create({ data: { workspaceId, userId: owner, role: 'OWNER', state: 'ACTIVE', acceptedAt: new Date() } })
    const learnerMember = await admin.workspaceMember.create({ data: { workspaceId, userId: learner, role: 'LEARNER', state: 'ACTIVE', acceptedAt: new Date() } })
    ownerToken = signWorkspaceToken({ userId: owner, workspaceId, membershipId: ownerMember.id })
    learnerToken = signWorkspaceToken({ userId: learner, workspaceId, membershipId: learnerMember.id })
  }, 120_000)

  afterAll(async () => {
    try {
      // This suite never changes the global switch; prove it rather than restore it silently.
      expect(await admin.platformFeatureFlag.findUnique({ where: { feature: 'goals' }, select: { hidden: true, disabled: true } })).toEqual(flagBefore)
      if (workspaceId) await admin.workspace.deleteMany({ where: { id: workspaceId } })
      const ids = [platformAdmin, owner, learner].filter(Boolean)
      await admin.workspace.deleteMany({ where: { personalOwnerId: { in: ids } } })
      await admin.user.deleteMany({ where: { id: { in: ids } } })
    } finally {
      await releaseLock(); await admin.$disconnect()
      if (env.database === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = env.database
      if (env.enabled === undefined) delete process.env.WORKSPACES_ENABLED; else process.env.WORKSPACES_ENABLED = env.enabled
    }
  })

  it('shows one Goals control, off, while preserving every saved choice', async () => {
    expect(await storedGoalsRows()).toBe(0)
    const features = await platformFeatures()
    expect(features.map(row => row.feature)).toEqual([...WORKSPACE_FEATURES])
    expect(features.filter(row => row.feature === 'goals')).toEqual([{ feature: 'goals', entitled: false, enabled: false, memberDefault: false, saved: false }])
    for (const [feature, value] of Object.entries(saved)) expect(features.find(row => row.feature === feature)).toEqual({ feature, ...value, saved: true })
  })

  it('repeated loads are read-only: no Goals row is created or duplicated', async () => {
    const before = await admin.workspaceFeature.count({ where: { workspaceId } })
    const first = await platformFeatures(); const second = await platformFeatures()
    expect(second).toEqual(first)
    expect(await admin.workspaceFeature.count({ where: { workspaceId } })).toBe(before)
    expect(await storedGoalsRows()).toBe(0)
  })

  it('keeps platform and workspace-admin permissions separate', async () => {
    // Workspace owners cannot use the platform list or entitle themselves.
    expect((await api.get('/api/admin/workspaces').set(bearer(identityTokens[owner]))).status).toBe(403)
    expect((await api.put(`/api/admin/workspaces/${workspaceId}/features/goals`).set(bearer(identityTokens[owner])).send({ entitled: true, enabled: true, memberDefault: true })).status).toBe(403)
    const self = await api.put('/api/workspaces/current/features/goals').set(bearer(ownerToken)).send({ enabled: true, memberDefault: true })
    expect(self.status).toBe(403); expect(self.body.code).toBe('NOT_ENTITLED')
    expect(await storedGoalsRows()).toBe(0)
  })

  it('grants no Goals access or data while unsaved', async () => {
    const snapshot = await api.get('/api/workspaces/current').set(bearer(learnerToken))
    expect(snapshot.status).toBe(200)
    expect(snapshot.body.features.find((f: { feature: string }) => f.feature === 'goals')).toMatchObject({ entitled: false, enabled: false, memberDefault: false, allowed: false })
    const goals = await api.get('/api/workspaces/current/admin/goals').set(bearer(ownerToken))
    expect(goals.status).toBe(403); expect(goals.body.code).toBe('GOALS_UNAVAILABLE')
  })

  it('an explicit platform save uses the authorized upsert once, and later loads show the saved row', async () => {
    const off = { entitled: false, enabled: false, memberDefault: false }
    const response = await api.put(`/api/admin/workspaces/${workspaceId}/features/goals`).set(bearer(identityTokens[platformAdmin])).send(off)
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ feature: 'goals', ...off })
    expect(await storedGoalsRows()).toBe(1)
    await api.put(`/api/admin/workspaces/${workspaceId}/features/goals`).set(bearer(identityTokens[platformAdmin])).send(off)
    expect(await storedGoalsRows()).toBe(1)
    const features = await platformFeatures(); await platformFeatures()
    expect(features.filter(row => row.feature === 'goals')).toEqual([{ feature: 'goals', ...off, saved: true }])
    for (const [feature, value] of Object.entries(saved)) expect(features.find(row => row.feature === feature)).toEqual({ feature, ...value, saved: true })
    expect(await storedGoalsRows()).toBe(1)
    const audit = await admin.workspaceAudit.findMany({ where: { workspaceId, action: 'workspace_entitlement_updated', subjectId: 'goals' } })
    expect(audit).toHaveLength(2)
  })
})
