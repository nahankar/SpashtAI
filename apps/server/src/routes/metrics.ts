import { Request, Response } from 'express'
import { prisma } from '../lib/prisma'
import { isPrivilegedRole } from '../lib/userExportFlags'
import {
  exportDenied,
  getElevateSessionOwnerId,
  resolveRequestExportFlags,
} from '../lib/userExportFlags'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import {
  lockWritableSession,
  SessionDiscardedError,
  SessionMissingError,
} from '../lib/sessionDiscard'
import {
  assessPaceEvidence,
  readPersistedPaceEvidence,
  selectPreferredPaceAssessment,
} from '../analytics/pace'
import { resolveAgentPython } from '../lib/agentPython'
import { queueDeliveryAlignment, requestDeliveryAlignment } from '../lib/deliveryAlignmentWorker'
import { applyAlignedDelivery, fullUserTranscriptTokens } from '../analytics/alignedDelivery'
import { clockSignatureFromStatus } from '../analytics/recordingClockMap'
import { publicAlignmentReason, withApproximatePlaybackTiming } from '../analytics/liveDeliveryEvidence'
import { getReprocessJob, startReprocessJob } from '../lib/reprocessJobs'
import {
  queuePaceReconciliation,
  requeuePaceReconciliationData,
} from '../lib/paceReconciliationWorker'
import { resolveElevateSessionAudio } from '../analytics/insightProviders/resolveSessionAudio'
import { goalsAfterSessionChange } from '../goals/hooks'
import {
  buildReprocessTranscripts,
  buildReprocessTimelineWords,
} from '../analytics/reprocessTimeline'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

/** Drop duplicate STT/log rows (same role + content, often dual timezone logging). */
function dedupeTranscriptMessages(
  messages: Array<{ id?: string; role: string; content?: string; timestamp?: string }>,
) {
  const out: typeof messages = []
  for (const message of messages) {
    const content = (message.content || '').trim()
    if (!content) continue
    const prev = out[out.length - 1]
    if (
      prev &&
      prev.role === message.role &&
      (prev.content || '').trim() === content
    ) {
      continue
    }
    const dup = out.find(
      (m) =>
        m.role === message.role &&
        (m.content || '').trim() === content &&
        m.timestamp &&
        message.timestamp &&
        Math.abs(new Date(m.timestamp).getTime() - new Date(message.timestamp).getTime()) < 5000,
    )
    if (dup) continue
    out.push(message)
  }
  return out
}

/**
 * Server-side canonical recompute of words-per-minute.
 *
 * The agent posts pre-computed `words_per_minute` and `total_speaking_time`,
 * but for "100% correct data for users to consume" we treat the server as
 * the source of truth and recompute WPM from raw signals. This guarantees:
 *   • a single formula across in-session, post-session, Replay, and Pulse
 *   • bugs in the agent's calc never leak into the dashboard
 *   • old sessions can be reprocessed by re-running this function
 *
 * Returns WPM only when both word count and measured speaking time are
 * available. Active room/session time is intentionally never used as a
 * speaking-time estimate.
 */
export function canonicalWpm(opts: {
  agentWpm: number
  agentSpeakingSec: number
  totalWords?: number
  sessionDurationSec?: number
}): { wpm: number; speakingSec: number; source: string } {
  const agentWpm = Number(opts.agentWpm) || 0
  const agentSec = Number(opts.agentSpeakingSec) || 0
  const sessionSec = Number(opts.sessionDurationSec) || 0

  // Infer total words when the agent didn't send them explicitly.
  const inferredWords =
    typeof opts.totalWords === 'number' && opts.totalWords > 0
      ? opts.totalWords
      : agentWpm > 0 && agentSec > 0
      ? Math.round((agentWpm * agentSec) / 60)
      : 0

  // Preferred path: real measured speaking time and word count, validated
  // against session wall-clock so we never accept impossible durations.
  if (inferredWords > 0 && agentSec > 0 && (sessionSec === 0 || agentSec <= sessionSec * 1.05)) {
    const wpm = Math.round((inferredWords / agentSec) * 60)
    return { wpm, speakingSec: agentSec, source: 'agent-measured' }
  }

  // The schema stores numeric fields, so zero is the explicit unavailable
  // value. Do not manufacture speaking time from room-active duration and do
  // not persist an ungrounded WPM into Replay or Pulse.
  return { wpm: 0, speakingSec: 0, source: 'unavailable' }
}

