/**
 * Shared snapshot/command shapes for the realtime monitor panel and its host Remote service.
 *
 * @module @deepseek-ai/dsh-realtime-agent/monitor-types
 */
import type {
  ActionRecord,
  Directive,
  ExecutorEndReason,
  ExecutorModelRef,
  ExecutorModelSelection,
  ExecutorModelSource,
  ExecutorModelState,
  FramePacket,
  JevTask,
  RealtimeV2Stats,
  StreamBounds,
  StreamLifecycleState,
  StreamScope,
} from './types.ts'
import type { UnifiedStateSnapshot } from './unified-state.ts'

/** One window/desktop card in the monitor panel. */
export interface MonitorStreamCard {
  readonly streamId: string
  readonly scope: StreamScope
  readonly title: string
  readonly process?: string
  readonly hwnd?: string
  readonly bounds: StreamBounds
  readonly state: StreamLifecycleState
  readonly fps: number
  readonly lastSeq: number
  readonly primary: boolean
  readonly jevCount: number
  readonly thumbnailBase64?: string
  readonly lastFrameTMs?: number
  readonly lastChangedBlockRatio?: number
  readonly degradedReason?: string
  /** Desktop streams and native-routed window streams own the system pointer. */
  readonly pointerOwning: boolean
  /** True while the executor is acting on this stream. */
  readonly executing: boolean
  readonly lastTriggerAtMs?: number
  /** CUA input channel health for this stream. */
  readonly cuaChannel?: 'cua' | 'cua_degraded' | 'native_desktop' | 'native_forced'
}

/** Per-stream Jev batch judging status (latency and weak-network backoff). */
export interface MonitorJevBatchStatus {
  readonly streamId: string
  readonly inFlight: boolean
  readonly pendingFrameSeq?: number
  readonly lastRunAtMs: number
  readonly lastBatchDurationMs: number
  readonly lastBatchTaskCount: number
  readonly failureStreak: number
  readonly backoffMultiplier: number
  readonly backoffUntilMs: number
  readonly degradedNetwork: boolean
}

/** One executor turn in the monitor action log. */
export interface MonitorTurnView {
  readonly turnId: string
  readonly packetId: string
  readonly triggerSource: FramePacket['source']
  readonly primaryStreamId: string
  readonly startedAtMs: number
  readonly durationMs: number
  readonly actionCount: number
  readonly successCount: number
  readonly failedCount: number
  readonly degradedCount: number
  readonly endReason: ExecutorEndReason
  readonly finishReason?: string
  readonly error?: string
  readonly doneReason?: string
  readonly truncated?: boolean
  readonly skipped?: boolean
  readonly frameAgeMs?: number
  readonly queueWaitMs?: number
  readonly actionName?: string
  readonly model?: string
  readonly modelSource?: ExecutorModelSource
  /** Bounded settled model output for unified turns. */
  readonly output?: string
  readonly actions: readonly ActionRecord[]
}

/** Timeline event shown in the monitor panel. */
export interface MonitorEvent {
  readonly seq: number
  readonly atMs: number
  readonly type: string
  readonly message: string
}

/** Live voice input, ASR, and routing diagnostics for the monitor panel. */
export interface MonitorVoiceView {
  readonly enabled: boolean
  readonly configuredProvider: string
  readonly running: boolean
  readonly ready: boolean
  readonly detail?: string
  readonly speaking: boolean
  readonly liveUtterance: string
  readonly committedPending: readonly string[]
  readonly recentHistory: readonly string[]
  readonly lastEvent?: string
  readonly lastTier?: string
  readonly lastText?: string
  readonly lastReason?: string
  readonly lastError?: string
  readonly bargeInCount: number
}

/** Full state snapshot polled by the client panel. */
export interface MonitorSnapshot {
  readonly sessionId: string
  readonly active: boolean
  readonly goal: string
  readonly state: 'watching' | 'acting' | 'paused' | 'stopped'
  readonly pauseReason?: 'manual' | 'user_input' | 'human_input' | 'voice_barge_in'
  readonly startedAtWallMs: number
  readonly elapsedMs: number
  readonly stats: RealtimeV2Stats
  readonly streams: readonly MonitorStreamCard[]
  readonly jevs: readonly JevTask[]
  readonly directive?: Directive
  readonly directiveVersion: number
  /** Active directive execution mode (default watch). */
  readonly executionMode?: 'watch' | 'loop'
  readonly loopStalled?: boolean
  readonly cuaAnimationsBlocked?: boolean
  readonly jevBatchStatus?: readonly MonitorJevBatchStatus[]
  readonly executor: {
    readonly state: 'idle' | 'running' | 'stopped'
    readonly queuedPackets: number
    readonly currentTurn?: {
      readonly turnId: string
      readonly packetId: string
      readonly primaryStreamId: string
      readonly startedAtMs: number
      readonly model: string
      readonly actionCount: number
    }
    readonly turns: readonly MonitorTurnView[]
    readonly recentActions: readonly ActionRecord[]
    readonly model?: ExecutorModelState
    readonly sessionModelOverride?: ExecutorModelRef
  }
  readonly executorModel?: ExecutorModelState
  readonly modelWarning?: string
  readonly executorModelOverride?: ExecutorModelRef
  readonly architecture?: 'unified' | 'legacy'
  readonly unified?: {
    readonly state: UnifiedStateSnapshot
    readonly controlEpoch: number
    readonly humanYield: boolean
    readonly lastHumanInputAtMs?: number
    readonly pendingWake: boolean
    readonly pendingWakeSource?: FramePacket['source']
  }
  readonly voice?: MonitorVoiceView
  readonly events: readonly MonitorEvent[]
  readonly actionLog: readonly ActionRecord[]
  readonly error?: string
}

/** One selectable vision model in the executor-model dropdown. */
export interface MonitorModelOption {
  readonly provider: string
  readonly model: string
  readonly name: string
}

/** Result returned by monitor control commands. */
export interface MonitorCommandResult {
  readonly ok: boolean
  readonly message?: string
  readonly error?: string
  readonly snapshot?: MonitorSnapshot
}

/** Build an inactive placeholder snapshot when a session has not run yet. */
export function emptyMonitorSnapshot(sessionId: string): MonitorSnapshot {
  const stats: RealtimeV2Stats = {
    runId: '',
    sessionId,
    goal: '',
    active: false,
    state: 'stopped',
    startedAtMs: 0,
    framesCaptured: 0,
    framesEmitted: 0,
    framesDropped: 0,
    jevCalls: 0,
    jevHits: 0,
    jevErrors: 0,
    triggers: 0,
    packetsBuilt: 0,
    packetsDropped: 0,
    executorTurns: 0,
    actionsDispatched: 0,
    actionsSucceeded: 0,
    cuaActions: 0,
    nativeActions: 0,
    cuaFallbacks: 0,
    actionFailures: 0,
    directiveVersion: 0,
    lastAdaptiveFps: 0,
    plannerWakes: 0,
  }
  return {
    sessionId,
    active: false,
    goal: '',
    state: 'stopped',
    startedAtWallMs: Date.now(),
    elapsedMs: 0,
    stats,
    streams: [],
    jevs: [],
    directiveVersion: 0,
    executionMode: 'watch',
    jevBatchStatus: [],
    executor: { state: 'idle', queuedPackets: 0, turns: [], recentActions: [] },
    events: [],
    actionLog: [],
  }
}

/** Executor model state helper for consumers that only know the effective selection. */
export function modelSelectionLabel(selection: ExecutorModelSelection): string {
  return selection.label
}
