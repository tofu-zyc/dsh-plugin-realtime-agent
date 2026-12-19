/**
 * Local voice intent triage and streaming voice buffer for the duplex realtime agent.
 *
 * Converts streaming ASR events into committed/live voice context for observations and
 * classifies each transcript fragment into live steering or ignore. Voice input never
 * stops or pauses the session (only double-Esc stops the loop).
 * Each utterance carries an utteranceId and optional per-utterance sequence number so late
 * or out-of-order ASR results are archived instead of overwriting the newest target.
 *
 * @module @deepseek-ai/dsh-realtime-agent/voice-router
 */

/** One committed or live voice segment tracked by the buffer. */
export interface VoiceSegment {
  /** Stable segment id assigned when the text becomes final. */
  readonly id: string
  /** Recognized text content. */
  readonly text: string
  /** Whether the segment is finalized. */
  readonly isFinal: boolean
  /** Time the segment started, in milliseconds. */
  readonly startTs: number
  /** Last update time, in milliseconds. */
  readonly updatedTs: number
  /** Utterance that produced this segment, when known. */
  readonly utteranceId?: string
  /** Per-utterance sequence number of the final transcript. */
  readonly seq?: number
  /** Turn id that consumed this segment, when already observed by a model turn. */
  readonly consumedByTurn?: string
}

/** Normalized streaming ASR event consumed by the buffer and router. */
export type VoiceStreamEvent =
  | { readonly type: 'vad_start'; readonly tMs?: number; readonly utteranceId?: string }
  | { readonly type: 'interim'; readonly text: string; readonly tMs?: number; readonly utteranceId?: string; readonly seq?: number }
  | { readonly type: 'final'; readonly text: string; readonly tMs?: number; readonly utteranceId?: string; readonly seq?: number }
  | { readonly type: 'vad_end'; readonly tMs?: number; readonly utteranceId?: string }

/** Detached view of the current voice stream for one observation. */
export interface VoiceSnapshot {
  /** Whether speech or unfinalized text is currently active. */
  readonly isSpeaking: boolean
  /** Finalized texts not yet consumed by a model observation. */
  readonly committedSinceLastTurn: readonly string[]
  /** Currently unfinalized transcript text. */
  readonly liveUtterance: string
  /** Recently consumed finalized texts for short-term context. */
  readonly recentHistory: readonly string[]
}

/** Construction options for {@link VoiceStreamBuffer}. */
export interface VoiceStreamBufferOptions {
  /** Clock returning milliseconds; defaults to `Date.now`. */
  readonly nowMs?: () => number
  /** How long consumed voice history remains visible, in milliseconds. Default 10000. */
  readonly recentHistoryWindowMs?: number
  /** Maximum consumed history entries retained for prompt context. Default 8. */
  readonly recentHistoryLimit?: number
  /** Maximum committed segments retained before the oldest are dropped. Default 64. */
  readonly maxSegments?: number
}

interface ConsumedHistoryEntry {
  readonly text: string
  readonly tMs: number
}

/** Outcome of applying one streaming text event to the buffer. */
export type VoiceBufferApplyStatus = 'ok' | 'stale'

const MAX_CLOSED_UTTERANCES = 128

/**
 * Bounded voice text buffer with a committed cursor, live unfinalized text, and
 * utterance identity tracking for late or out-of-order results.
 */
export class VoiceStreamBuffer {
  private readonly nowMs: () => number
  private readonly recentHistoryWindowMs: number
  private readonly recentHistoryLimit: number
  private readonly maxSegments: number
  private readonly committed: VoiceSegment[] = []
  private readonly history: ConsumedHistoryEntry[] = []
  private consumedCount = 0
  private segmentCounter = 0
  private vadActive = false
  private liveText = ''
  private liveStartTs: number | undefined
  private utteranceCounter = 0
  private latestUtteranceSerial = 0
  private currentUtteranceId: string | undefined
  private currentUtteranceSerial = 0
  private latestCommittedSerial = 0
  private currentSeq = -1
  private readonly utteranceSerials = new Map<string, number>()
  private readonly closedUtterances = new Set<string>()