export async function saveSessionMetrics(req: Request, res: Response) {
  try {
    const { sessionId } = req.params
    const metricsData = req.body

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
    })

    if (!session) {
      return res.status(404).json({ error: 'Session not found' })
    }

    // Compute canonical WPM server-side. The agent's value is one input, not
    // the verdict — see `canonicalWpm` doc above for the full rationale.
    const sessionDurationSec =
      session.durationSec ??
      (session.startedAt && session.endedAt
        ? (session.endedAt.getTime() - session.startedAt.getTime()) / 1000
        : 0)

    const incomingPace = assessPaceEvidence(
      metricsData.userMetrics?.pace,
      Number(metricsData.userMetrics?.total_words) || 0,
    )
    const assistantCanon = canonicalWpm({
      agentWpm: metricsData.assistantMetrics?.words_per_minute || 0,
      agentSpeakingSec: metricsData.assistantMetrics?.total_speaking_time || 0,
      totalWords: metricsData.assistantMetrics?.total_words,
      sessionDurationSec,
    })

    console.log(
      `[metrics] session=${sessionId} userWpm: agent=${metricsData.userMetrics?.words_per_minute} ` +
        `→ canonical=${incomingPace.wpm ?? 'unavailable'} (${incomingPace.source ?? 'none'}); ` +
        `assistantWpm: agent=${metricsData.assistantMetrics?.words_per_minute} ` +
        `→ canonical=${assistantCanon.wpm} (${assistantCanon.source})`
    )

    const sharedFields = {
      totalLlmTokens: metricsData.totalLlmTokens || 0,
      totalLlmDuration: metricsData.totalLlmDuration || 0,
      avgTtft: metricsData.avgTtft || 0,
      totalTtsDuration: metricsData.totalTtsDuration || 0,
      totalTtsAudioDuration: metricsData.totalTtsAudioDuration || 0,
      avgTtsTtfb: metricsData.avgTtsTtfb || 0,
      totalEouDelay: metricsData.totalEouDelay || 0,
      conversationLatencyAvg: metricsData.conversationLatencyAvg || 0,

      userWpm: incomingPace.wpm ?? 0,
      userFillerCount: metricsData.userMetrics?.filler_word_count || 0,
      userFillerRate: metricsData.userMetrics?.filler_word_rate || 0,
      userAvgSentenceLength: metricsData.userMetrics?.average_sentence_length || 0,
      userSpeakingTime:
        incomingPace.status === 'available' ? incomingPace.speakingSeconds : 0,
      userVocabDiversity: metricsData.userMetrics?.vocabulary_diversity || 0,
      userResponseTimeAvg: metricsData.userMetrics?.response_time_avg || 0,

      assistantWpm: assistantCanon.wpm,
      assistantFillerCount: metricsData.assistantMetrics?.filler_word_count || 0,
      assistantFillerRate: metricsData.assistantMetrics?.filler_word_rate || 0,
      assistantAvgSentenceLength: metricsData.assistantMetrics?.average_sentence_length || 0,
      assistantSpeakingTime: assistantCanon.speakingSec,
      assistantVocabDiversity: metricsData.assistantMetrics?.vocabulary_diversity || 0,
      assistantResponseTimeAvg: metricsData.assistantMetrics?.response_time_avg || 0,

      totalTurns: metricsData.totalTurns || 0,
    }

    const { metrics, paceRequeued } = await prisma.$transaction(async (tx) => {
      await lockWritableSession(tx, sessionId)
      const latest = await tx.sessionMetrics.findUnique({
        where: { sessionId },
        select: { processingStatus: true },
      })
      const persistedRaw = readPersistedPaceEvidence(latest?.processingStatus)
      const persistedValue =
        persistedRaw && typeof persistedRaw === 'object' && !Array.isArray(persistedRaw)
          ? (persistedRaw as Record<string, unknown>)
          : {}
      const expectedWords = Math.max(
        Number(metricsData.userMetrics?.total_words) || 0,
        Number(persistedValue.observedWords) || 0,
        Number(persistedValue.transcriptWordCount) || 0,
        Number(persistedValue.totalWords) || 0,
      )
      const persistedPace = assessPaceEvidence(persistedRaw, expectedWords)
      const selectedPace = selectPreferredPaceAssessment(
        persistedPace,
        incomingPace,
      )
      const previousProcessingStatus =
        latest?.processingStatus &&
        typeof latest.processingStatus === 'object' &&
        !Array.isArray(latest.processingStatus)
          ? latest.processingStatus
          : {}
      const processingStatus = JSON.parse(
        JSON.stringify({
          ...previousProcessingStatus,
          pace: selectedPace,
        }),
      )
      const finalFields = {
        ...sharedFields,
        userWpm: selectedPace.wpm ?? 0,
        userSpeakingTime:
          selectedPace.status === 'available' ? selectedPace.speakingSeconds : 0,
      }
      const reconciliationUpdate = await tx.session.updateMany({
        where: { id: sessionId, endedAt: { not: null } },
        // A metrics payload cannot prove that all committed turns have landed.
        // Let the durable worker compare live evidence with persisted turns
        // before it marks the job completed.
        data: requeuePaceReconciliationData(),
      })
      const savedMetrics = await tx.sessionMetrics.upsert({
        where: { sessionId },
        update: { ...finalFields, processingStatus },
        create: { sessionId, ...finalFields, processingStatus },
      })
      return {
        metrics: savedMetrics,
        paceRequeued: reconciliationUpdate.count > 0,
      }
    })
    if (paceRequeued) queuePaceReconciliation(sessionId)
    await goalsAfterSessionChange(sessionId, { source: 'metrics' })

    res.json({ success: true, metrics })
  } catch (error) {
    if (error instanceof SessionDiscardedError || error instanceof SessionMissingError) {
      return res.status(error.status).json({ error: error.message })
    }
    console.error('Error saving session metrics:', error)
    res.status(500).json({ error: 'Failed to save metrics' })
  }
}

