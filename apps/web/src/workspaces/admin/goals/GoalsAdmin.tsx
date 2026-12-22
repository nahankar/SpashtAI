import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { Copy, Loader2, Pencil, Plus, RefreshCw, RotateCcw, Archive, Trash2, UserMinus, UserPlus, CalendarPlus, ListChecks, ChevronLeft, ChevronRight } from 'lucide-react'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { GoalDialog } from '@/components/goals/GoalForm'
import { identityKey, visibleHeld } from '@/components/goals/goalsIdentity'
import { useAuth } from '@/hooks/useAuth'
import { emptyCriteria } from '@/components/goals/goalCriteria'
import { STATUS_LABEL, STATUS_VARIANT, criteriaSummary, formatGoalDate } from '@/lib/goalStatus'
import type { GoalCriteriaInput } from '@/lib/goals-api'
import { getActiveWorkspace } from '../../activeWorkspace'
import { useWorkspaceShell } from '../../shell/context'
import { ExportButton } from '../ExportButton'
import { EmptyState, ErrorAlert, Loading, PageHeader, StatCard } from '../parts'
import { AudiencePicker } from './AudiencePicker'
import { audienceIncomplete } from './audienceRules'
import { adminGoalsApi, type AdminGoalRow, type AudienceInput, type CompletionRow, type CountedSession } from './goalsAdminApi'

/**
 * Loads for one signed-in person, one workspace and one resource (the deps, e.g. goal id and page). Data held for any other
 * combination is masked at once, and a response that lands after the combination changed is dropped, so the page can never
 * show goal A while the route (and any action) is goal B.
 */
function useAdminLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const { user } = useAuth()
  const key = `${identityKey(user?.id, getActiveWorkspace()?.workspaceId)}|${JSON.stringify(deps)}`
  const [held, setHeld] = useState<{ key: string; data?: T; error: string }>({ key, error: '' })
  const [version, setVersion] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps)
  useEffect(() => {
    let alive = true
    run().then(data => { if (alive) setHeld({ key, data, error: '' }) })
      .catch(cause => { if (alive) setHeld({ key, error: cause instanceof Error ? cause.message : 'Unable to load' }) })
    return () => { alive = false }
  }, [run, key, version])
  const current = visibleHeld(held, key)
  return { data: current.data, error: current.error, loading: current.data === undefined && !current.error, refresh: () => setVersion(v => v + 1) }
}

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone
const toInput = (g: AdminGoalRow): GoalCriteriaInput => ({ title: g.title, description: g.description, focusArea: g.focusArea, targetSessions: g.targetSessions,
  minMinutes: g.minMinutes, thresholdScore: g.thresholdScore, dueDate: g.dueDate })

/** Person + workspace. Views are keyed by it so a pending continuation of one person's or workspace's page dies with the page. */
function useIdentity() {
  const { user } = useAuth()
  return identityKey(user?.id, getActiveWorkspace()?.workspaceId)
}

/** True until the component unmounts: continuations of async actions check it before navigating or touching state. */
function useAlive() {
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  return alive
}

export function WorkspaceGoals() {
  const identity = useIdentity()
  return <GoalsList key={identity} />
}

