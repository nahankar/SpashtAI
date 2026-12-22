import type { Request, Response } from 'express'
import { prisma } from '../lib/prisma'
import { goalsAfterSessionChange } from '../goals/hooks'
import { isPulseEligible, resolveContextScope } from '../lib/activityPolicy'
import { Prisma } from '@prisma/client'
import { getEnabledFeatures, isFeatureEnabled, type PlatformFeature } from '../lib/featureFlags'
import { buildPrepareJourneyContext } from '../lib/prepareCoachingContext'
import { eligiblePulseSql, eligiblePulseWhere } from '../analytics/pulseEligibility'
import { saveSkillScoresToPulse } from '../analytics/progressPulse'
import type { SkillScores } from '../analytics/skillScores'
import { replayResultView } from '../lib/replay-result-view'
import type { ReplaySelection } from '../lib/replay-evidence'
import { guardPaceClaims, isPersistedPaceAvailable } from '../analytics/paceClaims'
import { recordFeatureUsage } from '../middleware/tracking'

function enabledSources(): Promise<PlatformFeature[]> {
  return getEnabledFeatures()
}

export async function getProgressPulse(req: Request, res: Response) {
  try {
    const userId = req.user!.userId
    const { skill, limit: rawLimit } = req.query
    const take = Math.min(Number(rawLimit) || 50, 200)
    const sources = await enabledSources()

    const where: Prisma.ProgressPulseWhereInput = { userId, source: { in: sources }, AND: [eligiblePulseWhere()] }
    if (skill && typeof skill === 'string') {
      where.skill = skill
    }

    const records = await prisma.progressPulse.findMany({
      where,
      orderBy: { recordedAt: 'desc' },
      take,
    })

    res.json({ progress: records })
  } catch (error) {
    console.error('Error fetching progress pulse:', error)
    res.status(500).json({ error: 'Failed to fetch progress pulse' })
  }
}

export async function getProgressPulseSummary(req: Request, res: Response) {
  try {
    const userId = req.user!.userId
    const sources = await enabledSources()

    if (sources.length === 0) {
      return res.json({ summary: [], enabledFeatures: sources })
    }

    const latestPerSkill = await prisma.$queryRaw<
      {
        skill: string
        latest_score: number
        baseline_avg: number | null
        first_score: number | null
        count: number
      }[]
    >`
      WITH ranked AS (
        SELECT
          skill,
          score,
          "recordedAt",
          ROW_NUMBER() OVER (
            PARTITION BY skill
            ORDER BY "recordedAt" DESC, id DESC
          ) AS rn,
          COUNT(*) OVER (PARTITION BY skill) AS cnt
        FROM "ProgressPulse"
        WHERE "userId" = ${userId}
          AND source IN (${Prisma.join(sources)})
          AND ${eligiblePulseSql}
      )
      SELECT
        r1.skill,
        r1.score AS latest_score,
        (SELECT AVG(r3.score) FROM ranked r3
         WHERE r3.skill = r1.skill AND r3.rn BETWEEN 2 AND 4
        ) AS baseline_avg,
        (SELECT r4.score FROM ranked r4
         WHERE r4.skill = r1.skill
         ORDER BY r4.rn DESC LIMIT 1
        ) AS first_score,
        r1.cnt::int AS count
      FROM ranked r1
      WHERE r1.rn = 1
      ORDER BY r1.skill
    `

    const skills = latestPerSkill.map((row) => row.skill)

    const historyRows = skills.length > 0
      ? await prisma.progressPulse.findMany({
          where: { userId, skill: { in: skills }, source: { in: sources }, AND: [eligiblePulseWhere()] },
          orderBy: { recordedAt: 'asc' },
          select: { skill: true, score: true, recordedAt: true },
          take: skills.length * 10,
        })
      : []

    const historyBySkill: Record<string, { score: number; date: string }[]> = {}
    for (const row of historyRows) {
      const arr = historyBySkill[row.skill] || (historyBySkill[row.skill] = [])
      arr.push({ score: Number(row.score), date: row.recordedAt.toISOString().slice(0, 10) })
    }

    const summary = latestPerSkill.map((row) => {
      const latest = Number(row.latest_score)
      const baseline = row.baseline_avg != null ? Number(row.baseline_avg) : null
      const first = row.first_score != null ? Number(row.first_score) : null
      const count = Number(row.count)
      return {
        skill: row.skill,
        currentScore: latest,
        previousScore: baseline,
        delta: baseline != null ? Math.round((latest - baseline) * 10) / 10 : null,
        longTermDelta: first != null && count >= 3
          ? Math.round((latest - first) * 10) / 10
          : null,
        totalSessions: count,
        history: (historyBySkill[row.skill] || []).slice(-10),
      }
    })

    res.json({ summary, enabledFeatures: sources })
  } catch (error) {
    console.error('Error fetching progress pulse summary:', error)
    res.status(500).json({ error: 'Failed to fetch progress pulse summary' })
  }
}