export async function saveSessionTranscript(req: Request, res: Response) {
  try {
    const { sessionId } = req.params
    const transcriptData = req.body

    // Validate session exists
    const session = await prisma.session.findUnique({
      where: { id: sessionId }
    })

    if (!session) {
      return res.status(404).json({ error: 'Session not found' })
    }

    // Save or update transcript
    const transcript = await prisma.$transaction(async (tx) => {
      await lockWritableSession(tx, sessionId)
      const previous = await tx.sessionTranscript.findUnique({ where: { sessionId } })
      const saved = await tx.sessionTranscript.upsert({
        where: { sessionId },
        update: {
          conversationData: transcriptData
        },
        create: {
          sessionId,
          conversationData: transcriptData
        }
      })
      if (JSON.stringify(fullUserTranscriptTokens(previous?.conversationData)) !==
          JSON.stringify(fullUserTranscriptTokens(transcriptData))) {
        // A final transcript can arrive after the turn rows or an exhausted
        // retry. Wake the job and invalidate evidence for the prior text.
        await requestDeliveryAlignment(tx, sessionId, true)
      }
      return saved
    })

    res.json({ success: true, transcript })
  } catch (error) {
    if (error instanceof SessionDiscardedError || error instanceof SessionMissingError) {
      return res.status(error.status).json({ error: error.message })
    }
    console.error('Error saving session transcript:', error)
    res.status(500).json({ error: 'Failed to save transcript' })
  }
}

export async function getSessionMetrics(req: Request, res: Response) {
  try {
    const { sessionId } = req.params

    // First check if session exists
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        module: true,
        startedAt: true,
        endedAt: true,
        deliveryAlignmentStatus: true,
        deliveryAlignmentError: true,
        user: {
          select: {
            id: true,
            email: true
          }
        }
      }
    })

    if (!session) {
      return res.status(404).json({ error: 'Session not found' })
    }

    // Get metrics if they exist
    const metrics = await prisma.sessionMetrics.findUnique({
      where: { sessionId },
      include: {
        session: {
          select: {
            id: true,
            module: true,
            startedAt: true,
            endedAt: true,
            user: {
              select: {
                id: true,
                email: true
              }
            }
          }
        }
      }
    })

    // If no metrics exist yet, return defaults
    if (!metrics) {
      const defaultMetrics = {
        id: null,
        sessionId,
        totalLlmTokens: 0,
        totalLlmDuration: 0,
        avgTtft: 0,
        totalTtsDuration: 0,
        totalTtsAudioDuration: 0,
        avgTtsTtfb: 0,
        totalEouDelay: 0,
        conversationLatencyAvg: 0,
        userWpm: 0,
        userFillerCount: 0,
        userFillerRate: 0,
        userAvgSentenceLength: 0,
        userSpeakingTime: 0,
        userVocabDiversity: 0,
        userResponseTimeAvg: 0,
        assistantWpm: 0,
        assistantFillerCount: 0,
        assistantFillerRate: 0,
        assistantAvgSentenceLength: 0,
        assistantSpeakingTime: 0,
        assistantVocabDiversity: 0,
        assistantResponseTimeAvg: 0,
        totalTurns: 0,
        createdAt: new Date().toISOString(),
        session
      }
      return res.json({ ...defaultMetrics, deliveryAlignmentStatus: session.deliveryAlignmentStatus,
        deliveryAlignmentError: publicAlignmentReason(session.deliveryAlignmentError) })
    }

    res.json({ ...metrics, deliveryAlignmentStatus: session.deliveryAlignmentStatus,
      deliveryAlignmentError: publicAlignmentReason(session.deliveryAlignmentError) })
  } catch (error) {
    console.error('Error fetching session metrics:', error)
    res.status(500).json({ error: 'Failed to fetch metrics' })
  }
}

