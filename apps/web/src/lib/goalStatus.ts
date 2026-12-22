import { getFocusAreaLabel } from '@/lib/focus-areas'
import type { CreditReason, GoalCard, GoalStatus } from '@/lib/goals-api'

export const STATUS_LABEL: Record<GoalStatus, string> = {
  not_started: 'Not started', in_progress: 'In progress', at_risk: 'At risk', overdue: 'Overdue',
  completed: 'Completed on time', completed_late: 'Completed late', closed: 'Closed', suspended: 'Paused',
}
export const STATUS_VARIANT: Record<GoalStatus, 'default' | 'secondary' | 'destructive' | 'success' | 'outline'> = {
  not_started: 'outline', in_progress: 'secondary', at_risk: 'destructive', overdue: 'destructive',
  completed: 'success', completed_late: 'success', closed: 'outline', suspended: 'outline',
}

/** Words for a session that did not count, in the learner's terms. */
export const REASON_TEXT: Record<CreditReason, string> = {
  counted: 'Counted',
  not_eligible: 'This kind of session does not count toward goals.',
  not_ended: 'The session is still in progress.',
  discarded: 'This session was deleted, so it does not count.',
  skipped: 'You skipped this session in Progress Pulse, so it does not count.',
  not_tracked: 'Track this session in Progress Pulse and it will count.',
  removed: 'You are no longer assigned to this goal.',
  before_assignment: 'This session started before the goal was assigned to you.',
  focus_differs: 'The session\'s focus area is different from this goal\'s.',
  too_short: 'The session was shorter than the goal\'s minimum minutes.',
  pending_analysis: 'Waiting for the session analysis. It will count automatically if it meets the goal.',
  no_overall_score: 'The overall score is not available yet.',
  no_skill_score: 'The focus skill score is not available for this session.',
  pacing_unmeasurable: 'Your speaking pace could not be measured in this session.',
  goal_archived: 'This goal is archived, so no new sessions count toward it.',
  below_threshold: 'The score was below the goal\'s threshold.',
}

export const focusLabel = (focus: string | null) => (focus ? getFocusAreaLabel(focus) : 'Any focus')

/** Explicit about which score is compared: the focus skill's score, or the overall communication score for Any. */
export function thresholdText(goal: Pick<GoalCard, 'thresholdScore' | 'thresholdType' | 'focusArea'>): string | null {
  if (goal.thresholdScore === null) return null
  return goal.thresholdType === 'overall'
    ? `Overall score of at least ${goal.thresholdScore} in a session`
    : `${focusLabel(goal.focusArea)} score of at least ${goal.thresholdScore} in a session`
}

export function criteriaSummary(goal: Pick<GoalCard, 'targetSessions' | 'focusArea' | 'minMinutes' | 'thresholdScore' | 'thresholdType'>): string {
  const parts = [`${goal.targetSessions} ${goal.targetSessions === 1 ? 'session' : 'sessions'}`, focusLabel(goal.focusArea)]
  if (goal.minMinutes) parts.push(`${goal.minMinutes}+ min each`)
  const threshold = thresholdText(goal)
  if (threshold) parts.push(threshold)
  return parts.join(' · ')
}

/** Dates are goal-local calendar days, never shifted by the viewer's own zone. */
export function formatGoalDate(day: string): string {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}
export const todayInZone = (timeZone: string, now = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
export function daysLeft(goal: Pick<GoalCard, 'effectiveDueDate' | 'timeZone'>, now = new Date()): number {
  const [y1, m1, d1] = todayInZone(goal.timeZone, now).split('-').map(Number)
  const [y2, m2, d2] = goal.effectiveDueDate.split('-').map(Number)
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000)
}
export function dueText(goal: GoalCard, now = new Date()): string {
  if (goal.status === 'completed' || goal.status === 'completed_late') return goal.completedAt ? `Completed ${new Date(goal.completedAt).toLocaleDateString()}` : 'Completed'
  const left = daysLeft(goal, now)
  const label = `${formatGoalDate(goal.effectiveDueDate)}${goal.extended ? ' (extended for you)' : ''}`
  if (left < 0) return `Was due ${label}`
  if (left === 0) return `Due today (${label})`
  return `Due ${label} · ${left} ${left === 1 ? 'day' : 'days'} left`
}
