import { abortable } from '../abortable.js'
import type { Utterance } from '../browser/bridge.js'
import type { Decision } from '../candidate/brain.js'

export interface EnginePorts {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  transcribe(u: Utterance, signal?: AbortSignal): Promise<string>
  decide(heard: string, signal?: AbortSignal): Promise<Decision>
  commit(heard: string, spoken: string | null): void
  /** Resolves once the first chunk of the reply is ready; the rest keeps synthesizing while it plays. */
  synthesize(text: string, turn: number, signal?: AbortSignal): Promise<{ audio: AsyncIterable<Buffer>; meta: Promise<Record<string, unknown>> }>
  play(id: string, audio: AsyncIterable<Buffer>): Promise<{ startEpoch: number; micOpenAtStart: boolean; finished: Promise<{ stopped: boolean; epochMs: number; underruns?: number }> }>
  stop(id: string): void | Promise<void>
  /** Whether the application currently has its microphone track enabled (the "listening" indicator). */
  micOpen(): Promise<boolean>
  appSpeaking(): boolean
  /** Adapter-level completion signal observed in the UI (e.g. "Practice time is up"). */
  completion(): Promise<{ complete: boolean; reason?: string } | null>
  log(kind: string, data?: Record<string, unknown>, epochMs?: number): void
  /** Fixed reply for this candidate turn (manual scenarios, e.g. asking to skip); null = generate normally. */
  scriptedReply?(turn: number): string | null
  /** UI step after the candidate finished speaking (manual scenarios: Finish answer / Skip / Next). */
  afterSpeech?(turn: number): Promise<{ action: 'continue' } | { action: 'stop'; reason: StopReason }>
}

export interface EngineOptions {
  /** Silence after SpashtAI's last utterance before the candidate treats the turn as finished. */
  replyAfterSilenceMs: number
  thinkDelayMs: () => number
  /** How long to wait for the app to open its microphone before giving up on a reply. */
  micGateMs: number
  /** SpashtAI speech overlapping candidate playback for this long makes the candidate stop (yield). */
  yieldAfterMs: number
  maxTurns: number
  maxDurationMs: number
  /** No SpashtAI speech for this long while the candidate is waiting ends the run as stalled. */
  appSilenceTimeoutMs: number
  silentTurns: number[]
  silenceMs: number
  completionPollMs: number
  /** Hard bound on one reply decision, independent of the provider's own timeout (a hung fetch must not stall the run). */
  decideTimeoutMs?: number
}

export type StopReason = StopKind & { /** Who the stop points at, when known (e.g. an app error banner). */ source?: 'application' | 'tool' | 'setup' }
export type StopKind =
  | { kind: 'natural'; detail: string }
  | { kind: 'max_turns'; detail: string }
  | { kind: 'max_duration'; detail: string }
  | { kind: 'app_silent'; detail: string }
  | { kind: 'error'; detail: string }
  | { kind: 'cancelled'; detail: string }
  /** Manual scenarios: the scripted learner plan (e.g. Finish, Next, Skip) was carried out completely. */
  | { kind: 'plan_complete'; detail: string }
  /** The whole-run watchdog fired (setup, conversation or verification hung). */
  | { kind: 'timeout'; detail: string }

export interface TurnRecord {
  turn: number
  heard: string
  heardUtterances: string[]
  appSpeechEndEpoch: number
  decision: Decision['action'] | 'error'
  sessionCompleteHint: boolean
  spoken: string | null
  suppressed?: string
  candidateStartEpoch?: number
  candidateEndEpoch?: number
  stoppedEarly?: boolean
  micOpenAtStart?: boolean
  responseGapMs?: number
  nextAppSpeechStartEpoch?: number
  appResponseLatencyMs?: number
  generationMs?: number
  /** Time until the first playable chunk of the reply was ready. */
  synthesisMs?: number
  deliberateSilenceMs?: number
  appSpokeDuringSilence?: boolean
  audioMeta?: Record<string, unknown>
  audioError?: string
  /** Voiced audio actually carried by the app's microphone track while this reply played (failure evidence). */
  micTrackVoicedMs?: number
  /** Best match of this spoken reply in the application's saved transcript (word recall 0–1). */
  savedRecall?: number
}

interface Pending { u: Utterance; text: Promise<string>; settled: boolean; value: string }

class Cancelled extends Error {}

export class ConversationEngine {
  readonly turns: TurnRecord[] = []
  readonly transcripts: Array<{ id: string; startEpoch: number; endEpoch: number; text: string; error?: string }> = []
  private pending: Pending[] = []
  private seen = new Set<string>()
  private lastAppSpeechEnd = 0
  private lastAppSpeechStart = 0
  private lastActivity = 0
  private speechStarts = 0
  private turnAbort: AbortController | null = null
  private playingId: string | null = null
  private stopReason: StopReason | null = null
  private candidateTurns = 0
  private startedAt = 0
  private readonly runAbort = new AbortController()
  private readonly silenceDone = new Set<number>()
  private readonly late: Promise<string>[] = []
  candidateThinksComplete = false