export async function recordProgressPulse(req: Request, res: Response) {
  try {
    const userId = req.user!.userId
    const { entries, sessionId, source, recordedAt } = req.body

    if (!Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ error: 'entries array is required' })
    }
    if (entries.some(e => (source || e?.source || 'replay') === 'replay')) {
      return res.status(409).json({
        code: 'REPLAY_SERVER_ASSESSMENT_REQUIRED',
        error: 'Track Replay using its confirmed-speaker assessment, not client-supplied scores.',
        endpoint: '/api/replay/sessions/:id/track-progress',
      })
    }

    const pulseSource = (source || entries[0]?.source || 'replay') as PlatformFeature
    if (typeof pulseSource !== 'string') return res.status(400).json({ error: 'source must be a string' })
    if (!(await isFeatureEnabled(pulseSource))) {
      return res.status(403).json({
        error: 'Feature is not available',
        feature: pulseSource,
        code: 'FEATURE_DISABLED',
      })
    }

    const data: Prisma.ProgressPulseCreateManyInput[] = []
    for (const entry of entries) {
      const rowSessionId = sessionId || entry?.sessionId
      const rowSource = source || entry?.source || 'replay'
      const score = Number(entry?.score)
      if (typeof rowSessionId !== 'string' || !rowSessionId || typeof rowSource !== 'string' ||
          typeof entry?.skill !== 'string' || !entry.skill.trim() ||
          !(typeof entry.score === 'number' || (typeof entry.score === 'string' && entry.score.trim())) ||
          !Number.isFinite(score) || score < 0 || score > 10) {
        return res.status(400).json({ error: 'Each entry requires a session, source, skill and finite score from 0 to 10' })
      }
      if (!(await isFeatureEnabled(rowSource as PlatformFeature))) {
        return res.status(403).json({ error: 'Feature is not available' })
      }
      const dateValue = entry.recordedAt || recordedAt
      const date = dateValue ? new Date(dateValue) : undefined
      if (date && Number.isNaN(date.getTime())) return res.status(400).json({ error: 'recordedAt must be a valid ISO date' })
      data.push({ userId, sessionId: rowSessionId, source: rowSource, skill: entry.skill,
        score, metadata: entry.metadata ?? undefined, ...(date ? { recordedAt: date } : {}) })
    }
    const records = await prisma.$transaction(async tx => {
      for (const id of [...new Set(data.map(row => row.sessionId!))].sort()) {
        await tx.$queryRaw`SELECT id FROM "Session" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`
        const session = await tx.session.findFirst({
          where: { id, userId, discardedAt: null },
          select: { purpose: true, focusArea: true, module: true, preparationPractice: { select: { id: true } } },
        })
        if (!session || data.some(row => row.sessionId === id && row.source !== session.module)) {
          return { kind: 'not_found' as const }
        }
        // Prepare practices have event-specific feedback and must never be
        // admitted through this legacy, client-supplied Pulse writer.
        if (!isPulseEligible(session)) return { kind: 'prepare_owned' as const }
      }
      const created = await tx.progressPulse.createMany({ data })
      await tx.session.updateMany({ where: { userId, id: { in: data.map(row => row.sessionId!) } },
        data: { progressPulseStatus: 'tracked' } })
      return { kind: 'created' as const, count: created.count }
    })
    if (records.kind === 'created') {
      for (const id of new Set(data.map(row => row.sessionId!))) await goalsAfterSessionChange(id, { source: 'pulse_legacy', userId })
    }
    if (records.kind === 'not_found') return res.status(404).json({ error: 'Session not found for this owner and source' })
    if (records.kind === 'prepare_owned') {
      return res.status(400).json({
        code: 'PREPARE_ACTIVITY_NOT_PULSE_ELIGIBLE',
        error: 'Interview practices belong to their Prepare journey and are not eligible for Progress Pulse.',
      })
    }

    res.status(201).json({ success: true, count: records.count })
  } catch (error) {
    console.error('Error recording progress pulse:', error)
    res.status(500).json({ error: 'Failed to record progress pulse' })
  }
}

