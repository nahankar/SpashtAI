import { ChevronRight, ExternalLink } from 'lucide-react'
import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { PULSE_SKILL_BLOCKS } from '@/lib/pulse-skills'
import { featureLabel, PRODUCTS } from '../shell/model'
import { getActiveWorkspace } from '../activeWorkspace'
import { useWorkspaceData } from '../shell/context'
import { EmptyState, ErrorAlert, Loading, StatCard } from './parts'

export interface Range { from: string; to: string; timeZone: string; learner: string | null; product: string | null; skill: string | null; fields?: Array<{id: string; values: string[]}> }
export interface Person { memberId: string | null; name: string; email: string | null; role: string | null }
export interface Overview {
  range: Range
  members: { active: number; invited: number; suspended: number; seats: number }
  activeLearners: number
  activity: Record<string, number>
  evaluations: { day: string; used: number; limit: number }
  voice: { inUse: number; limit: number }
}
export interface DailyActivity { range: Range; days: Array<{ day: string; activeLearners: number; elevate: number; replay: number; interviews: number; prepare: number; practiceMinutes: number }> }
export type LearnerActivity = FeatureUsage
export interface ScoreSummary { bestScore: number | null; scoredAttempts: number; bestAttemptDay: string | null }
type ScoredFeature = 'elevate' | 'replay'
type LearnerUsage = Person & { practices: number; elevate: number; interviews: number; replay: number; prepare: number; lastActiveDay: string | null;
  scores: Record<ScoredFeature, ScoreSummary> }
export interface FeatureUsage {
  range: Range
  features: Array<{ feature: string; practices: number; learners: number }>
  days: Array<Record<string, string | number>>
  learners: LearnerUsage[]
  totalLearners: number
  learnersTruncated: boolean
}
export interface PulseReport {
  range: Range
  skills: Array<{ skill: string; average: number; samples: number; learners: number }>
  days: Array<{ day: string; average: number | null; samples: number }>
  learners: Array<Person & { average: number; samples: number; scoredSessions: number; progress?: Array<{source: string; change: number | null; sessions: number; comparableSkills: number}>; strongestSkill: { skill: string; average: number } | null; focusSkill: { skill: string; average: number } | null; lastActiveDay: string }>
}

const COLORS = ['hsl(var(--chart-1))', 'hsl(var(--chart-2))', 'hsl(var(--chart-3))', 'hsl(var(--chart-4))', 'hsl(var(--chart-5))', 'hsl(var(--primary))']
const skillLabel = (id: string) => PULSE_SKILL_BLOCKS.find(s => s.id === id)?.label ?? featureLabel(id)
const shortDay = (day: string) => day.slice(5)

function Who({ person }: { person: Person }) {
  return <div className="min-w-0"><p className="truncate font-medium">{person.name}</p>{person.email && <p className="truncate text-xs text-muted-foreground">{person.email}</p>}</div>
}

export function OverviewView({ data }: { data: Overview }) {
  return <div className="space-y-4">
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <StatCard label="Active members" value={`${data.members.active} / ${data.members.seats}`} hint={`${data.members.invited} invited · ${data.members.suspended} suspended`} />
      <StatCard label="Active learners" value={data.activeLearners} hint="Distinct learners with a saved practice or journey in this period" />
      <StatCard label="Interview AI evaluations today" value={`${data.evaluations.used} / ${data.evaluations.limit}`} hint={`Interview answer evaluation budget used, including retries · ${data.evaluations.day}. Organization-wide.`} />
      <StatCard label="Voice slots in use" value={`${data.voice.inUse} / ${data.voice.limit}`} hint="Reserved concurrent voice capacity across the organization; open segments, not a live participant count." />
    </div>
    <div className="grid grid-flow-col auto-cols-[minmax(150px,1fr)] gap-3 overflow-x-auto pb-1">
      {PRODUCTS.map(p => <StatCard key={p.id} label={`${p.label} ${p.id === 'prepare' ? 'journeys' : 'practices'}`} value={data.activity[p.id] ?? 0} />)}
    </div>
  </div>
}