export async function getSessionTranscript(req: Request, res: Response) {
  try {
    const { sessionId } = req.params

    const ownerId = await getElevateSessionOwnerId(sessionId)
    const { flags, accessDenied } = await resolveRequestExportFlags(req, ownerId)
    if (accessDenied) {
      return exportDenied(res, 'Access denied')
    }

    const transcript = await prisma.sessionTranscript.findUnique({
      where: { sessionId },
      include: {
        session: {
          select: {
            id: true,
            module: true,
            startedAt: true,
            endedAt: true,
            user: {
              select: {
                id: true,
                email: true
              }
            }
          }
        }
      }
    })

    if (!transcript) {
      return res.status(404).json({ error: 'Transcript not found' })
    }

    if (flags.hideTranscriptText) {
      return res.json({
        ...transcript,
        conversationData: { messages: [] },
        transcriptHidden: true,
      })
    }

    res.json(transcript)
  } catch (error) {
    console.error('Error fetching session transcript:', error)
    res.status(500).json({ error: 'Failed to fetch transcript' })
  }
}

export async function downloadSessionTranscript(req: Request, res: Response) {
  try {
    const { sessionId } = req.params
    const { format = 'json' } = req.query

    const ownerId = await getElevateSessionOwnerId(sessionId)
    const { flags, accessDenied } = await resolveRequestExportFlags(req, ownerId)
    if (accessDenied) {
      return exportDenied(res, 'Access denied')
    }

    if (format === 'json' && (flags.hideTranscriptJsonExport || !flags.enableJsonExport)) {
      return exportDenied(res, 'Transcript JSON export is disabled for your account')
    }
    if (format === 'txt' && (flags.hideTranscriptText || !flags.enableTxtExport)) {
      return exportDenied(res, 'Transcript download is disabled for your account')
    }

    const transcript = await prisma.sessionTranscript.findUnique({
      where: { sessionId },
      include: {
        session: {
          select: {
            id: true,
            module: true,
            startedAt: true,
            endedAt: true,
            user: {
              select: {
                email: true
              }
            }
          }
        }
      }
    })

    if (!transcript) {
      return res.status(404).json({ error: 'Transcript not found' })
    }

    const conversationData = transcript.conversationData as any

    // Normalize transcript message shapes across old and new storage formats.
    const messagesFromCurrent = Array.isArray(conversationData?.messages)
      ? conversationData.messages
      : []

    const messagesFromLegacyConversation = Array.isArray(conversationData?.conversation)
      ? conversationData.conversation.map((turn: any, index: number) => ({
          id: turn.id || `legacy_conversation_${index}`,
          role: turn.speaker === 'user' ? 'user' : 'assistant',
          content: turn.text || turn.content || '',
          timestamp: turn.timestamp || new Date().toISOString()
        }))
      : []

    const messagesFromLegacyTurns = Array.isArray(conversationData?.turns)
      ? conversationData.turns.map((turn: any, index: number) => ({
          id: turn.id || `legacy_turn_${index}`,
          role: turn.role === 'user' ? 'user' : 'assistant',
          content: turn.text || turn.content || '',
          timestamp: turn.timestamp || new Date().toISOString()
        }))
      : []

    const normalizedMessages = dedupeTranscriptMessages(
      messagesFromCurrent.length > 0
        ? messagesFromCurrent
        : messagesFromLegacyConversation.length > 0
          ? messagesFromLegacyConversation
          : messagesFromLegacyTurns,
    )

    if (format === 'txt') {
      // Generate plain text transcript
      let textContent = `Session Transcript\n`
      textContent += `Session ID: ${transcript.sessionId}\n`
      textContent += `User: ${transcript.session.user.email}\n`
      textContent += `Module: ${transcript.session.module}\n`
      textContent += `Date: ${transcript.session.startedAt.toISOString()}\n`
      textContent += `Timestamps: ISO 8601 UTC\n`
      textContent += `\n${'='.repeat(50)}\n\n`

      if (normalizedMessages.length > 0) {
        for (const message of normalizedMessages) {
          const speaker = message.role === 'user' ? 'User' : 'Assistant'
          const timestamp = message.timestamp
            ? new Date(message.timestamp).toISOString()
            : new Date().toISOString()
          textContent += `[${timestamp}] ${speaker}: ${message.content || ''}\n\n`
        }
      } else {
        textContent += `No conversation messages found for this session.\n`
      }

      res.setHeader('Content-Type', 'text/plain')
      res.setHeader('Content-Disposition', `attachment; filename="transcript-${sessionId}.txt"`)
      res.send(textContent)
    } else {
      // Return JSON format
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Content-Disposition', `attachment; filename="transcript-${sessionId}.json"`)
      res.json({
        session: transcript.session,
        transcript: conversationData,
        messages: normalizedMessages,
        exported_at: new Date().toISOString()
      })
    }
  } catch (error) {
    console.error('Error downloading session transcript:', error)
    res.status(500).json({ error: 'Failed to download transcript' })
  }
}

