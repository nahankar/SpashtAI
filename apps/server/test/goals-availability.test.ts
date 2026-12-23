import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { signToken } from '../src/lib/jwt'
import { runWithDataScope, type DataScope } from '../src/lib/dataScope'

const mocks = vi.hoisted(() => ({ accessible: vi.fn(), transaction: vi.fn() }))
vi.mock('../src/lib/featureFlags', () => ({ isFeatureAccessible: mocks.accessible }))
vi.mock('../src/lib/prisma', () => ({ prisma: { $transaction: mocks.transaction } }))
import { goalsRouter } from '../src/goals/routes'
const token = signToken({ userId: 'learner-a', email: 'learner@example.invalid', role: 'USER' })
function app(scope?: DataScope) {
  const a = express()
  if (scope) a.use((req, _res, next) => { req.dataScope = scope; runWithDataScope(scope, next) })
  a.use('/api/goals', goalsRouter)
  return a
}
beforeEach(() => { vi.resetAllMocks() })
describe('authenticated Goals availability contract', () => {
  it('requires identity authentication', async () => {
    expect((await request(app()).get('/api/goals/availability')).status).toBe(401)
    expect(mocks.accessible).not.toHaveBeenCalled()
  })
  it.each([false, true])('returns 200 with available=%s and no goal data', async available => {
    mocks.accessible.mockResolvedValue(available)
    const result = await request(app()).get('/api/goals/availability').auth(token, { type: 'bearer' })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ available })
    expect(result.headers['cache-control']).toBe('no-store')
    expect(mocks.accessible).toHaveBeenCalledWith('goals', 'learner-a')
    expect(mocks.transaction).not.toHaveBeenCalled()
  })
  it('keeps the existing protected data route denied when availability is false', async () => {
    mocks.accessible.mockResolvedValue(false)
    const a = app()
    expect((await request(a).get('/api/goals/availability').auth(token, { type: 'bearer' })).body).toEqual({ available: false })
    const denied = await request(a).get('/api/goals').auth(token, { type: 'bearer' })
    expect(denied.status).toBe(403)
    expect(denied.body.code).toBe('FEATURE_DISABLED')
    expect(mocks.transaction).not.toHaveBeenCalled()
  })
  it('returns false for a member without the workspace product and keeps data denied', async () => {
    mocks.accessible.mockResolvedValue(true)
    const scope: DataScope = { actorId: 'learner-a', workspaceId: 'workspace-b', membershipId: 'm-b', role: 'LEARNER', slug: 'org', timeZone: 'UTC', features: { goals: false }, origin: 'request' }
    const a = app(scope)
    const result = await request(a).get('/api/goals/availability').auth(token, { type: 'bearer' })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ available: false })
    expect((await request(a).get('/api/goals').auth(token, { type: 'bearer' })).status).toBe(403)
    expect(mocks.transaction).not.toHaveBeenCalled()
  })
})