export function DailyActivityView({ data }: { data: DailyActivity }) {
  const total = data.days.reduce((sum, d) => sum + d.elevate + d.replay + d.interviews + d.prepare, 0)
  return <Card><CardHeader><CardTitle className="text-base">Usage by day</CardTitle><CardDescription>Saved practices and Prepare journeys, counted on the organization calendar day</CardDescription></CardHeader>
    <CardContent>{total === 0 ? <EmptyState>No practice in this period.</EmptyState> : <div className="h-72">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data.days}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="day" tickFormatter={shortDay} fontSize={12} /><YAxis allowDecimals={false} fontSize={12} />
          <Tooltip /><Legend />
          {PRODUCTS.map((p, i) => <Bar key={p.id} dataKey={p.id} name={p.label} stackId="practice" fill={COLORS[i]} />)}
        </BarChart>
      </ResponsiveContainer>
    </div>}</CardContent></Card>
}

export function LearnerActivityView({ data }: { data: LearnerActivity }) {
  const [selected, setSelected] = useState<{ row: LearnerUsage; feature: typeof PRODUCTS[number]['id']; best: boolean } | null>(null)
  return <><Card><CardHeader><CardTitle className="text-base">Learner feature usage</CardTitle><CardDescription>Attempts count saved practices; Prepare counts saved journeys. Best scores (/10) use valid, completed Elevate and Replay attempts in this period. Interviews has no overall score; Prepare scoring is N/A. Learners with zero usage are included.</CardDescription></CardHeader><CardContent>
    {data.learnersTruncated && <p className="mb-3 text-sm text-muted-foreground">Showing {data.learners.length} of {data.totalLearners} learners. Export to Excel for the full report (up to 10,000 learners).</p>}
    {data.learners.length === 0 ? <EmptyState>No learners match these filters.</EmptyState> : <Table className="min-w-[960px]">
      <TableHeader><TableRow><TableHead rowSpan={2}>Learner</TableHead>{PRODUCTS.map(p => <TableHead key={p.id} colSpan={2} className="text-center">{p.label}</TableHead>)}<TableHead rowSpan={2} className="text-right">Total uses</TableHead><TableHead rowSpan={2}>Last active</TableHead></TableRow>
        <TableRow>{PRODUCTS.map(p => <FeatureHeaders key={p.id} prepare={p.id === 'prepare'} scored={p.id === 'elevate' || p.id === 'replay'} />)}</TableRow>
      </TableHeader>
      <TableBody>{data.learners.map((row, i) => <TableRow key={row.memberId ?? `former-${i}`}><TableCell><Who person={row} /></TableCell>
        {PRODUCTS.map(p => <FeatureCells key={p.id} row={row} feature={p.id} onSelect={(feature, best) => setSelected({ row, feature, best })} />)}
        <TableCell className="text-right tabular-nums">{row.practices}</TableCell><TableCell className="whitespace-nowrap">{row.lastActiveDay ?? '—'}</TableCell></TableRow>)}</TableBody>
    </Table>}
    <p className="mt-3 text-xs text-muted-foreground">Not scored: attempts without a valid completed assessment. Interviews has answer-level technical feedback, without an overall score. Prepare journey scores are not applicable; new journeys remain unavailable in organization workspaces.</p>
  </CardContent></Card>
    <Dialog open={selected !== null} onOpenChange={open => { if (!open) setSelected(null) }}>
      {selected && <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto"><DialogHeader><DialogTitle>{selected.row.name} · {selected.best ? 'Best ' : ''}{featureLabel(selected.feature)} {selected.best ? 'score' : selected.feature === 'prepare' ? 'journeys' : 'attempts'}</DialogTitle>
        <DialogDescription>{selected.best ? 'Highest valid overall communication score from one completed attempt in the selected period.' : 'Saved records matching this learner, product and report period. Open a record to review its details.'}</DialogDescription></DialogHeader>
        {selected.best && (selected.feature === 'elevate' || selected.feature === 'replay') && <div className="space-y-2">
          <p className="text-3xl font-semibold tabular-nums">{selected.row.scores[selected.feature].bestScore?.toFixed(1)} <span className="text-base text-muted-foreground">/ 10</span></p>
          <p className="text-sm">{selected.row.scores[selected.feature].scoredAttempts} of {selected.row[selected.feature]} attempts scored</p>
        </div>}
        <p className="text-xs text-muted-foreground">Period: {data.range.from} to {data.range.to} · {data.range.timeZone}</p>
        <AttemptList key={`${selected.row.memberId}:${selected.feature}:${selected.best}`} range={data.range} person={selected.row} feature={selected.feature} best={selected.best} />
      </DialogContent>}
    </Dialog>
  </>
}

