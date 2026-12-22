import { useState } from 'react'
import { Loader2, Pencil, Play, Plus, Target, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { createGoal, deleteGoal, updateGoal, type GoalCard, type GoalCriteriaInput } from '@/lib/goals-api'
import { criteriaSummary, dueText } from '@/lib/goalStatus'
import { GoalProgress, GoalStatusBadge } from './GoalProgress'
import { GoalDialog } from './GoalForm'
import { emptyCriteria } from './goalCriteria'
import { useGoals } from './useGoals'

const CLOSED: GoalCard['status'][] = ['completed', 'completed_late', 'closed']
const toInput = (goal: GoalCard): GoalCriteriaInput => ({ title: goal.title, description: goal.description, focusArea: goal.focusArea, targetSessions: goal.targetSessions,
  minMinutes: goal.minMinutes, thresholdScore: goal.thresholdScore, dueDate: goal.dueDate })

/**
 * "Your goals" on the Elevate landing. Renders nothing while Goals is off for this person or workspace, so Elevate is
 * unchanged when the feature is disabled. Start hands the goal to Elevate, which prefills the focus area.
 */
export function GoalsPanel({ onStart, timeZone }: { onStart: (goal: GoalCard) => void; timeZone: string }) {
  const { state, mutate } = useGoals()
  const [dialog, setDialog] = useState<{ mode: 'new' } | { mode: 'edit'; goal: GoalCard } | null>(null)
  const [removing, setRemoving] = useState<GoalCard | null>(null)
  const [error, setError] = useState('')
  if (state.status === 'off') return null
  if (state.status === 'loading') return <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading your goals…</div>
  if (state.status === 'error') return <p role="alert" className="text-sm text-destructive">Your goals could not be loaded. {state.message}</p>
  const open = state.goals.filter(goal => !CLOSED.includes(goal.status))
  const done = state.goals.filter(goal => CLOSED.includes(goal.status))

  return <section aria-labelledby="your-goals" className="grid gap-3">
    <div className="flex items-center justify-between gap-3">
      <div><h2 id="your-goals" className="flex items-center gap-2 text-lg font-semibold"><Target className="h-5 w-5" />Your goals</h2>
        <p className="text-sm text-muted-foreground">Sessions count once they are tracked in Progress Pulse and meet the goal.</p></div>
      <Button variant="outline" size="sm" onClick={() => setDialog({ mode: 'new' })}><Plus className="mr-1.5 h-4 w-4" />New goal</Button>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {open.length === 0 && <Card><CardContent className="py-6 text-center text-sm text-muted-foreground">You have no open goals. Set one for yourself, or your organization may assign goals to you.</CardContent></Card>}
    <div className="grid gap-3 md:grid-cols-2">
      {open.map(goal => <GoalCardView key={goal.assignmentId} goal={goal} onStart={onStart}
        onEdit={goal.source === 'self' && !goal.archived ? () => setDialog({ mode: 'edit', goal }) : undefined}
        onDelete={goal.source === 'self' ? () => setRemoving(goal) : undefined} />)}
    </div>
    {done.length > 0 && <details className="rounded-md border p-3 text-sm"><summary className="cursor-pointer font-medium">Finished goals ({done.length})</summary>
      <div className="mt-3 grid gap-3 md:grid-cols-2">{done.map(goal => <GoalCardView key={goal.assignmentId} goal={goal} onStart={onStart} onDelete={goal.source === 'self' ? () => setRemoving(goal) : undefined} />)}</div></details>}

    {dialog && <GoalDialog key={dialog.mode === 'edit' ? dialog.goal.goalId : 'new'} open title={dialog.mode === 'new' ? 'New goal' : 'Edit goal'}
      description={dialog.mode === 'new' ? 'A personal practice goal. Sessions you track in Progress Pulse count toward it.' : 'After a session counts you can still change the name, description and a later due date.'}
      initial={dialog.mode === 'new' ? emptyCriteria(timeZone) : toInput(dialog.goal)} locked={dialog.mode === 'edit' && dialog.goal.locked}
      submitLabel={dialog.mode === 'new' ? 'Create goal' : 'Save changes'} onOpenChange={next => { if (!next) setDialog(null) }}
      onSubmit={value => mutate(async () => { if (dialog.mode === 'new') await createGoal(value); else await updateGoal(dialog.goal.goalId, value) })} />}
    <AlertDialog open={removing !== null} onOpenChange={next => { if (!next) setRemoving(null) }}>
      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Delete this goal?</AlertDialogTitle>
        <AlertDialogDescription>“{removing?.title}” and its progress will be removed. Your practice sessions are not deleted.</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel>Keep goal</AlertDialogCancel>
          <AlertDialogAction onClick={() => { const goal = removing; setRemoving(null); if (goal) mutate(() => deleteGoal(goal.goalId)).catch(cause => setError(cause instanceof Error ? cause.message : 'Unable to delete the goal')) }}>Delete goal</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent></AlertDialog>
  </section>
}

function GoalCardView({ goal, onStart, onEdit, onDelete }: { goal: GoalCard; onStart: (goal: GoalCard) => void; onEdit?: () => void; onDelete?: () => void }) {
  const finished = CLOSED.includes(goal.status)
  return <Card>
    <CardHeader className="pb-3"><div className="flex items-start justify-between gap-2">
      <div className="min-w-0"><CardTitle className="truncate text-base">{goal.title}</CardTitle>
        <CardDescription className="mt-1">{criteriaSummary(goal)}</CardDescription></div>
      <div className="flex shrink-0 flex-col items-end gap-1"><GoalStatusBadge status={goal.status} />
        <Badge variant="outline">{goal.source === 'admin' ? 'Assigned' : 'Personal'}</Badge></div></div></CardHeader>
    <CardContent className="grid gap-3">
      <GoalProgress goal={goal} />
      <p className="text-xs text-muted-foreground">{dueText(goal)}{goal.archived ? ' · Closed by your organization' : ''}</p>
      <div className="flex flex-wrap items-center gap-2">
        {!finished && !goal.archived && <Button size="sm" onClick={() => onStart(goal)}><Play className="mr-1.5 h-4 w-4" />Start practising</Button>}
        {onEdit && <Button size="sm" variant="ghost" onClick={onEdit}><Pencil className="mr-1.5 h-4 w-4" />{goal.locked ? 'View' : 'Edit'}</Button>}
        {onDelete && <Button size="sm" variant="ghost" className="text-destructive" onClick={onDelete}><Trash2 className="mr-1.5 h-4 w-4" />Delete</Button>}
      </div>
    </CardContent></Card>
}
