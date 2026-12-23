import { Router, type Request, type Response, type NextFunction } from 'express'
import { ZodError } from 'zod'
import { requireAuth } from '../middleware/auth'
import { isFeatureAccessible } from '../lib/featureFlags'
import { requireWorkspaceProduct } from '../workspaces/requestScope'
import { currentDataScope } from '../lib/dataScope'
import { prisma } from '../lib/prisma'
import { WorkspaceError, idSchema } from '../workspaces/contracts'
import * as goals from './service'

/**
 * Learner Goals API (/api/goals). Behind the Goals feature flag (global kill switch, workspace entitlement, member access;
 * Personal needs an individual grant). Every query runs through the scoped prisma proxy, so it only sees the caller's rows
 * in the caller's workspace, and every handler also filters by the caller's id (exact for Personal).
 */
export const goalsRouter = Router()
async function requireGoals(req: Request, res: Response, next: NextFunction) {
  try {
    if (await isFeatureAccessible('goals', req.user?.userId)) return next()
    res.status(403).json({ error: 'Goals is not available', feature: 'goals', code: 'FEATURE_DISABLED' })
  } catch (error) { next(error) }
}
goalsRouter.use(requireAuth)
// Capability checks must succeed while the pilot is off; protected data routes below still deny access.
goalsRouter.get('/availability', async (req, res, next) => {
  try {
    const scope = currentDataScope()
    const available = (!scope || Boolean(scope.features.goals)) && await isFeatureAccessible('goals', req.user!.userId)
    res.set('Cache-Control', 'no-store').json({ available })
  } catch (error) { next(error) }
})
goalsRouter.use(requireWorkspaceProduct('goals'), requireGoals)

/** The handlers behind the guards, exported so the HTTP contract can be tested with a stand-in identity. */
export const goalsApi = Router()
type Handler = (req: Request, userId: string) => Promise<unknown>
const handle = (handler: Handler, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try { res.status(status).json(await handler(req, req.user!.userId)) } catch (error) { next(error) }
}

goalsApi.get('/', handle(async (_req, userId) => ({ goals: await prisma.$transaction(tx => goals.listMyGoals(tx, userId)) })))
goalsApi.post('/', handle(async (req, userId) => {
  const zone = currentDataScope()?.timeZone
  return { id: await prisma.$transaction(tx => goals.createSelfGoal(tx, userId, req.body, zone)) }
}, 201))
goalsApi.patch('/:id', handle(async (req, userId) => { await prisma.$transaction(tx => goals.updateSelfGoal(tx, userId, idSchema.parse(req.params.id), req.body)); return { ok: true } }))
goalsApi.delete('/:id', handle(async (req, userId) => { await prisma.$transaction(tx => goals.deleteSelfGoal(tx, userId, idSchema.parse(req.params.id))); return { ok: true } }))
goalsApi.get('/for-session/:sessionId', handle(async (req, userId) => ({ outcomes: await prisma.$transaction(tx => goals.goalsForSession(tx, userId, idSchema.parse(req.params.sessionId))) })))

goalsApi.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof WorkspaceError) return void res.status(error.status).json({ error: error.message, code: error.code, ...error.details })
  if (error instanceof ZodError) return void res.status(400).json({ error: 'Check the goal details', code: 'INVALID_INPUT', issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) })
  next(error)
})

goalsRouter.use(goalsApi)