function FeatureHeaders({ prepare, scored }: { prepare: boolean; scored: boolean }) {
  return <><TableHead className="text-right">{prepare ? 'Journeys' : 'Attempts'}</TableHead><TableHead className="text-right whitespace-nowrap">{scored ? 'Best /10' : 'Best'}</TableHead></>
}

function FeatureCells({ row, feature, onSelect }: { row: LearnerUsage; feature: typeof PRODUCTS[number]['id']; onSelect: (feature: typeof PRODUCTS[number]['id'], best: boolean) => void }) {
  const summary = feature === 'elevate' || feature === 'replay' ? row.scores[feature] : null
  return <><TableCell className="text-right tabular-nums">{row[feature] > 0 && row.memberId
    ? <Button variant="outline" size="sm" className="gap-1.5 font-medium" aria-label={`${row.name}: view ${row[feature]} ${featureLabel(feature)} ${feature === 'prepare' ? 'journeys' : 'attempts'}`} onClick={() => onSelect(feature, false)}>{row[feature]} <span className="text-xs">View</span><ChevronRight className="h-3.5 w-3.5" aria-hidden /></Button> : row[feature]}</TableCell><TableCell className="text-right">
    {summary && summary.bestScore !== null && (feature === 'elevate' || feature === 'replay')
      ? <><Button variant="outline" size="sm" className="gap-1.5 tabular-nums" aria-label={`${row.name}: best ${featureLabel(feature)} score ${summary.bestScore.toFixed(1)} out of 10`} onClick={() => onSelect(feature, true)}>{summary.bestScore.toFixed(1)}<ChevronRight className="h-3.5 w-3.5" aria-hidden /></Button>
        <span className="block whitespace-nowrap text-xs text-muted-foreground">{summary.scoredAttempts} scored</span></>
      : <span className="whitespace-nowrap text-xs text-muted-foreground" aria-label={feature === 'interviews' ? 'No overall interview score' : feature === 'prepare' ? 'Journey scoring is not applicable' : undefined}>{feature === 'prepare' ? 'N/A' : summary && row[feature] > 0 ? 'Not scored' : '—'}</span>}
  </TableCell></>
}

export function FeatureUsageView({ data }: { data: FeatureUsage }) {
  const features = [...new Set(data.days.flatMap(d => Object.keys(d).filter(k => k !== 'day')))]
  return <div className="space-y-4">
    <LearnerActivityView data={data} />
    <Card><CardHeader><CardTitle className="text-base">Learner usage by day</CardTitle><CardDescription>Each existing saved practice counts once on the day it started; each Prepare journey counts once on the day it was created. Deleted records, page views, and owner/admin activity are excluded.</CardDescription></CardHeader><CardContent>
      {data.features.length === 0 ? <EmptyState>No learner practices in this period.</EmptyState> : <div className="h-72"><ResponsiveContainer width="100%" height="100%">
        <LineChart data={data.days}><CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="day" tickFormatter={shortDay} fontSize={12} /><YAxis allowDecimals={false} fontSize={12} /><Tooltip /><Legend />
          {features.map((f, i) => <Line key={f} dataKey={f} name={featureLabel(f)} stroke={COLORS[i % COLORS.length]} strokeWidth={2} dot={false} />)}
        </LineChart></ResponsiveContainer></div>}
    </CardContent></Card>
    <div className="grid gap-4">
      <Card><CardHeader><CardTitle className="text-base">Usage by product</CardTitle></CardHeader><CardContent>{data.features.length === 0 ? <EmptyState>No learner usage.</EmptyState> : <Table>
        <TableHeader><TableRow><TableHead>Product</TableHead><TableHead className="text-right">Uses</TableHead><TableHead className="text-right">Learners</TableHead></TableRow></TableHeader>
        <TableBody>{data.features.map(row => <TableRow key={row.feature}><TableCell><Badge variant="secondary">{featureLabel(row.feature)}</Badge></TableCell><TableCell className="text-right tabular-nums">{row.practices}</TableCell><TableCell className="text-right tabular-nums">{row.learners}</TableCell></TableRow>)}</TableBody>
      </Table>}</CardContent></Card>
    </div>
  </div>
}

