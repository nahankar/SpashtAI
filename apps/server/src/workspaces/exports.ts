import ExcelJS from 'exceljs'
import { z } from 'zod'
import { readEnrollmentSettings } from './enrollment'
import { resolveFieldSelections } from './fieldFilters'
import { workspaceFeatureUsage, workspaceProgressPulse } from './analytics'
import { listWorkspaceMembers } from './service'
import { WorkspaceError } from './contracts'
import { requireWorkspaceManager, type WorkspaceTx, type establishWorkspace } from './context'

type Scope = Awaited<ReturnType<typeof establishWorkspace>>
export type ExportReport = 'users' | 'feature-usage' | 'progress-pulse'
type Cell = string | number | Date | null

export function addExportSheet(workbook: ExcelJS.Workbook, name: string, headers: string[], rows: Cell[][]) {
  if (rows.length > 10000) throw new WorkspaceError(422, 'EXPORT_TOO_LARGE', 'Export supports at most 10,000 rows per sheet. Narrow the filters and retry.')
  const sheet = workbook.addWorksheet(name)
  // Strings are XLSX text cells, never formulas (including values starting with =, +, -, @).
  sheet.addRow(headers)
  rows.forEach(row => sheet.addRow(row))
  sheet.getRow(1).font = { bold: true }
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: headers.length } }
  sheet.columns.forEach(column => { column.width = 24 })
  sheet.eachRow(row => row.eachCell(cell => { if (cell.value instanceof Date) cell.numFmt = 'yyyy-mm-dd hh:mm:ss' }))
}

/** Enrollment answers stay inside XLSX export, keyed by tenant membership rather than email. */
async function learnerEnrollmentCells(tx: WorkspaceTx, workspaceId: string, fields: ReturnType<typeof readEnrollmentSettings>['fields'], memberIds: Array<string | null>) {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '')
  const choose = (names: string[]) => names.flatMap(name => fields.filter(f => f.type !== 'message' && (normalize(f.id) === name || normalize(f.label) === name)))[0]?.id
  const branch = choose(['branch', 'engineeringbranch', 'branchofstudy'])
  const semester = choose(['currentsemester', 'currentsemister', 'semester', 'semister'])
  const result = new Map<string, Cell[]>()
  if (!branch && !semester) return result
  const ids = memberIds.filter((id): id is string => Boolean(id))
  const answer = (responses: unknown, key: string | undefined): Cell => {
    if (!key || !responses || typeof responses !== 'object' || Array.isArray(responses)) return null
    const value = (responses as Record<string, unknown>)[key]
    return typeof value === 'string' ? value || null : Array.isArray(value) && value.every(v => typeof v === 'string') ? value.join(', ') || null : null
  }
  for (let i = 0; i < ids.length; i += 500) {
    const members = await tx.workspaceMember.findMany({ where: { workspaceId, role: 'LEARNER', id: { in: ids.slice(i, i + 500) } }, select: { id: true, enrollmentResponses: true } })
    members.forEach(m => result.set(m.id, [answer(m.enrollmentResponses, branch), answer(m.enrollmentResponses, semester)]))
  }
  return result
}