function GoalsList() {
  const { slug, snapshot } = useWorkspaceShell()
  const navigate = useNavigate()
  const { data, error, loading, refresh } = useAdminLoad(() => adminGoalsApi.list(), [])
  const [creating, setCreating] = useState(false)
  const alive = useAlive()
  const base = `/w/${encodeURIComponent(slug)}/admin/goals`
  return <div className="space-y-5">
    <PageHeader title="Goals" description={`Practice goals for learners in ${snapshot.workspace.name}. Sessions count once they are tracked in Progress Pulse.`}
      actions={<Button onClick={() => setCreating(true)}><Plus className="mr-2 h-4 w-4" />New goal</Button>} />
    <ErrorAlert error={error} />
    {loading ? <Loading /> : !data?.length ? <EmptyState>No goals yet. Create one to give learners a target to practise toward.</EmptyState> :
      <Card><CardContent className="pt-6"><Table>
        <TableHeader><TableRow><TableHead>Goal</TableHead><TableHead>Due</TableHead><TableHead className="text-right">Assigned</TableHead><TableHead className="text-right">Completed</TableHead><TableHead className="text-right">At risk</TableHead><TableHead className="text-right">Overdue</TableHead></TableRow></TableHeader>
        <TableBody>{data.map(goal => <TableRow key={goal.id} className="cursor-pointer" onClick={() => navigate(`${base}/${goal.id}`)}>
          <TableCell><Link to={`${base}/${goal.id}`} className="font-medium hover:underline" onClick={event => event.stopPropagation()}>{goal.title}</Link>
            <p className="text-xs text-muted-foreground">{criteriaSummary({ ...goal, thresholdType: goal.thresholdScore === null ? null : goal.focusArea ? 'skill' : 'overall' })}</p>
            {goal.status === 'archived' && <Badge variant="outline" className="mt-1">Archived</Badge>}</TableCell>
          <TableCell className="whitespace-nowrap">{formatGoalDate(goal.dueDate)}</TableCell>
          <TableCell className="text-right tabular-nums">{goal.assigned}</TableCell>
          <TableCell className="text-right tabular-nums">{goal.completed + goal.completedLate}{goal.completedLate > 0 && <span className="text-xs text-muted-foreground"> ({goal.completedLate} late)</span>}</TableCell>
          <TableCell className="text-right tabular-nums">{goal.atRisk}</TableCell>
          <TableCell className="text-right tabular-nums">{goal.overdue}</TableCell></TableRow>)}</TableBody></Table></CardContent></Card>}
    {creating && <CreateGoal onClose={() => setCreating(false)} onCreated={id => { if (!alive.current) return; setCreating(false); refresh(); navigate(`${base}/${id}`) }} />}
  </div>
}

function CreateGoal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [step, setStep] = useState<'criteria' | 'audience'>('criteria')
  const [criteria, setCriteria] = useState<GoalCriteriaInput | null>(null)
  const [audience, setAudience] = useState<AudienceInput>({ mode: 'everyone' })
  const [auto, setAuto] = useState(true)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  if (step === 'criteria') return <GoalDialog open title="New goal" description="What learners should practise. Next you choose who it is for."
    initial={criteria ?? emptyCriteria(tz())} submitLabel="Next: choose learners" closeOnSuccess={false} onOpenChange={next => { if (!next) onClose() }}
    onSubmit={async value => { setCriteria(value); setStep('audience') }} />
  async function create() {
    if (!criteria) return
    setBusy(true); setError('')
    try { onCreated((await adminGoalsApi.create(criteria, audience, audience.mode === 'individual' ? false : auto)).id) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to create the goal') }
    finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose() }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader><DialogTitle>Who is this goal for?</DialogTitle><DialogDescription>“{criteria?.title}” — {criteria && `${criteria.targetSessions} sessions, due ${formatGoalDate(criteria.dueDate)}`}</DialogDescription></DialogHeader>
      <AudiencePicker value={audience} onChange={setAudience} />
      {audience.mode !== 'individual' && <div className="flex items-start gap-2"><Checkbox id="goal-auto" checked={auto} onCheckedChange={on => setAuto(on === true)} />
        <Label htmlFor="goal-auto" className="font-normal leading-snug">Also assign learners who join, or whose answers start to match, later. Learners you remove stay removed until you add them back.</Label></div>}
      <ErrorAlert error={error} />
      <div className="flex justify-between gap-2"><Button variant="ghost" disabled={busy} onClick={() => setStep('criteria')}>Back</Button>
        <Button disabled={busy || audienceIncomplete(audience)} onClick={create}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Create goal</Button></div>
    </DialogContent></Dialog>
}

const PAGE_SIZE = 100

/** Keyed by goal id so every piece of state (dialogs, drawer, selection, page, notices) starts fresh for each goal. */
export function WorkspaceGoalDetail() {
  const { goalId = '' } = useParams()
  const identity = useIdentity()
  return <GoalDetailView key={`${identity}|${goalId}`} routeGoalId={goalId} />
}