export function ProgressPulseView({ data }: { data: PulseReport }) {
  const [selected, setSelected] = useState<Person | null>(null)
  const scored = data.days.filter(d => d.average !== null).length
  return <div className="space-y-4">
    <div className="grid grid-flow-col auto-cols-[minmax(150px,1fr)] gap-3 overflow-x-auto pb-1">{data.skills.length === 0 ? <div className="sm:col-span-2 lg:col-span-4"><EmptyState>No Progress Pulse scores in this period.</EmptyState></div>
      : data.skills.map(s => <StatCard key={s.skill} label={skillLabel(s.skill)} value={s.average} hint={`${s.learners} ${s.learners === 1 ? 'learner' : 'learners'} · average /10`} />)}</div>
    <Card><CardHeader><CardTitle className="text-base">Average score by day</CardTitle><CardDescription>Communication practice from Elevate and Replay. Interview grading is reported separately.</CardDescription></CardHeader><CardContent>
      {scored === 0 ? <EmptyState>No scored days in this period.</EmptyState> : <div className="h-64"><ResponsiveContainer width="100%" height="100%">
        <LineChart data={data.days}><CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="day" tickFormatter={shortDay} fontSize={12} /><YAxis domain={[0, 10]} fontSize={12} /><Tooltip />
          <Line dataKey="average" name="Average" stroke={COLORS[0]} strokeWidth={2} connectNulls={false} />
        </LineChart></ResponsiveContainer></div>}
    </CardContent></Card>
    <Card><CardHeader><CardTitle className="text-base">Learners</CardTitle><CardDescription>Improvement compares the first and latest scored sessions in this period, within each product and using only skills assessed in both. Positive means improved; negative means declined. At least two sessions with shared skills are needed. All scores are out of 10.</CardDescription></CardHeader><CardContent>{data.learners.length === 0 ? <EmptyState>No learners were scored.</EmptyState> : <Table>
      <TableHeader><TableRow><TableHead>Learner</TableHead><TableHead className="text-right">Average /10</TableHead><TableHead className="text-right">Scored sessions</TableHead><TableHead>Improvement</TableHead><TableHead>Strongest skill</TableHead><TableHead>Focus skill</TableHead><TableHead>Last scored</TableHead></TableRow></TableHeader>
      <TableBody>{data.learners.map((row, i) => <TableRow key={row.memberId ?? `former-${i}`}><TableCell><Who person={row} /></TableCell><TableCell className="text-right tabular-nums">{row.average}</TableCell><TableCell className="text-right tabular-nums">{row.scoredSessions > 0 && row.memberId ? <Button variant="outline" size="sm" className="gap-1.5" aria-label={`${row.name}: view ${row.scoredSessions} scored sessions`} onClick={() => setSelected(row)}>{row.scoredSessions} <span className="text-xs">View</span><ChevronRight className="h-3.5 w-3.5" aria-hidden /></Button> : row.scoredSessions}</TableCell><TableCell><div className="space-y-1">{row.progress?.length ? row.progress.map(p => <div key={p.source} className="whitespace-nowrap text-xs"><span className="text-muted-foreground">{featureLabel(p.source)} · </span>{p.change === null ? (p.sessions < 2 ? 'Needs 2 scored sessions' : 'No shared skills') : <span className="font-medium tabular-nums">{p.change > 0 ? '↑ +' : p.change < 0 ? '↓ ' : ''}{p.change.toFixed(1)} /10</span>}</div>) : 'Needs 2 scored sessions'}</div></TableCell><TableCell>{row.strongestSkill ? `${skillLabel(row.strongestSkill.skill)} · ${row.strongestSkill.average.toFixed(1)}` : '—'}</TableCell><TableCell>{row.focusSkill ? `${skillLabel(row.focusSkill.skill)} · ${row.focusSkill.average.toFixed(1)}` : '—'}</TableCell><TableCell>{row.lastActiveDay}</TableCell></TableRow>)}</TableBody>
    </Table>}</CardContent></Card>
    <Dialog open={selected !== null} onOpenChange={open => { if (!open) setSelected(null) }}>
      {selected && <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto"><DialogHeader><DialogTitle>{selected.name} · Scored sessions</DialogTitle>
        <DialogDescription>Sessions with skill ratings recorded in this report period. Product, skill and learner filters apply. The average below is for the selected skill ratings, not an overall session score. Unavailable records cannot be opened.</DialogDescription></DialogHeader>
        <p className="text-xs text-muted-foreground">{data.range.from} to {data.range.to} · {data.range.timeZone}</p>
        <AttemptList key={selected.memberId} range={data.range} person={selected} feature="progress_pulse" best={false} />
      </DialogContent>}
    </Dialog>
  </div>
}