  constructor(private readonly ports: EnginePorts, private readonly opts: EngineOptions) {}

  get spokenTurns(): number { return this.candidateTurns }

  onSpeechStart(epochMs: number): void {
    this.speechStarts++
    this.lastAppSpeechStart = epochMs
    this.lastActivity = Math.max(this.lastActivity, epochMs)
    const last = this.turns.at(-1)
    if (last?.candidateEndEpoch && !last.nextAppSpeechStartEpoch && epochMs >= last.candidateEndEpoch) {
      last.nextAppSpeechStartEpoch = epochMs
      last.appResponseLatencyMs = Math.round(epochMs - last.candidateEndEpoch)
    }
    // New speech invalidates a reply still being prepared for the previous turn.
    if (this.turnAbort && !this.playingId) this.turnAbort.abort(new Cancelled('app resumed speaking'))
  }

  onUtterance(u: Utterance): void {
    if (this.seen.has(u.id)) { this.ports.log('duplicate_utterance_ignored', { id: u.id }); return }
    this.seen.add(u.id)
    this.lastAppSpeechEnd = Math.max(this.lastAppSpeechEnd, u.endEpoch)
    this.lastActivity = Math.max(this.lastActivity, u.endEpoch)
    const entry: Pending = { u, settled: false, value: '', text: Promise.resolve('') }
    // Utterances after the stop (e.g. a closing remark) are still recognized for the evidence, not answered.
    const late = this.stopReason !== null
    entry.text = this.ports.transcribe(u, late ? undefined : this.runAbort.signal).then(text => {
      entry.settled = true; entry.value = text
      this.transcripts.push({ id: u.id, startEpoch: u.startEpoch, endEpoch: u.endEpoch, text })
      this.ports.log('app_utterance_recognized', { id: u.id, text, ...(late ? { afterConversationStopped: true } : {}) })
      return text
    }, error => {
      entry.settled = true; entry.value = ''
      const message = error instanceof Error ? error.message : String(error)
      this.transcripts.push({ id: u.id, startEpoch: u.startEpoch, endEpoch: u.endEpoch, text: '', error: message })
      this.ports.log('app_utterance_recognition_failed', { id: u.id, error: message })
      return ''
    })
    if (late) this.late.push(entry.text)
    else this.pending.push(entry)
  }