  /** @param options - clock and retention bounds. */
  constructor(options: VoiceStreamBufferOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.recentHistoryWindowMs = options.recentHistoryWindowMs ?? 10_000
    this.recentHistoryLimit = options.recentHistoryLimit ?? 8
    this.maxSegments = options.maxSegments ?? 64
  }

  private timeOf(tMs: number | undefined): number {
    const value = tMs ?? this.nowMs()
    return Number.isFinite(value) ? value : this.nowMs()
  }

  private newUtteranceId(): string {
    this.utteranceCounter += 1
    return `voice-u${this.utteranceCounter}`
  }

  private registerUtterance(utteranceId: string | undefined): { id: string; serial: number; created: boolean } {
    if (utteranceId !== undefined && utteranceId.length > 0) {
      const existing = this.utteranceSerials.get(utteranceId)
      if (existing !== undefined) return { id: utteranceId, serial: existing, created: false }
      this.latestUtteranceSerial += 1
      const serial = this.latestUtteranceSerial
      this.utteranceSerials.set(utteranceId, serial)
      if (this.utteranceSerials.size > MAX_CLOSED_UTTERANCES * 2) {
        const oldest = [...this.utteranceSerials.entries()].sort((a, b) => a[1] - b[1])[0]
        if (oldest !== undefined) this.utteranceSerials.delete(oldest[0])
      }
      return { id: utteranceId, serial, created: true }
    }
    if (this.currentUtteranceId !== undefined && !this.closedUtterances.has(this.currentUtteranceId)) {
      return { id: this.currentUtteranceId, serial: this.currentUtteranceSerial, created: false }
    }
    const id = this.newUtteranceId()
    this.latestUtteranceSerial += 1
    const serial = this.latestUtteranceSerial
    this.utteranceSerials.set(id, serial)
    return { id, serial, created: true }
  }

  private switchUtterance(id: string, serial: number): void {
    if (this.currentUtteranceId === id) return
    this.currentUtteranceId = id
    this.currentUtteranceSerial = serial
    this.currentSeq = -1
    this.liveText = ''
    this.liveStartTs = undefined
  }

  private archiveStale(text: string, utteranceId: string | undefined, tMs: number): void {
    if (utteranceId !== undefined) this.closedUtterances.add(utteranceId)
    if (text.length > 0) this.history.push({ text, tMs })
    while (this.history.length > Math.max(this.recentHistoryLimit * 2, this.recentHistoryLimit)) this.history.shift()
  }

  /** Current utterance identity and last applied sequence, when any. */
  activeUtterance(): { readonly utteranceId?: string; readonly seq: number } {
    return {
      ...this.currentUtteranceId !== undefined ? { utteranceId: this.currentUtteranceId } : {},
      seq: this.currentSeq,
    }
  }

