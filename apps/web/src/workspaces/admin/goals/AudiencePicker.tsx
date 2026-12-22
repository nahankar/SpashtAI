import { useEffect, useState } from 'react'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Checkbox } from '@/components/ui/checkbox'
import { useWorkspaceData } from '../../shell/context'
import { ErrorAlert } from '../parts'
import { Input } from '@/components/ui/input'
import { audienceIncomplete } from './audienceRules'
import { adminGoalsApi, type AudienceInput, type LearnerHit } from './goalsAdminApi'

interface Field { id: string; label: string; options: string[] }


/** Search active learners by name or email and pick them one by one (up to 500). */
function LearnerSearch({ value, onChange }: { value: string[]; onChange: (userIds: string[]) => void }) {
  const [query, setQuery] = useState(''), [hits, setHits] = useState<LearnerHit[]>([]), [error, setError] = useState(''), [searching, setSearching] = useState(false)
  const [known, setKnown] = useState<Record<string, LearnerHit>>({})
  useEffect(() => {
    const q = query.trim()
    if (!q) { setHits([]); setError(''); return }
    let alive = true
    const timer = setTimeout(() => {
      setSearching(true); setError('')
      adminGoalsApi.searchLearners(q).then(found => { if (!alive) return; setHits(found); setKnown(prev => ({ ...prev, ...Object.fromEntries(found.map(h => [h.userId, h])) })) })
        .catch(cause => { if (alive) setError(cause instanceof Error ? cause.message : 'Unable to search learners') })
        .finally(() => { if (alive) setSearching(false) })
    }, 250)
    return () => { alive = false; clearTimeout(timer) }
  }, [query])
  const toggle = (userId: string, on: boolean) => onChange(on ? [...new Set([...value, userId])] : value.filter(id => id !== userId))
  const label = (hit?: LearnerHit) => hit ? `${hit.name || hit.email}${hit.name ? ` (${hit.email})` : ''}` : 'Selected learner'
  return <div className="grid gap-2 rounded-md border p-3">
    <Input aria-label="Search learners" placeholder="Search by name or email" value={query} onChange={event => setQuery(event.target.value)} />
    <ErrorAlert error={error} />
    {searching && <p className="text-xs text-muted-foreground">Searching…</p>}
    {hits.length > 0 && <div className="grid max-h-40 gap-1.5 overflow-y-auto">{hits.map(hit => <div key={hit.userId} className="flex items-center gap-2">
      <Checkbox id={`pick-${hit.userId}`} aria-label={label(hit)} checked={value.includes(hit.userId)} onCheckedChange={on => toggle(hit.userId, on === true)} />
      <Label htmlFor={`pick-${hit.userId}`} className="font-normal">{label(hit)}</Label></div>)}</div>}
    {query.trim() && !searching && !error && hits.length === 0 && <p className="text-xs text-muted-foreground">No active learners match.</p>}
    {value.length > 0 && <div className="flex flex-wrap gap-1.5" aria-label="Selected learners">{value.map(id => <button key={id} type="button" className="rounded-full border px-2 py-0.5 text-xs hover:bg-muted" aria-label={`Remove ${label(known[id])}`} onClick={() => toggle(id, false)}>{label(known[id])} ×</button>)}</div>}
    {value.length >= 500 && <p className="text-xs text-muted-foreground">500 learners is the most one assignment can take; assign the rest afterwards.</p>}
  </div>
}

/** Everyone, or learners matching the workspace's filterable fields (any option within a field, all fields together). */
export function AudiencePicker({ value, onChange }: { value: AudienceInput; onChange: (next: AudienceInput) => void }) {
  const { data: fields, error } = useWorkspaceData<Field[]>('/api/workspaces/current/admin/field-filters')
  const [count, setCount] = useState<number | null>(null), [previewError, setPreviewError] = useState('')
  const selections = value.mode === 'rule' ? value.selections : []
  const ready = !audienceIncomplete(value)
  useEffect(() => {
    let alive = true
    setCount(null); setPreviewError('')
    if (!ready) return
    adminGoalsApi.preview(value).then(result => { if (alive) setCount(result.count) }).catch(cause => { if (alive) setPreviewError(cause instanceof Error ? cause.message : 'Unable to count learners') })
    return () => { alive = false }
  }, [value, ready])
  function toggle(fieldId: string, option: string, on: boolean) {
    const current = new Map(selections.map(s => [s.fieldId, s.values]))
    const values = on ? [...new Set([...(current.get(fieldId) ?? []), option])] : (current.get(fieldId) ?? []).filter(v => v !== option)
    if (values.length) current.set(fieldId, values); else current.delete(fieldId)
    onChange({ mode: 'rule', selections: [...current].map(([id, vals]) => ({ fieldId: id, values: vals })) })
  }
  const hasFields = (fields?.length ?? 0) > 0
  return <div className="grid gap-3">
    <ErrorAlert error={error} />
    <RadioGroup value={value.mode} onValueChange={mode => onChange(mode === 'everyone' ? { mode: 'everyone' } : mode === 'individual' ? { mode: 'individual', userIds: [] } : { mode: 'rule', selections: [] })} className="grid gap-2">
      <div className="flex items-center gap-2"><RadioGroupItem id="aud-everyone" value="everyone" /><Label htmlFor="aud-everyone">All learners in this workspace</Label></div>
      <div className="flex items-center gap-2"><RadioGroupItem id="aud-rule" value="rule" disabled={!hasFields} /><Label htmlFor="aud-rule" className={hasFields ? '' : 'text-muted-foreground'}>Learners matching workspace fields{hasFields ? '' : ' (no filterable fields are set up)'}</Label></div>
      <div className="flex items-center gap-2"><RadioGroupItem id="aud-individual" value="individual" /><Label htmlFor="aud-individual">Chosen learners</Label></div>
    </RadioGroup>
    {value.mode === 'individual' && <LearnerSearch value={value.userIds} onChange={userIds => onChange({ mode: 'individual', userIds })} />}
    {value.mode === 'rule' && fields?.map(field => <fieldset key={field.id} className="grid gap-1.5 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{field.label}</legend>
      <div className="grid gap-1.5 sm:grid-cols-2">{[...field.options.map(option => ({ option, label: option })), { option: '__none__', label: 'No answer' }].map(({ option, label }) => {
        const id = `aud-${field.id}-${option}`
        return <div key={id} className="flex items-center gap-2"><Checkbox id={id} checked={selections.find(s => s.fieldId === field.id)?.values.includes(option) ?? false}
          onCheckedChange={on => toggle(field.id, option, on === true)} /><Label htmlFor={id} className="font-normal">{label}</Label></div>
      })}</div></fieldset>)}
    {value.mode === 'rule' && <p className="text-xs text-muted-foreground">Any selected option within a field; learners must match every field you use.</p>}
    <p role="status" className="text-sm">{!ready ? value.mode === 'individual' ? 'Search and choose at least one learner.' : 'Choose at least one option.' : previewError ? previewError : count === null ? 'Counting learners…' : `${count} ${count === 1 ? 'learner matches' : 'learners match'} now.`}</p>
  </div>
}
