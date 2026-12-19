/**
 * Timestamped rolling frame buffer for turn-based frame-sequence context bundles.
 *
 * The native stream delivers filtered keyframes; this buffer keeps a short recent history
 * (with session-relative timestamps) so every LLM turn can receive a chronological clip
 * (oldest -> newest) instead of a single static frame.
 *
 * @module @deepseek-ai/dsh-realtime-agent/frame-buffer
 */

import type { VisionFrame } from './types.ts'

/** One buffered frame paired with its session-relative arrival timestamp (elapsed ms). */
export interface BufferedFrame {
  readonly frame: VisionFrame
  readonly tMs: number
}

/** One frame selected for an LLM context bundle, with its offset relative to the trigger time. */
export interface FrameClipEntry extends BufferedFrame {
  /** Timestamp relative to the bundle reference time (<= 0 usually; 0 is the trigger/current frame). */
  readonly tOffsetMs: number
}

/** Chronological frame clip delivered to the main LLM. */
export interface FrameClip {
  /** Oldest -> newest entries. */
  readonly entries: readonly FrameClipEntry[]
  /** Reference timestamp (session elapsed ms) that every `tOffsetMs` is relative to. */
  readonly referenceMs: number
  /** First-to-last buffered frame span in ms (0 when fewer than two frames). */
  readonly spanMs: number
}

/** Options controlling which buffered frames are grouped into one context clip. */
export interface FrameClipSelectOptions {
  /** Current session elapsed time in ms (used as reference when `endSeq` is omitted). */
  readonly nowMs: number
  /** Maximum clip duration ms before the reference time. */
  readonly windowMs: number
  /** Maximum number of frames to include. */
  readonly maxFrames: number
  /** Optional inclusive upper sequence bound (e.g. the Jev trigger frame); frames after it are excluded. */
  readonly endSeq?: number
  /** Optional exclusive lower sequence bound; only frames with seq strictly greater are considered. */
  readonly afterSeq?: number
  /** Fall back to the latest buffered frame when none fall inside the time window (default true). */
  readonly includeLatestIfOld?: boolean
}

/** Fixed-capacity ring buffer of recent frames. */
export class FrameRingBuffer {
  private readonly items: BufferedFrame[] = []

  constructor(private readonly capacity: number = 24) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`FrameRingBuffer capacity must be a positive integer (got ${capacity})`)
    }
  }

  /** Number of buffered frames currently retained. */
  get size(): number {
    return this.items.length
  }

  /** Newest buffered frame, if any. */
  get latest(): BufferedFrame | undefined {
    return this.items[this.items.length - 1]
  }

  /** Append one frame with its session-relative timestamp, evicting the oldest entry when full. */
  push(frame: VisionFrame, tMs: number): void {
    this.items.push({ frame, tMs })
    if (this.items.length > this.capacity) {
      this.items.splice(0, this.items.length - this.capacity)
    }
  }

  /** Return a shallow copy of all buffered frames (oldest -> newest). */
  snapshot(): readonly BufferedFrame[] {
    return [...this.items]
  }

  /** Drop all buffered frames. */
  clear(): void {
    this.items.length = 0
  }

  /**
   * Select chronological frames inside the time window ending at the reference time,
   * evenly downsampled to `maxFrames` while always keeping the first and last frame.
   */
  select(options: FrameClipSelectOptions): FrameClip {
    const { nowMs, windowMs, maxFrames } = options
    const includeLatest = options.includeLatestIfOld ?? true

    let candidates = [...this.items]
    if (options.afterSeq !== undefined) {
      candidates = candidates.filter(item => item.frame.seq > options.afterSeq!)
    }
    if (options.endSeq !== undefined) {
      candidates = candidates.filter(item => item.frame.seq <= options.endSeq!)
    }

    let referenceMs = nowMs
    if (options.endSeq !== undefined) {
      const end = candidates.find(item => item.frame.seq === options.endSeq)
      if (end !== undefined) referenceMs = end.tMs
    }

    const windowStart = referenceMs - Math.max(0, windowMs)
    const inWindow = candidates.filter(item => item.tMs >= windowStart && item.tMs <= referenceMs + 1)

    let picked = inWindow
    if (picked.length === 0 && includeLatest && candidates.length > 0) {
      picked = [candidates[candidates.length - 1]!]
    }

    const limit = Math.max(1, Math.floor(maxFrames))
    if (picked.length > limit) {
      if (limit === 1) {
        picked = [picked[picked.length - 1]!]
      } else {
        const indices = new Set<number>()
        for (let i = 0; i < limit; i += 1) {
          indices.add(Math.round((i * (picked.length - 1)) / (limit - 1)))
        }
        picked = [...indices].sort((a, b) => a - b).map(idx => picked[idx]!)
      }
    }

    const entries: FrameClipEntry[] = picked.map(item => ({
      frame: item.frame,
      tMs: item.tMs,
      tOffsetMs: item.tMs - referenceMs,
    }))
    const spanMs = entries.length >= 2
      ? entries[entries.length - 1]!.tMs - entries[0]!.tMs
      : 0
    return { entries, referenceMs, spanMs }
  }
}
