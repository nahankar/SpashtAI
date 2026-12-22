import { useEffect, useState } from 'react'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Checkbox } from '@/components/ui/checkbox'
import { useWorkspaceData } from '../../shell/context'
import { ErrorAlert } from '../parts'
import { adminGoalsApi, type AudienceInput } from './goalsAdminApi'

interface Field { id: string; label: string; options: string[] }

/** Everyone, or learners matching the workspace's filterable fields (any option within a field, all fields together). */
export function AudiencePicker({ value, onChange }: { value: AudienceInput; onChange: (next: AudienceInput) => void }) {
  const { data: fields, error } = useWorkspaceData<Field[]>('/api/workspaces/current/admin/field-filters')
  const [count, setCount] = useState<number | null>(null), [previewError, setPreviewError] = useState('')
  const selections = value.mode === 'rule' ? value.selections : []
  const ready = value.mode === 'everyone' || selections.length > 0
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
    <RadioGroup value={value.mode} onValueChange={mode => onChange(mode === 'everyone' ? { mode: 'everyone' } : { mode: 'rule', selections: [] })} className="grid gap-2">
      <div className="flex items-center gap-2"><RadioGroupItem id="aud-everyone" value="everyone" /><Label htmlFor="aud-everyone">All learners in this workspace</Label></div>
      <div className="flex items-center gap-2"><RadioGroupItem id="aud-rule" value="rule" disabled={!hasFields} /><Label htmlFor="aud-rule" className={hasFields ? '' : 'text-muted-foreground'}>Learners matching workspace fields{hasFields ? '' : ' (no filterable fields are set up)'}</Label></div>
    </RadioGroup>
    {value.mode === 'rule' && fields?.map(field => <fieldset key={field.id} className="grid gap-1.5 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{field.label}</legend>
      <div className="grid gap-1.5 sm:grid-cols-2">{[...field.options.map(option => ({ option, label: option })), { option: '__none__', label: 'No answer' }].map(({ option, label }) => {
        const id = `aud-${field.id}-${option}`
        return <div key={id} className="flex items-center gap-2"><Checkbox id={id} checked={selections.find(s => s.fieldId === field.id)?.values.includes(option) ?? false}
          onCheckedChange={on => toggle(field.id, option, on === true)} /><Label htmlFor={id} className="font-normal">{label}</Label></div>
      })}</div></fieldset>)}
    {value.mode === 'rule' && <p className="text-xs text-muted-foreground">Any selected option within a field; learners must match every field you use.</p>}
    <p role="status" className="text-sm">{!ready ? 'Choose at least one option.' : previewError ? previewError : count === null ? 'Counting learners…' : `${count} ${count === 1 ? 'learner matches' : 'learners match'} now.`}</p>
  </div>
}
