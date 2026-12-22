import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import type { GoalCard } from '@/lib/goals-api'
import { STATUS_LABEL, STATUS_VARIANT } from '@/lib/goalStatus'

export function GoalStatusBadge({ status }: { status: GoalCard['status'] }) {
  return <Badge variant={STATUS_VARIANT[status]}>{STATUS_LABEL[status]}</Badge>
}

/** "2 of 5 counted" with the on-time distinction only when it differs, so late counts are never presented as on time. */
export function GoalProgress({ goal }: { goal: Pick<GoalCard, 'onTime' | 'total' | 'targetSessions' | 'status'> }) {
  const shown = Math.min(goal.total, goal.targetSessions)
  const late = goal.total - goal.onTime
  return <div className="space-y-1.5">
    <div className="flex items-baseline justify-between text-sm">
      <span className="font-medium tabular-nums">{shown} of {goal.targetSessions} counted</span>
      {late > 0 && <span className="text-xs text-muted-foreground">{goal.onTime} on time · {late} after the due date</span>}
    </div>
    <Progress value={Math.round((shown / goal.targetSessions) * 100)} className="h-2" aria-label={`${shown} of ${goal.targetSessions} sessions counted`} />
  </div>
}