interface AttemptPage { items: Array<{ id: string; name: string | null; day: string; status: string; score: number | null; source?: string; available?: boolean; samples?: number }>; nextCursor: string | null; bestAttemptId: string | null }
function AttemptList({ range, person, feature, best }: { range: Range; person: Person; feature: string; best: boolean }) {
  const [after, setAfter] = useState<string>()
  const pulse = feature === 'progress_pulse'
  const query = new URLSearchParams({ learner: person.memberId ?? '', from: range.from, to: range.to,
    ...(!pulse ? { product: feature } : range.product ? {product: range.product} : {}),
    ...(pulse && range.skill ? {skill: range.skill} : {}), ...(best ? { best: 'true' } : {}), ...(after ? { after } : {}) })
  range.fields?.forEach(f => f.values.forEach(v => query.append('field', `${f.id}:${v}`)))
  const { data, error, loading } = useWorkspaceData<AttemptPage>(person.memberId ? `/api/workspaces/current/admin/${pulse ? 'progress-pulse/sessions' : 'practice-attempts'}?${query}` : null)
  const workspace = getActiveWorkspace()
  const href = (id: string, product = feature) => {
    const path = product === 'replay' ? `replay/${encodeURIComponent(id)}` : product === 'prepare' ? `prepare/interviews/${encodeURIComponent(id)}` : `${product}/playback/${encodeURIComponent(id)}`
    return `/w/${encodeURIComponent(workspace!.slug)}/${path}`
  }
  return <div className="space-y-3"><ErrorAlert error={error} />{loading ? <Loading label="Loading saved records" /> : data && <>
    {data.items.length === 0 ? <EmptyState>No matching records remain. Refresh the report if records were removed or changed.</EmptyState> : <Table>
      <TableHeader><TableRow><TableHead>Session / journey</TableHead>{pulse && <TableHead>Product</TableHead>}<TableHead>{pulse ? 'Last rated' : 'Date'}</TableHead><TableHead>Status</TableHead><TableHead>{pulse ? 'Average skill /10' : 'Score /10'}</TableHead><TableHead>Review</TableHead></TableRow></TableHeader>
      <TableBody>{data.items.map(item => <TableRow key={`${item.source ?? feature}:${item.id}`}><TableCell>{item.name || (item.available === false ? 'Session no longer available' : `${featureLabel(item.source ?? feature)} practice`)}</TableCell>{pulse && <TableCell>{featureLabel(item.source ?? '')}</TableCell>}<TableCell className="whitespace-nowrap">{item.day}</TableCell><TableCell>{item.status}</TableCell><TableCell>{item.score === null ? (feature === 'interviews' || feature === 'prepare' ? 'N/A' : 'Not scored') : item.score.toFixed(1)}</TableCell>
        <TableCell>{workspace && item.available !== false ? <Button asChild variant="secondary" size="sm" className="gap-2 border"><a href={href(item.id, item.source)} target="_blank" rel="noopener noreferrer">Open {feature === 'prepare' ? 'journey' : 'session'}<ExternalLink className="h-3.5 w-3.5" aria-hidden /></a></Button> : item.available === false ? <span className="text-xs text-muted-foreground">Unavailable</span> : null}</TableCell></TableRow>)}</TableBody>
    </Table>}
    <div className="flex gap-2">{after && <Button variant="outline" onClick={() => setAfter(undefined)}>Latest records</Button>}{data.nextCursor && <Button variant="outline" onClick={() => setAfter(data.nextCursor!)}>More records</Button>}</div>
  </>}</div>
}