function GoalDetailView({ routeGoalId }: { routeGoalId: string }) {
  const { slug } = useWorkspaceShell()
  const navigate = useNavigate()
  const [offset, setOffset] = useState(0)
  const { data, error, loading, refresh } = useAdminLoad(() => adminGoalsApi.detail(routeGoalId, offset), [routeGoalId, offset])
  const alive = useAlive()
  const [selected, setSelected] = useState<Set<string>>(new Set()), [extendingMany, setExtendingMany] = useState<null | 'selected' | 'everyone'>(null)
  const [notice, setNotice] = useState(''), [actionError, setActionError] = useState(''), [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<null | 'edit' | 'duplicate' | 'assign' | 'delete' | 'archive'>(null)
  const [sessionsFor, setSessionsFor] = useState<CompletionRow | null>(null)
  const [extending, setExtending] = useState<CompletionRow | null>(null)
  const [removing, setRemoving] = useState<CompletionRow | null>(null)
  const list = `/w/${encodeURIComponent(slug)}/admin/goals`
  async function act(work: () => Promise<unknown>, done: string, after?: () => void) {
    setBusy(true); setActionError(''); setNotice('')
    try { await work(); if (!alive.current) return; setNotice(done); refresh(); after?.() }
    catch (cause) { if (alive.current) setActionError(cause instanceof Error ? cause.message : 'That did not work') }
    finally { if (alive.current) setBusy(false) }
  }
  if (loading) return <Loading />
  if (!data) return <div className="space-y-4"><ErrorAlert error={error || 'Goal not found'} /><Button asChild variant="outline"><Link to={list}>Back to goals</Link></Button></div>
  const g = data.goal
  const goalId = g.id                              // every action targets the goal that is actually displayed
  const archived = g.status === 'archived'
  return <div className="space-y-5">
    <PageHeader title={g.title} description={criteriaSummary({ ...g, thresholdType: g.thresholdScore === null ? null : g.focusArea ? 'skill' : 'overall' })}
      actions={<div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setDialog('edit')}><Pencil className="mr-1.5 h-4 w-4" />{archived ? 'View' : 'Edit'}</Button>
        <Button variant="outline" size="sm" disabled={busy || archived} onClick={() => setDialog('assign')}><UserPlus className="mr-1.5 h-4 w-4" />Assign more</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => act(() => adminGoalsApi.recalculate(goalId), 'Recalculation started. Results update as each learner is re-checked.')}><RefreshCw className="mr-1.5 h-4 w-4" />Recalculate</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setDialog('duplicate')}><Copy className="mr-1.5 h-4 w-4" />Duplicate</Button>
        {archived ? <Button variant="outline" size="sm" disabled={busy} onClick={() => act(() => adminGoalsApi.restore(goalId), 'Goal restored.')}><RotateCcw className="mr-1.5 h-4 w-4" />Restore</Button>
          : <Button variant="outline" size="sm" disabled={busy} onClick={() => setDialog('archive')}><Archive className="mr-1.5 h-4 w-4" />Archive</Button>}
        {!g.locked && <Button variant="outline" size="sm" className="text-destructive" disabled={busy} onClick={() => setDialog('delete')}><Trash2 className="mr-1.5 h-4 w-4" />Delete</Button>}
      </div>} />
    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <span>Due {formatGoalDate(g.dueDate)} ({g.timeZone})</span>{archived && <Badge variant="outline">Archived</Badge>}{g.autoAssignNew && <Badge variant="secondary">Auto-assigns new matching learners</Badge>}
    </div>
    <p className="text-xs text-muted-foreground">{archived ? 'Archived goals show current results, recalculated as sessions change; no new sessions count. ' : 'Results are recalculated as sessions change. '}An Excel export is a record as of the moment you export it.</p>
    <ErrorAlert error={actionError || error} />{notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
    <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
      <StatCard label="Assigned" value={g.assigned} /><StatCard label="Completed on time" value={g.completed} /><StatCard label="Completed late" value={g.completedLate} />
      <StatCard label="At risk" value={g.atRisk} hint="70% of the time gone, under half done" /><StatCard label="Overdue" value={g.overdue} /><StatCard label="Suspended" value={g.suspended} hint="Paused members" />
    </div>
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button variant="outline" size="sm" disabled={busy || archived || selected.size === 0} onClick={() => setExtendingMany('selected')}><CalendarPlus className="mr-1.5 h-4 w-4" />Extend selected ({selected.size})</Button>
      <Button variant="outline" size="sm" disabled={busy || archived} onClick={() => setExtendingMany('everyone')}><CalendarPlus className="mr-1.5 h-4 w-4" />Extend for everyone</Button>
      <ExportButton path={adminGoalsApi.exportPath(goalId)} filename={`goal-${goalId}.xlsx`} /></div>
    {data.rows.length === 0 ? <EmptyState>No learners are assigned yet.</EmptyState> : <Card><CardContent className="pt-6"><Table>
      <TableHeader><TableRow><TableHead className="w-8"><Checkbox aria-label="Select all learners on this page" disabled={archived} checked={data.rows.length > 0 && data.rows.every(r => selected.has(r.assignmentId))}
          onCheckedChange={on => setSelected(on === true ? new Set(data.rows.map(r => r.assignmentId)) : new Set())} /></TableHead><TableHead>Learner</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Counted</TableHead><TableHead>Due</TableHead><TableHead>Last counted</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
      <TableBody>{data.rows.map(row => <TableRow key={row.assignmentId}>
        <TableCell><Checkbox aria-label={`Select ${row.name || row.email}`} disabled={archived} checked={selected.has(row.assignmentId)}
          onCheckedChange={on => setSelected(prev => { const next = new Set(prev); if (on === true) next.add(row.assignmentId); else next.delete(row.assignmentId); return next })} /></TableCell>
        <TableCell><p className="font-medium">{row.name || row.email}</p>{row.name && <p className="text-xs text-muted-foreground">{row.email}</p>}</TableCell>
        <TableCell><Badge variant={STATUS_VARIANT[row.status]}>{STATUS_LABEL[row.status]}</Badge></TableCell>
        <TableCell className="text-right tabular-nums">{Math.min(row.total, g.targetSessions)} / {g.targetSessions}{row.total > row.onTime && <span className="block text-xs text-muted-foreground">{row.onTime} on time</span>}</TableCell>
        <TableCell className="whitespace-nowrap">{formatGoalDate(row.effectiveDueDate)}{row.extended && <span className="block text-xs text-muted-foreground">Extended</span>}</TableCell>
        <TableCell className="whitespace-nowrap">{row.lastCountedAt ? new Date(row.lastCountedAt).toLocaleDateString() : '—'}</TableCell>
        <TableCell className="text-right"><div className="flex justify-end gap-1">
          <Button size="icon" variant="ghost" aria-label={`Counted sessions for ${row.name || row.email}`} onClick={() => setSessionsFor(row)}><ListChecks className="h-4 w-4" /></Button>
          <Button size="icon" variant="ghost" aria-label={`Extend due date for ${row.name || row.email}`} disabled={archived || busy} onClick={() => setExtending(row)}><CalendarPlus className="h-4 w-4" /></Button>
          <Button size="icon" variant="ghost" aria-label={`Remove ${row.name || row.email} from this goal`} disabled={busy || row.total > 0 || archived} onClick={() => setRemoving(row)}><UserMinus className="h-4 w-4" /></Button>
        </div></TableCell></TableRow>)}</TableBody></Table>
      {data.totalRows > PAGE_SIZE && <div className="mt-3 flex items-center justify-end gap-2 text-sm text-muted-foreground">
        <span>{`${offset + 1}–${offset + data.rows.length} of ${data.totalRows}`}</span>
        <Button size="icon" variant="outline" aria-label="Previous page" disabled={offset === 0} onClick={() => { setSelected(new Set()); setOffset(Math.max(0, offset - PAGE_SIZE)) }}><ChevronLeft className="h-4 w-4" /></Button>
        <Button size="icon" variant="outline" aria-label="Next page" disabled={offset + PAGE_SIZE >= data.totalRows} onClick={() => { setSelected(new Set()); setOffset(offset + PAGE_SIZE) }}><ChevronRight className="h-4 w-4" /></Button></div>}
      </CardContent></Card>}
    {data.removedLearners.length > 0 && <Card><CardContent className="space-y-2 pt-6"><h2 className="text-sm font-semibold">Removed learners ({data.removedLearners.length})</h2>
      <p className="text-xs text-muted-foreground">Removed learners stay out of this goal, including automatic assignment, until you add them back.</p>
      {data.removedLearners.map(r => <div key={r.assignmentId} className="flex items-center justify-between gap-2 text-sm"><span>{r.name || r.email}</span>
        <Button size="sm" variant="outline" disabled={busy || archived} onClick={() => act(() => adminGoalsApi.readdLearner(goalId, r.assignmentId), `${r.name || r.email} was added back.`)}>Add back</Button></div>)}</CardContent></Card>}

    {dialog === 'edit' && <GoalDialog open title={archived ? 'Goal criteria' : 'Edit goal'} description="Criteria lock when the first session counts, so everyone is measured the same way." initial={toInput(g)}
      locked={g.locked} readOnly={archived} submitLabel="Save changes" onOpenChange={next => { if (!next) setDialog(null) }}
      onSubmit={async value => { await adminGoalsApi.update(goalId, value); if (!alive.current) return; setNotice('Goal updated. Results are being recalculated.'); refresh() }} />}
    {dialog === 'duplicate' && <DatePrompt title="Duplicate goal" description="Creates a copy with no learners. You then assign it to a new audience." label="Due date for the copy" confirm="Duplicate" initial={g.dueDate}
      onClose={() => setDialog(null)} onConfirm={async due => { const copy = await adminGoalsApi.duplicate(goalId, due); if (alive.current) navigate(`${list}/${copy.id}`) }} />}
    {dialog === 'assign' && <AssignMore onClose={() => setDialog(null)} onAssign={async audience => { const r = await adminGoalsApi.assign(goalId, audience); if (!alive.current) return; setNotice(`${r.assigned} new ${r.assigned === 1 ? 'learner' : 'learners'} assigned.`); refresh() }} />}
    {extending && <DatePrompt title={`Extend due date for ${extending.name || extending.email}`} description={`Only this learner's due date changes. It must be later than the goal's due date (${formatGoalDate(g.dueDate)}) and later than any current extension.`}
      label="New due date" confirm="Extend" initial={extending.effectiveDueDate} onClose={() => setExtending(null)}
      onConfirm={async due => { await adminGoalsApi.extend(goalId, [extending.assignmentId], due); if (alive.current) { setNotice('Due date extended.'); refresh() } }} />}
    {extendingMany === 'selected' && <DatePrompt title={`Extend due date for ${selected.size} ${selected.size === 1 ? 'learner' : 'learners'}`} description={`Only the selected learners' due dates change. The new date must be later than the goal's due date (${formatGoalDate(g.dueDate)}) and later than any current extension.`}
      label="New due date" confirm="Extend" initial={g.dueDate} onClose={() => setExtendingMany(null)}
      onConfirm={async due => { const r = await adminGoalsApi.extend(goalId, [...selected], due); if (alive.current) { setNotice(`Due date extended for ${r.extended} ${r.extended === 1 ? 'learner' : 'learners'}.`); setSelected(new Set()); refresh() } }} />}
    {extendingMany === 'everyone' && <DatePrompt title="Extend the goal's due date for everyone" description={`Moves the goal's own due date later (currently ${formatGoalDate(g.dueDate)}); it applies to every learner, including learners who have already counted sessions. It cannot be moved earlier.`}
      label="New due date" confirm="Extend for everyone" initial={g.dueDate} onClose={() => setExtendingMany(null)}
      onConfirm={async due => { await adminGoalsApi.update(goalId, { ...toInput(g), dueDate: due }); if (alive.current) { setNotice('Due date extended for everyone. Results are being recalculated.'); refresh() } }} />}
    <AlertDialog open={dialog === 'delete'} onOpenChange={next => { if (!next) setDialog(null) }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Delete this goal?</AlertDialogTitle>
      <AlertDialogDescription>No learner has counted a session yet, so the goal and its assignments are removed. Once a session counts, goals can only be archived.</AlertDialogDescription></AlertDialogHeader>
      <AlertDialogFooter><AlertDialogCancel>Keep goal</AlertDialogCancel><AlertDialogAction onClick={() => { setDialog(null); void act(() => adminGoalsApi.remove(goalId), 'Goal deleted.', () => navigate(list)) }}>Delete goal</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    <AlertDialog open={dialog === 'archive'} onOpenChange={next => { if (!next) setDialog(null) }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Archive this goal?</AlertDialogTitle>
      <AlertDialogDescription>Learners keep what they have counted and no new sessions count. The goal stays here with current, recalculated results. You can restore it later.</AlertDialogDescription></AlertDialogHeader>
      <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={() => { setDialog(null); void act(() => adminGoalsApi.archive(goalId), 'Goal archived.') }}>Archive</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    <AlertDialog open={removing !== null} onOpenChange={next => { if (!next) setRemoving(null) }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Remove {removing?.name || removing?.email} from this goal?</AlertDialogTitle>
      <AlertDialogDescription>They stop seeing it. Automatic assignment will not add them again; only you can add them back. This is only possible before they count a session.</AlertDialogDescription></AlertDialogHeader>
      <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={() => { const row = removing; setRemoving(null); if (row) void act(() => adminGoalsApi.removeLearner(goalId, row.assignmentId), `${row.name || row.email} was removed.`) }}>Remove learner</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    {sessionsFor && <CountedSessionsDrawer goalId={goalId} row={sessionsFor} onClose={() => setSessionsFor(null)} />}
  </div>
}

function DatePrompt({ title, description, label, confirm, initial, onClose, onConfirm }: { title: string; description: string; label: string; confirm: string; initial: string
  onClose: () => void; onConfirm: (due: string) => Promise<void> }) {
  const [due, setDue] = useState(initial), [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function go() {
    setBusy(true); setError('')
    try { await onConfirm(due); onClose() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to save') } finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose() }}><DialogContent><DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
    <div className="grid gap-1.5"><Label htmlFor="date-prompt">{label}</Label><Input id="date-prompt" type="date" value={due} onChange={event => setDue(event.target.value)} /></div>
    <ErrorAlert error={error} /><div className="flex justify-end gap-2"><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button disabled={busy || !/^\d{4}-\d{2}-\d{2}$/.test(due)} onClick={go}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{confirm}</Button></div></DialogContent></Dialog>
}

function AssignMore({ onClose, onAssign }: { onClose: () => void; onAssign: (audience: AudienceInput) => Promise<void> }) {
  const [audience, setAudience] = useState<AudienceInput>({ mode: 'everyone' }), [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function go() {
    setBusy(true); setError('')
    try { await onAssign(audience); onClose() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to assign') } finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose() }}><DialogContent className="max-h-[90vh] overflow-y-auto"><DialogHeader><DialogTitle>Assign more learners</DialogTitle>
    <DialogDescription>Adds learners who are not on this goal yet. Learners you removed are not added back here; use “Add back”.</DialogDescription></DialogHeader>
    <AudiencePicker value={audience} onChange={setAudience} /><ErrorAlert error={error} />
    <div className="flex justify-end gap-2"><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button disabled={busy || audienceIncomplete(audience)} onClick={go}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Assign</Button></div></DialogContent></Dialog>
}

function CountedSessionsDrawer({ goalId, row, onClose }: { goalId: string; row: CompletionRow; onClose: () => void }) {
  const { data, error, loading } = useAdminLoad(() => adminGoalsApi.sessions(goalId, row.assignmentId), [goalId, row.assignmentId])
  const sessions: CountedSession[] = data?.sessions ?? []
  let body: ReactNode
  if (loading) body = <Loading />
  else if (!sessions.length) body = <EmptyState>No sessions have counted yet.</EmptyState>
  else body = <Table><TableHeader><TableRow><TableHead>#</TableHead><TableHead>Started</TableHead><TableHead className="text-right">Minutes</TableHead><TableHead>Timing</TableHead></TableRow></TableHeader>
    <TableBody>{sessions.map((s, index) => <TableRow key={s.sessionId}><TableCell>{index + 1}</TableCell><TableCell>{new Date(s.sessionStartedAt).toLocaleString()}</TableCell>
      <TableCell className="text-right tabular-nums">{s.minutes}</TableCell><TableCell>{s.onTime ? 'On time' : 'After due date'}</TableCell></TableRow>)}</TableBody></Table>
  return <Dialog open onOpenChange={next => { if (!next) onClose() }}><DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl"><DialogHeader><DialogTitle>Counted sessions</DialogTitle>
    <DialogDescription>{row.name || row.email}: {row.total} counted, {row.onTime} on time. Session details stay private to the learner; only start time and length are shown.</DialogDescription></DialogHeader>
    <ErrorAlert error={error} />{body}</DialogContent></Dialog>
}