const PULSE_SKILL_KEYS = [
  'clarity',
  'conciseness',
  'confidence',
  'structure',
  'engagement',
  'pacing',
  'delivery',
  'emotionalControl',
] as const

function readStoredSkillScores(value: unknown): {
  scores: SkillScores
  components?: Record<string, Record<string, number>>
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const nested = record.scores && typeof record.scores === 'object' && !Array.isArray(record.scores)
    ? record.scores as Record<string, unknown>
    : record
  const hasScore = PULSE_SKILL_KEYS.some((key) => typeof nested[key] === 'number')
  if (!hasScore) return null
  const components = record.components && typeof record.components === 'object' && !Array.isArray(record.components)
    ? record.components as Record<string, Record<string, number>>
    : undefined
  return { scores: nested as unknown as SkillScores, components }
}

/** Re-include an Elevate session in Progress Pulse from the scores already saved on it. */
export async function trackElevateProgressPulse(req: Request, res: Response) {
  try {
    const { sessionId } = req.body
    if (typeof sessionId !== 'string' || !sessionId) {
      return res.status(400).json({ error: 'sessionId is required' })
    }
    const userId = req.user!.userId
    const session = await prisma.session.findFirst({
      where: { id: sessionId, userId, discardedAt: null },
      select: {
        id: true,
        focusArea: true,
        purpose: true,
        metrics: { select: { skillScores: true } },
        preparationPractice: { select: { id: true } },
      },
    })
    if (!session) return res.status(404).json({ error: 'Session not found' })
    if (session.focusArea === 'snapshot') {
      return res.status(400).json({ error: 'Communication Snapshot sessions are not tracked in Progress Pulse' })
    }
    if (!isPulseEligible(session)) {
      return res.status(400).json({ error: 'Interview practice is tracked in its Prepare journey, not Progress Pulse' })
    }

    const existing = await prisma.progressPulse.count({
      where: { sessionId, userId, source: 'elevate' },
    })
    if (existing > 0) {
      await prisma.session.update({
        where: { id: sessionId },
        data: { progressPulseStatus: 'tracked' },
      })
      await goalsAfterSessionChange(sessionId, { source: 'pulse_track', userId })
      return res.json({ success: true, pulseEntriesCreated: 0 })
    }

    const stored = readStoredSkillScores(session.metrics?.skillScores)
    if (!stored) {
      return res.status(409).json({ error: 'This session has no skill scores to track yet' })
    }
    const pulseEntriesCreated = await saveSkillScoresToPulse(
      userId,
      sessionId,
      'elevate',
      stored.scores,
      stored.components,
    )
    recordFeatureUsage(req, 'progress_pulse', 'tracked', sessionId, { outcome: 'tracked', metadata: { source: 'elevate' } })
    res.json({ success: true, pulseEntriesCreated })
  } catch (error) {
    console.error('Error tracking elevate progress pulse:', error)
    res.status(500).json({ error: 'Failed to track progress pulse' })
  }
}