export async function getUserSessionsMetrics(req: Request, res: Response) {
  try {
    const { userId } = req.params
    if (!req.user) return res.status(401).json({ error: 'Authentication required' })
    if (req.user.userId !== userId && !isPrivilegedRole(req.user.role)) {
      return res.status(403).json({ error: 'Access denied' })
    }
    const { limit = 10, offset = 0 } = req.query
    const activityWhere = { userId, discardedAt: null, purpose: 'COMMUNICATION' as const, preparationPractice: null }

    const sessions = await prisma.session.findMany({
      where: activityWhere,
      include: {
        metrics: true,
        transcript: {
          select: {
            id: true,
            createdAt: true
          }
        }
      },
      orderBy: { startedAt: 'desc' },
      take: Number(limit),
      skip: Number(offset)
    })

    // Calculate summary statistics
    const totalSessions = await prisma.session.count({
      where: activityWhere,
    })
    const avgMetrics = await prisma.sessionMetrics.aggregate({
      where: {
        session: activityWhere
      },
      _avg: {
        userWpm: true,
        userFillerRate: true,
        conversationLatencyAvg: true,
        totalTurns: true
      }
    })

    res.json({
      sessions,
      summary: {
        totalSessions,
        averageWpm: avgMetrics._avg.userWpm || 0,
        averageFillerRate: avgMetrics._avg.userFillerRate || 0,
        averageLatency: avgMetrics._avg.conversationLatencyAvg || 0,
        averageTurns: avgMetrics._avg.totalTurns || 0
      }
    })
  } catch (error) {
    console.error('Error fetching user session metrics:', error)
    res.status(500).json({ error: 'Failed to fetch user metrics' })
  }
}

/**
 * Calculate basic metrics from conversation text (no audio required)
 * POST /sessions/:sessionId/calculate-text-metrics
 */
