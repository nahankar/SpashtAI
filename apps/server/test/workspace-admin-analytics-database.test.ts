import { prepareWorkspaceTestRole } from './workspace-test-role'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@prisma/client'
import express from 'express'
import supertest from 'supertest'
import { randomUUID } from 'node:crypto'
import { signToken, signWorkspaceToken } from '../src/lib/jwt'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import ExcelJS from 'exceljs'
import type { IncomingMessage } from 'node:http'
import { transcriptRevision } from '../src/lib/replay-evidence'

function binary(res: IncomingMessage, done: (error: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = []
  res.on('data', (chunk: Buffer) => chunks.push(chunk))
  res.on('end', () => done(null, Buffer.concat(chunks)))
  res.on('error', done)
}

const url = process.env.WORKSPACE_TEST_DATABASE_URL
if (url && !['postgresql://postgres@127.0.0.1:55443/postgres', 'postgresql://postgres@127.0.0.1:55443/spasht_filters_test', 'postgresql://postgres@127.0.0.1:55443/spasht_usage_test', 'postgresql://postgres@127.0.0.1:55453/postgres'].includes(url)) throw new Error('Use only the isolated tenancy container and an approved test database')
const suite = url ? describe : describe.skip

const model = vi.hoisted(() => ({ complete: vi.fn<(prompt: string) => Promise<string>>() }))
vi.mock('../src/workspaces/analyticsModel', () => ({ completeWorkspaceAnalytics: model.complete }))

suite('organization admin reports and AI Analytics', () => {
  const admin = new PrismaClient({ datasourceUrl: url || 'postgresql://unused:5432/unused' })
  const env = { database: process.env.DATABASE_URL, enabled: process.env.WORKSPACES_ENABLED, feedback: process.env.FEEDBACK_UPLOAD_DIR }
  let uploads = ''
  let readiness: Record<string, boolean>
  const tag = 'an-' + randomUUID().replaceAll('-', '').slice(0, 10)
  const tz = 'Pacific/Kiritimati'
  let db: PrismaClient
  let api: ReturnType<typeof supertest>
  let scopes: typeof import('../src/lib/dataScope')
  let alpha = '', beta = ''
  const users: Record<string, string> = {}
  const members: Record<string, string> = {}
  const token = (workspaceId: string, who: string) =>
    ({ Authorization: `Bearer ${signWorkspaceToken({ userId: users[who], workspaceId, membershipId: members[`${workspaceId}:${who}`] })}` })
  const inScope = <T>(workspaceId: string, who: string, work: () => Promise<T>) => scopes.runWithDataScope({ actorId: users[who], workspaceId,
    membershipId: members[`${workspaceId}:${who}`], role: 'LEARNER', slug: '', timeZone: tz, features: {}, origin: 'request' }, work)
  const at = (iso: string) => new Date(iso)
  const range = 'from=2026-11-01&to=2026-11-03'

  beforeAll(async () => {
    // Saved rolling-window plans must see the same date as the November fixtures.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-03T12:00:00Z'))
    await prepareWorkspaceTestRole(admin)
    process.env.DATABASE_URL = url!.replace('postgresql://postgres@', 'postgresql://tenancy_test_app@')
    process.env.WORKSPACES_ENABLED = 'true'
    db = (await import('../src/lib/prisma')).prisma
    scopes = await import('../src/lib/dataScope')
    uploads = await mkdtemp(path.join(tmpdir(), 'spasht-feedback-'))
    process.env.FEEDBACK_UPLOAD_DIR = uploads
    readiness = (await import('../src/workspaces/productAccess')).WORKSPACE_FEATURE_READINESS
    const routes = await import('../src/workspaces/routes')
    const { bindWorkspaceRequest } = await import('../src/workspaces/requestScope')
    const { requireAuth } = await import('../src/middleware/auth')
    const feedback = (await import('../src/routes/feedback')).default
    const platformFeedback = (await import('../src/routes/admin/feedback')).default
    const app = express(); app.use(express.json()); app.use('/api/workspaces', routes.workspaceRouter)
    app.use(bindWorkspaceRequest); app.use('/api/feedback', requireAuth, feedback); app.use('/api/admin/feedback', requireAuth, platformFeedback)
    api = supertest(app)
    for (const who of ['owner', 'admin', 'learner', 'second', 'betaOwner', 'outsider', 'staff']) {
      users[who] = (await admin.user.create({ data: { email: `${tag}-${who}@example.invalid`, firstName: who, emailVerified: true, role: who === 'staff' ? 'ADMIN' : 'USER' } })).id
    }
    for (const name of ['alpha', 'beta']) {
      const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name, slug: `${tag}-${name}`, isolationStage: 'FOUNDATION_ONLY', timeZone: tz } })
      if (name === 'alpha') alpha = ws.id; else beta = ws.id
    }
    const join = async (workspaceId: string, who: string, role: 'OWNER' | 'ADMIN' | 'LEARNER') => {
      members[`${workspaceId}:${who}`] = (await admin.workspaceMember.create({ data: { workspaceId, userId: users[who], role, state: 'ACTIVE', acceptedAt: new Date() } })).id
    }
    await join(alpha, 'owner', 'OWNER'); await join(alpha, 'admin', 'ADMIN'); await join(alpha, 'learner', 'LEARNER'); await join(alpha, 'second', 'LEARNER')
    await join(beta, 'betaOwner', 'OWNER'); await join(beta, 'learner', 'LEARNER')
    const fields = [
      { id: 'department', label: 'Department', type: 'dropdown', required: false, options: ['CS', 'ECE'], filterable: true },
      { id: 'skills', label: 'Skills', type: 'checkbox', required: false, options: ['Java', 'Python'], filterable: true },
      { id: 'roll', label: 'Roll number', type: 'text', required: false, options: [] },
      { id: 'unfiltered', label: 'Not enabled', type: 'radio', required: false, options: ['A'] },
    ]
    await admin.workspace.update({ where: { id: alpha }, data: { enrollmentSettings: { fields, email: {} } } })
    await admin.workspace.update({ where: { id: beta }, data: { enrollmentSettings: { fields, email: {} } } })
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:learner`] }, data: { enrollmentResponses: { department: 'CS', skills: ['Java', 'Python'] } } })
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:second`] }, data: { enrollmentResponses: { department: 'ECE', skills: [] } } })
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:owner`] }, data: { enrollmentResponses: { skills: null } } })
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:admin`] }, data: { enrollmentResponses: { skills: '' } } })
    await admin.workspaceMember.update({ where: { id: members[`${beta}:learner`] }, data: { enrollmentResponses: { department: 'ECE', skills: ['Java'] } } })
    const personal = await admin.workspace.create({ data: { kind: 'PERSONAL', name: 'Personal', slug: `${tag}-personal`, personalOwnerId: users.outsider, isolationStage: 'PERSONAL_LEGACY' } })
    await join(personal.id, 'outsider', 'OWNER')
    members.personalWorkspace = personal.id

    // Kiritimati is UTC+14: 2026-11-01T11:00Z is the organization's 2 November, and 2026-11-02T12:00Z its 3 November.
    await inScope(alpha, 'learner', async () => {
      await db.session.create({ data: { userId: users.learner, module: 'elevate', sessionName: 'SECRET-SESSION-NAME', startedAt: at('2026-11-01T11:00:00Z'), durationSec: 600 } })
      await db.session.create({ data: { userId: users.learner, module: 'interview', purpose: 'INTERVIEW', startedAt: at('2026-11-02T12:00:00Z'), durationSec: 300 } })
      await db.replaySession.create({ data: { userId: users.learner, meetingType: 'standup', userRole: 'host', sessionName: 'SECRET-REPLAY', createdAt: at('2026-11-02T12:00:00Z') } })
      await db.progressPulse.createMany({ data: [
        { userId: users.learner, skill: 'clarity', score: 6, source: 'elevate', recordedAt: at('2026-11-01T11:00:00Z'), metadata: { note: 'SECRET-PULSE' } },
        { userId: users.learner, skill: 'clarity', score: 8, source: 'replay', recordedAt: at('2026-11-02T12:00:00Z') },
      ] })
      await db.featureUsage.create({ data: { userId: users.learner, feature: 'elevate', action: 'session_start', path: '/SECRET-PATH', metadata: { secret: 'SECRET-META' }, timestamp: at('2026-11-01T11:00:00Z') } })
      await db.userFeedback.create({ data: { userId: users.learner, feedbackNumber: `${tag}-F1`, body: 'Alpha feedback body', sessionUrl: '/SECRET-URL' } })
    })
    await inScope(alpha, 'second', async () => {
      await db.session.create({ data: { userId: users.second, module: 'elevate', startedAt: at('2026-11-03T01:00:00Z'), durationSec: 120 } })
      await db.progressPulse.create({ data: { userId: users.second, skill: 'pacing', score: 4, source: 'elevate', recordedAt: at('2026-11-03T01:00:00Z') } })
    })
    await inScope(beta, 'learner', async () => {
      await db.session.create({ data: { userId: users.learner, module: 'elevate', startedAt: at('2026-11-02T00:00:00Z') } })
      await db.userFeedback.create({ data: { userId: users.learner, feedbackNumber: `${tag}-F2`, body: 'Beta feedback body' } })
    })
    // The same person's Personal activity in the same period.
    await db.session.create({ data: { userId: users.learner, module: 'elevate', startedAt: at('2026-11-02T00:00:00Z') } })
    await db.userFeedback.create({ data: { userId: users.learner, feedbackNumber: `${tag}-F3`, body: 'Personal feedback body' } })
  }, 60000)

  afterAll(async () => {
    vi.useRealTimers()
    const ids = Object.values(users)
    await admin.userFeedback.deleteMany({ where: { userId: { in: ids } } })
    await admin.workspace.deleteMany({ where: { OR: [{ id: { in: [alpha, beta].filter(Boolean) } }, { personalOwnerId: { in: ids } }] } })
    await admin.user.deleteMany({ where: { id: { in: ids } } })
    await db?.$disconnect(); await admin.$disconnect()
    if (readiness) readiness.feedback = false
    if (uploads) await rm(uploads, { recursive: true, force: true })
    for (const [key, value] of Object.entries({ DATABASE_URL: env.database, WORKSPACES_ENABLED: env.enabled, FEEDBACK_UPLOAD_DIR: env.feedback })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })

  it('refuses every report to learners and outsiders', async () => {
    for (const path of ['overview', 'activity/daily', 'activity/learners', 'feature-usage', 'progress-pulse', 'feedback', 'analytics/saved']) {
      expect((await api.get(`/api/workspaces/current/admin/${path}`).set(token(alpha, 'learner'))).status).toBe(403)
    }
    const forged = { Authorization: `Bearer ${signWorkspaceToken({ userId: users.outsider, workspaceId: alpha, membershipId: members[`${alpha}:owner`] })}` }
    expect((await api.get('/api/workspaces/current/admin/overview').set(forged)).status).toBe(403)
  })

  it('offers only enabled custom choice fields to managers', async () => {
    const response = await api.get('/api/workspaces/current/admin/field-filters').set(token(alpha, 'admin'))
    expect(response.status).toBe(200)
    expect(response.body.map((f: { id: string }) => f.id)).toEqual(['department', 'skills'])
    expect((await api.get('/api/workspaces/current/admin/field-filters').set(token(alpha, 'learner'))).status).toBe(403)
    for (const value of ['gender:Female', 'roll:CS', 'unfiltered:A', 'department:foreign', 'foreign:CS']) {
      expect((await api.get(`/api/workspaces/current/admin/overview?field=${value}`).set(token(alpha, 'owner'))).status).toBe(400)
      expect((await api.get(`/api/workspaces/current/members?field=${value}`).set(token(alpha, 'owner'))).status).toBe(400)
    }
    expect((await api.get('/api/workspaces/current/members?' + Array(11).fill('field=department:CS').join('&')).set(token(alpha, 'owner'))).status).toBe(400)
  })

  it('uses same-field OR, cross-field AND, missing answers and tenant-local membership for every report', async () => {
    const get = (path: string, fields: string) => api.get(`/api/workspaces/current/${path}?${range}&${fields}`).set(token(alpha, 'admin'))
    const cs = 'field=department:CS&field=skills:Java'
    const overview = await get('admin/overview', cs)
    expect(overview.status).toBe(200)
    expect(overview.body.members.active).toBe(1)
    expect(overview.body.activeLearners).toBe(1)
    expect(overview.body.activity).toEqual({ elevate: 1, replay: 1, interviews: 1, prepare: 0 })
    const daily = await get('admin/activity/daily', cs)
    expect(daily.body.days.reduce((sum: number, r: { elevate: number }) => sum + r.elevate, 0)).toBe(1)
    expect((await get('admin/activity/learners', cs)).body.learners.map((r: { memberId: string }) => r.memberId)).toEqual([members[`${alpha}:learner`]])
    expect((await get('admin/feature-usage', cs)).body.features[0].practices).toBe(1)
    expect((await get('admin/progress-pulse', cs)).body.skills.map((r: { skill: string }) => r.skill)).toEqual(['clarity'])
    expect((await get('admin/overview', 'field=department:CS&field=department:ECE')).body.members.active).toBe(2)
    expect((await get('admin/overview', 'field=department:ECE&field=skills:Java')).body.members.active).toBe(0)
    const missing = await api.get('/api/workspaces/current/members?field=skills:__none__').set(token(alpha, 'admin'))
    expect(missing.body.total).toBe(3) // two absent answers and one empty checkbox array
    const foreign = await api.get(`/api/workspaces/current/admin/overview?${range}&field=department:CS&learner=${members[`${beta}:learner`]}`).set(token(alpha, 'admin'))
    expect(foreign.status).toBe(404)
    const membersPage = await api.get('/api/workspaces/current/members?field=department:CS&role=LEARNER').set(token(alpha, 'admin'))
    expect(membersPage.body.total).toBe(1)
    expect(membersPage.body.items[0].id).toBe(members[`${alpha}:learner`])
    expect((await get('admin/overview', `field=department:CS&learner=${members[`${alpha}:second`]}`)).body.activeLearners).toBe(0)
  })

  it('exports safe real XLSX workbooks with active filters, no private content and content-free audits', async () => {
    for (const [route, sheet] of [['members', 'Users'], ['admin/feature-usage', 'By feature'], ['admin/progress-pulse', 'Skills']]) {
      expect((await api.get(`/api/workspaces/current/${route}/export.xlsx`).set(token(alpha, 'learner'))).status).toBe(403)
      const query = route === 'members' ? 'field=department:CS' : `${range}&field=department:CS`
      const response = await api.get(`/api/workspaces/current/${route}/export.xlsx?${query}`).set(token(alpha, 'admin')).buffer(true).parse(binary)
      expect(response.status).toBe(200)
      expect(response.headers['content-type']).toContain('spreadsheetml.sheet')
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(response.headers['content-disposition']).toContain(`${tag}-alpha-`)
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(response.body)
      expect(workbook.getWorksheet(sheet)?.rowCount).toBeGreaterThan(1)
      expect(workbook.getWorksheet('By learner')?.rowCount ?? 2).toBe(2)
      expect(JSON.stringify(workbook.model)).not.toContain('SECRET-')
      expect(JSON.stringify(workbook.model)).not.toContain(`${tag}-second@`)
      expect(workbook.getWorksheet('Report details')).toBeDefined()
    }
    const audits = await admin.workspaceAudit.findMany({ where: { workspaceId: alpha, action: 'admin_report_exported' } })
    expect(audits.length).toBe(3)
    expect(JSON.stringify(audits.map(a => a.metadata))).not.toContain('@')
    expect(JSON.stringify(audits.map(a => a.metadata))).not.toContain('"CS"')
  })

  it('exports beyond the UI page with text-only formula canaries and enforces a non-truncating cap', async () => {
    const canaries = ['=1+1', '+1+1', '-1+1', '@SUM(A1)', '\t=1+1', '\r=1+1']
    for (let i = 0; i < 55; i++) {
      const who = `export-${i}`
      users[who] = (await admin.user.create({ data: { email: `${tag}-${who}@example.invalid`, firstName: canaries[i % canaries.length], emailVerified: true } })).id
      await admin.workspaceMember.create({ data: { workspaceId: alpha, userId: users[who], role: 'LEARNER', state: 'ACTIVE', acceptedAt: new Date(), enrollmentResponses: { department: 'CS' } } })
    }
    try {
      const page = await api.get('/api/workspaces/current/members?field=department:CS').set(token(alpha, 'owner'))
      expect(page.body.items).toHaveLength(50); expect(page.body.total).toBe(56)
      const response = await api.get('/api/workspaces/current/members/export.xlsx?field=department:CS').set(token(alpha, 'owner')).buffer(true).parse(binary)
      expect(response.status).toBe(200)
      const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(response.body)
      const sheet = workbook.getWorksheet('Users')!
      expect(sheet.rowCount).toBe(57)
      canaries.forEach(value => {
        const normalized = value.replaceAll('\r', '\n')
        const cell = sheet.getColumn(1).values.find(v => v === normalized)
        expect(cell).toBe(normalized)
      })
      sheet.eachRow((row, index) => { if (index > 1) expect(row.getCell(1).type).toBe(ExcelJS.ValueType.String) })
      const { addExportSheet } = await import('../src/workspaces/exports')
      expect(() => addExportSheet(new ExcelJS.Workbook(), 'Too many', ['Value'], Array.from({ length: 10001 }, () => ['canary']))).toThrow('10,000')
    } finally {
      const ids = Object.entries(users).filter(([key]) => key.startsWith('export-')).map(([, id]) => id)
      await admin.user.deleteMany({ where: { id: { in: ids } } })
    }
  }, 30000)

  it('rechecks export membership and role and rejects Personal or foreign scopes', async () => {
    const exportPath = '/api/workspaces/current/members/export.xlsx'
    expect((await api.get(exportPath).set(token(members.personalWorkspace, 'outsider'))).status).toBe(403)
    const foreign = { Authorization: `Bearer ${signWorkspaceToken({ userId: users.betaOwner, workspaceId: alpha, membershipId: members[`${beta}:betaOwner`] })}` }
    expect((await api.get(exportPath).set(foreign)).status).toBe(403)
    const betaExport = await api.get(`${exportPath}?field=department:CS`).set(token(beta, 'betaOwner')).buffer(true).parse(binary)
    const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(betaExport.body)
    expect(workbook.getWorksheet('Users')!.rowCount).toBe(1)
    const id = members[`${alpha}:admin`]
    try {
      await admin.workspaceMember.update({ where: { id }, data: { role: 'LEARNER' } })
      expect((await api.get(exportPath).set(token(alpha, 'admin'))).status).toBe(403)
      await admin.workspaceMember.update({ where: { id }, data: { role: 'ADMIN', state: 'SUSPENDED' } })
      expect((await api.get(exportPath).set(token(alpha, 'admin'))).status).toBe(403)
    } finally { await admin.workspaceMember.update({ where: { id }, data: { role: 'ADMIN', state: 'ACTIVE' } }) }
  })

  it('fails an oversized Users export explicitly instead of returning only the first 10,000', async () => {
    const cap = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'Cap test', slug: `${tag}-cap`, maxMembers: 20000 } })
    const capIds = Array.from({ length: 10000 }, (_, i) => `${tag}-cap-${i}`)
    try {
      await admin.user.createMany({ data: capIds.map(id => ({ id, email: `${id}@example.invalid`, emailVerified: true })) })
      await admin.workspaceMember.createMany({ data: capIds.map(userId => ({ workspaceId: cap.id, userId, role: 'LEARNER', state: 'ACTIVE', acceptedAt: new Date() })) })
      members[`${cap.id}:owner`] = (await admin.workspaceMember.create({ data: { workspaceId: cap.id, userId: users.owner, role: 'OWNER', state: 'ACTIVE', acceptedAt: new Date() } })).id
      const response = await api.get('/api/workspaces/current/members/export.xlsx').set(token(cap.id, 'owner'))
      expect(response.status).toBe(422)
      expect(response.text).toContain('10,000')
      expect(response.headers['content-type']).not.toContain('spreadsheetml')
      const maximum = await api.get('/api/workspaces/current/members/export.xlsx?role=LEARNER').set(token(cap.id, 'owner')).buffer(true).parse(binary)
      expect(maximum.status).toBe(200)
      const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(maximum.body)
      expect(workbook.getWorksheet('Users')!.rowCount).toBe(10001)
      await admin.session.createMany({ data: capIds.map(userId => ({ userId, workspaceId: cap.id, workspaceKind: 'ORGANIZATION', module: 'elevate', startedAt: new Date() })) })
      await admin.progressPulse.createMany({ data: capIds.map(userId => ({ userId, workspaceId: cap.id, workspaceKind: 'ORGANIZATION', source: 'elevate', skill: 'clarity', score: 8, recordedAt: new Date() })) })
      for (const report of ['feature-usage', 'progress-pulse']) {
        const page = await api.get(`/api/workspaces/current/admin/${report}`).set(token(cap.id, 'owner'))
        expect(page.status).toBe(200); expect(page.body.learners).toHaveLength(500)
        if (report === 'feature-usage') expect(page.body.features).toEqual([{ feature: 'elevate', practices: 10000, learners: 10000 }])
        const exported = await api.get(`/api/workspaces/current/admin/${report}/export.xlsx`).set(token(cap.id, 'owner')).buffer(true).parse(binary)
        expect(exported.status).toBe(200)
        const full = new ExcelJS.Workbook(); await full.xlsx.load(exported.body)
        expect(full.getWorksheet('By learner')!.rowCount).toBe(10001)
        if (report === 'feature-usage') expect(full.getWorksheet('By feature')!.rowCount).toBe(2)
      }
      // A zero-use learner still counts toward the full-report cap.
      await admin.workspaceMember.create({ data: { workspaceId: cap.id, userId: users.second, role: 'LEARNER', state: 'ACTIVE', acceptedAt: new Date() } })
      const oversized = await api.get('/api/workspaces/current/admin/feature-usage/export.xlsx').set(token(cap.id, 'owner'))
      expect(oversized.status).toBe(422)
      expect(oversized.text).toContain('10,000')
      const preview = await api.get('/api/workspaces/current/admin/feature-usage').set(token(cap.id, 'owner'))
      expect(preview.body).toMatchObject({ totalLearners: 10001, learnersTruncated: true })
    } finally {
      await admin.workspace.delete({ where: { id: cap.id } })
      await admin.user.deleteMany({ where: { id: { in: capIds } } })
    }
  // Includes creating/removing 10,000 accepted identities and several real XLSX
  // exports. This is a functional row-cap check, not a 60-second performance SLA.
  }, 120000)

  it('groups activity by the organization calendar day and never counts Personal or other organizations', async () => {
    const daily = await api.get(`/api/workspaces/current/admin/activity/daily?${range}`).set(token(alpha, 'admin'))
    expect(daily.status).toBe(200)
    expect(daily.body.range).toMatchObject({ from: '2026-11-01', to: '2026-11-03', timeZone: tz })
    expect(daily.body.days).toEqual([
      { day: '2026-11-01', activeLearners: 0, elevate: 0, replay: 0, interviews: 0, prepare: 0, practiceMinutes: 0 },
      { day: '2026-11-02', activeLearners: 1, elevate: 1, replay: 0, interviews: 0, prepare: 0, practiceMinutes: 10 },
      { day: '2026-11-03', activeLearners: 2, elevate: 1, replay: 1, interviews: 1, prepare: 0, practiceMinutes: 7 },
    ])
    const beta = await api.get(`/api/workspaces/current/admin/activity/daily?${range}`).set(token(betaId(), 'betaOwner'))
    expect(beta.body.days.map((d: { elevate: number }) => d.elevate)).toEqual([0, 1, 0])
    const product = await api.get(`/api/workspaces/current/admin/activity/daily?${range}&product=interviews`).set(token(alpha, 'owner'))
    expect(product.body.days.map((d: { interviews: number; elevate: number }) => [d.interviews, d.elevate])).toEqual([[0, 0], [0, 0], [1, 0]])
  })

  it('filters by learner only within the workspace and returns zero-filled empty results', async () => {
    const own = await api.get(`/api/workspaces/current/admin/activity/learners?${range}&learner=${members[`${alpha}:second`]}`).set(token(alpha, 'owner'))
    expect(own.body.learners).toEqual([expect.objectContaining({ memberId: members[`${alpha}:second`], elevate: 1, replay: 0, interviews: 0, lastActiveDay: '2026-11-03' })])
    expect((await api.get(`/api/workspaces/current/admin/activity/learners?learner=${members[`${beta}:learner`]}`).set(token(alpha, 'owner'))).status).toBe(404)
    const empty = await api.get('/api/workspaces/current/admin/progress-pulse?from=2026-10-01&to=2026-10-02').set(token(alpha, 'owner'))
    expect(empty.body).toMatchObject({ skills: [], learners: [], days: [{ day: '2026-10-01', average: null, samples: 0 }, { day: '2026-10-02', average: null, samples: 0 }] })
    expect((await api.get('/api/workspaces/current/admin/overview?from=2026-11-03&to=2026-11-01').set(token(alpha, 'owner'))).status).toBe(400)
    expect((await api.get('/api/workspaces/current/admin/overview?days=365').set(token(alpha, 'owner'))).status).toBe(400)
  })

  it('counts surviving learner practices once and drops deleted sessions without relying on telemetry', async () => {
    const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'Practice usage', slug: `${tag}-usage`, timeZone: tz } })
    try {
      for (const [who, role] of [['owner', 'OWNER'], ['admin', 'ADMIN'], ['learner', 'LEARNER']] as const) {
        members[`${ws.id}:${who}`] = (await admin.workspaceMember.create({ data: { workspaceId: ws.id, userId: users[who], role, state: 'ACTIVE', acceptedAt: new Date() } })).id
      }
      const voice = (who: string, purpose: 'COMMUNICATION' | 'INTERVIEW') => admin.session.create({ data: {
        workspaceId: ws.id, workspaceKind: 'ORGANIZATION', userId: users[who], module: purpose === 'INTERVIEW' ? 'interview' : 'elevate', purpose,
        startedAt: at('2026-11-01T11:00:00Z'), durationSec: 120,
      } })
      const replay = (who: string) => admin.replaySession.create({ data: { workspaceId: ws.id, workspaceKind: 'ORGANIZATION', userId: users[who],
        meetingType: 'standup', userRole: 'host', createdAt: at('2026-11-02T12:00:00Z') } })
      // Retained practices have no telemetry at all; repeated telemetry must not inflate their count.
      await voice('learner', 'COMMUNICATION'); await voice('learner', 'INTERVIEW'); await replay('learner')
      const deletedElevate = await voice('learner', 'COMMUNICATION')
      const deletedInterview = await voice('learner', 'INTERVIEW')
      const deletedReplay = await replay('learner')
      await voice('owner', 'INTERVIEW'); await voice('admin', 'COMMUNICATION'); await replay('admin')
      await admin.featureUsage.createMany({ data: [
        ...Array.from({ length: 7 }, () => ({ feature: 'interviews', action: 'rtc_connected', sessionId: deletedInterview.id })),
        { feature: 'interviews', action: 'practice_start', sessionId: deletedInterview.id },
        { feature: 'elevate', action: 'session_start', sessionId: deletedElevate.id },
        { feature: 'replay', action: 'results_viewed', sessionId: deletedReplay.id },
        { feature: 'progress_pulse', action: 'dashboard_viewed', sessionId: null },
        { feature: 'app', action: 'page_view', sessionId: null },
        { feature: 'interviews', action: 'answer_completed', sessionId: null },
      ].map(event => ({ ...event, userId: users.learner, workspaceId: ws.id, workspaceKind: 'ORGANIZATION', timestamp: at('2026-11-02T12:00:00Z') })) })
      const get = (extra = '') => api.get(`/api/workspaces/current/admin/feature-usage?${range}${extra}`).set(token(ws.id, 'owner'))
      const before = await get()
      expect(before.status).toBe(200)
      expect(before.body.features).toEqual(['elevate', 'interviews', 'replay'].map(feature => ({ feature, practices: 2, learners: 1 })))
      // Voice deletion first leaves a tombstone; Replay deletion removes the database row.
      await admin.session.updateMany({ where: { id: { in: [deletedElevate.id, deletedInterview.id] } }, data: { discardedAt: new Date(), deletionStatus: 'pending' } })
      await admin.replaySession.delete({ where: { id: deletedReplay.id } })
      const current = await get()
      expect(current.status).toBe(200)
      expect(current.body.features).toEqual(['elevate', 'interviews', 'replay'].map(feature => ({ feature, practices: 1, learners: 1 })))
      expect(current.body.learners).toEqual([expect.objectContaining({ memberId: members[`${ws.id}:learner`], role: 'LEARNER', practices: 3, lastActiveDay: '2026-11-03' })])
      expect(current.body.days).toEqual([
        { day: '2026-11-01', elevate: 0, interviews: 0, replay: 0, prepare: 0 },
        { day: '2026-11-02', elevate: 1, interviews: 1, replay: 0, prepare: 0 },
        { day: '2026-11-03', elevate: 0, interviews: 0, replay: 1, prepare: 0 },
      ])
      const selected = await get('&product=interviews')
      expect(selected.body.features).toEqual([{ feature: 'interviews', practices: 1, learners: 1 }])
      expect(selected.body.days).toEqual([{ day: '2026-11-01', interviews: 0 }, { day: '2026-11-02', interviews: 1 }, { day: '2026-11-03', interviews: 0 }])
      expect((await get(`&learner=${members[`${ws.id}:owner`]}`)).body.features).toEqual([])
      expect((await get(`&learner=${members[`${alpha}:learner`]}`)).status).toBe(404)
      const exported = await api.get(`/api/workspaces/current/admin/feature-usage/export.xlsx?${range}`).set(token(ws.id, 'owner')).buffer(true).parse(binary)
      expect(exported.status).toBe(200)
      const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(exported.body)
      expect(workbook.getWorksheet('By feature')!.getSheetValues().slice(1)).toEqual([
        [undefined, 'Feature', 'Uses', 'Learners'], ...['elevate', 'interviews', 'replay'].map(feature => [undefined, feature, 1, 1]),
      ])
      expect(workbook.getWorksheet('By learner')!.getRow(2).getCell(18).value).toBe(3)
      expect(workbook.getWorksheet('Daily')!.rowCount).toBe(4)
      expect(JSON.stringify(workbook.getWorksheet('Report details')!.getSheetValues())).toContain('Counting rule')
      await admin.session.deleteMany({ where: { id: { in: [deletedElevate.id, deletedInterview.id] } } })
      expect((await get()).body).toEqual(current.body)
      expect(await admin.featureUsage.count({ where: { workspaceId: ws.id } })).toBe(13)
      // Suspension doesn't erase saved learner practices. A change to staff role does exclude them.
      await admin.workspaceMember.update({ where: { id: members[`${ws.id}:learner`] }, data: { state: 'SUSPENDED' } })
      expect((await get()).body.features).toEqual(current.body.features)
      await admin.workspaceMember.update({ where: { id: members[`${ws.id}:learner`] }, data: { state: 'ACTIVE', role: 'ADMIN' } })
      const empty = await get()
      expect(empty.body.features).toEqual([]); expect(empty.body.learners).toEqual([])
      expect(empty.body.days).toEqual(current.body.days.map((row: { day: string }) => ({ day: row.day, elevate: 0, interviews: 0, replay: 0, prepare: 0 })))
    } finally { await admin.workspace.delete({ where: { id: ws.id } }) }
  })

  it('includes zero-use learners, counts saved Prepare journeys once, exports each feature, and isolates journey content', async () => {
    const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'Learner feature report', slug: `${tag}-matrix`, timeZone: tz } })
    const membership: Record<string, string> = {}
    try {
      for (const [who, role] of [['owner', 'OWNER'], ['admin', 'ADMIN'], ['learner', 'LEARNER'], ['second', 'LEARNER']] as const) {
        membership[who] = (await admin.workspaceMember.create({ data: { workspaceId: ws.id, userId: users[who], role, state: 'ACTIVE', acceptedAt: new Date(),
          enrollmentResponses: { department: who === 'second' ? 'ECE' : 'CS' } } })).id
        members[`${ws.id}:${who}`] = membership[who]
      }
      await admin.workspace.update({ where: { id: ws.id }, data: { enrollmentSettings: { fields: [
        { id: 'department', label: 'Department', type: 'dropdown', required: false, options: ['CS', 'ECE'], filterable: true },
      ], email: {} } } })
      const data = { workspaceId: ws.id, workspaceKind: 'ORGANIZATION' as const, userId: users.learner }
      await admin.session.createMany({ data: [
        { ...data, module: 'elevate', startedAt: at('2026-11-01T11:00:00Z') },
        { ...data, module: 'interview', purpose: 'INTERVIEW', startedAt: at('2026-11-02T12:00:00Z') },
      ] })
      await admin.replaySession.create({ data: { ...data, meetingType: 'standup', userRole: 'host', createdAt: at('2026-11-01T11:00:00Z') } })
      const journey = await admin.preparation.create({ data: { ...data, title: 'SECRET-JOURNEY', createdAt: at('2026-11-01T11:00:00Z'),
        stages: { create: { type: 'TECHNICAL', name: 'SECRET-STAGE', sequence: 1 } } } })
      await admin.preparation.createMany({ data: [
        { ...data, title: 'SECRET-FUTURE', createdAt: at('2026-12-01T00:00:00Z') },
        { ...data, userId: users.owner, title: 'SECRET-STAFF', createdAt: at('2026-11-01T11:00:00Z') },
        { ...data, workspaceId: beta, title: 'SECRET-FOREIGN', createdAt: at('2026-11-01T11:00:00Z') },
      ] })
      await admin.featureUsage.createMany({ data: Array.from({ length: 4 }, () => ({ ...data, feature: 'prepare', action: 'journey_viewed', timestamp: at('2026-11-01T11:00:00Z') })) })
      const get = (extra = '') => api.get(`/api/workspaces/current/admin/feature-usage?${range}${extra}`).set(token(ws.id, 'owner'))
      const response = await get()
      expect(response.status).toBe(200)
      expect(response.body).toMatchObject({ totalLearners: 2, learnersTruncated: false, learners: [
        { memberId: membership.learner, elevate: 1, interviews: 1, replay: 1, prepare: 1, practices: 4, lastActiveDay: '2026-11-03' },
        { memberId: membership.second, elevate: 0, interviews: 0, replay: 0, prepare: 0, practices: 0, lastActiveDay: null },
      ] })
      expect(response.body.days[1]).toMatchObject({ day: '2026-11-02', prepare: 1 })
      expect(JSON.stringify(response.body)).not.toContain('SECRET')

      for (const product of ['elevate', 'interviews', 'replay', 'prepare']) {
        const list = await api.get(`/api/workspaces/current/admin/practice-attempts?${range}&learner=${membership.learner}&product=${product}`).set(token(ws.id, 'owner'))
        expect(list.status).toBe(200)
        expect(list.body.items).toHaveLength(1)
        expect(Object.keys(list.body.items[0]).sort()).toEqual(['day','id','name','score','status'])
        expect(list.body.items[0].score).toBeNull()
      }
      const dashboard = await api.get(`/api/workspaces/current/admin/activity/learners?${range}`).set(token(ws.id, 'admin'))
      expect(dashboard.body).toEqual(response.body)
      expect((await get('&field=department:ECE')).body.learners).toEqual([expect.objectContaining({ memberId: membership.second, practices: 0 })])
      expect((await get(`&learner=${membership.learner}&product=prepare`)).body.learners).toEqual([expect.objectContaining({ elevate: 0, interviews: 0, replay: 0, prepare: 1, practices: 1 })])
      expect((await get(`&learner=${membership.owner}`)).body.learners).toEqual([])
      for (const query of ['', '&product=prepare', '&field=department:ECE']) {
        const expected = (await get(query)).body.learners
        const exported = await api.get(`/api/workspaces/current/admin/feature-usage/export.xlsx?${range}${query}`).set(token(ws.id, 'owner')).buffer(true).parse(binary)
        expect(exported.status).toBe(200)
        const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(exported.body)
        expect(workbook.getWorksheet('By learner')!.getSheetValues().slice(1)).toEqual([
          [undefined, 'Learner', 'Email', 'Role', 'Branch', 'Semester', 'Elevate attempts', 'Elevate best score (/10)', 'Elevate scored attempts', 'Interviews attempts', 'Interviews best score', 'Interviews scored attempts', 'Replay attempts', 'Replay best score (/10)', 'Replay scored attempts', 'Prepare journeys', 'Prepare best score', 'Prepare scored attempts', 'Total uses', 'Last active day'],
          ...expected.map((r: { name: string; email: string; role: string; elevate: number; interviews: number; replay: number; prepare: number; practices: number; lastActiveDay: string | null }) =>
            [undefined, r.name, r.email, r.role, undefined, undefined, r.elevate, r.elevate ? 'Not scored' : undefined, 0, r.interviews, 'No overall score', 'N/A', r.replay, r.replay ? 'Not scored' : undefined, 0, r.prepare, 'N/A', 'N/A', r.practices, ...(r.lastActiveDay ? [r.lastActiveDay] : [])]),
        ])
        expect(JSON.stringify(workbook.model)).not.toContain('SECRET')
      }
      // Even direct function calls under the restricted role recheck actor, workspace and manager mode.
      await admin.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE tenancy_test_app')
        await tx.$executeRaw`SELECT set_config('app.workspace_id', ${ws.id}, true), set_config('app.workspace_actor_id', ${users.owner}, true), set_config('app.workspace_reader', 'manager', true)`
        const usage = (workspaceId: string) => tx.$queryRaw`SELECT * FROM public.workspace_prepare_usage(${workspaceId}, '2026-11-01'::date, '2026-11-03'::date, ${tz})`
        expect(await usage(ws.id)).toEqual([{ userId: users.learner, day: '2026-11-02' }])
        expect(await usage(beta)).toEqual([])
        expect(await tx.preparation.findMany({ where: { userId: users.learner } })).toEqual([])
        await tx.$executeRaw`SELECT set_config('app.workspace_actor_id', ${users.learner}, true)`
        expect(await usage(ws.id)).toEqual([])
      })
      await admin.preparation.delete({ where: { id: journey.id } })
      expect((await get()).body.learners[0]).toMatchObject({ elevate: 1, interviews: 1, replay: 1, prepare: 0, practices: 3 })
      expect((await get()).body.features.some((r: { feature: string }) => r.feature === 'prepare')).toBe(false)
    } finally {
      await admin.preparation.deleteMany({ where: { workspaceId: beta, title: 'SECRET-FOREIGN' } })
      await admin.workspace.delete({ where: { id: ws.id } })
    }
  })

  it('reports and exports best valid scores and distinct scored attempts, while preserving filters, privacy and zero scores', async () => {
    const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'Best scores', slug: `${tag}-scores`, timeZone: tz } })
    const scoreValues = (value: number) => ({ scores: { clarity: value, confidence: value, engagement: value, structure: value, conciseness: value, pacing: 10 }, privateCanary: 'SECRET-SCORE-PAYLOAD' })
    const ids: string[] = []
    try {
      for (const [who, role] of [['owner', 'OWNER'], ['learner', 'LEARNER'], ['second', 'LEARNER']] as const) {
        members[`${ws.id}:${who}`] = (await admin.workspaceMember.create({ data: { workspaceId: ws.id, userId: users[who], role, state: 'ACTIVE', acceptedAt: new Date() } })).id
      }
      const elevate = async (value: number | null, day = '2026-11-01T11:00:00Z', overrides: Record<string, unknown> = {}) => {
        const session = await admin.session.create({ data: { workspaceId: ws.id, workspaceKind: 'ORGANIZATION', userId: users.learner,
          module: 'elevate', startedAt: at(day), endedAt: at('2026-11-03T06:00:00Z'), ...overrides } })
        ids.push(session.id)
        if (value !== null) await admin.sessionMetrics.create({ data: { sessionId: session.id, skillScores: scoreValues(value) } })
        return session.id
      }
      await elevate(8.2)
      await elevate(8.2, '2026-11-02T12:00:00Z') // same score: latest organization day wins
      await elevate(6.5)
      await elevate(null)
      await elevate(10, undefined, { endedAt: null }) // unfinished: counts as attempt, never scored
      await elevate(10, undefined, { discardedAt: new Date(), deletionStatus: 'pending' })
      await elevate(10, '2026-09-01T00:00:00Z')
      await elevate(10, undefined, { userId: users.owner })
      await elevate(10, undefined, { workspaceId: beta })
      const zeroId = await elevate(0, undefined, { userId: users.second })
      const segments = [{ speaker: 'Learner', text: Array.from({ length: 50 }, (_, i) => `SECRET-WORD-${i}`).join(' ') }]
      const revision = transcriptRevision(segments)
      const selection = { speaker: 'Learner', transcriptRevision: revision, recordingSignature: null, revision: 'confirmed-1', provenance: 'user_confirmed' }
      const evidence = { version: 'replay-delivery-v1', recording: null, transcriptRevision: revision, transcriptSource: 'pasted', words: null, supplementaryTranscript: null, analysisSelectionRevision: 'confirmed-1' }
      const replayIds: string[] = []
      for (const value of [7.8, 6.9, 7.2]) {
        const replay = await admin.replaySession.create({ data: { workspaceId: ws.id, workspaceKind: 'ORGANIZATION', userId: users.learner,
          meetingType: 'standup', userRole: 'host', status: 'completed', learnerSelection: selection, createdAt: at('2026-11-01T11:00:00Z'),
          result: { create: { transcriptText: 'SECRET-TRANSCRIPT', structuredTranscript: segments, transcriptionSource: 'pasted', overallScore: 10,
            skillScores: scoreValues(value), deliveryEvidence: evidence } } } })
        replayIds.push(replay.id)
      }
      await admin.progressPulse.createMany({ data: ids.slice(0, 2).flatMap(sessionId => [
        { workspaceId: ws.id, workspaceKind: 'ORGANIZATION' as const, userId: users.learner, sessionId, source: 'elevate', skill: 'clarity', score: 8, recordedAt: at('2026-11-01T11:00:00Z') },
        { workspaceId: ws.id, workspaceKind: 'ORGANIZATION' as const, userId: users.learner, sessionId, source: 'elevate', skill: 'confidence', score: 6, recordedAt: at('2026-11-01T11:00:00Z') },
      ]) })
      const pulse = await api.get(`/api/workspaces/current/admin/progress-pulse?${range}`).set(token(ws.id, 'owner'))
      expect(pulse.body.learners[0]).toMatchObject({ samples: 4, scoredSessions: 2, average: 7, strongestSkill: { skill: 'clarity', average: 8 }, focusSkill: { skill: 'confidence', average: 6 } })
      const get = (extra = '') => api.get(`/api/workspaces/current/admin/feature-usage?${range}${extra}`).set(token(ws.id, 'owner'))
      const response = await get()
      expect(response.status).toBe(200)
      const row = response.body.learners.find((r: { memberId: string }) => r.memberId === members[`${ws.id}:learner`])
      expect(row).toMatchObject({ elevate: 5, replay: 3, scores: {
        elevate: { bestScore: 8.2, scoredAttempts: 3, bestAttemptDay: '2026-11-03' },
        replay: { bestScore: 7.8, scoredAttempts: 3, bestAttemptDay: '2026-11-02' },
      } })
      expect(response.body.learners.find((r: { memberId: string }) => r.memberId === members[`${ws.id}:second`]).scores.elevate).toMatchObject({ bestScore: 0, scoredAttempts: 1 })
      expect(JSON.stringify(response.body)).not.toContain('SECRET')
      const drill = (product: string, extra = '', who = 'owner') => api.get(`/api/workspaces/current/admin/practice-attempts?${range}&learner=${members[`${ws.id}:learner`]}&product=${product}${extra}`).set(token(ws.id, who))
      const attempts = await drill('elevate')
      expect(attempts.status).toBe(200)
      expect(attempts.body.items).toHaveLength(5)
      expect(attempts.body.items.map((r: {id: string}) => r.id).sort()).toEqual(ids.slice(0, 5).sort())
      expect(JSON.stringify(attempts.body)).not.toContain('SECRET')
      expect(attempts.body.items.every((r: object) => Object.keys(r).sort().join(',') === 'day,id,name,score,status')).toBe(true)
      const best = await drill('elevate', '&best=true')
      expect(best.status).toBe(200)
      expect(best.body.bestAttemptId).toBe(ids[1])
      expect(best.body.items).toEqual([expect.objectContaining({ id: ids[1], score: 8.2, day: '2026-11-03' })])
      const replayBest = await drill('replay', '&best=true')
      expect(replayBest.status).toBe(200)
      expect(replayBest.body.items).toEqual([expect.objectContaining({ id: replayIds[0], score: 7.8 })])
      expect((await drill('interviews', '&best=true')).status).toBe(400)
      expect((await drill('elevate', '', 'learner')).status).toBe(403)
      expect((await api.get(`/api/workspaces/current/admin/practice-attempts?${range}&learner=${members[`${alpha}:learner`]}&product=elevate`).set(token(ws.id, 'owner'))).status).toBe(404)

      const selected = await get(`&learner=${members[`${ws.id}:learner`]}&product=replay`)
      expect(selected.body.learners[0].scores).toMatchObject({ elevate: { bestScore: null, scoredAttempts: 0 }, replay: { bestScore: 7.8, scoredAttempts: 3 } })
      expect((await get(`&learner=${members[`${alpha}:learner`]}`)).status).toBe(404)
      const workbookResponse = await api.get(`/api/workspaces/current/admin/feature-usage/export.xlsx?${range}`).set(token(ws.id, 'owner')).buffer(true).parse(binary)
      expect(workbookResponse.status).toBe(200)
      const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(workbookResponse.body)
      const sheet = workbook.getWorksheet('By learner')!
      expect(sheet.getRow(2).getCell(6).value).toBe(5)
      expect(sheet.getRow(2).getCell(7).value).toBe(8.2)
      expect(sheet.getRow(2).getCell(8).value).toBe(3)
      expect(sheet.getRow(2).getCell(13).value).toBe(7.8)
      expect(sheet.getRow(2).getCell(14).value).toBe(3)
      expect(sheet.getRow(3).getCell(7).value).toBe(0)
      for (const col of [6, 7, 8, 12, 13, 14]) expect(sheet.getRow(2).getCell(col).type).toBe(ExcelJS.ValueType.Number)
      expect(JSON.stringify(workbook.model)).not.toContain('SECRET')
      // Changing the selected speaker invalidates the top score without removing its attempt.
      await admin.replaySession.update({ where: { id: replayIds[0] }, data: { learnerSelection: { ...selection, revision: 'changed' } } })
      expect((await get()).body.learners[0].scores.replay).toMatchObject({ bestScore: 7.2, scoredAttempts: 2 })
      expect((await drill('replay', '&best=true')).body.items[0]).toMatchObject({ id: replayIds[2], score: 7.2 })
      await admin.replaySession.update({ where: { id: replayIds[2] }, data: { status: 'processing' } })
      expect((await get()).body.learners[0].scores.replay).toMatchObject({ bestScore: 6.9, scoredAttempts: 1 })
      // Scores must reflect current stored analyses, not a cached maximum or repeated-analysis count.
      await admin.sessionMetrics.update({ where: { sessionId: ids[0] }, data: { skillScores: scoreValues(5) } })
      await admin.sessionMetrics.update({ where: { sessionId: ids[1] }, data: { skillScores: scoreValues(4) } })
      expect((await get()).body.learners[0].scores.elevate).toMatchObject({ bestScore: 6.5, scoredAttempts: 3 })
      await admin.session.update({ where: { id: ids[2] }, data: { discardedAt: new Date(), deletionStatus: 'pending' } })
      expect((await get()).body.learners[0].scores.elevate).toMatchObject({ bestScore: 5, scoredAttempts: 2 })
      await admin.sessionMetrics.update({ where: { sessionId: zeroId }, data: { skillScores: { scores: { clarity: 0 } } } })
      expect((await get()).body.learners.find((r: { memberId: string }) => r.memberId === members[`${ws.id}:second`]).scores.elevate).toMatchObject({ bestScore: null, scoredAttempts: 0 })
      expect((await api.get(`/api/workspaces/current/admin/feature-usage?${range}`).set(token(ws.id, 'learner'))).status).toBe(403)
      await admin.workspaceMember.update({ where: { id: members[`${ws.id}:owner`] }, data: { role: 'LEARNER' } })
      expect((await get()).status).toBe(403)
    } finally {
      await admin.session.deleteMany({ where: { id: { in: ids } } })
      await admin.workspace.delete({ where: { id: ws.id } })
    }
  })

  it('exports scored learners beyond the 500-row preview and reads all score batches', async () => {
    const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'Scored export', slug: `${tag}-scored-export`, timeZone: tz, enrollmentSettings: { fields: [{id:'branch',label:'Branch',type:'text'}, {id:'semester',label:'Semester',type:'text'}],email:{} } } })
    const userIds = Array.from({ length: 501 }, (_, i) => `${tag}-scored-${String(i).padStart(4, '0')}`)
    try {
      members[`${ws.id}:owner`] = (await admin.workspaceMember.create({ data: { workspaceId: ws.id, userId: users.owner, role: 'OWNER', state: 'ACTIVE', acceptedAt: new Date() } })).id
      await admin.user.createMany({ data: userIds.map(id => ({ id, email: `${id}@example.invalid`, firstName: id, emailVerified: true })) })
      await admin.workspaceMember.createMany({ data: userIds.map(userId => ({ workspaceId: ws.id, userId, role: 'LEARNER', state: 'ACTIVE', acceptedAt: new Date(), enrollmentResponses: {branch:'CS',semester:'5'} })) })
      await admin.session.createMany({ data: userIds.map(userId => ({ id: `${userId}-session`, workspaceId: ws.id, workspaceKind: 'ORGANIZATION', userId, module: 'elevate',
        startedAt: at('2026-11-01T11:00:00Z'), endedAt: at('2026-11-01T12:00:00Z') })) })
      await admin.sessionMetrics.createMany({ data: userIds.map((userId, i) => ({ sessionId: `${userId}-session`, skillScores: {
        scores: Object.fromEntries(['clarity', 'confidence', 'engagement', 'structure', 'conciseness'].map(skill => [skill, i === 500 ? 9.9 : 8.2])),
      } })) })
      const page = await api.get(`/api/workspaces/current/admin/feature-usage?${range}`).set(token(ws.id, 'owner'))
      expect(page.status).toBe(200)
      expect(page.body).toMatchObject({ totalLearners: 501, learnersTruncated: true })
      expect(page.body.learners).toHaveLength(500)
      expect(page.body.learners.every((r: { scores: { elevate: { bestScore: number; scoredAttempts: number } } }) => r.scores.elevate.bestScore === 8.2 && r.scores.elevate.scoredAttempts === 1)).toBe(true)
      const exported = await api.get(`/api/workspaces/current/admin/feature-usage/export.xlsx?${range}`).set(token(ws.id, 'owner')).buffer(true).parse(binary)
      expect(exported.status).toBe(200)
      const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(exported.body)
      const sheet = workbook.getWorksheet('By learner')!
      expect(sheet.rowCount).toBe(502)
      expect(sheet.getRow(502).getCell(4).value).toBe('CS')
      expect(sheet.getRow(502).getCell(5).value).toBe('5')
      expect(sheet.getRow(502).getCell(7).value).toBe(9.9)
      expect(sheet.getRow(502).getCell(8).value).toBe(1)
    } finally {
      await admin.workspace.delete({ where: { id: ws.id } })
      await admin.user.deleteMany({ where: { id: { in: userIds } } })
    }
  }, 60000)

  it('exports only tenant-local current Branch and Semester answers in both learner reports', async () => {
    const ws = await admin.workspace.create({data:{kind:'ORGANIZATION',name:'Export profiles',slug:`${tag}-export-profiles`,timeZone:tz,enrollmentSettings:{fields:[
      {id:'school_branch',label:'Branch',type:'dropdown',options:['CS','ECE'],filterable:true},
      {id:'old_semester',label:'Semester',type:'text'},
      {id:'academic_stage',label:'Current Semister',type:'dropdown',options:['3','5'],filterable:true},
      {id:'private_note',label:'Private note',type:'text'},
    ],email:{}}}})
    try {
      for(const [who,role,answers] of [
        ['owner','OWNER',{school_branch:'OWNER-SECRET',academic_stage:'OWNER-SECRET'}],
        ['learner','LEARNER',{school_branch:'CS',academic_stage:'3',old_semester:'HISTORICAL-SECRET',private_note:'PRIVATE-SECRET'}],
        ['second','LEARNER',{school_branch:'',academic_stage:null,private_note:'PRIVATE-SECRET'}],
      ] as const){members[`${ws.id}:${who}`]=(await admin.workspaceMember.create({data:{workspaceId:ws.id,userId:users[who],role,state:'ACTIVE',acceptedAt:new Date(),enrollmentResponses:answers}})).id}
      await admin.progressPulse.createMany({data:['learner','second'].map((who,i)=>({workspaceId:ws.id,workspaceKind:'ORGANIZATION' as const,userId:users[who],source:'elevate',skill:'clarity',score:8-i,recordedAt:at('2026-11-01T11:00:00Z')}))})
      const download=async(report:string,extra='')=>{const response=await api.get(`/api/workspaces/current/admin/${report}/export.xlsx?${range}${extra}`).set(token(ws.id,'owner'));return response}
      const read=async(report:string,extra='')=>{const response=await api.get(`/api/workspaces/current/admin/${report}/export.xlsx?${range}${extra}`).set(token(ws.id,'owner')).buffer(true).parse(binary);expect(response.status).toBe(200);const book=new ExcelJS.Workbook();await book.xlsx.load(response.body);return book}
      for(const report of ['feature-usage','progress-pulse']){
        const book=await read(report),sheet=book.getWorksheet('By learner')!;
        expect([1,2,3,4,5].map(i=>sheet.getRow(1).getCell(i).value)).toEqual([report==='feature-usage'?'Learner':'Name','Email','Role','Branch','Semester'])
        const learner=sheet.getRows(2,2)!.find(r=>r.getCell(2).value===`${tag}-learner@example.invalid`)!,second=sheet.getRows(2,2)!.find(r=>r.getCell(2).value===`${tag}-second@example.invalid`)!;
        expect(learner.getCell(4).value).toBe('CS');expect(learner.getCell(5).value).toBe('3')
        expect(second.getCell(4).value).toBeNull();expect(second.getCell(5).value).toBeNull()
        expect(sheet.views[0]).toMatchObject({state:'frozen',xSplit:5,ySplit:1})
        expect(JSON.stringify(book.model)).not.toContain('SECRET')
        const filtered=(await read(report,'&field=school_branch:CS')).getWorksheet('By learner')!;expect(filtered.rowCount).toBe(2);expect(filtered.getRow(2).getCell(4).value).toBe('CS')
        if(report==='feature-usage')expect(learner.getCell(6).value).toBe(0);else expect(learner.getCell(6).value).toBe(8)
        expect((await api.get(`/api/workspaces/current/admin/${report}/export.xlsx?${range}`).set(token(ws.id,'learner'))).status).toBe(403)
      }
      await admin.workspaceMember.update({where:{id:members[`${ws.id}:learner`]},data:{enrollmentResponses:{school_branch:'=1+1',academic_stage:'5'}}})
      const changed=(await read('feature-usage')).getWorksheet('By learner')!;const learner=changed.getRows(2,2)!.find(r=>r.getCell(2).value===`${tag}-learner@example.invalid`)!;
      expect(learner.getCell(4).value).toBe('=1+1');expect(learner.getCell(4).type).toBe(ExcelJS.ValueType.String);expect(learner.getCell(5).value).toBe('5')
      expect((await download('feature-usage',`&learner=${members[`${alpha}:learner`]}`)).status).toBe(404)
    }finally{await admin.workspace.delete({where:{id:ws.id}})}
  })

  it('compares shared skills within a product and opens exactly the filtered Pulse sessions', async () => {
    const ws = await admin.workspace.create({ data: { kind: 'ORGANIZATION', name: 'Pulse progress', slug: `${tag}-progress`, timeZone: tz } })
    try {
      for (const [who, role] of [['owner', 'OWNER'], ['learner', 'LEARNER'], ['second', 'LEARNER']] as const) {
        members[`${ws.id}:${who}`] = (await admin.workspaceMember.create({ data: { workspaceId: ws.id, userId: users[who], role, state: 'ACTIVE', acceptedAt: new Date() } })).id
      }
      const owner = { workspaceId: ws.id, workspaceKind: 'ORGANIZATION' as const, userId: users.learner }
      const e1 = await admin.session.create({data:{...owner,module:'elevate',startedAt:at('2026-09-01T00:00:00Z'),endedAt:at('2026-09-01T00:05:00Z')}})
      const e2 = await admin.session.create({data:{...owner,module:'elevate',endedAt:at('2026-11-03T00:05:00Z')}})
      const r1 = await admin.replaySession.create({data:{...owner,meetingType:'standup',userRole:'host',status:'completed'}})
      const r2 = await admin.replaySession.create({data:{...owner,meetingType:'standup',userRole:'host',status:'completed'}})
      const ratings = (source: string, sessionId: string, recordedAt: Date, values: Record<string, number>) => Object.entries(values).map(([skill,score])=>({...owner,source,sessionId,recordedAt,skill,score}))
      await admin.progressPulse.createMany({data:[
        ...ratings('elevate',e1.id,at('2026-11-01T11:00:00Z'),{clarity:6,confidence:7,pacing:10}),
        ...ratings('elevate',e2.id,at('2026-11-02T12:00:00Z'),{clarity:7,confidence:8}),
        ...ratings('replay',r1.id,at('2026-11-01T11:00:00Z'),{clarity:8}),
        ...ratings('replay',r2.id,at('2026-11-02T12:00:00Z'),{confidence:7}),
      ]})
      const query = `${range}&learner=${members[`${ws.id}:learner`]}`
      const pulse = () => api.get(`/api/workspaces/current/admin/progress-pulse?${query}`).set(token(ws.id,'owner'))
      const list = (extra='') => api.get(`/api/workspaces/current/admin/progress-pulse/sessions?${query}${extra}`).set(token(ws.id,'owner'))
      const progress = await pulse()
      expect(progress.status).toBe(200)
      expect(progress.body.learners[0]).toMatchObject({scoredSessions:4,progress:[
        {source:'elevate',change:1,sessions:2,comparableSkills:2},
        {source:'replay',change:null,sessions:2,comparableSkills:0},
      ]})
      const sessions = await list()
      expect(sessions.status).toBe(200)
      expect(sessions.body.items).toHaveLength(4)
      expect(sessions.body.items.find((r:{id:string})=>r.id===e1.id)).toMatchObject({source:'elevate',available:true,day:'2026-11-02',samples:3})
      expect(Object.keys(sessions.body.items[0]).sort()).toEqual(['available','day','id','name','samples','score','source','status'])
      const clarity = await list('&skill=clarity&product=elevate')
      expect(clarity.body.items).toHaveLength(2)
      expect(clarity.body.items.every((r:{samples:number;source:string})=>r.samples===1&&r.source==='elevate')).toBe(true)
      expect((await list('&skill=pacing')).body.items).toHaveLength(1)
      const onlyOne = await api.get(`/api/workspaces/current/admin/progress-pulse?${query}&skill=pacing`).set(token(ws.id,'owner'))
      expect(onlyOne.body.learners[0].progress).toEqual([{source:'elevate',change:null,sessions:1,comparableSkills:1}])
      await admin.progressPulse.updateMany({where:{workspaceId:ws.id,sessionId:e2.id,skill:'clarity'},data:{score:5}})
      await admin.progressPulse.updateMany({where:{workspaceId:ws.id,sessionId:e2.id,skill:'confidence'},data:{score:6}})
      expect((await pulse()).body.learners[0].progress[0]).toMatchObject({source:'elevate',change:-1,comparableSkills:2})

      expect((await list('&product=interviews')).status).toBe(400)
      expect((await list('&after=not-a-cursor')).status).toBe(400)
      expect((await api.get(`/api/workspaces/current/admin/progress-pulse/sessions?${query}`).set(token(ws.id,'learner'))).status).toBe(403)
      expect((await api.get(`/api/workspaces/current/admin/progress-pulse/sessions?${range}&learner=${members[`${alpha}:learner`]}`).set(token(ws.id,'owner'))).status).toBe(404)
      // One source remains in the aggregate history, but its tombstoned practice cannot be opened.
      await admin.session.update({where:{id:e1.id},data:{discardedAt:new Date(),deletionStatus:'pending'}})
      expect((await list()).body.items.find((r:{id:string})=>r.id===e1.id)).toMatchObject({available:false,status:'Unavailable',name:null})
      const ids = Array.from({length:52},(_,i)=>`${tag}-pulse-page-${String(i).padStart(3,'0')}`)
      await admin.session.createMany({data:ids.map(id=>({...owner,id,module:'elevate',endedAt:new Date()}))})
      await admin.progressPulse.createMany({data:ids.flatMap(id=>ratings('elevate',id,at('2026-11-02T12:00:00Z'),{clarity:7}))})
      const page=await list(); expect(page.body.items).toHaveLength(50); expect(page.body.nextCursor).toBeTruthy()
      const next=await list('&after='+encodeURIComponent(page.body.nextCursor));expect(next.status).toBe(200);expect(next.body.items).toHaveLength(6);expect(next.body.nextCursor).toBeNull()
      expect(next.body.items.every((r:{source:string;id:string})=>!page.body.items.some((p:{source:string;id:string})=>p.id===r.id&&p.source===r.source))).toBe(true)
    } finally { await admin.workspace.delete({where:{id:ws.id}}) }
  })

  it('paginates metadata drill-down without leaking other learners or ignoring field filters', async () => {
    const ids = Array.from({length: 52}, (_, i) => `${tag}-drill-${String(i).padStart(3, '0')}`)
    await admin.session.createMany({ data: ids.map(id => ({ id, workspaceId: alpha, workspaceKind: 'ORGANIZATION' as const, userId: users.learner, module: 'elevate', startedAt: at('2026-11-01T11:00:00Z') })) })
    try {
      const path = `/api/workspaces/current/admin/practice-attempts?${range}&learner=${members[`${alpha}:learner`]}&product=elevate`
      const page = await api.get(path).set(token(alpha, 'owner'))
      expect(page.status).toBe(200)
      expect(page.body.items).toHaveLength(50)
      const next = await api.get(`${path}&after=${page.body.nextCursor}`).set(token(alpha, 'owner'))
      expect(next.status).toBe(200)
      expect(next.body.items.length).toBeGreaterThan(0)
      expect(next.body.items.every((r: {id: string}) => !page.body.items.some((p: {id: string}) => p.id === r.id))).toBe(true)
      expect(next.body.nextCursor).toBeNull()
      expect((await api.get(`${path}&field=department:ECE`).set(token(alpha, 'owner'))).status).toBe(404)
    } finally { await admin.session.deleteMany({ where: { id: {in: ids} } }) }
  })

  it('reports Pulse, usage and overview without raw content', async () => {
    const pulse = await api.get(`/api/workspaces/current/admin/progress-pulse?${range}`).set(token(alpha, 'admin'))
    expect(pulse.body.skills).toEqual([{ skill: 'clarity', average: 7, samples: 2, learners: 1 }, { skill: 'pacing', average: 4, samples: 1, learners: 1 }])
    expect(pulse.body.learners[0]).toMatchObject({ samples: 2, scoredSessions: 0, strongestSkill: { skill: 'clarity', average: 7 }, focusSkill: { skill: 'clarity', average: 7 } })
    expect(pulse.body.days.map((d: { average: number | null }) => d.average)).toEqual([null, 6, 6])
    expect((await api.get(`/api/workspaces/current/admin/progress-pulse?${range}&product=interviews`).set(token(alpha, 'admin'))).status).toBe(400)
    const usage = await api.get(`/api/workspaces/current/admin/feature-usage?${range}`).set(token(alpha, 'admin'))
    expect(usage.body.features).toEqual([{ feature: 'elevate', practices: 2, learners: 2 }, { feature: 'interviews', practices: 1, learners: 1 }, { feature: 'replay', practices: 1, learners: 1 }])
    expect(usage.body.days[1]).toMatchObject({ day: '2026-11-02', elevate: 1 })
    const overview = await api.get(`/api/workspaces/current/admin/overview?${range}`).set(token(alpha, 'owner'))
    expect(overview.body).toMatchObject({ members: { active: 4, invited: 0, suspended: 0 }, activeLearners: 2,
      activity: { elevate: 2, replay: 1, interviews: 1 }, evaluations: { used: 0 }, voice: { inUse: 0 } })
    for (const body of [pulse.body, usage.body, overview.body]) expect(JSON.stringify(body)).not.toMatch(/SECRET/)
  })

  it('lists only this organization feedback without session links', async () => {
    const alphaFeedback = await api.get('/api/workspaces/current/admin/feedback').set(token(alpha, 'admin'))
    expect(alphaFeedback.body.items.map((row: { body: string }) => row.body)).toEqual(['Alpha feedback body'])
    expect(alphaFeedback.body.items[0].learner).toMatchObject({ memberId: members[`${alpha}:learner`] })
    expect(JSON.stringify(alphaFeedback.body)).not.toMatch(/SECRET-URL|sessionUrl|sessionId/)
    const betaFeedback = await api.get('/api/workspaces/current/admin/feedback').set(token(betaId(), 'betaOwner'))
    expect(betaFeedback.body.items.map((row: { body: string }) => row.body)).toEqual(['Beta feedback body'])
  })

  it('pages and searches members', async () => {
    const extra = await Promise.all(Array.from({ length: 50 }, (_, i) => admin.user.create({ data: { email: `${tag}-bulk${i}@example.invalid`, emailVerified: true } })))
    extra.forEach((u, i) => { users[`bulk${i}`] = u.id })
    await admin.workspaceMember.createMany({ data: extra.map(u => ({ workspaceId: alpha, userId: u.id, role: 'LEARNER' as const, state: 'INVITED' as const })) })
    const first = await api.get('/api/workspaces/current/members').set(token(alpha, 'owner'))
    expect(first.body).toMatchObject({ total: 54 }); expect(first.body.items).toHaveLength(50)
    const second = await api.get(`/api/workspaces/current/members?after=${first.body.nextCursor}`).set(token(alpha, 'owner'))
    expect(second.body.items).toHaveLength(4); expect(second.body.nextCursor).toBeNull()
    const found = await api.get(`/api/workspaces/current/members?q=${tag}-second`).set(token(alpha, 'owner'))
    expect(found.body.items.map((m: { id: string }) => m.id)).toEqual([members[`${alpha}:second`]])
    expect((await api.get('/api/workspaces/current/members?state=INVITED').set(token(alpha, 'owner'))).body.total).toBe(50)
    await admin.workspaceMember.deleteMany({ where: { workspaceId: alpha, state: 'INVITED' } })
  })

  it('binds AI Analytics learners to this workspace, runs only allowlisted plans and keeps saved plans per organization', async () => {
    const plan = { version: 1, title: 'LEARNER_1 progress', report: 'progress_pulse', days: 30, product: null, skill: null, learner: 'LEARNER_1', explanation: 'Pulse for LEARNER_1' }
    model.complete.mockResolvedValueOnce(JSON.stringify({ status: 'ready', plan }))
    const email = `${tag}-learner@example.invalid`
    const interpreted = await api.post('/api/workspaces/current/admin/analytics/interpret').set(token(alpha, 'owner')).send({ question: `How is ${email} doing?` })
    expect(interpreted.status).toBe(200)
    expect(model.complete.mock.calls[0][0]).not.toContain(email)
    expect(model.complete.mock.calls[0][0]).toContain('AVAILABLE LEARNER: LEARNER_1')
    expect(interpreted.body).toMatchObject({ status: 'ready', plan: { report: 'progress_pulse', learnerMemberId: members[`${alpha}:learner`], title: 'Learner progress' } })

    // A member of another organization (or nobody) cannot be bound, and the model is never called.
    const calls = model.complete.mock.calls.length
    const foreign = await api.post('/api/workspaces/current/admin/analytics/interpret').set(token(alpha, 'owner')).send({ question: `How is ${tag}-betaOwner@example.invalid doing?` })
    expect(foreign.body.status).toBe('choose_learner'); expect(model.complete.mock.calls.length).toBe(calls)
    model.complete.mockResolvedValueOnce('SELECT * FROM "Session"')
    expect((await api.post('/api/workspaces/current/admin/analytics/interpret').set(token(alpha, 'owner')).send({ question: 'Everything' })).status).toBe(422)
    model.complete.mockResolvedValueOnce(JSON.stringify({ status: 'ready', plan }))
    expect((await api.post('/api/workspaces/current/admin/analytics/interpret').set(token(alpha, 'owner')).send({ question: 'How is my best learner doing?' })).status).toBe(422)

    const run = await api.post('/api/workspaces/current/admin/analytics/run').set(token(alpha, 'owner')).send({ question: `How is ${email} doing?`, plan: interpreted.body.plan })
    expect(run.status).toBe(200)
    expect(run.body.result.data.learners).toEqual([expect.objectContaining({ memberId: members[`${alpha}:learner`], average: 7 })])
    expect(run.body.savedQuery.question).toBe('How is [learner] doing?')
    expect(await admin.workspaceAudit.count({ where: { workspaceId: alpha, action: 'analytics_individual_viewed', subjectId: members[`${alpha}:learner`] } })).toBe(1)
    // A plan with a member id from another workspace fails as not found.
    expect((await api.post('/api/workspaces/current/admin/analytics/run').set(token(alpha, 'owner'))
      .send({ plan: { ...interpreted.body.plan, learnerMemberId: members[`${beta}:learner`] } })).status).toBe(404)
    expect((await api.post('/api/workspaces/current/admin/analytics/run').set(token(alpha, 'owner'))
      .send({ plan: { ...interpreted.body.plan, report: 'transcripts' } })).status).toBe(400)

    const id = run.body.savedQuery.id
    expect((await api.get('/api/workspaces/current/admin/analytics/saved').set(token(alpha, 'admin'))).body.items.map((q: { id: string }) => q.id)).toEqual([id])
    expect((await api.get('/api/workspaces/current/admin/analytics/saved').set(token(betaId(), 'betaOwner'))).body.items).toEqual([])
    expect((await api.post(`/api/workspaces/current/admin/analytics/saved/${id}/run`).set(token(betaId(), 'betaOwner'))).status).toBe(404)
    expect((await api.patch(`/api/workspaces/current/admin/analytics/saved/${id}`).set(token(alpha, 'admin')).send({ pinned: true })).body.pinned).toBe(true)
    expect((await api.post(`/api/workspaces/current/admin/analytics/saved/${id}/run`).set(token(alpha, 'admin'))).status).toBe(200)
    await admin.workspaceAnalyticsQuery.update({ where: { id }, data: { plan: { ...interpreted.body.plan, report: 'raw_sql' } } })
    expect((await api.post(`/api/workspaces/current/admin/analytics/saved/${id}/run`).set(token(alpha, 'admin'))).status).toBe(400)
    expect((await api.delete(`/api/workspaces/current/admin/analytics/saved/${id}`).set(token(betaId(), 'betaOwner'))).status).toBe(404)
    expect((await api.delete(`/api/workspaces/current/admin/analytics/saved/${id}`).set(token(alpha, 'admin'))).status).toBe(200)
  })

  it('calls the analytics model outside the workspace lock and rechecks membership before returning', async () => {
    const plan = { version: 1, title: 'Overview', report: 'overview', days: 30, product: null, skill: null, learner: null, explanation: 'Totals' }
    let release!: (value: string) => void
    const held = new Promise<string>(resolve => { release = resolve })
    model.complete.mockImplementationOnce(() => held)
    const pending = api.post('/api/workspaces/current/admin/analytics/interpret').set(token(alpha, 'owner')).send({ question: 'Show overview' })
    const started = Date.now()
    const mutated = await api.patch(`/api/workspaces/current/members/${members[`${alpha}:second`]}`).set(token(alpha, 'owner')).send({ state: 'SUSPENDED' })
    expect(mutated.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(2_000)
    await api.patch(`/api/workspaces/current/members/${members[`${alpha}:second`]}`).set(token(alpha, 'owner')).send({ state: 'ACTIVE' })
    release(JSON.stringify({ status: 'ready', plan }))
    expect((await pending).status).toBe(200)

    let releaseAfter!: (value: string) => void
    const afterSuspend = new Promise<string>(resolve => { releaseAfter = resolve })
    model.complete.mockImplementationOnce(() => afterSuspend)
    const stale = api.post('/api/workspaces/current/admin/analytics/interpret').set(token(alpha, 'admin')).send({ question: 'Show overview again' })
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:admin`] }, data: { state: 'SUSPENDED' } })
    releaseAfter(JSON.stringify({ status: 'ready', plan }))
    expect((await stale).status).toBe(403)
    await admin.workspaceMember.update({ where: { id: members[`${alpha}:admin`] }, data: { state: 'ACTIVE' } })
  })

  it('lets platform staff read explicit all-workspace practice totals without raw learner rows', async () => {
    const { loadPlatformPracticeTotals } = await import('../src/analytics/platformPracticeTotals')
    const all = await loadPlatformPracticeTotals(users.staff, null)
    expect(all.scope).toEqual({ kind: 'platform', workspaceId: null, practice: 'all-workspaces' })
    expect(all.totals.elevateTotal).toBeGreaterThanOrEqual(4)
    const filtered = await loadPlatformPracticeTotals(users.staff, alpha)
    expect(filtered.scope).toEqual({ kind: 'platform', workspaceId: alpha, practice: 'workspace' })
    expect(filtered.totals.elevateTotal).toBeGreaterThanOrEqual(2)
    expect(filtered.totals.elevateTotal).toBeLessThan(all.totals.elevateTotal)
    await expect(loadPlatformPracticeTotals(users.owner, null)).rejects.toMatchObject({ code: 'PLATFORM_ADMIN_REQUIRED' })
    const empty = await scopes.runWithDataScope({
      actorId: users.learner, workspaceId: alpha, membershipId: members[`${alpha}:learner`],
      role: 'LEARNER', slug: '', timeZone: tz, features: {}, origin: 'request',
    }, () => db.$queryRaw<unknown[]>`SELECT * FROM public.platform_practice_totals(NULL)`)
    expect(empty).toEqual([])
  })

  it('accepts organization feedback only where enabled, numbers it globally and stores attachments under the workspace', async () => {
    const learnerHeaders = (workspaceId: string | null) => ({ Authorization: `Bearer ${signToken({ userId: users.learner, email: `${tag}-learner@example.invalid`, role: 'USER' })}`,
      ...(workspaceId ? { 'x-spasht-workspace': signWorkspaceToken({ userId: users.learner, workspaceId, membershipId: members[`${workspaceId}:learner`] }) } : {}) })
    const submit = (workspaceId: string | null, body: string) => api.post('/api/feedback').set(learnerHeaders(workspaceId))
      .field('body', body).attach('attachments', Buffer.from('screenshot'), { filename: 'shot.png', contentType: 'image/png' })
    expect((await submit(alpha, 'Blocked')).status).toBe(403)
    readiness.feedback = true
    await admin.workspaceFeature.create({ data: { workspaceId: alpha, feature: 'feedback', entitled: true, enabled: true } })
    const org = await submit(alpha, 'Organization feedback')
    expect(org.status).toBe(201)
    const personal = await submit(null, 'Personal feedback')
    expect(personal.status).toBe(201)
    expect(org.body.feedback.feedbackNumber).toMatch(/^FB-\d{5,}$/)
    expect(personal.body.feedback.feedbackNumber).not.toBe(org.body.feedback.feedbackNumber)
    const stored = await admin.userFeedbackAttachment.findFirstOrThrow({ where: { feedbackId: org.body.feedback.id } })
    expect(stored.storedPath.startsWith(path.join(uploads, 'workspaces', alpha, 'feedback') + path.sep)).toBe(true)
    const personalFile = await admin.userFeedbackAttachment.findFirstOrThrow({ where: { feedbackId: personal.body.feedback.id } })
    expect(personalFile.storedPath.includes(`${path.sep}workspaces${path.sep}`)).toBe(false)
    const attachmentId = stored.id
    expect((await api.get(`/api/feedback/${org.body.feedback.id}/attachments/${attachmentId}`).set(learnerHeaders(alpha))).status).toBe(200)
    expect((await api.get(`/api/feedback/${org.body.feedback.id}/attachments/${attachmentId}`).set(learnerHeaders(null))).status).toBe(404)
    expect((await api.get('/api/feedback/mine').set(learnerHeaders(null))).body.feedback.map((f: { body: string }) => f.body)).not.toContain('Organization feedback')
    const listed = await api.get('/api/workspaces/current/admin/feedback').set(token(alpha, 'owner'))
    expect(listed.body.items.map((row: { body: string }) => row.body)).toEqual(expect.arrayContaining(['Organization feedback']))
    expect(listed.body.items.map((row: { body: string }) => row.body)).not.toContain('Personal feedback')
  })

  it('lets platform staff handle Personal and organization feedback in the platform context only', async () => {
    const staff = { Authorization: `Bearer ${signToken({ userId: users.staff, email: 'staff@example.invalid', role: 'ADMIN' })}` }
    const listed = await api.get('/api/admin/feedback?limit=100').set(staff)
    expect(listed.status).toBe(200)
    const mine = listed.body.feedback.filter((row: { userId: string }) => row.userId === users.learner)
    expect(mine.map((row: { body: string }) => row.body)).toEqual(expect.arrayContaining(['Alpha feedback body', 'Beta feedback body', 'Personal feedback body']))
    const alphaRow = mine.find((row: { body: string }) => row.body === 'Alpha feedback body')
    expect(alphaRow.workspace).toMatchObject({ kind: 'ORGANIZATION', slug: `${tag}-alpha` })
    const before = await admin.user.findUniqueOrThrow({ where: { id: users.learner }, select: { rewardPoints: true } })
    const updated = await api.put(`/api/admin/feedback/${alphaRow.id}`).set(staff).send({ status: 'CONSIDERED' })
    expect(updated.status).toBe(200); expect(updated.body.pointsAwarded).toBe(0)
    expect((await admin.user.findUniqueOrThrow({ where: { id: users.learner }, select: { rewardPoints: true } })).rewardPoints).toBe(before.rewardPoints)
    expect((await api.post(`/api/admin/feedback/${alphaRow.id}/notes`).set(staff).send({ body: 'Thanks' })).status).toBe(201)
    // A forged ADMIN claim for an ordinary account is refused by the database role recheck.
    const forged = { Authorization: `Bearer ${signToken({ userId: users.outsider, email: 'x@example.invalid', role: 'ADMIN' })}` }
    expect((await api.get('/api/admin/feedback').set(forged)).status).toBe(403)
  })

  it('hides staff-only notes from learners and workspace admins, and lets the owner delete Open feedback', async () => {
    readiness.feedback = true
    await admin.workspaceFeature.upsert({
      where: { workspaceId_feature: { workspaceId: alpha, feature: 'feedback' } },
      update: { entitled: true, enabled: true },
      create: { workspaceId: alpha, feature: 'feedback', entitled: true, enabled: true },
    })
    const learnerHeaders = (workspaceId: string | null) => ({
      Authorization: `Bearer ${signToken({ userId: users.learner, email: `${tag}-learner@example.invalid`, role: 'USER' })}`,
      ...(workspaceId ? { 'x-spasht-workspace': signWorkspaceToken({ userId: users.learner, workspaceId, membershipId: members[`${workspaceId}:learner`] }) } : {}),
    })
    const staff = { Authorization: `Bearer ${signToken({ userId: users.staff, email: 'staff@example.invalid', role: 'ADMIN' })}` }
    const created = await api.post('/api/feedback').set(learnerHeaders(alpha)).field('body', 'Delete-me organization note')
    expect(created.status).toBe(201)
    const id = created.body.feedback.id as string
    expect((await api.post(`/api/admin/feedback/${id}/notes`).set(staff).send({ body: 'Visible reply to the learner' })).status).toBe(201)
    expect((await api.post(`/api/admin/feedback/${id}/notes`).set(staff).send({ body: 'Internal triage only', internal: true })).status).toBe(201)

    const mine = await api.get(`/api/feedback/${id}`).set(learnerHeaders(alpha))
    expect(mine.status).toBe(200)
    expect(mine.body.feedback.notes.map((n: { body: string }) => n.body)).toEqual(['Visible reply to the learner'])
    const listed = await api.get('/api/workspaces/current/admin/feedback').set(token(alpha, 'owner'))
    const row = listed.body.items.find((item: { id: string }) => item.id === id)
    expect(row).toMatchObject({ body: 'Delete-me organization note' })
    expect(row).not.toHaveProperty('notes')
    expect(row).not.toHaveProperty('sessionUrl')
    expect(row).not.toHaveProperty('attachments')
    const staffView = await api.get(`/api/admin/feedback/${id}`).set(staff)
    expect(staffView.body.feedback.notes.map((n: { body: string; isAdmin: boolean }) => [n.body, n.isAdmin]))
      .toEqual(expect.arrayContaining([['Visible reply to the learner', true], ['Internal triage only', false]]))

    expect((await api.delete(`/api/feedback/${id}`).set(learnerHeaders(null))).status).toBe(404)
    expect((await api.delete(`/api/feedback/${id}`).set(learnerHeaders(alpha))).status).toBe(204)
    expect((await api.get(`/api/feedback/${id}`).set(learnerHeaders(alpha))).status).toBe(404)
    expect((await api.get('/api/feedback/mine').set(learnerHeaders(alpha))).body.feedback.map((f: { id: string }) => f.id)).not.toContain(id)

    const acknowledged = await api.post('/api/feedback').set(learnerHeaders(alpha)).field('body', 'Already seen')
    await api.put(`/api/admin/feedback/${acknowledged.body.feedback.id}`).set(staff).send({ status: 'ACKNOWLEDGED' })
    expect((await api.delete(`/api/feedback/${acknowledged.body.feedback.id}`).set(learnerHeaders(alpha))).status).toBe(403)
  })

  const betaId = () => beta
})