export async function skipProgressPulse(req: Request, res: Response) {
  try {
    const { sessionId, source } = req.body

    if (typeof sessionId !== 'string' || !sessionId || !['replay', 'elevate'].includes(source)) {
      return res.status(400).json({ error: 'sessionId and source are required' })
    }
    const userId = req.user!.userId
    const skipped = await prisma.$transaction(async tx => {
      if (source === 'replay') {
        await tx.$queryRaw`SELECT id FROM "ReplaySession" WHERE id = ${sessionId} AND "userId" = ${userId} FOR UPDATE`
        const replay = await tx.replaySession.findFirst({
          where: { id: sessionId, userId },
          select: { preparationRecording: { select: { id: true } } },
        })
        if (!replay) return 'not_found' as const
        if (replay.preparationRecording) return 'prepare_owned' as const
        await tx.progressPulse.deleteMany({ where: { sessionId, userId, source: 'replay' } })
        await tx.replaySession.update({ where: { id: sessionId }, data: { progressPulseStatus: 'skipped' } })
      } else {
        await tx.$queryRaw`SELECT id FROM "Session" WHERE id = ${sessionId} AND "userId" = ${userId} FOR UPDATE`
        const session = await tx.session.findFirst({
          where: { id: sessionId, userId, discardedAt: null },
          select: { preparationPractice: { select: { id: true } } },
        })
        if (!session) return 'not_found' as const
        if (session.preparationPractice) return 'prepare_owned' as const
        await tx.progressPulse.deleteMany({ where: { sessionId, userId, source: 'elevate' } })
        await tx.session.update({ where: { id: sessionId }, data: { progressPulseStatus: 'skipped' } })
      }
      return 'skipped' as const
    })
    if (skipped === 'not_found') return res.status(404).json({ error: 'Session not found' })
    if (skipped === 'prepare_owned') {
      return res.status(400).json({
        code: 'PREPARE_ACTIVITY_NOT_PULSE_ELIGIBLE',
        error: 'Interview activities belong to their Prepare journey and are not eligible for Progress Pulse.',
      })
    }

    if (source === 'elevate') await goalsAfterSessionChange(sessionId, { source: 'pulse_skip', userId })
    recordFeatureUsage(req, 'progress_pulse', 'skipped', sessionId, { outcome: 'skipped', metadata: { source } })
    res.json({ success: true })
  } catch (error) {
    console.error('Error skipping progress pulse:', error)
    res.status(500).json({ error: 'Failed to skip progress pulse' })
  }
}

/**
 * GET /api/coaching-context?focusArea=conciseness&replaySessionId=xxx
 *
 * Assembles rich context for the Elevate AI coach:
 * - Current skill scores from Progress Pulse (all skills, with history)
 * - Latest Replay session metrics + AI insights for the focused skill
 * - User's specific examples (filler phrases, hedging phrases, etc.)
 * - Previous Elevate practice sessions for the same focus area
 */