export async function calculateTextMetrics(req: Request, res: Response) {
  try {
    const { sessionId } = req.params

    // Never clobber audio-grounded agent metrics with coarse text estimates.
    // The frontend auto-calls this when transcript fragments outnumber stitched
    // turns, which previously replaced ~160 WPM (VAD-measured) with ~35 WPM
    // (words ÷ full session wall-clock).
    const existingMetrics = await prisma.sessionMetrics.findUnique({
      where: { sessionId },
    })
    if (
      existingMetrics &&
      existingMetrics.userWpm > 0 &&
      existingMetrics.userSpeakingTime > 0 &&
      existingMetrics.totalTurns > 0
    ) {
      return res.json({
        message: 'Keeping existing agent metrics (text recompute skipped)',
        metrics: existingMetrics,
        skipped: true,
      })
    }
    
    // Get conversation data
    const transcript = await prisma.sessionTranscript.findUnique({
      where: { sessionId },
      include: { session: true }
    })

    if (!transcript) {
      return res.json({
        sessionId,
        metrics: null,
        message: 'No conversation data yet — session may still be in progress'
      })
    }

    const conversationData = transcript.conversationData as any
    const messagesFromCurrent = Array.isArray(conversationData?.messages)
      ? conversationData.messages
      : []
    const messagesFromLegacyConversation = Array.isArray(conversationData?.conversation)
      ? conversationData.conversation.map((turn: any, index: number) => ({
          id: turn.id || `legacy_conversation_${index}`,
          role: turn.speaker === 'user' ? 'user' : 'assistant',
          content: turn.text || turn.content || '',
          timestamp: turn.timestamp || new Date().toISOString()
        }))
      : []
    const messagesFromLegacyTurns = Array.isArray(conversationData?.turns)
      ? conversationData.turns.map((turn: any, index: number) => ({
          id: turn.id || `legacy_turn_${index}`,
          role: turn.role === 'user' ? 'user' : 'assistant',
          content: turn.text || turn.content || '',
          timestamp: turn.timestamp || new Date().toISOString()
        }))
      : []

    const messages =
      messagesFromCurrent.length > 0
        ? messagesFromCurrent
        : messagesFromLegacyConversation.length > 0
          ? messagesFromLegacyConversation
          : messagesFromLegacyTurns

    if (messages.length === 0) {
      return res.status(400).json({ error: 'No messages found in conversation' })
    }

    // Calculate basic metrics from text
    const userMessages = messages.filter((m: any) => m.role === 'user')
    const assistantMessages = messages.filter((m: any) => m.role === 'assistant')

    // Helper functions
    const countWords = (text: string) => text.trim().split(/\s+/).filter(w => w.length > 0).length
    const countSentences = (text: string) => {
      // Count sentences by punctuation, but ensure at least 1 per non-empty text
      const byPunctuation = text.split(/[.!?]+/).filter(s => s.trim().length > 0).length
      return Math.max(byPunctuation, text.trim().length > 0 ? 1 : 0)
    }
    const fillerWords = ['um', 'uh', 'like', 'you know', 'basically', 'actually', 'literally', 'so', 'well', 'right']
    const countFillers = (text: string) => {
      const lower = text.toLowerCase()
      return fillerWords.reduce((count, filler) => {
        const regex = new RegExp(`\\b${filler}\\b`, 'gi')
        return count + (lower.match(regex) || []).length
      }, 0)
    }
    const getUniqueWords = (text: string) => new Set(text.toLowerCase().split(/\s+/).filter(w => w.length > 2))

    // User metrics - count sentences per message for better accuracy in spoken text
    const userText = userMessages.map((m: any) => m.content || '').join(' ')
    const userWordCount = countWords(userText)
    // For spoken text, use number of messages as minimum sentence count
    const userSentenceCount = Math.max(
      userMessages.reduce((sum: number, m: any) => sum + countSentences(m.content || ''), 0),
      userMessages.length
    )
    const userFillerCount = countFillers(userText)
    const userUniqueWords = getUniqueWords(userText)

    // Assistant metrics
    const assistantText = assistantMessages.map((m: any) => m.content || '').join(' ')
    const assistantWordCount = countWords(assistantText)
    const assistantSentenceCount = Math.max(
      assistantMessages.reduce((sum: number, m: any) => sum + countSentences(m.content || ''), 0),
      assistantMessages.length
    )
    const assistantFillerCount = countFillers(assistantText)
    const assistantUniqueWords = getUniqueWords(assistantText)

    // Calculate time-based metrics from timestamps
    let totalDurationSec = 0
    let userResponseTimes: number[] = []
    let assistantResponseTimes: number[] = []

    for (let i = 1; i < messages.length; i++) {
      const prev = messages[i - 1]
      const curr = messages[i]
      const prevTime = new Date(prev.timestamp).getTime()
      const currTime = new Date(curr.timestamp).getTime()
      const diffSec = (currTime - prevTime) / 1000

      if (diffSec > 0 && diffSec < 300) { // Ignore gaps > 5 min
        if (curr.role === 'user' && prev.role === 'assistant') {
          userResponseTimes.push(diffSec)
        } else if (curr.role === 'assistant' && prev.role === 'user') {
          assistantResponseTimes.push(diffSec)
        }
      }
    }

    if (messages.length >= 2) {
      const firstTime = new Date(messages[0].timestamp).getTime()
      const lastTime = new Date(messages[messages.length - 1].timestamp).getTime()
      totalDurationSec = Math.max(0, (lastTime - firstTime) / 1000)
    }

    const avgUserResponseTime = userResponseTimes.length > 0 
      ? userResponseTimes.reduce((a, b) => a + b, 0) / userResponseTimes.length 
      : 0
    const avgAssistantResponseTime = assistantResponseTimes.length > 0 
      ? assistantResponseTimes.reduce((a, b) => a + b, 0) / assistantResponseTimes.length 
      : 0

    // Transcript timestamps measure conversation/response windows, not actual
    // speech. Keep WPM unavailable until VAD/STT/audio supplies speaking time.
    const userSpeakingTime = 0
    const assistantSpeakingTime = 0
    const userWpm = 0
    const assistantWpm = 0

    // Estimate tokens from text (1 token ≈ 4 characters for English)
    const totalChars = userText.length + assistantText.length
    const estimatedTokens = Math.ceil(totalChars / 4)
    
    // Estimate LLM processing time (based on assistant output at ~50 tokens/sec)
    const assistantTokens = Math.ceil(assistantText.length / 4)
    const estimatedLlmDuration = assistantTokens / 50

    const metricsData = {
      // User metrics
      userWpm: Math.min(userWpm, 200), // Cap at reasonable max
      userFillerCount,
      userFillerRate: userWordCount > 0 ? (userFillerCount / userWordCount) * 100 : 0,
      userAvgSentenceLength: userSentenceCount > 0 ? userWordCount / userSentenceCount : 0,
      userSpeakingTime,
      // Stored as a 0–1 ratio (unique/total), matching the agent's convention.
      // The UI multiplies by 100 for display, so do NOT pre-scale here.
      userVocabDiversity: userWordCount > 0 ? userUniqueWords.size / userWordCount : 0,
      userResponseTimeAvg: avgUserResponseTime,

      // Assistant metrics
      assistantWpm: Math.min(assistantWpm, 200),
      assistantFillerCount,
      assistantFillerRate: assistantWordCount > 0 ? (assistantFillerCount / assistantWordCount) * 100 : 0,
      assistantAvgSentenceLength: assistantSentenceCount > 0 ? assistantWordCount / assistantSentenceCount : 0,
      assistantSpeakingTime,
      // 0–1 ratio (see userVocabDiversity note above).
      assistantVocabDiversity: assistantWordCount > 0 ? assistantUniqueWords.size / assistantWordCount : 0,
      assistantResponseTimeAvg: avgAssistantResponseTime,

      // General metrics
      totalTurns: Math.floor(messages.length / 2),
      conversationLatencyAvg: avgAssistantResponseTime,
      
      // Token/Cost metrics (estimated from text)
      totalLlmTokens: estimatedTokens,
      totalLlmDuration: estimatedLlmDuration,
      avgTtft: avgAssistantResponseTime,
    }

    // Save to database
    await prisma.$transaction(async (tx) => {
      await lockWritableSession(tx, sessionId)
      await tx.sessionMetrics.upsert({
        where: { sessionId },
        update: metricsData,
        create: { sessionId, ...metricsData }
      })
    })

    res.json({
      message: 'Text-based metrics calculated successfully',
      sessionId,
      metrics: metricsData,
      stats: {
        totalMessages: messages.length,
        userMessages: userMessages.length,
        assistantMessages: assistantMessages.length,
        totalDurationSec,
        userWordCount,
        assistantWordCount
      }
    })

  } catch (error) {
    if (error instanceof SessionDiscardedError || error instanceof SessionMissingError) {
      return res.status(error.status).json({ error: error.message })
    }
    console.error('Error calculating text metrics:', error)
    res.status(500).json({ 
      error: 'Failed to calculate text metrics',
      details: error instanceof Error ? error.message : 'Unknown error'
    })
  }
}