  /**
   * Apply one streaming ASR event to the committed/live buffers.
   * @param event - normalized voice stream event.
   * @returns `stale` when the event belonged to a closed or older utterance.
   */
  applyEvent(event: VoiceStreamEvent): VoiceBufferApplyStatus {
    const tMs = this.timeOf(event.tMs)
    switch (event.type) {
      case 'vad_start': {
        const registered = this.registerUtterance(event.utteranceId)
        if (event.utteranceId !== undefined && this.closedUtterances.has(event.utteranceId)) {
          this.archiveStale('', event.utteranceId, tMs)
          return 'stale'
        }
        this.switchUtterance(registered.id, registered.serial)
        this.vadActive = true
        this.liveStartTs = tMs
        this.liveText = ''
        return 'ok'
      }
      case 'interim': {
        const text = event.text.trim()
        if (text.length === 0) return 'ok'
        const registered = this.registerUtterance(event.utteranceId)
        if (event.utteranceId !== undefined && this.closedUtterances.has(event.utteranceId)) {
          this.archiveStale(text, event.utteranceId, tMs)
          return 'stale'
        }
        if (event.utteranceId !== undefined && registered.id !== this.currentUtteranceId && registered.serial < Math.max(this.currentUtteranceSerial, this.latestCommittedSerial)) {
          this.archiveStale(text, event.utteranceId, tMs)
          return 'stale'
        }
        if (registered.id !== this.currentUtteranceId) this.switchUtterance(registered.id, registered.serial)
        if (event.seq !== undefined) {
          if (event.seq <= this.currentSeq) return 'stale'
          this.currentSeq = event.seq
        }
        this.vadActive = true
        this.liveStartTs ??= tMs
        this.liveText = text
        return 'ok'
      }
      case 'final': {
        const text = event.text.trim()
        if (text.length === 0) return 'ok'
        if (event.utteranceId !== undefined && this.closedUtterances.has(event.utteranceId)) {
          this.archiveStale(text, event.utteranceId, tMs)
          return 'stale'
        }
        const registered = this.registerUtterance(event.utteranceId)
        if (event.utteranceId !== undefined && registered.id !== this.currentUtteranceId && registered.serial < Math.max(this.currentUtteranceSerial, this.latestCommittedSerial)) {
          this.archiveStale(text, event.utteranceId, tMs)
          return 'stale'
        }
        if (event.seq !== undefined && registered.id === this.currentUtteranceId && event.seq <= this.currentSeq) {
          this.archiveStale(text, event.utteranceId, tMs)
          return 'stale'
        }
        if (registered.id !== this.currentUtteranceId && event.utteranceId !== undefined) {
          this.liveText = ''
          this.liveStartTs = undefined
        }
        this.segmentCounter += 1
        const segment: VoiceSegment = {
          id: `voice-${this.segmentCounter}`,
          text,
          isFinal: true,
          startTs: this.liveStartTs ?? tMs,
          updatedTs: tMs,
          utteranceId: registered.id,
          ...event.seq !== undefined ? { seq: event.seq } : event.utteranceId !== undefined && registered.serial !== this.currentUtteranceSerial ? {} : {},
        }
        this.committed.push(segment)
        this.latestCommittedSerial = Math.max(this.latestCommittedSerial, registered.serial)
        if (this.currentUtteranceId === registered.id) {
          this.closedUtterances.add(registered.id)
          this.currentUtteranceId = undefined
          this.currentUtteranceSerial = 0
          this.currentSeq = -1
        }
        this.trimCommitted()
        this.liveText = ''
        this.liveStartTs = undefined
        this.vadActive = false
        return 'ok'
      }
      case 'vad_end':
        this.vadActive = false
        return 'ok'
    }
  }

  /**
   * Return the current speaking state, unconsumed committed texts, live text, and recent history.
   * @returns detached voice snapshot for observation injection.
   */
  snapshot(): VoiceSnapshot {
    const now = this.nowMs()
    const history = this.history
      .filter(entry => now - entry.tMs <= this.recentHistoryWindowMs)
      .slice(-this.recentHistoryLimit)
      .map(entry => entry.text)
    return {
      isSpeaking: this.vadActive || this.liveText.length > 0,
      committedSinceLastTurn: this.committed.slice(this.consumedCount).map(segment => segment.text),
      liveUtterance: this.liveText,
      recentHistory: history,
    }
  }

  /** Drop the in-progress live utterance without touching committed history. */
  cancelLive(): void {
    this.vadActive = false
    this.liveText = ''
    this.liveStartTs = undefined
    if (this.currentUtteranceId !== undefined) this.closedUtterances.add(this.currentUtteranceId)
    this.currentUtteranceId = undefined
    this.currentUtteranceSerial = 0
    this.currentSeq = -1
  }