async function buildCoachingContext(
  userId: string,
  focusArea: string,
  replaySessionId?: string,
  elevateSessionId?: string,
) {
    if (elevateSessionId) {
      const activity = await prisma.session.findFirst({
        where: { id: elevateSessionId, userId, discardedAt: null },
        select: { purpose: true, contextScope: true, focusContext: true, configurationSnapshot: true,
          preparationPractice: { select: { id: true } } },
      })
      if (!activity) throw new Error('Session not found')
      const scope = resolveContextScope(activity)
      if (scope === 'JOURNEY') {
        const journey = await buildPrepareJourneyContext(elevateSessionId, userId)
        if (!journey) throw new Error('Journey context unavailable')
        return { focusArea, prepareJourney: journey }
      }
      if (scope !== 'COMMUNICATION_PROFILE') {
        return { focusArea, skillSummaries: {}, replayInsights: null, lastPracticeSummary: null,
          elevateSessionCount: 0, focusContext: activity.focusContext }
      }
    }
    const enabled = await getEnabledFeatures()

    // 1. All Progress Pulse scores (latest per skill + trend) — enabled sources only
    const allSkills = ['clarity', 'conciseness', 'confidence', 'structure', 'engagement', 'pacing']
    const skillSummaries: Record<string, { current: number; previous: number | null; sessions: number }> = {}

    for (const skill of allSkills) {
      const records = await prisma.progressPulse.findMany({
        where: { userId, skill, source: { in: enabled }, AND: [eligiblePulseWhere()] },
        orderBy: { recordedAt: 'desc' },
        take: 5,
        select: { score: true },
      })
      if (records.length > 0) {
        skillSummaries[skill] = {
          current: records[0].score,
          previous: records.length > 1 ? records[1].score : null,
          sessions: records.length,
        }
      }
    }

    // 2. Latest Replay result for this user (or specific session if provided)
    let replayInsights: any = null
    if (enabled.includes('replay')) {
    const replayWhere: Prisma.ReplaySessionWhereInput = replaySessionId
      ? { id: replaySessionId, userId, purpose: 'COMMUNICATION', preparationRecording: null }
      : { userId, status: 'completed', purpose: 'COMMUNICATION', preparationRecording: null }

    const latestReplay = await prisma.replaySession.findFirst({
      where: replayWhere,
      orderBy: { createdAt: 'desc' },
      include: {
        result: {
          select: {
            overallScore: true,
            wordsPerMinute: true,
            fillerWordCount: true,
            fillerWordRate: true,
            hedgingCount: true,
            hedgingRate: true,
            avgSentenceLength: true,
            vocabularyDiversity: true,
            speakingPercentage: true,
            questionsAsked: true,
            skillScores: true,
            coachingInsights: true,
            improvements: true,
            strengths: true,
            annotatedTranscript: true,
            communicationSignals: true,
            structuredTranscript: true,
            transcriptionSource: true,
            deliveryEvidence: true,
          },
        },
      },
    })

    if (latestReplay?.result) {
      const safe = replayResultView(latestReplay.result, latestReplay.learnerSelection as unknown as ReplaySelection | null)
      const r = safe.result
      const skills = safe.skillScores
      const coaching = safe.coachingInsights as Record<string, any> | null
      const improvements = (skills ? r.improvements : []) as any[]
      const strengths = (skills ? r.strengths : []) as any[]
      const signals = skills ? latestReplay.result.communicationSignals as Record<string, any> | null : null

      // Extract focus-specific improvement suggestions
      const focusImprovements = improvements?.filter((imp: any) => {
        const text = `${imp.point || ''} ${imp.suggestion || ''}`.toLowerCase()
        return text.includes(focusArea) || matchesFocusKeywords(focusArea, text)
      }) || []

      // Extract real example phrases from the user's meeting
      const examplePhrases = extractExamplePhrases(
        focusArea,
        improvements,
        r.annotatedTranscript as any[],
        signals,
      )

      replayInsights = {
        sessionName: latestReplay.sessionName,
        meetingType: latestReplay.meetingType,
        overallScore: r.overallScore,
        metrics: {
          wordsPerMinute: r.wordsPerMinute,
          fillerWordCount: r.fillerWordCount,
          fillerWordRate: r.fillerWordRate,
          hedgingCount: r.hedgingCount,
          hedgingRate: r.hedgingRate,
          avgSentenceLength: r.avgSentenceLength,
          vocabularyDiversity: r.vocabularyDiversity,
          speakingPercentage: r.speakingPercentage,
          questionsAsked: r.questionsAsked,
        },
        skillScores: skills?.scores || null,
        skillComponents: skills?.components || null,
        focusImprovements,
        strengths: strengths?.slice(0, 3) || [],
        primaryImprovement: coaching?.primaryImprovement || null,
        hedgingPhrases: signals?.hedging?.phrases?.slice(0, 5) || coaching?.topHedgingPhrases || null,
        fillersByType: signals?.fillers?.byType || null,
        examplePhrases,
        replayTrigger: coaching?.primaryImprovement || focusImprovements?.[0]?.point || null,
      }
    }
    }

    // 3. Most recent Elevate session for this focus area (detailed, for coaching continuity)
    let lastPracticeSummary: any = null
    let elevateSessionCount = 0
    if (enabled.includes('elevate')) {
    const lastElevateSession = await prisma.session.findFirst({
      where: {
        userId,
        module: 'elevate',
        focusArea: focusArea || undefined,
        endedAt: { not: null },
        discardedAt: null,
        purpose: 'COMMUNICATION', preparationPractice: null,
      },
      orderBy: { startedAt: 'desc' },
      select: {
        id: true,
        sessionName: true,
        focusArea: true,
        startedAt: true,
        durationSec: true,
        metrics: {
          select: {
            userWpm: true,
            userFillerCount: true,
            userFillerRate: true,
            userAvgSentenceLength: true,
            userSpeakingTime: true,
            processingStatus: true,
            coachingInsights: true,
            skillScores: true,
          },
        },
        transcript: {
          select: { conversationData: true },
        },
      },
    })

    // Build compact last-practice summary
    if (lastElevateSession?.metrics) {
      const paceAvailable = isPersistedPaceAvailable(lastElevateSession.metrics.processingStatus)
      const insights = guardPaceClaims(lastElevateSession.metrics.coachingInsights, paceAvailable) as any
      const practiceSkills = lastElevateSession.metrics.skillScores as any
      const practiceScore = focusArea === 'pacing' && !paceAvailable ? null : practiceSkills?.scores?.[focusArea] ?? null
      const replayScore = replayInsights?.skillScores?.[focusArea] ?? null

      // Extract one substantive user quote from the practice transcript
      let exampleQuote: string | null = null
      const convData = lastElevateSession.transcript?.conversationData as any
      const msgs = Array.isArray(convData?.messages) ? convData.messages : []
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]
        if (m.role === 'user' && m.content && m.content.length > 20) {
          const text = m.content.trim()
          if (!/^(hi|hello|hey|thanks|thank you|bye|goodbye)/i.test(text)) {
            exampleQuote = text.length > 100 ? text.slice(0, 97) + '...' : text
            break
          }
        }
      }

      lastPracticeSummary = {
        date: lastElevateSession.startedAt,
        durationSec: lastElevateSession.durationSec,
        primaryImprovement: insights?.primaryImprovement || null,
        topStrength: insights?.topStrength || null,
        focusSkillScore: practiceScore,
        replaySkillScore: replayScore,
        improvementDelta: practiceScore != null && replayScore != null
          ? Math.round((practiceScore - replayScore) * 10) / 10
          : null,
        exampleQuote,
      }
    }

    // 4. Count of previous Elevate sessions for this focus area
    elevateSessionCount = await prisma.session.count({
      where: {
        userId,
        module: 'elevate',
        focusArea: focusArea || undefined,
        endedAt: { not: null },
        discardedAt: null,
        purpose: 'COMMUNICATION', preparationPractice: null,
      },
    })
    }

    const prepareJourney = elevateSessionId
      ? await buildPrepareJourneyContext(elevateSessionId, userId)
      : null

    const context = {
      focusArea,
      skillSummaries,
      replayInsights,
      lastPracticeSummary,
      elevateSessionCount,
    }
    return prepareJourney ? { ...context, prepareJourney } : context
}

