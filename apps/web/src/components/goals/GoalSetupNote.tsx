import { Target } from 'lucide-react'
import type { GoalCard } from '@/lib/goals-api'
import { criteriaSummary, focusLabel } from '@/lib/goalStatus'
import { useGoals } from './useGoals'

/**
 * On the New Session form: which of the learner's open goals this session could count toward, given the focus area chosen
 * now. "Could" is deliberate: counting also needs the session to be tracked in Progress Pulse and its analysis to finish.
 */
export function GoalSetupNote({ focusArea, preferredGoalId }: { focusArea: string; preferredGoalId: string | null }) {
  const { state } = useGoals()
  if (state.status !== 'ready') return null
  const open = state.goals.filter(goal => !['completed', 'completed_late', 'closed'].includes(goal.status) && !goal.archived)
  const matching = open.filter(goal => goal.focusArea === null || goal.focusArea === focusArea)
  const preferred = open.find(goal => goal.goalId === preferredGoalId)
  const differs = preferred && !matching.includes(preferred)
  if (!matching.length && !differs) return null
  return <div className="grid gap-1.5 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm" role="status">
    {matching.length > 0 && <p className="flex items-center gap-1.5 font-medium"><Target className="h-4 w-4" />Practising toward {matching.map(goal => goal.title).join(', ')}</p>}
    {matching.map(goal => <GoalLine key={goal.assignmentId} goal={goal} />)}
    {differs && <p className="text-muted-foreground">With {focusLabel(focusArea || null)} selected, this session will not count toward “{preferred.title}” (its focus is {focusLabel(preferred.focusArea)}).</p>}
    {matching.length > 0 && <p className="text-xs text-muted-foreground">It counts once the session is tracked in Progress Pulse and its analysis finishes.</p>}
  </div>
}
function GoalLine({ goal }: { goal: GoalCard }) {
  return <p className="text-xs text-muted-foreground">{goal.title}: {Math.min(goal.total, goal.targetSessions)} of {goal.targetSessions} counted · {criteriaSummary(goal)}</p>
}
