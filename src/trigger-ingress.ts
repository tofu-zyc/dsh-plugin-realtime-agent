/**
 * TriggerIngress (v2): serial per-session trigger coalescer that turns asynchronous Jev hits into
 * lightweight WakeRequests for the single-flight executor.
 *
 * Invariants:
 * - Triggers arriving inside the merge window (default 100ms) are grouped by streamId; different
 *   streams produce separate wakes (one primary stream per wake, never mixed coordinates).
 * - WakeRequests carry no frame payloads; the executor binds the latest frame just-in-time when a
 *   turn starts, so queued wakes never pin stale frames.
 * - Wakes are delivered in earliest-trigger order; paused/cleared ingress emits nothing.
 *
 * @module @deepseek-ai/dsh-realtime-agent/trigger-ingress
 */
import type {
  TriggerEvent,
  WakeRequest,
} from './types.ts'

export interface TriggerIngressOptions {
  readonly mergeWindowMs?: number
  readonly nowMs: () => number
  readonly getDirectiveVersion: () => number
  readonly onWake: (wake: WakeRequest) => void
  readonly onTriggerEnqueued?: (event: TriggerEvent, pendingCount: number) => void
  readonly onWakeBuilt?: (wake: WakeRequest, mergeMs: number) => void
  readonly onWakeDropped?: (streamId: string, reason: string) => void
}

/** Per-session serial trigger coalescer that emits lightweight WakeRequests. */
export class TriggerIngress {
  private readonly options: TriggerIngressOptions
  private readonly mergeWindowMs: number
  private pending: TriggerEvent[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private windowOpenedAtMs: number | undefined
  private accepting = true
  private totalTriggers = 0
  private totalWakes = 0

  constructor(options: TriggerIngressOptions) {
    this.options = options
    this.mergeWindowMs = Math.max(0, Math.round(options.mergeWindowMs ?? 100))
  }

  /** Number of trigger events waiting in the current merge window. */
  pendingCount(): number {
    return this.pending.length
  }

  totalWakeCount(): number {
    return this.totalWakes
  }

  /** Backwards-compatible alias for telemetry/tests. */
  totalPacketCount(): number {
    return this.totalWakes
  }

  triggerCount(): number {
    return this.totalTriggers
  }

  /** Accept or drop incoming triggers (paused sessions do not accept). */
  setAccepting(accepting: boolean): void {
    this.accepting = accepting
    if (!accepting) this.clear()
  }

  /** Drop pending triggers and cancel the open merge window. */
  clear(): void {
    this.pending = []
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.windowOpenedAtMs = undefined
  }

  /** Enqueue one TriggerEvent; returns false when ingress is paused. */
  enqueue(event: TriggerEvent): boolean {
    if (!this.accepting) return false
    this.pending.push(event)
    this.totalTriggers += 1
    if (this.timer === null) {
      this.windowOpenedAtMs = this.options.nowMs()
      this.timer = setTimeout(() => { this.flush() }, Math.max(1, this.mergeWindowMs))
    }
    try { this.options.onTriggerEnqueued?.(event, this.pending.length) } catch { /* ignore */ }
    return true
  }

  /** Force the current merge window to close now (used by tests and before synthetic wakes). */
  flushNow(): void {
    this.flush()
  }

  /** Build a lightweight wake request for a directive / resume / loop / look source. */
  buildWake(
    streamId: string,
    source: WakeRequest['source'],
    options: { readonly count?: number; readonly spanMs?: number } = {},
  ): WakeRequest {
    return {
      streamId,
      source,
      directiveVersion: this.options.getDirectiveVersion(),
      createdAtMs: this.options.nowMs(),
      triggers: [],
      ...options.count !== undefined ? { count: options.count } : {},
      ...options.spanMs !== undefined ? { spanMs: options.spanMs } : {},
    }
  }

  private flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.pending.length === 0) {
      this.windowOpenedAtMs = undefined
      return
    }
    const triggers = this.pending
    this.pending = []
    const now = this.options.nowMs()
    const openedAt = this.windowOpenedAtMs ?? now
    this.windowOpenedAtMs = undefined
    if (!this.accepting) return

    // Group by stream: different windows yield separate wakes (one primary stream per wake).
    const groups = new Map<string, TriggerEvent[]>()
    for (const trigger of triggers) {
      const list = groups.get(trigger.streamId)
      if (list === undefined) groups.set(trigger.streamId, [trigger])
      else list.push(trigger)
    }
    const orderedGroups = [...groups.entries()]
      .map(([streamId, list]) => {
        const sorted = [...list].sort((a, b) => (a.frameTMs - b.frameTMs) || (a.frameSeq - b.frameSeq))
        const earliest = Math.min(...sorted.map(trigger => trigger.triggerAtMs))
        return { streamId, sorted, earliest }
      })
      .sort((a, b) => (a.earliest - b.earliest) || (a.sorted[0]!.frameTMs - b.sorted[0]!.frameTMs))

    for (const group of orderedGroups) {
      const wake: WakeRequest = {
        streamId: group.streamId,
        source: 'jev',
        directiveVersion: this.options.getDirectiveVersion(),
        createdAtMs: now,
        triggers: group.sorted,
      }
      this.totalWakes += 1
      try { this.options.onWakeBuilt?.(wake, Math.max(0, now - openedAt)) } catch { /* ignore */ }
      try { this.options.onWake(wake) } catch { /* ignore */ }
    }
  }
}