/** Authenticated endpoint for the frontend */
export async function getCoachingContext(req: Request, res: Response) {
  try {
    const userId = req.user!.userId
    const focusArea = (req.query.focusArea as string) || ''
    const replaySessionId = req.query.replaySessionId as string | undefined
    const result = await buildCoachingContext(userId, focusArea, replaySessionId)
    res.json(result)
  } catch (error) {
    console.error('Error fetching coaching context:', error)
    res.status(500).json({ error: 'Failed to fetch coaching context' })
  }
}

/**
 * Internal endpoint for the Python agent (no user auth — uses session ID to find user).
 * GET /internal/coaching-context?sessionId=xxx&focusArea=yyy
 */
export async function getCoachingContextForAgent(req: Request, res: Response) {
  try {
    const token = req.header('x-internal-agent-token')
    const expected =
      process.env.INTERNAL_AGENT_TOKEN?.trim() ||
      (process.env.NODE_ENV !== 'production' ? 'dev-internal-agent-token' : '')
    if (!token || token !== expected) {
      return res.status(401).json({ error: 'Unauthorized internal agent request' })
    }

    const sessionId = req.query.sessionId as string
    const focusArea = (req.query.focusArea as string) || ''

    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' })
    }

    // Look up the user from the session (Elevate session or Replay session)
    let userId: string | null = null

    const elevateSession = await prisma.session.findFirst({
      where: { id: sessionId, discardedAt: null },
      select: { userId: true },
    })
    if (elevateSession) {
      userId = elevateSession.userId
    }

    if (!userId) {
      const replaySession = await prisma.replaySession.findUnique({
        where: { id: sessionId },
        select: { userId: true },
      })
      if (replaySession) {
        // Recorded sessions have no live coach or communication-profile scope.
        // Never route their ID through the Elevate context loader.
        return res.json({ focusArea, skillSummaries: {}, replayInsights: null,
          lastPracticeSummary: null, elevateSessionCount: 0 })
      }
    }

    if (!userId) {
      return res.status(404).json({ error: 'Session not found' })
    }

    const result = await buildCoachingContext(userId, focusArea, undefined, sessionId)
    res.json(result)
  } catch (error) {
    console.error('Error fetching coaching context for agent:', error)
    res.status(500).json({ error: 'Failed to fetch coaching context' })
  }
}