export async function workspaceExport(tx: WorkspaceTx, scope: Scope, report: ExportReport, input: unknown) {
  requireWorkspaceManager(scope)
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'SpashtAI'
  workbook.created = new Date()
  const rows: Cell[][] = [['Workspace', scope.workspace.name], ['Report', report], ['Generated (UTC)', workbook.created],
    ['Timezone', scope.workspace.timeZone], ['Limit', '10,000 rows per sheet; larger results fail without truncation']]
  const selections = resolveFieldSelections(scope, z.object({ field: z.unknown().optional() }).passthrough().parse(input ?? {}).field)
  const fields = readEnrollmentSettings(scope.workspace.enrollmentSettings).fields
  selections.forEach(({ id, values }) => rows.push([fields.find(f => f.id === id)!.label, values.map(v => v === '__none__' ? 'No answer' : v).join(', ')]))
  let rowCount = 0
  if (report === 'users') {
    const members = await listWorkspaceMembers(tx, scope, input, true)
    const questions = fields.filter(f => f.type !== 'message')
    addExportSheet(workbook, 'Users', ['Name', 'Email', 'Role', 'Status', 'Accepted (UTC)', ...questions.map(f => f.label), 'Product restrictions'],
      members.items.map(member => {
        const answers = z.record(z.union([z.string(), z.array(z.string()), z.null()])).nullable().parse(member.enrollmentResponses) ?? {}
        return [member.name, member.email, member.role, member.state, member.acceptedAt,
          ...questions.map(f => { const answer = answers[f.id]; return Array.isArray(answer) ? answer.join(', ') : answer ?? '' }),
          member.features.filter(f => !f.allowed).map(f => f.feature).join(', ')]
      }))
    rowCount = members.items.length
    rows.push(['Scope', 'All matching members, not only the current page'])
  } else {
    const data = report === 'feature-usage'
      ? await workspaceFeatureUsage(tx, scope, input, true)
      : await workspaceProgressPulse(tx, scope, input, true)
    const enrollment = await learnerEnrollmentCells(tx, scope.workspace.id, fields, data.learners.map(r => r.memberId))
    const learnerCells = (memberId: string | null) => memberId ? enrollment.get(memberId) ?? [null, null] : [null, null]
    rows.push(['From', data.range.from], ['To', data.range.to], ['Product', data.range.product ?? 'All'],
      ['Skill', data.range.skill ?? 'All'], ['Learner membership', data.range.learner ?? 'All'])
    if ('features' in data) {
      rows.push(['Counting rule', 'Elevate, Interviews and Replay: one existing saved practice per session, dated when started. Prepare: one existing saved journey, dated when created. Deleted records, page views, owner/admin activity and former members excluded. All current matching learners included, even with zero usage.'])
      addExportSheet(workbook, 'By feature', ['Feature', 'Uses', 'Learners'], data.features.map(r => [r.feature, r.practices, r.learners]))
      const keys = Object.keys(data.days[0] ?? {}).filter(k => k !== 'day')
      addExportSheet(workbook, 'Daily', ['Day', ...keys], data.days.map(r => [r.day, ...keys.map(k => r[k] ?? 0)]))
      const best = (attempts: number, score: number | null): Cell => score ?? (attempts > 0 ? 'Not scored' : null)
      addExportSheet(workbook, 'By learner', ['Learner', 'Email', 'Role', 'Branch', 'Semester', 'Elevate attempts', 'Elevate best score (/10)', 'Elevate scored attempts',
        'Interviews attempts', 'Interviews best score', 'Interviews scored attempts', 'Replay attempts', 'Replay best score (/10)', 'Replay scored attempts',
        'Prepare journeys', 'Prepare best score', 'Prepare scored attempts', 'Total uses', 'Last active day'],
        data.learners.map(r => [r.name, r.email, r.role, ...learnerCells(r.memberId), r.elevate, best(r.elevate, r.scores.elevate.bestScore), r.scores.elevate.scoredAttempts,
          r.interviews, 'No overall score', 'N/A', r.replay, best(r.replay, r.scores.replay.bestScore), r.scores.replay.scoredAttempts,
          r.prepare, 'N/A', 'N/A', r.practices, r.lastActiveDay]))
      const learnerSheet = workbook.getWorksheet('By learner')!
      for (const col of [7, 13]) learnerSheet.getColumn(col).numFmt = '0.0'
      rows.push(['Best score', 'Highest valid overall communication score (/10) from one completed retained attempt started in the selected period. Only Elevate and Replay have overall scores.'],
        ['Scored attempts', 'Distinct completed attempts with valid current assessments. Missing or invalid assessments are not scored and never treated as score zero. Attempts and best/scored counts use the same filters and date range.'],
        ['Unavailable scores', 'Interviews: answer-level technical feedback, no overall numeric grade. Prepare: saved journeys, scoring not applicable.'])
      rows.push(['Matching learners', data.totalLearners], ['Prepare availability', 'New Prepare journeys are not yet available in organization workspaces; existing journeys are counted.'])
      rowCount = data.features.length + data.days.length + data.learners.length
    } else {
      addExportSheet(workbook, 'Skills', ['Skill', 'Average', 'Samples', 'Learners'], data.skills.map(r => [r.skill, r.average, r.samples, r.learners]))
      addExportSheet(workbook, 'Daily', ['Day', 'Average', 'Samples'], data.days.map(r => [r.day, r.average, r.samples]))
      addExportSheet(workbook, 'By learner', ['Name', 'Email', 'Role', 'Branch', 'Semester', 'Average (/10)', 'Scored sessions', 'Elevate improvement (/10)', 'Replay improvement (/10)', 'Strongest skill', 'Strongest skill average', 'Focus skill', 'Focus skill average', 'Last scored day'], data.learners.map(r => [r.name, r.email, r.role, ...learnerCells(r.memberId), r.average, r.scoredSessions, ...(['elevate', 'replay'] as const).map(source => { const p = r.progress.find(p => p.source === source); return p ? p.change ?? (p.sessions < 2 ? 'Needs 2 scored sessions' : 'No shared skills') : null }), r.strongestSkill?.skill ?? null, r.strongestSkill?.average ?? null, r.focusSkill?.skill ?? null, r.focusSkill?.average ?? null, r.lastActiveDay]))
      rowCount = data.skills.length + data.days.length + data.learners.length
    }
    const learnerSheet = workbook.getWorksheet('By learner')!
    learnerSheet.views = [{ state: 'frozen', ySplit: 1, xSplit: 5 }]
    learnerSheet.getRow(1).alignment = { vertical: 'middle', wrapText: true }
    learnerSheet.getRow(1).height = 32
    rows.push(['Learner details', 'Branch and Semester are the learner’s current saved workspace enrollment answers at export time. Unanswered or unconfigured fields are blank.'])
  }
  addExportSheet(workbook, 'Report details', ['Setting', 'Value'], rows)
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer())
  await tx.workspaceAudit.create({ data: { workspaceId: scope.workspace.id, actorUserId: scope.member.userId,
    action: 'admin_report_exported', metadata: { report, rowCount, fields: selections.map(f => ({ id: f.id, choices: f.values.length })) } } })
  const slug = scope.workspace.slug.replace(/[^a-z0-9_-]/gi, '-')
  return { buffer, filename: `${slug}-${report}-${workbook.created.toISOString().slice(0, 10)}.xlsx` }
}
