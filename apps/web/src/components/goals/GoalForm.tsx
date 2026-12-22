import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { FOCUS_AREAS } from '@/lib/focus-areas'
import type { GoalCriteriaInput } from '@/lib/goals-api'
import { validateCriteria } from './goalCriteria'

const ANY = '__any__'
const NO_THRESHOLD_FOCUS = ['filler_words', 'action_items']
const GOAL_FOCUS = FOCUS_AREAS.filter(area => area.id !== 'snapshot')

/** Shared by learners (self goals) and admins. `locked` shows read-only criteria once a session has counted. */
export function GoalFields({ value, onChange, locked = false, readOnly = false }: { value: GoalCriteriaInput; onChange: (next: GoalCriteriaInput) => void; locked?: boolean; readOnly?: boolean }) {
  // `locked`: a session has counted, so only the criteria are fixed. Name, description and a LATER due date stay editable.
  // `readOnly`: nothing is editable (archived goals).
  const thresholdAllowed = !value.focusArea || !NO_THRESHOLD_FOCUS.includes(value.focusArea)
  const set = <K extends keyof GoalCriteriaInput>(key: K, next: GoalCriteriaInput[K]) => onChange({ ...value, [key]: next })
  const number = (text: string): number | null => (text.trim() === '' || Number.isNaN(Number(text)) ? null : Number(text))
  return <div className="grid gap-4">
    <div className="grid gap-1.5"><Label htmlFor="goal-title">Goal name</Label>
      <Input id="goal-title" value={value.title} maxLength={120} disabled={readOnly} onChange={event => set('title', event.target.value)} placeholder="e.g. Speak with more confidence" /></div>
    <div className="grid gap-1.5"><Label htmlFor="goal-description">Description (optional)</Label>
      <Textarea id="goal-description" value={value.description ?? ''} maxLength={500} rows={2} disabled={readOnly} onChange={event => set('description', event.target.value)} /></div>
    <div className="grid gap-1.5"><Label>Focus area</Label>
      <Select value={value.focusArea ?? ANY} disabled={locked || readOnly} onValueChange={next => {
        const focusArea = next === ANY ? null : next
        onChange({ ...value, focusArea, thresholdScore: focusArea && NO_THRESHOLD_FOCUS.includes(focusArea) ? null : value.thresholdScore })
      }}>
        <SelectTrigger aria-label="Focus area"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value={ANY}>Any focus area</SelectItem>{GOAL_FOCUS.map(area => <SelectItem key={area.id} value={area.id}>{area.label}</SelectItem>)}</SelectContent>
      </Select></div>
    <div className="grid grid-cols-2 gap-3">
      <div className="grid gap-1.5"><Label htmlFor="goal-target">Sessions to complete</Label>
        <Input id="goal-target" inputMode="numeric" value={value.targetSessions} disabled={locked || readOnly} onChange={event => set('targetSessions', number(event.target.value) ?? 0)} /></div>
      <div className="grid gap-1.5"><Label htmlFor="goal-minutes">Minimum minutes each</Label>
        <Input id="goal-minutes" inputMode="numeric" value={value.minMinutes ?? ''} placeholder="None" disabled={locked || readOnly} onChange={event => set('minMinutes', number(event.target.value))} /></div>
    </div>
    <div className="grid gap-1.5"><Label htmlFor="goal-threshold">{value.focusArea ? 'Minimum score in a session (optional)' : 'Minimum overall score in a session (optional)'}</Label>
      <Input id="goal-threshold" inputMode="decimal" value={value.thresholdScore ?? ''} placeholder={thresholdAllowed ? '0–10, e.g. 7.5' : 'Not available for this focus'} disabled={locked || readOnly || !thresholdAllowed}
        onChange={event => set('thresholdScore', number(event.target.value))} />
      <p className="text-xs text-muted-foreground">{!thresholdAllowed ? 'Filler Words and Action Items are not scored out of 10, so a score threshold is not available.'
        : value.focusArea ? 'A session counts only if its score for this focus skill meets the minimum.' : 'With no focus area, a session counts only if its overall communication score meets the minimum.'}</p></div>
    <div className="grid gap-1.5"><Label htmlFor="goal-due">Due date</Label>
      <Input id="goal-due" type="date" value={value.dueDate} disabled={readOnly} onChange={event => set('dueDate', event.target.value)} /></div>
    {locked && !readOnly && <p role="status" className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">A session has already counted toward this goal, so the focus area, sessions, minutes and score can no longer change. You can still edit the name and description, and move the due date later (not earlier).</p>}
    {readOnly && <p role="status" className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">This goal is archived. Restore it to edit.</p>}
  </div>
}

export function GoalDialog({ title, description, initial, locked, readOnly, closeOnSuccess = true, submitLabel, open, onOpenChange, onSubmit }: {
  title: string; description: string; initial: GoalCriteriaInput; locked?: boolean; readOnly?: boolean; /** false when the caller moves on to a next step itself (the admin wizard) */ closeOnSuccess?: boolean; submitLabel: string; open: boolean
  onOpenChange: (open: boolean) => void; onSubmit: (value: GoalCriteriaInput) => Promise<void>
}) {
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function submit() {
    const problem = validateCriteria(value)
    if (problem) { setError(problem); return }
    setBusy(true); setError('')
    try { await onSubmit({ ...value, title: value.title.trim(), description: value.description?.trim() || null }); if (closeOnSuccess) onOpenChange(false) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to save the goal') }
    finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next) }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <GoalFields value={value} onChange={setValue} locked={locked} readOnly={readOnly} />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2"><Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
        {!readOnly && <Button disabled={busy} onClick={submit}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{submitLabel}</Button>}</div>
    </DialogContent>
  </Dialog>
}
