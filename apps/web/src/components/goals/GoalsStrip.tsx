import { Target } from 'lucide-react'
import { Link } from 'react-router-dom'
import { appPath } from '@/workspaces/activeWorkspace'
import { GoalProgress, GoalStatusBadge } from './GoalProgress'
import { useGoals } from './useGoals'

/** Compact goals strip for Progress Pulse. Nothing renders while Goals is off or when there are no open goals. */
export function GoalsStrip() {
  const { state } = useGoals()
  if (state.status !== 'ready') return null
  const open = state.goals.filter(goal => !['completed', 'completed_late', 'closed'].includes(goal.status)).slice(0, 3)
  if (!open.length) return null
  return <section aria-label="Goals" className="grid gap-3 rounded-lg border bg-card p-4">
    <div className="flex items-center justify-between"><h2 className="flex items-center gap-2 text-sm font-semibold"><Target className="h-4 w-4" />Your goals</h2>
      <Link to={appPath('/elevate')} className="text-xs text-primary hover:underline">Open in Elevate</Link></div>
    <div className="grid gap-3 md:grid-cols-3">{open.map(goal => <div key={goal.assignmentId} className="grid gap-2">
      <div className="flex items-center justify-between gap-2"><p className="truncate text-sm font-medium">{goal.title}</p><GoalStatusBadge status={goal.status} /></div>
      <GoalProgress goal={goal} /></div>)}</div>
  </section>
}