/**
 * Extract real example phrases from the user's meeting that relate to the focus area.
 * These become powerful coaching anchors — the AI can reference what they actually said.
 */
function extractExamplePhrases(
  focusArea: string,
  improvements: any[] | null,
  annotatedTranscript: any[] | null,
  signals: any | null,
): string[] {
  const examples: string[] = []

  // From improvement examples (AI already identified these)
  if (improvements) {
    for (const imp of improvements) {
      if (imp.example && typeof imp.example === 'string' && imp.example.length > 10) {
        const text = `${imp.point || ''} ${imp.suggestion || ''}`.toLowerCase()
        if (matchesFocusKeywords(focusArea, text) || examples.length < 2) {
          examples.push(imp.example)
        }
      }
    }
  }

  // From annotated transcript segments with relevant annotations
  if (annotatedTranscript && examples.length < 3) {
    const relevantAnnotations: Record<string, string[]> = {
      conciseness: ['filler_word', 'hedging'],
      confidence: ['hedging'],
      filler_words: ['filler_word'],
      clarity: ['clarification'],
      engagement: ['clarification', 'strong_statement'],
      structure: ['key_point', 'strong_statement'],
      pacing: [],
      action_items: ['action_item', 'decision', 'suggestion'],
    }
    const targetAnnotations = relevantAnnotations[focusArea] || []

    for (const seg of annotatedTranscript) {
      if (examples.length >= 4) break
      const annots: string[] = seg.annotations || []
      if (targetAnnotations.some((t) => annots.includes(t))) {
        const text = seg.text?.trim()
        if (text && text.length > 15 && text.length < 200) {
          examples.push(text)
        }
      }
    }
  }

  return examples.slice(0, 4)
}

function matchesFocusKeywords(focusArea: string, text: string): boolean {
  const keywordMap: Record<string, string[]> = {
    clarity: ['clear', 'clarity', 'jargon', 'articulate', 'understandable'],
    conciseness: ['concise', 'brief', 'wordy', 'verbose', 'rambling', 'filler'],
    confidence: ['confident', 'hedging', 'assertive', 'decisive', 'hesitant'],
    structure: ['structure', 'organize', 'framework', 'logical', 'flow'],
    engagement: ['engage', 'question', 'interactive', 'attention', 'involve'],
    pacing: ['pace', 'speed', 'slow', 'fast', 'wpm', 'rushing'],
    filler_words: ['filler', 'um', 'uh', 'like', 'basically', 'actually'],
    action_items: ['action', 'decision', 'closing', 'next steps', 'follow up'],
  }
  const keywords = keywordMap[focusArea] || []
  return keywords.some((kw) => text.includes(kw))
}
