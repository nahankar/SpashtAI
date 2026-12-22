import type { GoalCriteriaInput } from '@/lib/goals-api'

export function emptyCriteria(timeZone: string): GoalCriteriaInput {
  const due = new Date(Date.now() + 14 * 86_400_000)
  return { title: '', description: '', focusArea: null, targetSessions: 5, minMinutes: 5, thresholdScore: null,
    dueDate: new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(due) }
}

export function validateCriteria(value: GoalCriteriaInput): string {
  if (!value.title.trim()) return 'Give the goal a name.'
  if (!Number.isInteger(value.targetSessions) || value.targetSessions < 1 || value.targetSessions > 200) return 'Sessions to complete must be a whole number from 1 to 200.'
  if (value.minMinutes !== null && (!Number.isInteger(value.minMinutes) || value.minMinutes < 1 || value.minMinutes > 120)) return 'Minimum minutes must be a whole number from 1 to 120.'
  if (value.thresholdScore !== null && (value.thresholdScore < 0 || value.thresholdScore > 10 || Math.abs(value.thresholdScore * 10 - Math.round(value.thresholdScore * 10)) > 1e-9)) return 'The minimum score must be between 0 and 10, with at most one decimal place.'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.dueDate)) return 'Choose a due date.'
  return ''
}

