/**
 * Input utterance abstraction shared by typed input and the future voice/ASR pipeline.
 *
 * Typed chat messages are committed immediately as complete `text` utterances. Voice input
 * is reserved through the streaming partial/final API: an ASR/VAD layer can call
 * `beginVoice` -> `appendVoicePartial` (many times) -> `endVoice` once the endpoint is
 * detected, and the controller will build the same timestamped frame-sequence bundle.
 *
 * @module @deepseek-ai/dsh-realtime-agent/utterance
 */

import { RealtimeError } from './types.ts'

/** Input modality for one complete utterance. */
export type RealtimeInputModality = 'text' | 'voice'

/** One streamed interim transcript chunk (voice/ASR only; timestamps are session-relative ms). */
export interface RealtimeUtterancePartial {
  readonly tMs: number
  readonly text: string
}

/** One complete user utterance (typed message now, streaming ASR final transcript later). */
export interface RealtimeUtterance {
  readonly id: string
  readonly modality: RealtimeInputModality
  readonly text: string
  /** Session-relative elapsed ms when the utterance started (equals end for typed input). */
  readonly startedAtMs: number
  /** Session-relative elapsed ms when the utterance was finalized. */
  readonly endedAtMs: number
  /** Interim transcripts observed before finalization (voice only). */
  readonly partials?: readonly RealtimeUtterancePartial[]
  /** Reserved for a future audio attachment reference. */
  readonly audioRef?: string
}

interface OpenVoiceUtterance {
  readonly id: string
  readonly startedAtMs: number
  readonly partials: RealtimeUtterancePartial[]
  latestText: string
}

/**
 * Builds complete utterances from typed input or streamed voice transcripts.
 * A future VAD/ASR layer is expected to call begin/append/end using the session clock.
 */
export class UtteranceAssembler {
  private counter = 0
  private openVoice: OpenVoiceUtterance | null = null

  /** Commit one complete typed utterance immediately. */
  commitText(text: string, atMs: number): RealtimeUtterance {
    const cleaned = text.trim()
    if (cleaned.length === 0) {
      throw new RealtimeError('Utterance text must not be empty', 'INVALID_ARGUMENTS')
    }
    this.counter += 1
    return {
      id: `u${this.counter}`,
      modality: 'text',
      text: cleaned,
      startedAtMs: atMs,
      endedAtMs: atMs,
    }
  }

  /** Start a voice utterance and return its id (ASR partials attach to this id). */
  beginVoice(atMs: number): string {
    this.counter += 1
    const id = `u${this.counter}`
    this.openVoice = { id, startedAtMs: atMs, partials: [], latestText: '' }
    return id
  }

  /** Record one interim transcript chunk for an open voice utterance. */
  appendVoicePartial(id: string, text: string, atMs: number): boolean {
    if (this.openVoice === null || this.openVoice.id !== id) return false
    const chunk = text.trim()
    if (chunk.length === 0) return true
    this.openVoice.partials.push({ tMs: atMs, text: chunk })
    this.openVoice.latestText = chunk
    return true
  }

  /** Finalize a voice utterance after endpoint detection; falls back to the latest partial text. */
  endVoice(id: string, finalText: string | undefined, atMs: number, audioRef?: string): RealtimeUtterance {
    const open = this.openVoice
    if (open === null || open.id !== id) {
      throw new RealtimeError(`No open voice utterance with id "${id}"`, 'INVALID_ARGUMENTS')
    }
    this.openVoice = null
    const text = (finalText ?? open.latestText).trim()
    if (text.length === 0) {
      throw new RealtimeError('Voice utterance ended without any transcript text', 'INVALID_ARGUMENTS')
    }
    return {
      id: open.id,
      modality: 'voice',
      text,
      startedAtMs: open.startedAtMs,
      endedAtMs: atMs,
      ...open.partials.length > 0 ? { partials: [...open.partials] } : {},
      ...audioRef !== undefined ? { audioRef } : {},
    }
  }

  /** Whether a voice utterance is currently being assembled (user is speaking). */
  isSpeaking(): boolean {
    return this.openVoice !== null
  }

  /** Drop any in-flight voice utterance (e.g. on session stop). */
  reset(): void {
    this.openVoice = null
  }
}
