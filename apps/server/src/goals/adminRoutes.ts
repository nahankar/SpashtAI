import ExcelJS from 'exceljs'
import type { Request, Response, NextFunction, Router } from 'express'
import { z } from 'zod'
import { idSchema, WorkspaceError } from '../workspaces/contracts'
import { asWorkspaceManager } from '../workspaces/analytics'
import { readEnrollmentSettings } from '../workspaces/enrollment'
import { withWorkspaceAccess, type WorkspaceTx, type establishWorkspace } from '../workspaces/context'
import { workspaceAnalyticsLimiter } from '../middleware/rate-limit'
import { verifyWorkspaceToken } from '../lib/jwt'
import { addExportSheet } from '../workspaces/exports'
import * as goals from './service'

type Scope = Awaited<ReturnType<typeof establishWorkspace>>
type Handler = (tx: WorkspaceTx, scope: Scope, req: Request) => Promise<unknown>

/**
 * Admin Goals API, mounted under /api/workspaces/current/admin/goals by the workspace router. Every handler runs in
 * withWorkspaceAccess (membership and workspace revalidated), requires an Owner or Admin, and is refused while Goals is
 * off: goal_feature_active() applies the global kill switch and the workspace entitlement in one place.
 */
export function registerAdminGoalRoutes(router: Router) {
  const claims = (req: Request) => {
    const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : ''
    try { return verifyWorkspaceToken(token) } catch { throw new WorkspaceError(401, 'WORKSPACE_TOKEN_REQUIRED', 'Open the workspace again to continue') }
  }
  const run = <T>(req: Request, handler: Handler, write: boolean): Promise<T> => withWorkspaceAccess(claims(req), async (tx, scope) => {
    await asWorkspaceManager(tx, scope)
    const active = await tx.$queryRaw<Array<{ on: boolean }>>`SELECT public.goal_feature_active(${scope.workspace.id}::text) AS "on"`
    if (!active[0]?.on) throw new WorkspaceError(403, 'GOALS_UNAVAILABLE', 'Goals is not available for this workspace')
    return handler(tx, scope, req) as Promise<T>
  }, { lockWorkspace: write })
  const json = (handler: Handler, write = false) => async (req: Request, res: Response, next: NextFunction) => {
    try { res.json(await run(req, handler, write)) } catch (error) { next(error) }
  }
  const fieldsOf = (scope: Scope) => readEnrollmentSettings(scope.workspace.enrollmentSettings).fields
  const base = '/current/admin/goals'
  const goalId = (req: Request) => idSchema.parse(req.params.goalId)
  const paging = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).max(100_000).default(0) })

  router.get(base, json((tx, scope) => goals.listAdminGoals(tx, scope.workspace.id).then(items => ({ goals: items }))))
  router.post(`${base}/audience-preview`, json((tx, scope, req) => goals.audiencePreview(tx, scope.workspace.id, fieldsOf(scope), req.body)))
  router.post(base, json((tx, scope, req) => goals.createAdminGoal(tx, scope.workspace.id, scope.member.userId, scope.workspace.timeZone, fieldsOf(scope), req.body), true))
  router.get(`${base}/learners`, json((tx, scope, req) => goals.searchLearners(tx, scope.workspace.id, String(req.query.q ?? '')).then(items => ({ items }))))
  router.post(`${base}/:goalId/extend`, json((tx, scope, req) => {
    const body = z.object({ assignmentIds: z.array(idSchema).min(1).max(500), dueDate: z.string() }).strict().parse(req.body)
    return goals.extendDueDates(tx, scope.workspace.id, goalId(req), body.assignmentIds, scope.member.userId, { dueDate: body.dueDate })
  }, true))
  router.get(`${base}/:goalId`, json((tx, scope, req) => goals.goalDetail(tx, scope.workspace.id, goalId(req), paging.parse(req.query))))
  router.patch(`${base}/:goalId`, json((tx, scope, req) => goals.updateAdminGoal(tx, scope.workspace.id, goalId(req), req.body, scope.member.userId).then(() => ({ ok: true })), true))
  router.delete(`${base}/:goalId`, json((tx, scope, req) => goals.deleteAdminGoal(tx, scope.workspace.id, goalId(req), scope.member.userId).then(() => ({ ok: true })), true))
  router.post(`${base}/:goalId/archive`, json((tx, scope, req) => goals.setGoalArchived(tx, scope.workspace.id, goalId(req), true, scope.member.userId).then(() => ({ ok: true })), true))
  router.post(`${base}/:goalId/restore`, json((tx, scope, req) => goals.setGoalArchived(tx, scope.workspace.id, goalId(req), false, scope.member.userId).then(() => ({ ok: true })), true))
  router.post(`${base}/:goalId/duplicate`, json((tx, scope, req) => goals.duplicateAdminGoal(tx, scope.workspace.id, scope.member.userId, goalId(req), req.body), true))
  router.post(`${base}/:goalId/assign`, json((tx, scope, req) => goals.assignAudience(tx, scope.workspace.id, goalId(req), fieldsOf(scope), req.body, scope.member.userId), true))
  router.post(`${base}/:goalId/recalculate`, json((tx, scope, req) => goals.recalculateGoal(tx, scope.workspace.id, goalId(req), scope.member.userId), true))
  router.get(`${base}/:goalId/assignments/:assignmentId/sessions`, json((tx, scope, req) => goals.countedSessions(tx, scope.workspace.id, goalId(req), idSchema.parse(req.params.assignmentId))))
  router.post(`${base}/:goalId/assignments/:assignmentId/extend`, json((tx, scope, req) =>
    goals.extendDueDate(tx, scope.workspace.id, goalId(req), idSchema.parse(req.params.assignmentId), scope.member.userId, req.body).then(() => ({ ok: true })), true))
  router.post(`${base}/:goalId/assignments/:assignmentId/remove`, json((tx, scope, req) =>
    goals.setLearnerRemoved(tx, scope.workspace.id, goalId(req), idSchema.parse(req.params.assignmentId), scope.member.userId, true).then(() => ({ ok: true })), true))
  router.post(`${base}/:goalId/assignments/:assignmentId/readd`, json((tx, scope, req) =>
    goals.setLearnerRemoved(tx, scope.workspace.id, goalId(req), idSchema.parse(req.params.assignmentId), scope.member.userId, false).then(() => ({ ok: true })), true))

  // The workbook is a record as of the moment it is generated; the screen always shows current recalculated results.
  router.get(`${base}/:goalId/export.xlsx`, workspaceAnalyticsLimiter, async (req, res, next) => {
    try {
      const result = await run<{ filename: string; buffer: Buffer }>(req, async (tx, scope) => {
        const detail = await goals.goalDetail(tx, scope.workspace.id, goalId(req), { limit: 10_000, offset: 0 })
        const generated = new Date()
        const workbook = new ExcelJS.Workbook()
        workbook.creator = 'SpashtAI'; workbook.created = generated
        const g = detail.goal
        addExportSheet(workbook, 'Goal', ['Field', 'Value'], [
          ['Workspace', scope.workspace.name], ['Goal', g.title], ['Status', g.status === 'archived' ? 'Archived' : 'Active'],
          ['Focus', g.focusArea ?? 'Any'], ['Target sessions', g.targetSessions], ['Minimum minutes', g.minMinutes],
          ['Score threshold', g.thresholdScore === null ? 'None' : `${g.thresholdScore} (${g.focusArea ? 'skill score' : 'overall score'})`],
          ['Due date', g.dueDate], ['Goal time zone', g.timeZone], ['Generated (UTC)', generated],
          ['Note', 'A record as of the time generated. Results in the app are recalculated and can differ later.'],
        ])
        addExportSheet(workbook, 'Completion', ['Learner', 'Email', 'Status', 'Counted on time', 'Counted total', 'Target', 'Due date', 'Extended', 'Last counted', 'Completed', 'Assigned'],
          detail.rows.map(row => [row.name || null, row.email, row.status, row.onTime, row.total, g.targetSessions, row.effectiveDueDate, row.extended ? 'Yes' : 'No', row.lastCountedAt, row.completedAt, row.assignedAt]))
        return { filename: `goal-${g.id}.xlsx`, buffer: Buffer.from(await workbook.xlsx.writeBuffer()) }
      }, true)
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`)
      res.send(result.buffer)
    } catch (error) { next(error) }
  })
}
