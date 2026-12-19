/**
 * Structured JSONL trajectory recorder and read-only replay/benchmark analyzer.
 *
 * Persists one JSON object per line for every realtime session event (capture metrics,
 * filtered keyframes, Jev visual decisions, LLM escalations, streamed actions, overlap proof,
 * and final completion/stop status) without dumping raw Base64 image blobs into JSONL.
 *
 * @module @deepseek-ai/dsh-realtime-agent/logger
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RealtimeSessionStats, RealtimeTrajectoryEvent } from './types.ts'

function timestampSlug(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/** Append-only JSONL trajectory writer for one realtime session run. */
export class RealtimeTrajectoryLogger {
  readonly runId: string
  readonly filePath: string | undefined
  readonly summaryPath: string | undefined
  private readonly events: RealtimeTrajectoryEvent[] = []
  private readonly startEpochMs: number

  constructor(options: {
    readonly enabled: boolean
    readonly directory?: string
    readonly runId: string
    readonly startEpochMs?: number
  }) {
    this.runId = options.runId
    this.startEpochMs = options.startEpochMs ?? Date.now()
    if (options.enabled && options.directory !== undefined && options.directory.length > 0) {
      mkdirSync(options.directory, { recursive: true })
      this.filePath = join(options.directory, `${timestampSlug()}-${options.runId}.jsonl`)
      this.summaryPath = join(options.directory, 'runs-summary.jsonl')
    }
  }

  /** Relative elapsed milliseconds since this run started. */
  elapsedMs(): number {
    return Math.max(0, Date.now() - this.startEpochMs)
  }

  /** Record one structured trajectory event in memory and append it synchronously to JSONL. */
  append(event: RealtimeTrajectoryEvent): void {
    this.events.push(event)
    if (this.filePath !== undefined) {
      const line = `${JSON.stringify(event)}\n`
      try {
        appendFileSync(this.filePath, line, 'utf8')
      } catch (_writeErr) {
        // Trajectory persistence is best-effort and must not disrupt live realtime execution.
      }
    }
  }

  /** Append one summary row to `runs-summary.jsonl` when a run finishes or stops. */
  appendSummary(stats: RealtimeSessionStats): void {
    if (this.summaryPath === undefined) return
    const line = `${JSON.stringify({ recordedAt: new Date().toISOString(), ...stats })}\n`
    try {
      appendFileSync(this.summaryPath, line, 'utf8')
    } catch (_summaryErr) {
      // Summary persistence is best-effort and must not disrupt session teardown.
    }
  }

  /** Return all recorded events for in-memory inspection/tests. */
  snapshot(): readonly RealtimeTrajectoryEvent[] {
    return [...this.events]
  }
}

/** Summary extracted by read-only offline replay of a trajectory JSONL file. */
export interface ReplaySummary {
  readonly eventCount: number
  readonly framesEmitted: number
  readonly jevCalls: number
  readonly jevIgnore: number
  readonly jevWait: number
  readonly jevAct: number
  readonly llmEscalations: number
  readonly userUtterances: number
  readonly lookRequests: number
  readonly actionsDispatched: number
  readonly overlappedDispatches: number
  readonly jevLatencyP50Ms: number | null
  readonly jevLatencyP95Ms: number | null
  readonly finalStatus: 'completed' | 'stopped' | 'error' | 'unknown'
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? null
}

/** Read-only replay parser over a saved trajectory JSONL file. */
export function replayTrajectoryFile(filePath: string): ReplaySummary {
  const raw = readFileSync(filePath, 'utf8')
  const events: RealtimeTrajectoryEvent[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    events.push(JSON.parse(trimmed) as RealtimeTrajectoryEvent)
  }
  return summarizeTrajectoryEvents(events)
}

/** Compute replay metrics from an event list (pure & read-only). */
export function summarizeTrajectoryEvents(events: readonly RealtimeTrajectoryEvent[]): ReplaySummary {
  let framesEmitted = 0
  let jevCalls = 0
  let jevIgnore = 0
  let jevWait = 0
  let jevAct = 0
  let llmEscalations = 0
  let userUtterances = 0
  let lookRequests = 0
  let actionsDispatched = 0
  let overlappedDispatches = 0
  const jevLatencies: number[] = []
  let finalStatus: ReplaySummary['finalStatus'] = 'unknown'

  for (const ev of events) {
    switch (ev.event) {
      case 'frame_emitted':
        framesEmitted += 1
        break
      case 'jev_decision':
        jevCalls += 1
        jevLatencies.push(ev.duration_ms)
        if (ev.decision === 'IGNORE') jevIgnore += 1
        else if (ev.decision === 'WAIT') jevWait += 1
        else jevAct += 1
        break
      case 'llm_escalate':
        llmEscalations += 1
        break
      case 'user_utterance':
        userUtterances += 1
        break
      case 'look_request':
        lookRequests += 1
        break
      case 'action_dispatched':
        actionsDispatched += 1
        if (!ev.streamEnded) overlappedDispatches += 1
        break
      case 'completed':
        finalStatus = 'completed'
        break
      case 'stopped':
        if (finalStatus === 'unknown') finalStatus = 'stopped'
        break
      case 'error':
        if (finalStatus === 'unknown') finalStatus = 'error'
        break
      default:
        break
    }
  }

  return {
    eventCount: events.length,
    framesEmitted,
    jevCalls,
    jevIgnore,
    jevWait,
    jevAct,
    llmEscalations,
    userUtterances,
    lookRequests,
    actionsDispatched,
    overlappedDispatches,
    jevLatencyP50Ms: percentile(jevLatencies, 50),
    jevLatencyP95Ms: percentile(jevLatencies, 95),
    finalStatus,
  }
}
