import type { GoalCriteriaInput, GoalStatus } from '@/lib/goals-api'
import { workspaceCall } from '../../shell/context'

/** Workspace-admin Goals API. Uses the workspace token as Bearer (see workspaces/client.ts). */
const BASE = '/api/workspaces/current/admin/goals'
export type AudienceInput =
  | { mode: 'everyone' }
  | { mode: 'rule'; selections: Array<{ fieldId: string; values: string[] }> }
  | { mode: 'individual'; userIds: string[] }
export interface LearnerHit { userId: string; email: string; name: string }

export interface AdminGoalRow {
  id: string; title: string; description: string | null; focusArea: string | null; targetSessions: number; minMinutes: number | null
  thresholdScore: number | null; dueDate: string; timeZone: string; status: 'active' | 'archived'; audienceMode: string; autoAssignNew: boolean
  locked: boolean; assigned: number; completed: number; completedLate: number; atRisk: number; overdue: number; suspended: number; createdAt: string
}
export interface CompletionRow {
  assignmentId: string; userId: string; name: string; email: string; via: string; assignedAt: string; effectiveDueDate: string; extended: boolean
  onTime: number; total: number; lastCountedAt: string | null; completedAt: string | null; status: GoalStatus
}
export interface GoalDetail {
  goal: AdminGoalRow & { audience: { selections?: Array<{ fieldId: string; values: string[] }> }; criteriaVersion: number }
  removed: number
  /** live (non-removed) learners on the goal, for paging */
  totalRows: number
  removedLearners: Array<{ assignmentId: string; userId: string; name: string; email: string; removedAt: string }>
  rows: CompletionRow[]
}
export interface CountedSession { sessionId: string; sessionStartedAt: string; minutes: number; onTime: boolean; goalVersion: number }

export const adminGoalsApi = {
  list: () => workspaceCall<{ goals: AdminGoalRow[] }>(BASE).then(r => r.goals),
  preview: (audience: AudienceInput) => workspaceCall<{ count: number }>(`${BASE}/audience-preview`, 'POST', audience),
  create: (goal: GoalCriteriaInput, audience: AudienceInput, autoAssignNew: boolean) => workspaceCall<{ id: string; assigned: number }>(BASE, 'POST', { goal, audience, autoAssignNew }),
  detail: (id: string, offset = 0) => workspaceCall<GoalDetail>(`${BASE}/${encodeURIComponent(id)}?limit=100&offset=${offset}`),
  update: (id: string, goal: GoalCriteriaInput, autoAssignNew?: boolean) => workspaceCall<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}`, 'PATCH', { goal, ...(autoAssignNew === undefined ? {} : { autoAssignNew }) }),
  remove: (id: string) => workspaceCall<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}`, 'DELETE'),
  archive: (id: string) => workspaceCall<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}/archive`, 'POST'),
  restore: (id: string) => workspaceCall<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}/restore`, 'POST'),
  duplicate: (id: string, dueDate: string) => workspaceCall<{ id: string }>(`${BASE}/${encodeURIComponent(id)}/duplicate`, 'POST', { dueDate }),
  assign: (id: string, audience: AudienceInput) => workspaceCall<{ assigned: number }>(`${BASE}/${encodeURIComponent(id)}/assign`, 'POST', audience),
  recalculate: (id: string) => workspaceCall<{ queued: number }>(`${BASE}/${encodeURIComponent(id)}/recalculate`, 'POST'),
  sessions: (id: string, assignmentId: string) => workspaceCall<{ sessions: CountedSession[] }>(`${BASE}/${encodeURIComponent(id)}/assignments/${encodeURIComponent(assignmentId)}/sessions`),
  /** One or many learners (up to 500 per call). */
  extend: (id: string, assignmentIds: string[], dueDate: string) => workspaceCall<{ extended: number }>(`${BASE}/${encodeURIComponent(id)}/extend`, 'POST', { assignmentIds, dueDate }),
  searchLearners: (q: string) => workspaceCall<{ items: LearnerHit[] }>(`${BASE}/learners?q=${encodeURIComponent(q)}`).then(r => r.items),
  removeLearner: (id: string, assignmentId: string) => workspaceCall<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}/assignments/${encodeURIComponent(assignmentId)}/remove`, 'POST'),
  readdLearner: (id: string, assignmentId: string) => workspaceCall<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}/assignments/${encodeURIComponent(assignmentId)}/readd`, 'POST'),
  exportPath: (id: string) => `${BASE}/${encodeURIComponent(id)}/export.xlsx`,
}