  /**
   * Mark all currently committed segments as consumed by one model observation.
   * @param turnId - Optional observation/turn identifier recorded on consumed segments.
   */
  markConsumed(turnId?: string): void {
    if (this.consumedCount >= this.committed.length) return
    const now = this.nowMs()
    for (let index = this.consumedCount; index < this.committed.length; index += 1) {
      const segment = this.committed[index]!
      if (turnId !== undefined) {
        const consumed: VoiceSegment = { ...segment, consumedByTurn: turnId }
        this.committed[index] = consumed
      }
      this.history.push({ text: segment.text, tMs: now })
    }
    this.consumedCount = this.committed.length
    while (this.history.length > Math.max(this.recentHistoryLimit * 2, this.recentHistoryLimit)) this.history.shift()
  }

  /**
   * Return detached committed segment copies for monitoring and tests.
   * @returns all retained committed segments in recognition order.
   */
  segments(): readonly VoiceSegment[] {
    return this.committed.map(segment => ({ ...segment }))
  }

  private trimCommitted(): void {
    while (this.committed.length > this.maxSegments) {
      this.committed.shift()
      if (this.consumedCount > 0) this.consumedCount -= 1
    }
  }
}

/** Tier produced by local voice routing. */
export type VoiceRouteTier = 'HARD_BARGE_IN' | 'VOICE_DELTA' | 'IGNORE'

/** Classification result for one streaming voice event. */
export interface VoiceRouteDecision {
  /** Local routing tier. */
  readonly tier: VoiceRouteTier
  /** Trimmed recognized text (empty for VAD-only events). */
  readonly text: string
  /** Source event type. */
  readonly event: VoiceStreamEvent['type']
  /** Optional diagnostic reason for IGNORE decisions. */
  readonly reason?: string
  /** Utterance that produced this event, when known. */
  readonly utteranceId?: string
  /** Per-utterance sequence number, when supplied by the ASR provider. */
  readonly seq?: number
  /** True when the event belonged to a closed or older utterance and was archived. */
  readonly stale?: boolean
}

/** Construction options for {@link VoiceRouter}. */
export interface VoiceRouterOptions extends VoiceStreamBufferOptions {
  /** Minimum interval between interim-triggered voice wakes in milliseconds. Default 250. */
  readonly interimWakeMs?: number
  /** Keywords that trigger hard barge-in while the agent is busy. */
  readonly bargeInKeywords?: readonly string[]
  /** Short acknowledgements and filler words ignored without waking the model. */
  readonly ignoreBackchannels?: readonly string[]
}

/** Context supplied to {@link VoiceRouter.process}. */
export interface VoiceRouteContext {
  /** Whether a model request or queued action is currently active. */
  readonly busy?: boolean
}

const DEFAULT_BARGE_IN_KEYWORDS: readonly string[] = []

const DEFAULT_IGNORE_BACKCHANNELS: readonly string[] = [
  '嗯', '哦', '啊', '好的', '对', '行',
]

