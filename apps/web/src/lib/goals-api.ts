import { apiClient } from '@/lib/api-client'

/** Learner Goals API. Product calls carry the identity token plus the workspace header (see api-client). */
export type GoalSource = 'self' | 'admin'
export type GoalStatus = 'suspended' | 'completed' | 'completed_late' | 'closed' | 'overdue' | 'at_risk' | 'in_progress' | 'not_started'
export type CreditReason =
  | 'counted' | 'not_eligible' | 'not_ended' | 'discarded' | 'skipped' | 'not_tracked' | 'before_assignment' | 'focus_differs'
  | 'too_short' | 'pending_analysis' | 'no_overall_score' | 'no_skill_score' | 'pacing_unmeasurable' | 'below_threshold' | 'removed' | 'goal_archived'

export interface GoalCard {
  assignmentId: string
  goalId: string
  source: GoalSource
  title: string
  description: string | null
  focusArea: string | null
  targetSessions: number
  minMinutes: number | null
  thresholdScore: number | null
  thresholdType: 'skill' | 'overall' | null
  dueDate: string
  effectiveDueDate: string
  extended: boolean
  timeZone: string
  archived: boolean
  locked: boolean
  status: GoalStatus
  onTime: number
  total: number
  lastCountedAt: string | null
  completedAt: string | null
  assignedAt: string
  via: string
}
export interface GoalCriteriaInput {
  title: string
  description?: string | null
  focusArea: string | null
  targetSessions: number
  minMinutes: number | null
  thresholdScore: number | null
  dueDate: string
}
export interface SessionGoalOutcome {
  goalId: string
  assignmentId: string
  title: string
  counted: boolean
  reason: CreditReason
  total: number
  targetSessions: number
  completedLate: boolean
  completedNow: boolean
  score?: { value: number | null; threshold: number; basis: string }
}

export const goalsAvailable = () => apiClient<{ available: boolean }>('/api/goals/availability').then(result => result.available === true)
export const listGoals = () => apiClient<{ goals: GoalCard[] }>('/api/goals').then(result => result.goals)
export const createGoal = (input: GoalCriteriaInput) =>
  apiClient<{ id: string }>('/api/goals', { method: 'POST', body: JSON.stringify({ ...input, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) })
export const updateGoal = (id: string, input: GoalCriteriaInput) =>
  apiClient<{ ok: true }>(`/api/goals/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) })
export const deleteGoal = (id: string) => apiClient<{ ok: true }>(`/api/goals/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const goalsForSession = (sessionId: string) =>
  apiClient<{ outcomes: SessionGoalOutcome[] }>(`/api/goals/for-session/${encodeURIComponent(sessionId)}`).then(result => result.outcomes)