/**
 * Reprocess session metrics - triggers audio analysis (Gentle/Praat) on existing session
 * POST /sessions/:sessionId/reprocess
 */
export async function reprocessSessionMetrics(req: Request, res: Response) {
  try {
    const { sessionId } = req.params

    // Reprocess is an admin-gated capability — only available when an admin has
    // enabled it for this user (privileged users always have it).
    const ownerId = await getElevateSessionOwnerId(sessionId)
    const { flags, accessDenied } = await resolveRequestExportFlags(req, ownerId)
    if (accessDenied) {
      return exportDenied(res, 'Access denied')
    }
    if (!flags.enableReprocess) {
      return exportDenied(res, 'Audio reprocessing is disabled for your account')
    }

    // Validate session exists
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: {
        recordings: true,
        transcript: true,
        turns: {
          where: { role: 'user' },
          orderBy: { sequenceNo: 'asc' },
          select: { id: true, segmentId: true, role: true, text: true, words: true },
        },
      }
    })

    if (!session) {
      return res.status(404).json({ error: 'Session not found' })
    }

    // Build deduplicated user transcript for audio alignment
    let transcript = ''
    if (session.transcript && session.transcript.conversationData) {
      const conversationData = session.transcript.conversationData as any
      let rawMessages: Array<{ role: string; content?: string; text?: string; timestamp?: string }> = []

      if (Array.isArray(conversationData.messages)) {
        rawMessages = conversationData.messages
      } else if (Array.isArray(conversationData.turns)) {
        rawMessages = conversationData.turns.map((turn: any) => ({
          role: turn.role,
          content: turn.text || turn.content,
          timestamp: turn.timestamp,
        }))
      } else if (Array.isArray(conversationData.conversation)) {
        rawMessages = conversationData.conversation.map((turn: any) => ({
          role: turn.speaker === 'user' ? 'user' : 'assistant',
          content: turn.text || turn.content,
          timestamp: turn.timestamp,
        }))
      }

      const deduped = dedupeTranscriptMessages(
        rawMessages.map((m) => ({
          role: m.role === 'user' ? 'user' : 'assistant',
          content: m.content || m.text || '',
          timestamp: m.timestamp,
        })),
      )

      transcript = deduped
        .filter((msg) => msg.role === 'user')
        .map((msg) => msg.content || '')
        .join(' ')
    }

    if (!transcript.trim()) {
      return res.status(400).json({ 
        error: 'No transcript found. Session must have conversation data for audio analysis.',
        debug: {
          hasTranscript: !!session.transcript,
          hasConversationData: !!(session.transcript?.conversationData),
          conversationDataKeys: session.transcript?.conversationData ? Object.keys(session.transcript.conversationData) : []
        }
      })
    }
    const fullContentTranscript = transcript

    // Reuse the same deterministic segment merge as Replay/analytics. Selecting
    // one recording while supplying all-session text corrupts resumed sessions.
    const resolvedAudio = await resolveElevateSessionAudio(sessionId, {
      requireCompleteSegments: true,
    })
    let deliveryTranscript: string | null = fullContentTranscript
    if (resolvedAudio?.segments.length) {
      const reprocessTranscripts = buildReprocessTranscripts(
        fullContentTranscript,
        resolvedAudio.segments,
        session.turns,
      )
      deliveryTranscript = reprocessTranscripts.deliveryTranscript
    }

    // If no audio recording exists, gracefully fall back to text-based metric recalculation.
    if (!resolvedAudio?.audioPath) {
      const textMetricsResp = await calculateTextMetrics(req, {
        status: (code: number) => ({
          json: (payload: any) => ({ code, payload })
        }),
        json: (payload: any) => ({ code: 200, payload })
      } as any)

      return res.json({
        message: 'No audio recording found. Recomputed metrics from transcript text instead.',
        sessionId,
        status: 'completed_text_fallback',
        recordingTypeUsed: null,
        result: textMetricsResp
      })
    }

    // Call Python reprocessing script against the merged Replay timeline.
    // Explicit reprocessing also opts older sessions into verified turn alignment.
    queueDeliveryAlignment(sessionId)
    const localAudioPath = resolvedAudio.audioPath
    const pythonScript = join(__dirname, '../../../agent/reprocess_session.py')
    const pythonEnv = resolveAgentPython()
    const timingMetrics = await prisma.sessionMetrics.findUnique({
      where: { sessionId }, select: { processingStatus: true },
    })
    const persistedWords = buildReprocessTimelineWords(
      resolvedAudio.segments,
      applyAlignedDelivery(withApproximatePlaybackTiming(session.turns),
        session.deliveryAlignmentResult, resolvedAudio.inputSignature, resolvedAudio.segments,
        clockSignatureFromStatus(timingMetrics?.processingStatus)),
    ).filter(word => word.timingOrigin === 'forced_alignment' || word.timingOrigin === 'actual')

    // Audio analysis runs for minutes, so hand it to a background job and let
    // the client poll /reprocess-status instead of holding the connection open
    // past the proxy timeout.
    const job = startReprocessJob(sessionId, pythonEnv, [
      pythonScript,
      sessionId,
      localAudioPath,
      fullContentTranscript,
      JSON.stringify(persistedWords),
      deliveryTranscript ?? '',
      resolvedAudio.inputSignature,
    ])

    res.status(202).json({
      message: 'Session reprocessing started',
      sessionId: sessionId,
      status: job.status,
      startedAt: job.startedAt,
      recordingTypeUsed:
        resolvedAudio.segments.length > 1
          ? 'merged_segments'
          : 'segment_audio',
    })

  } catch (error) {
    console.error('Error reprocessing session metrics:', error)
    res.status(500).json({ 
      error: 'Failed to reprocess session metrics',
      details: error instanceof Error ? error.message : 'Unknown error'
    })
  }
}

/**
 * Progress of a background reprocessing job
 * GET /sessions/:sessionId/reprocess-status
 */
export async function getReprocessStatus(req: Request, res: Response) {
  try {
    const { sessionId } = req.params

    const ownerId = await getElevateSessionOwnerId(sessionId)
    const { flags, accessDenied } = await resolveRequestExportFlags(req, ownerId)
    if (accessDenied) {
      return exportDenied(res, 'Access denied')
    }
    if (!flags.enableReprocess) {
      return exportDenied(res, 'Audio reprocessing is disabled for your account')
    }

    const job = getReprocessJob(sessionId)
    if (!job) {
      // No job in memory: either nothing was started, or the API restarted
      // while it ran. The Python process saves metrics itself, so the caller
      // should reload rather than treat this as a failure.
      return res.json({ sessionId, status: 'unknown' })
    }

    return res.json(job)
  } catch (error) {
    console.error('Error reading reprocess status:', error)
    res.status(500).json({
      error: 'Failed to read reprocess status',
      details: error instanceof Error ? error.message : 'Unknown error'
    })
  }
}