function cleanedForMatch(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * Local deterministic voice intent router plus streaming voice buffer.
 */
export class VoiceRouter {
  /** Streaming buffer projected into observations. */
  readonly buffer: VoiceStreamBuffer
  private readonly nowMs: () => number
  private readonly interimWakeMs: number
  private readonly bargeInKeywords: readonly string[]
  private readonly ignoreBackchannels: ReadonlySet<string>
  private lastInterimWakeAt = -Infinity
  private lastInterimText = ''

  /** @param options - keyword lists, interim throttle, clock, and buffer bounds. */
  constructor(options: VoiceRouterOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.interimWakeMs = options.interimWakeMs ?? 250
    this.bargeInKeywords = options.bargeInKeywords ?? DEFAULT_BARGE_IN_KEYWORDS
    this.ignoreBackchannels = new Set((options.ignoreBackchannels ?? DEFAULT_IGNORE_BACKCHANNELS).map(item => cleanedForMatch(item)))
    this.buffer = new VoiceStreamBuffer(options)
  }

  /**
   * Apply one voice stream event and classify its routing tier.
   * @param event - normalized ASR event.
   * @param context - current session busy state for hard barge-in gating.
   * @returns routing decision for the event.
   */
  process(event: VoiceStreamEvent, context: VoiceRouteContext = {}): VoiceRouteDecision {
    if (event.type === 'vad_start' || event.type === 'vad_end') {
      this.buffer.applyEvent(event)
      if (event.type === 'vad_start') {
        this.lastInterimText = ''
        this.lastInterimWakeAt = -Infinity
      }
      const active = this.buffer.activeUtterance()
      return {
        tier: 'IGNORE',
        text: '',
        event: event.type,
        reason: 'vad',
        ...active.utteranceId !== undefined ? { utteranceId: active.utteranceId } : {},
      }
    }
    const text = event.text.trim()
    if (text.length === 0) {
      this.buffer.applyEvent(event)
      return { tier: 'IGNORE', text, event: event.type, reason: 'empty' }
    }
    // Voice transcripts never trigger hard barge-in or stop/pause the session;
    // stopping is exclusively handled by the native double-Esc emergency stop.
    void this.bargeInKeywords
    void context
    if (this.isBackchannel(text)) return { tier: 'IGNORE', text, event: event.type, reason: 'backchannel' }
    if (this.isNoise(text)) return { tier: 'IGNORE', text, event: event.type, reason: 'noise' }
    if (event.type === 'interim') {
      const status = this.buffer.applyEvent(event)
      if (status === 'stale') return { tier: 'IGNORE', text, event: event.type, reason: 'stale_utterance', stale: true }
      const active = this.buffer.activeUtterance()
      if (text === this.lastInterimText) {
        return { tier: 'IGNORE', text, event: event.type, reason: 'unchanged', ...active.utteranceId !== undefined ? { utteranceId: active.utteranceId } : {}, ...event.seq !== undefined ? { seq: event.seq } : {} }
      }
      const now = this.nowMs()
      if (now - this.lastInterimWakeAt < this.interimWakeMs) {
        return { tier: 'IGNORE', text, event: event.type, reason: 'throttled', ...active.utteranceId !== undefined ? { utteranceId: active.utteranceId } : {} }
      }
      this.lastInterimWakeAt = now
      this.lastInterimText = text
      return { tier: 'VOICE_DELTA', text, event: event.type, ...active.utteranceId !== undefined ? { utteranceId: active.utteranceId } : {}, ...event.seq !== undefined ? { seq: event.seq } : {} }
    }
    const status = this.buffer.applyEvent(event)
    if (status === 'stale') return { tier: 'IGNORE', text, event: event.type, reason: 'stale_utterance', stale: true }
    const active = this.buffer.activeUtterance()
    const utteranceId = event.utteranceId ?? active.utteranceId
    this.lastInterimWakeAt = -Infinity
    this.lastInterimText = ''
    return { tier: 'VOICE_DELTA', text, event: event.type, ...utteranceId !== undefined ? { utteranceId } : {}, ...event.seq !== undefined ? { seq: event.seq } : {} }
  }

  /** Reset live transcription state after a full pause so stale speech is not reported. */
  resetLive(): void {
    this.buffer.cancelLive()
    this.lastInterimText = ''
    this.lastInterimWakeAt = -Infinity
  }

  /**
   * Return a detached voice snapshot for observation injection.
   * @returns current voice stream snapshot.
   */
  snapshot(): VoiceSnapshot {
    return this.buffer.snapshot()
  }

  /**
   * Mark committed voice text as consumed by a model observation.
   * @param turnId - Optional observation/turn identifier.
   */
  markConsumed(turnId?: string): void {
    this.buffer.markConsumed(turnId)
  }

  private isBackchannel(text: string): boolean {
    const cleaned = cleanedForMatch(text)
    if (cleaned.length === 0) return true
    if (this.ignoreBackchannels.has(cleaned)) return true
    for (const char of cleaned) {
      if (!this.ignoreBackchannels.has(char)) return false
    }
    return true
  }

  private isNoise(text: string): boolean {
    const cleaned = cleanedForMatch(text)
    if (cleaned.length === 0) return true
    if (cleaned.length < 2 && !/[a-z0-9]/.test(cleaned)) return true
    return false
  }
}