  /** Waits (bounded) for recognition of utterances that arrived after the conversation stopped. */
  async settleLate(timeoutMs: number, signal: AbortSignal): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await abortable(Promise.race([Promise.allSettled(this.late), new Promise(r => { timer = setTimeout(r, timeoutMs) })]), signal)
    } finally { clearTimeout(timer) }
  }

  stop(reason: StopReason): void {
    if (this.stopReason) return
    this.stopReason = reason
    this.turnAbort?.abort(new Cancelled(reason.kind))
    this.runAbort.abort(new Cancelled(reason.kind))
    if (this.playingId) this.stopPlayback(this.playingId)
  }

  private stopPlayback(id: string): void {
    void Promise.resolve().then(() => this.ports.stop(id))
      .catch(error => this.ports.log('candidate_stop_error', { id, error: String(error) }))
  }

  async run(): Promise<StopReason> {
    this.startedAt = this.ports.now()
    this.lastActivity = this.startedAt
    let lastPoll = 0
    while (!this.stopReason) {
      const now = this.ports.now()
      if (now - this.startedAt >= this.opts.maxDurationMs) { this.stop({ kind: 'max_duration', detail: `reached ${Math.round(this.opts.maxDurationMs / 1000)} s limit` }); break }
      if (now - lastPoll >= this.opts.completionPollMs) {
        lastPoll = now
        const done = await abortable(this.ports.completion(), this.runAbort.signal).catch(() => null)
        if (this.stopReason) break
        if (done?.complete) { this.stop({ kind: 'natural', detail: done.reason ?? 'application signalled completion' }); break }
      }
      if (this.candidateTurns >= this.opts.maxTurns) { this.stop({ kind: 'max_turns', detail: `candidate spoke ${this.candidateTurns} times (limit ${this.opts.maxTurns})` }); break }
      if (this.readyForTurn(now)) {
        try { await this.handleTurn() } catch (error) {
          if (!(error instanceof Cancelled) && !this.stopReason) {
            this.ports.log('turn_failed', { error: error instanceof Error ? error.message : String(error) })
            this.stop({ kind: 'error', detail: error instanceof Error ? error.message : String(error) })
          }
        }
        continue
      }
      if (!this.pending.length && !this.ports.appSpeaking() && now - this.lastActivity >= this.opts.appSilenceTimeoutMs) {
        this.stop({ kind: 'app_silent', detail: `no SpashtAI speech for ${Math.round(this.opts.appSilenceTimeoutMs / 1000)} s while waiting` })
        break
      }
      await this.ports.sleep(100).catch(() => undefined)
    }
    return this.stopReason!
  }

  private boundedDecide(heard: string, signal: AbortSignal): Promise<Decision> {
    const limit = this.opts.decideTimeoutMs
    if (!limit) return abortable(this.ports.decide(heard, signal), signal)
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`response generation did not settle within ${Math.round(limit / 1000)} s`)), limit)
    })
    return abortable(Promise.race([this.ports.decide(heard, signal), bound]), signal).finally(() => clearTimeout(timer))
  }

  private readyForTurn(now: number): boolean {
    if (!this.pending.length || this.ports.appSpeaking()) return false
    if (now - this.lastAppSpeechEnd < this.opts.replyAfterSilenceMs) return false
    return this.pending.every(p => p.settled)
  }

  private async handleTurn(): Promise<void> {
    const segments = this.pending
    this.pending = []
    const heardParts = segments.map(s => s.value).filter(Boolean)
    const heard = heardParts.join(' ').trim()
    const appSpeechEnd = Math.max(...segments.map(s => s.u.endEpoch))
    const startsBefore = this.speechStarts
    if (!heard) { this.ports.log('turn_skipped_no_recognized_speech', { utterances: segments.map(s => s.u.id) }); return }
    const record: TurnRecord = { turn: this.turns.length + 1, heard, heardUtterances: segments.map(s => s.u.id), appSpeechEndEpoch: appSpeechEnd,
      decision: 'error', sessionCompleteHint: false, spoken: null }
    const abort = new AbortController()
    this.turnAbort = abort
    const signal = AbortSignal.any([abort.signal, this.runAbort.signal])
    let handlingAudio = false
    const requeue = (why: string) => {
      // Keep what was heard: the next turn answers it together with whatever SpashtAI added.
      this.pending = [...segments, ...this.pending]
      this.ports.log('reply_cancelled', { turn: record.turn, why })
    }
    try {
      const g0 = this.ports.now()
      const scripted = this.ports.scriptedReply?.(this.candidateTurns + 1) ?? null
      const decision: Decision = scripted ? { action: 'answer', text: scripted, sessionComplete: false, note: 'scripted reply for this scenario step' } : await this.boundedDecide(heard, signal)
      record.generationMs = this.ports.now() - g0
      record.decision = decision.action
      record.sessionCompleteHint = decision.sessionComplete
      if (decision.sessionComplete) this.candidateThinksComplete = true
      this.ports.log('candidate_decision', { turn: record.turn, heard, action: decision.action, text: decision.text, sessionComplete: decision.sessionComplete, note: decision.note, generationMs: record.generationMs })
      if (decision.action === 'wait') { this.ports.commit(heard, null); this.turns.push(record); return }

      const nextTurn = this.candidateTurns + 1
      if (this.opts.silentTurns.includes(nextTurn) && this.opts.silenceMs > 0 && !this.silenceDone.has(nextTurn)) {
        this.silenceDone.add(nextTurn)
        const startsAtSilence = this.speechStarts
        this.ports.log('deliberate_silence_start', { turn: record.turn, ms: this.opts.silenceMs })
        await this.ports.sleep(this.opts.silenceMs, this.runAbort.signal)
        record.deliberateSilenceMs = this.opts.silenceMs
        record.appSpokeDuringSilence = this.speechStarts > startsAtSilence
        this.ports.log('deliberate_silence_end', { turn: record.turn, appSpokeDuringSilence: record.appSpokeDuringSilence })
        if (record.appSpokeDuringSilence) {
          // SpashtAI re-prompted or moved on; answer in the light of what it said.
          await this.waitForQuiet()
          this.ports.commit(heard, null)
          record.suppressed = 'app spoke during deliberate silence; reply regenerated with the new prompt'
          this.turns.push(record)
          return
        }
      }

      const s0 = this.ports.now()
      handlingAudio = true
      const synthesis = this.ports.synthesize(decision.text, record.turn, signal).then(audio => {
        void audio.meta.catch(() => undefined) // Observe early rejection while gating or starting playback.
        return audio
      })
      const audio = await abortable(synthesis, signal)
      const metadataFailure = audio.meta.then(() => new Promise<never>(() => undefined))
      const whileProducingAudio = <T>(work: Promise<T>) => abortable(Promise.race([work, metadataFailure]), signal)
      record.synthesisMs = this.ports.now() - s0
      const target = appSpeechEnd + this.opts.thinkDelayMs()
      const wait = target - this.ports.now()
      if (wait > 0) await whileProducingAudio(this.ports.sleep(wait, signal))
      if (this.speechStarts !== startsBefore || this.ports.appSpeaking()) throw new Cancelled('app resumed speaking before the reply')

      const gateStart = this.ports.now()
      let open = await whileProducingAudio(this.ports.micOpen())
      while (!open && this.ports.now() - gateStart < this.opts.micGateMs) {
        await whileProducingAudio(this.ports.sleep(200, signal))
        if (this.speechStarts !== startsBefore) throw new Cancelled('app resumed speaking while the microphone was closed')
        open = await whileProducingAudio(this.ports.micOpen())
      }
      if (!open) {
        record.suppressed = `application microphone stayed closed for ${this.opts.micGateMs} ms`
        this.ports.log('reply_suppressed_mic_closed', { turn: record.turn, waitedMs: this.opts.micGateMs })
        this.ports.commit(heard, null)
        this.turns.push(record)
        return
      }

      const id = `candidate-${String(nextTurn).padStart(3, '0')}`
      this.playingId = id
      this.candidateTurns = nextTurn
      const starting = this.ports.play(id, audio.audio).then(played => {
        void played.finished.catch(() => undefined)
        return played
      })
      const played = await abortable(starting, signal)
      record.candidateStartEpoch = played.startEpoch
      record.micOpenAtStart = played.micOpenAtStart
      record.responseGapMs = Math.round(played.startEpoch - appSpeechEnd)
      this.turns.push(record)
      this.ports.log('candidate_speech_start', { turn: record.turn, id, text: decision.text, responseGapMs: record.responseGapMs, micOpenAtStart: played.micOpenAtStart }, played.startEpoch)
      const overlapStart = this.speechStarts
      const watch = new AbortController()
      const yieldWatch = (async () => {
        let overlapSince = 0
        while (!watch.signal.aborted && !signal.aborted) {
          if (this.ports.appSpeaking() && this.speechStarts > overlapStart) {
            overlapSince ||= this.ports.now()
            if (this.ports.now() - overlapSince >= this.opts.yieldAfterMs) {
              this.ports.log('candidate_yielded_to_app', { turn: record.turn })
              abort.abort(new Cancelled('yielded to SpashtAI'))
              this.stopPlayback(id)
              return
            }
          } else overlapSince = 0
          await this.ports.sleep(100, watch.signal)
        }
      })()
      const playback = played.finished.then(async end => ({ ...end, meta: end.stopped ? {} : await audio.meta }))
      const result = await whileProducingAudio(Promise.race([playback, yieldWatch.then(() => playback)]))
        .catch(error => {
          if (!signal.aborted || error !== signal.reason) throw error
          return { stopped: true, epochMs: this.ports.now(), underruns: 0, meta: {} }
        }).finally(() => watch.abort(new Cancelled('playback settled')))
      this.playingId = null
      record.candidateEndEpoch = result.epochMs
      record.stoppedEarly = result.stopped
      record.audioMeta = { ...result.meta, underruns: result.underruns ?? 0 }
      record.spoken = decision.text
      handlingAudio = false
      this.lastActivity = Math.max(this.lastActivity, result.epochMs)
      this.ports.log('candidate_speech_end', { turn: record.turn, id, stoppedEarly: result.stopped }, result.epochMs)
      this.ports.commit(heard, result.stopped ? `${decision.text} [cut off]` : decision.text)
      if (this.ports.afterSpeech && !result.stopped && !this.stopReason) {
        const next = await abortable(this.ports.afterSpeech(nextTurn), this.runAbort.signal)
        // The UI step may take a while (saving); its own activity is not SpashtAI silence.
        this.lastActivity = Math.max(this.lastActivity, this.ports.now())
        if (next.action === 'stop') this.stop(next.reason)
      }
    } catch (error) {
      const id = this.playingId
      this.playingId = null
      if (error instanceof Cancelled || (signal.aborted && error === signal.reason)) {
        if (!this.stopReason) requeue(error instanceof Error ? error.message : 'cancelled')
        return
      }
      if (handlingAudio) {
        record.audioError = error instanceof Error ? error.message : String(error)
        if (record.candidateStartEpoch !== undefined) {
          record.candidateEndEpoch = this.ports.now()
          record.stoppedEarly = true
        } else this.turns.push(record)
        if (id) this.stopPlayback(id)
      }
      throw error
    } finally {
      abort.abort(new Cancelled('turn finished'))
      if (this.turnAbort === abort) this.turnAbort = null
    }
  }

  private async waitForQuiet(): Promise<void> {
    while (!this.stopReason && (this.ports.appSpeaking() || this.ports.now() - this.lastAppSpeechEnd < this.opts.replyAfterSilenceMs)) {
      await this.ports.sleep(100).catch(() => undefined)
    }
  }
}
