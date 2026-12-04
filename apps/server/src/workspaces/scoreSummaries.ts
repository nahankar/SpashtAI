import { Prisma } from '@prisma/client'
import { assessPaceEvidence, readPersistedPaceEvidence } from '../analytics/pace'
import { calculateWeightedOverallScore, type SkillScores } from '../analytics/skillScores'
import { replayResultView } from '../lib/replay-result-view'
import { replaySegments, speakerMeetsAssessment, type ReplaySelection } from '../lib/replay-evidence'
import type { WorkspaceTx } from './context'
import type { ResolvedFilters } from './analytics'

export interface ScoreSummary { bestScore: number | null; scoredAttempts: number; bestAttemptDay: string | null }
export interface LearnerScores { elevate: ScoreSummary; replay: ScoreSummary }
export const emptyLearnerScores = (): LearnerScores => ({
  elevate: { bestScore: null, scoredAttempts: 0, bestAttemptDay: null },
  replay: { bestScore: null, scoredAttempts: 0, bestAttemptDay: null },
})
const CORE = ['clarity', 'confidence', 'engagement', 'structure', 'conciseness'] as const
function completeScores(value: unknown): value is SkillScores {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const scores = value as Record<string, unknown>
  return CORE.every(key => typeof scores[key] === 'number' && Number.isFinite(scores[key]) && scores[key] >= 0 && scores[key] <= 10)
}

/** Read-only: the same weighted score and pace evidence gate used by the session result. */
export function elevateReportScore(skillScores: unknown, processingStatus: unknown): number | null {
  const scores = skillScores && typeof skillScores === 'object' && !Array.isArray(skillScores)
    ? (skillScores as { scores?: unknown }).scores : null
  if (!completeScores(scores)) return null
  const pace = readPersistedPaceEvidence(processingStatus)
  const words = pace && typeof pace === 'object' ? Number((pace as Record<string, unknown>).totalWords) || 0 : 0
  const rawPacing = scores.pacing
  const pacing = assessPaceEvidence(pace, words).status === 'available' && typeof rawPacing === 'number'
    && Number.isFinite(rawPacing) && rawPacing >= 0 && rawPacing <= 10 ? rawPacing : null
  return calculateWeightedOverallScore({ ...scores, pacing })
}

/** Never substitute ReplayResult.overallScore: it can be a legacy/default or stale value. */
export function replayReportScore(result: Record<string, unknown>, selection: unknown): number | null {
  try {
    const view = replayResultView(result, selection as ReplaySelection | null)
    if (view.evidence.identity.state !== 'confirmed' || view.evidence.assessmentGate === 'insufficient_speech'
      || !speakerMeetsAssessment(replaySegments(result.structuredTranscript), view.evidence.identity.speaker!)) return null
    return completeScores(view.skillScores?.scores) && typeof view.result.overallScore === 'number'
      && Number.isFinite(view.result.overallScore) ? view.result.overallScore : null
  } catch { return null } // malformed evidence is unscored, never a guessed grade
}

function record(summary: ScoreSummary, value: number | null, day: string, onBest: () => void) {
  if (value === null || !Number.isFinite(value) || value < 0 || value > 10) return
  summary.scoredAttempts += 1
  if (summary.bestScore === null || value > summary.bestScore || (value === summary.bestScore && day >= (summary.bestAttemptDay ?? ''))) {
    summary.bestScore = value; summary.bestAttemptDay = day; onBest()
  }
}

/**
 * Reuses existing current-manager read-only practice review permissions, with no new RLS grants.
 * Only the numeric summaries leave this function. Replay's stored evidence is checked locally
 * by the canonical result reader; no transcripts, evidence, answers or recordings reach AI.
 */
export async function learnerScoreSummaries(tx: WorkspaceTx, f: ResolvedFilters, userIds: string[], bestIds?: Map<string, Partial<Record<keyof LearnerScores, string>>>) {
  const scores = new Map(userIds.map(id => [id, emptyLearnerScores()]))
  if (!userIds.length || (f.product && !['elevate', 'replay'].includes(f.product))) return scores
  await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'practice_review', true)`
  const size = 200
  try {
    if (!f.product || f.product === 'elevate') {
      let cursor = ''
      for (;;) {
        const rows = await tx.$queryRaw<Array<{ id: string; userId: string; day: string; skillScores: unknown; processingStatus: unknown }>>`
          SELECT s.id, s."userId", to_char(((s."startedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${f.timeZone})::date, 'YYYY-MM-DD') AS day,
            m."skillScores", m."processingStatus"
          FROM "Session" s JOIN "SessionMetrics" m ON m."sessionId"=s.id
          WHERE s."workspaceId"=${f.workspaceId} AND s."workspaceKind"='ORGANIZATION'
            AND s."userId" IN (${Prisma.join(userIds)}) AND s.purpose='COMMUNICATION'
            AND s."discardedAt" IS NULL AND s."endedAt" IS NOT NULL AND s.id > ${cursor}
            AND ((s."startedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${f.timeZone})::date BETWEEN ${f.from}::date AND ${f.to}::date
          ORDER BY s.id LIMIT ${size}`
        rows.forEach(row => record(scores.get(row.userId)!.elevate, elevateReportScore(row.skillScores, row.processingStatus), row.day, () => bestIds?.set(row.userId, { ...bestIds.get(row.userId), elevate: row.id })))
        if (rows.length < size) break
        cursor = rows.at(-1)!.id
      }
    }
    if (!f.product || f.product === 'replay') {
      let cursor = ''
      for (;;) {
        const rows = await tx.$queryRaw<Array<{ id: string; userId: string; day: string; learnerSelection: unknown; structuredTranscript: unknown; deliveryEvidence: unknown; skillScores: unknown; transcriptionSource: string }>>`
          SELECT s.id, s."userId", to_char(((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${f.timeZone})::date, 'YYYY-MM-DD') AS day,
            s."learnerSelection", r."structuredTranscript", r."deliveryEvidence", r."skillScores", r."transcriptionSource"
          FROM "ReplaySession" s JOIN "ReplayResult" r ON r."replaySessionId"=s.id
          WHERE s."workspaceId"=${f.workspaceId} AND s."workspaceKind"='ORGANIZATION'
            AND s."userId" IN (${Prisma.join(userIds)}) AND s.purpose='COMMUNICATION'
            AND s.status='completed' AND s.id > ${cursor}
            AND ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${f.timeZone})::date BETWEEN ${f.from}::date AND ${f.to}::date
          ORDER BY s.id LIMIT ${size}`
        rows.forEach(row => record(scores.get(row.userId)!.replay, replayReportScore(row, row.learnerSelection), row.day, () => bestIds?.set(row.userId, { ...bestIds.get(row.userId), replay: row.id })))
        if (rows.length < size) break
        cursor = rows.at(-1)!.id
      }
    }
  } finally {
    await tx.$queryRaw`SELECT set_config('app.workspace_reader', 'manager', true)`
  }
  return scores
}
