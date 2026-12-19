/**
 * RealtimeV2Session: per-DSH-session orchestrator for the v2 architecture.
 *
 * Wires together StreamManager (observation), JevRunner (watchdogs), TriggerIngress (ordered
 * packet building), RealtimeExecutor (single-flight tool-less actions), ActionRouter (CUA/native
 * routing), pause/user-input yielding, planner wakeups and the monitor snapshot.
 *
 * @module @deepseek-ai/dsh-realtime-agent/v2-session
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ActionRouter, sharedDesktopActionArbiter, type DesktopActionArbiter } from './action-router.ts'
import { CUA_ANIMATIONS_WARNING, readCuaAnimationsBlocked } from './cua-executor.ts'
import { RealtimeExecutor } from './executor.ts'
import type { JevJudge } from './jev-runner.ts'
import { JevRunner } from './jev-runner.ts'
import type { RealtimeTrajectoryLogger } from './logger.ts'
import { registerMonitorSession, type MonitorSessionEntry } from './monitor-registry.ts'
import type { MonitorCommandResult, MonitorEvent, MonitorModelOption, MonitorSnapshot, MonitorStreamCard, MonitorTurnView } from './monitor-types.ts'
import {
  StreamManager,
  selectFramesFromRing,
  type StreamBackendFactory,
} from './stream-manager.ts'
import { TriggerIngress } from './trigger-ingress.ts'
import { UtteranceAssembler } from './utterance.ts'
import {
  RealtimeError,
  type ActionRecord,
  type Directive,
  type ExecutorModelRef,
  type ExecutorModelState,
  type ExecutorTurnReport,
  type JevDeliver,
  type JevLastDecision,
  type JevTask,
  type RealtimeAgentConfig,
  type RealtimeExecutionMode,
  type RealtimeLookOptions,
  type RealtimeLookResult,
  type RealtimeV2Stats,
  type StreamDesc,
  type StreamFrame,
  type TriggerEvent,
  type WakeRequest,
} from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Executor progress/failure/done report delivered to the planner (DSH main Agent). */
    'realtime-report': {
      readonly kind: 'realtime-report'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

/** Minimal structural view of DSH's optional `ctx.attachments` service. */
export interface V2AttachmentsService {
  saveImage(input: {
    readonly data: Uint8Array
    readonly mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
    readonly name?: string
  }): Promise<ImageAttachmentRef>
}

/** Options to construct one v2 realtime session. */
export interface RealtimeV2SessionOptions {
  readonly runId: string
  readonly agent: Agent
  readonly goal: string
  readonly config: RealtimeAgentConfig
  readonly logger: RealtimeTrajectoryLogger
  readonly ctx: Context
  readonly judge: JevJudge
  readonly streamBackendFactory?: StreamBackendFactory
  readonly arbiter?: DesktopActionArbiter
  readonly attachments?: V2AttachmentsService
  readonly timeoutS?: number
  readonly resolveInternalTool?: (name: string, scope?: unknown) => ToolDefinition | undefined
  readonly onSessionEnded?: (stats: RealtimeV2Stats, snapshot: MonitorSnapshot) => void
}

/** Input for planner `realtime_directive`. */
export interface SetDirectiveInput {
  readonly targetStreamId: string
  readonly text: string
  readonly mode?: RealtimeExecutionMode
  readonly settleMs?: number
  readonly maxLoopTurns?: number
  readonly maxFrames?: number
  readonly allowedOps?: readonly string[]
  readonly constraints?: string
  readonly stopWhen?: string
  readonly ttlMs?: number
}

/** Input for planner `realtime_jev_set`. */
export interface SetJevInput {
  readonly id?: string
  readonly name?: string
  readonly streamId: string
  readonly criterion: string
  readonly labels?: readonly string[]
  readonly deliver?: JevDeliver
  readonly sampleFps?: number
  readonly cooldownMs?: number
  readonly maxTriggers?: number
  readonly directive?: string
  readonly enabled?: boolean
}

function freezeRecursive<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    for (const item of value) freezeRecursive(item)
  } else {
    for (const item of Object.values(value)) freezeRecursive(item)
  }
  return Object.freeze(value)
}

function buildNoticeMessage(
  content: readonly ContentBlock[],
  summary: string,
  kind: 'realtime-report' | 'realtime-vision' | 'realtime-utterance',
): UserMessage {
  return freezeRecursive({
    id: randomUUID() as MessageId,
    role: 'user' as const,
    content: [...content],
    source: { kind, form: 'notice' as const, summary },
  })
}

function noticeKindOf(message: UserMessage): string | undefined {
  const kind = (message.source as unknown as { kind?: unknown } | undefined)?.kind
  return typeof kind === 'string' ? kind : undefined
}

function noticeSummaryOf(message: UserMessage): string {
  const summary = (message.source as unknown as { summary?: unknown } | undefined)?.summary
  return typeof summary === 'string' && summary.length > 0 ? summary : 'realtime notice'
}

function extractUserText(message: UserMessage): string | undefined {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
  }
  const text = parts.join('\n').trim()
  return text.length > 0 ? text : undefined
}

function isGenuineUserMessage(message: UserMessage): boolean {
  return message.role === 'user' && message.source?.kind === 'user'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Per-session v2 orchestrator. */
export class RealtimeV2Session {
  readonly sessionId: string
  readonly runId: string
  readonly agent: Agent
  private readonly ctx: Context
  readonly goal: string
  readonly config: RealtimeAgentConfig
  readonly logger: RealtimeTrajectoryLogger
  readonly streams: StreamManager
  readonly router: ActionRouter
  readonly executor: RealtimeExecutor
  private readonly jevs: JevRunner
  private readonly ingress: TriggerIngress
  private readonly attachments: V2AttachmentsService | undefined
  private readonly startedAtWallMs = Date.now()
  private readonly utteranceAssembler = new UtteranceAssembler()
  private readonly eventRing: MonitorEvent[] = []
  private readonly pendingPlannerTriggers: TriggerEvent[] = []
  private readonly degradedNotifiedStreams = new Set<string>()
  private readonly onSessionEnded: ((stats: RealtimeV2Stats, snapshot: MonitorSnapshot) => void) | undefined
  private directive: Directive | undefined
  private directiveVersion = 0
  private directiveTimer: ReturnType<typeof setTimeout> | null = null
  private paused = false
  private pauseReason: 'manual' | 'user_input' | undefined
  private active = false
  private stopping = false
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null
  private plannerNotifyTimer: ReturnType<typeof setTimeout> | null = null
  private plannerChain: Promise<void> = Promise.resolve()
  private readonly pendingWakeIds = new Set<string>()
  private deferredWake: {
    readonly sourceKind: 'realtime-report' | 'realtime-vision'
    readonly summary: string
    readonly content: readonly ContentBlock[]
    readonly reason: string
    readonly mergedCount: number
  } | null = null
  private flushDeferredTimer: ReturnType<typeof setTimeout> | null = null
  private flushDeferredRetries = 0
  private unregisterMonitor: (() => void) | undefined
  private eventSeq = 0
  private noProgressStreak = 0
  private lastActionSignature = ''
  private repeatedSignatureCount = 0
  private loopTimer: ReturnType<typeof setTimeout> | null = null
  private loopTimerStreamId: string | undefined
  private loopTimerDirectiveVersion = 0
  private loopMinAtMs = 0
  private loopTurns = 0
  private loopIdleSkips = 0
  private loopNoChangeStreak = 0
  private loopStalled = false
  private modelState: ExecutorModelState | undefined
  private readonly stats: {
    framesCaptured: number
    framesEmitted: number
    framesDropped: number
    jevCalls: number
    jevHits: number
    jevErrors: number
    triggers: number
    packetsBuilt: number
    packetsDropped: number
    executorTurns: number
    actionsDispatched: number
    actionsSucceeded: number
    cuaActions: number
    nativeActions: number
    cuaFallbacks: number
    actionFailures: number
    lastAdaptiveFps: number
    plannerWakes: number
  } = {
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
    lastAdaptiveFps: 0,
    plannerWakes: 0,
  }

  constructor(options: RealtimeV2SessionOptions) {
    this.sessionId = options.agent.id
    this.runId = options.runId
    this.agent = options.agent
    this.ctx = options.ctx
    this.goal = options.goal
    this.config = options.config
    this.logger = options.logger
    this.attachments = options.attachments
    this.onSessionEnded = options.onSessionEnded
    this.streams = new StreamManager({
      ...options.config.nativeBinaryPath !== undefined ? { binaryPath: options.config.nativeBinaryPath } : {},
      baseConfig: {
        ...options.config.stream,
        jpegQuality: options.config.stream.executorJpegQuality ?? options.config.stream.jpegQuality,
        thumbWidth: options.config.stream.thumbWidth ?? 320,
        thumbQuality: options.config.stream.thumbQuality ?? 45,
        thumbIntervalMs: options.config.stream.thumbIntervalMs ?? 250,
      },
      maxStreams: options.config.trigger.maxStreams,
      ...options.streamBackendFactory !== undefined ? { createBackend: options.streamBackendFactory } : {},
      onFrame: (stream, frame) => { this.handleStreamFrame(stream, frame) },
      onEvent: (event) => { this.handleStreamEvent(event) },
    })
    this.router = new ActionRouter({
      ctx: options.ctx,
      mode: options.config.executor.mode,
      arbiter: options.arbiter ?? sharedDesktopActionArbiter,
      waitMaxMs: options.config.executor.maxWaitMs ?? 250,
      ...options.resolveInternalTool !== undefined ? { resolveInternalTool: options.resolveInternalTool } : {},
    })
    this.jevs = new JevRunner({
      judge: options.judge,
      nowMs: () => this.nowMs(),
      timeoutMs: options.config.jev.timeoutMs,
      concurrency: options.config.trigger.jevConcurrency,
      useThumbFrame: options.config.jev.useThumbFrame !== false,
      logger: options.logger,
      onTrigger: (event) => { this.handleTrigger(event) },
      onDecision: (task, decision, hit) => { this.handleJevDecision(task, decision, hit) },
      onTaskChange: (task) => { this.pushEvent('jev', `task ${task.id} "${task.name}" ${task.enabled ? 'enabled' : 'disabled'}${task.disabledReason !== undefined ? ` (${task.disabledReason})` : ''}`) },
    })
    this.ingress = new TriggerIngress({
      mergeWindowMs: options.config.trigger.mergeWindowMs,
      nowMs: () => this.nowMs(),
      getDirectiveVersion: () => this.directiveVersion,
      onWake: (wake) => { this.dispatchWake(wake) },
      onTriggerEnqueued: (event) => {
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'trigger_enqueued',
          jevId: event.jevId,
          streamId: event.streamId,
          frameSeq: event.frameSeq,
          frameTMs: event.frameTMs,
          label: event.label,
          reason: event.reason,
          triggerAtMs: event.triggerAtMs,
        })
      },
      onWakeBuilt: (wake, mergeMs) => {
        this.logWakeBuilt(wake, mergeMs)
      },
    })
    this.executor = new RealtimeExecutor({
      ctx: options.ctx,
      agent: options.agent,
      executorConfig: options.config.executor,
      router: this.router,
      streams: this.streams,
      logger: options.logger,
      nowMs: () => this.nowMs(),
      maxWatchLooks: options.config.loop.maxWatchLooks,
      directiveProvider: () => this.directive,
      ...options.attachments !== undefined ? { attachments: options.attachments } : {},
      onTurnReport: (report) => { this.handleTurnReport(report) },
      onAction: (record) => { this.handleActionRecord(record) },
      onModelChange: (state) => {
        this.modelState = state
        this.pushEvent('model', `effective ${state.effective.provider}/${state.effective.model} (${state.effective.source})${state.warning !== undefined ? `; ${state.warning}` : ''}`)
      },
      onLookRequest: (streamId, request) => { void this.handleLookRequest(streamId, request) },
      onEvent: (event) => {
        if (event.type === 'packet_dropped') {
          this.stats.packetsDropped += 1
          this.stats.framesDropped += 1
          this.pushEvent('queue', `packet ${event.detail ?? ''}`)
        } else if (event.type === 'model_fallback') {
          this.pushEvent('model', event.detail ?? 'model fallback')
        } else if (event.type === 'error') {
          this.pushEvent('error', event.detail ?? 'executor error')
        }
      },
    })
    if (options.timeoutS !== undefined && options.timeoutS > 0) {
      this.timeoutTimer = setTimeout(() => { void this.stop(`timeout after ${options.timeoutS}s`) }, options.timeoutS * 1000)
    }
  }

  /** Session-relative monotonic clock (ms). */
  nowMs(): number {
    return this.streams.nowMs()
  }

  /** Start the session: log, register monitor entry, warm the executor model state. */
  async start(): Promise<void> {
    this.active = true
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'session_start',
      goal: this.goal,
      target: 'screen',
      backend: 'v2',
      ...this.lastModelLabel() !== undefined ? { model: this.lastModelLabel()! } : {},
    })
    this.pushEvent('start', `goal: ${this.goal}`)
    if (readCuaAnimationsBlocked(this.ctx) === false) {
      this.pushEvent('cua', CUA_ANIMATIONS_WARNING)
    }
    this.unregisterMonitor = registerMonitorSession(this.createMonitorEntry())
    try {
      this.modelState = await this.executor.refreshModelState()
    } catch (error: unknown) {
      this.modelState = undefined
      this.pushEvent('model', `executor model unavailable: ${errorText(error)}`)
    }
  }

  /** Whether the session is active (not stopped). */
  isActive(): boolean {
    return this.active && !this.stopping
  }

  /** Current effective state label. */
  stateLabel(): 'watching' | 'acting' | 'paused' | 'stopped' {
    if (!this.active) return 'stopped'
    if (this.paused) return 'paused'
    const execState = this.executor.getState()
    return execState.state === 'running' ? 'acting' : 'watching'
  }

  primaryStreamId(): string | undefined {
    const directiveTarget = this.directive?.targetStreamId
    if (directiveTarget !== undefined && this.streams.hasStream(directiveTarget)) return directiveTarget
    const list = this.streams.listStreams()
    return list.find(desc => desc.scope === 'window' && desc.state !== 'closed')?.streamId
      ?? list.find(desc => desc.state !== 'closed')?.streamId
      ?? list[0]?.streamId
  }

  getDirective(): Directive | undefined {
    return this.directive
  }

  getModelState(): ExecutorModelState | undefined {
    return this.modelState
  }

  // ------------------------------------------------------------------ streams

  async addWindowStream(query: { readonly title?: string; readonly hwnd?: string }): Promise<StreamDesc> {
    if (!this.isActive()) throw new RealtimeError('No active realtime session', 'REALTIME_DISABLED')
    const desc = await this.streams.addWindowStream(query)
    if (this.directive === undefined) this.pushEvent('stream', `added ${desc.streamId} "${desc.title}"`)
    return desc
  }

  async addDesktopStream(): Promise<StreamDesc> {
    if (!this.isActive()) throw new RealtimeError('No active realtime session', 'REALTIME_DISABLED')
    const desc = await this.streams.addDesktopStream()
    this.pushEvent('stream', 'added desktop stream (native SendInput; pointer-owning)')
    return desc
  }

  async removeStream(streamId: string, reason: string = 'planner_removed'): Promise<boolean> {
    if (!this.streams.hasStream(streamId)) return false
    const removed = await this.streams.removeStream(streamId, reason)
    this.router.resetStream(streamId)
    this.degradedNotifiedStreams.delete(streamId)
    this.disableJevsForStream(streamId, 'stream_removed')
    this.pushEvent('stream', `removed ${streamId} (${reason})`)
    return removed
  }

  listWindows(): Promise<Array<{ hwnd: string; title: string; process: string; pid?: number; exePath?: string; x: number; y: number; width: number; height: number; minimized: boolean }>> {
    return this.streams.listWindows()
  }

  /** Chronological look from an active session stream (defaults to the primary stream). */
  async look(streamId: string | undefined, options: RealtimeLookOptions = {}): Promise<RealtimeLookResult | null> {
    const target = streamId ?? this.primaryStreamId()
    if (target === undefined) return null
    if (!this.streams.hasStream(target)) {
      if (streamId !== undefined) throw new RealtimeError(`Unknown streamId "${streamId}"`, 'INVALID_ARGUMENTS')
      return null
    }
    const result = await this.streams.buildLookResult(target, options, async (frame) => {
      if (this.attachments === undefined) return undefined
      try {
        return await this.attachments.saveImage({
          data: Buffer.from(frame.jpegBase64, 'base64'),
          mediaType: 'image/jpeg',
          name: `realtime-${this.runId}-${target}-f${frame.seq}.jpg`,
        })
      } catch {
        return undefined
      }
    })
    return result
  }

  // ------------------------------------------------------------------ jev

  upsertJev(input: SetJevInput): JevTask {
    if (!this.isActive()) throw new RealtimeError('No active realtime session', 'REALTIME_DISABLED')
    if (!this.streams.hasStream(input.streamId)) {
      throw new RealtimeError(`Unknown streamId "${input.streamId}"; add the stream first with realtime_stream_add.`, 'INVALID_ARGUMENTS')
    }
    return this.jevs.upsertTask(input)
  }

  listJevs(): JevTask[] {
    return this.jevs.listTasks()
  }

  removeJev(id: string): boolean {
    const removed = this.jevs.removeTask(id)
    if (removed) this.pushEvent('jev', `removed ${id}`)
    return removed
  }

  setJevEnabled(id: string, enabled: boolean): JevTask {
    return this.jevs.setEnabled(id, enabled)
  }

  // ------------------------------------------------------------------ directive

  /** Set/replace the directive: aborts the current executor turn and (unless manually paused) dispatches a fresh packet. */
  async setDirective(input: SetDirectiveInput): Promise<Directive> {
    if (!this.isActive()) throw new RealtimeError('No active realtime session', 'REALTIME_DISABLED')
    const targetStreamId = input.targetStreamId.trim()
    if (!this.streams.hasStream(targetStreamId)) {
      throw new RealtimeError(`Unknown streamId "${targetStreamId}"; add the stream first with realtime_stream_add.`, 'INVALID_ARGUMENTS')
    }
    const text = input.text.trim()
    if (text.length === 0) throw new RealtimeError('Directive text must not be empty', 'INVALID_ARGUMENTS')
    if (this.directiveTimer !== null) {
      clearTimeout(this.directiveTimer)
      this.directiveTimer = null
    }
    // A user-input pause yields to the planner: updating the directive resumes execution.
    if (this.paused && this.pauseReason === 'user_input') this.resumeCore('directive_update')
    this.directiveVersion += 1
    const mode: RealtimeExecutionMode = input.mode ?? 'watch'
    const settleMs = Math.min(2000, Math.max(30, Math.round(input.settleMs ?? this.config.loop.settleMs)))
    const maxLoopTurns = Math.max(1, Math.round(input.maxLoopTurns ?? this.config.loop.maxLoopTurns))
    const maxFrames = Math.max(1, Math.min(2, Math.round(input.maxFrames ?? (mode === 'loop' ? 1 : 2))))
    const directive: Directive = {
      version: this.directiveVersion,
      targetStreamId,
      text,
      mode,
      settleMs,
      maxLoopTurns,
      maxFrames,
      ...input.allowedOps !== undefined && input.allowedOps.length > 0 ? { allowedOps: [...input.allowedOps] } : {},
      ...input.constraints !== undefined && input.constraints.length > 0 ? { constraints: input.constraints } : {},
      ...input.stopWhen !== undefined && input.stopWhen.length > 0 ? { stopWhen: input.stopWhen } : {},
      ...input.ttlMs !== undefined && input.ttlMs > 0 ? { ttlMs: Math.round(input.ttlMs) } : {},
      updatedAt: Date.now(),
      updatedBy: 'planner',
    }
    this.directive = directive
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'directive_set',
      version: directive.version,
      targetStreamId,
      text,
    })
    this.pushEvent('directive', `v${directive.version} (${mode}) -> ${targetStreamId}: ${text.slice(0, 100)}`)
    this.ingress.clear()
    this.executor.interrupt('directive_updated', true)
    this.executor.clearHistory()
    this.resetLoopState()
    this.noProgressStreak = 0
    this.lastActionSignature = ''
    this.repeatedSignatureCount = 0
    if (directive.ttlMs !== undefined) this.scheduleDirectiveTtl(directive)
    if (this.paused) return directive
    this.executor.resumeAccepting()
    this.dispatchWake(this.ingress.buildWake(targetStreamId, 'directive'))
    return directive
  }

  private scheduleDirectiveTtl(directive: Directive): void {
    if (directive.ttlMs === undefined) return
    this.directiveTimer = setTimeout(() => {
      this.directiveTimer = null
      if (this.directive?.version !== directive.version || !this.active || this.stopping) return
      this.directive = undefined
      this.ingress.clear()
      this.executor.interrupt('directive_updated', true)
      this.pushEvent('directive', `v${directive.version} expired (ttl ${directive.ttlMs}ms)`)
      void this.enqueuePlannerWake(
        'directive_expired',
        `Directive v${directive.version} expired after ${directive.ttlMs}ms. Update the directive with realtime_directive or stop the session.`,
      )
    }, Math.max(100, directive.ttlMs))
  }

  // ------------------------------------------------------------------ pause / resume

  /** Pause the executor and Jev judging; streams keep capturing at a reduced rate. */
  pause(reason: 'manual' | 'user_input' = 'manual', detail?: string): void {
    if (!this.active || this.stopping) return
    if (this.paused) {
      if (reason === 'manual' && this.pauseReason === 'user_input') {
        this.pauseReason = 'manual'
        this.pushEvent('pause', 'manual pause overrides user-input pause')
      }
      return
    }
    this.paused = true
    this.pauseReason = reason
    this.ingress.setAccepting(false)
    this.ingress.clear()
    this.jevs.setPaused(true)
    this.executor.interrupt('paused', true)
    this.executor.clearHistory()
    this.resetLoopState()
    this.streams.setPaused(true)
    if (this.plannerNotifyTimer !== null) {
      clearTimeout(this.plannerNotifyTimer)
      this.plannerNotifyTimer = null
    }
    this.pendingPlannerTriggers.length = 0
    this.clearPendingWakes(`pause:${reason}`)
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'paused',
      reason,
      ...detail !== undefined ? { detail } : {},
    })
    this.pushEvent('pause', reason === 'manual' ? `手动暂停${detail !== undefined ? `: ${detail}` : ''}` : '用户输入自动让位（执行者已暂停）')
  }

  private resumeCore(trigger: string): void {
    if (!this.paused) return
    this.paused = false
    this.pauseReason = undefined
    this.ingress.setAccepting(true)
    this.jevs.setPaused(false)
    this.streams.setPaused(false)
    this.executor.resumeAccepting()
    this.executor.clearHistory()
    this.resetLoopState()
    this.noProgressStreak = 0
    this.lastActionSignature = ''
    this.repeatedSignatureCount = 0
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'resumed',
      trigger,
    })
    this.pushEvent('resume', trigger)
  }

  /** Resume after a pause and re-anchor on the latest directive/frames (fresh snapshot packet). */
  async resume(trigger: string = 'manual'): Promise<MonitorCommandResult> {
    if (!this.isActive()) return { ok: false, error: 'realtime session is not active', snapshot: this.getSnapshot() }
    if (!this.paused) return { ok: true, snapshot: this.getSnapshot() }
    this.resumeCore(trigger)
    const directive = this.directive
    if (directive !== undefined && this.streams.hasStream(directive.targetStreamId)) {
      if (this.active && !this.stopping && !this.paused && this.directive?.version === directive.version) {
        this.dispatchWake(this.ingress.buildWake(directive.targetStreamId, 'resume'))
      }
    }
    return { ok: true, snapshot: this.getSnapshot() }
  }

  /** Called when the user sends a message in the DSH conversation: yield to the user immediately. */
  handleUserInput(message: UserMessage): void {
    if (!this.isActive()) return
    if (!isGenuineUserMessage(message)) return
    if (extractUserText(message) === undefined) return
    if (this.paused && this.pauseReason === 'manual') return
    this.pause('user_input', 'user_message')
  }

  // ------------------------------------------------------------------ executor model

  async setExecutorModel(ref: ExecutorModelRef | undefined): Promise<ExecutorModelState> {
    const state = await this.executor.setSessionModel(ref)
    this.modelState = state
    this.pushEvent('model', `executor model -> ${state.effective.provider}/${state.effective.model} (${state.effective.source})${state.warning !== undefined ? `; ${state.warning}` : ''}`)
    return state
  }

  listAvailableModels(): Promise<MonitorModelOption[]> {
    return this.executor.listAvailableModels().then(list => list.map(item => ({ provider: item.provider, model: item.model, name: item.name })))
  }

  // ------------------------------------------------------------------ internal callbacks

  private handleStreamEvent(event: import('./stream-manager.ts').StreamManagerEvent): void {
    if (event.type === 'added') {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'stream_added',
        streamId: event.stream.streamId,
        scope: event.stream.scope,
        title: event.stream.title,
        ...event.stream.process !== undefined ? { process: event.stream.process } : {},
        ...event.stream.hwnd !== undefined ? { hwnd: event.stream.hwnd } : {},
        bounds: event.stream.bounds,
      })
      return
    }
    if (event.type === 'removed') {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'stream_removed',
        streamId: event.stream.streamId,
        reason: event.reason,
      })
      return
    }
    if (event.type === 'state') {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'stream_state',
        streamId: event.stream.streamId,
        state: event.stream.state,
        title: event.stream.title,
        ...event.stream.process !== undefined ? { process: event.stream.process } : {},
        bounds: event.stream.bounds,
        ...event.message !== undefined ? { message: event.message } : {},
      })
      if (event.previousState !== event.stream.state) {
        this.pushEvent('stream_state', `${event.stream.streamId} ${event.previousState} -> ${event.stream.state}${event.message !== undefined ? ` (${event.message})` : ''}`)
      }
      if (event.stream.state === 'closed' && event.previousState !== 'closed') {
        this.disableJevsForStream(event.stream.streamId, 'stream_closed')
        if (this.isActive() && !this.paused) {
          void this.enqueuePlannerWake(
            'stream_closed',
            `Window stream ${event.stream.streamId} ("${event.stream.title}") is closed${event.message !== undefined ? ` (${event.message})` : ''}. Jev tasks bound to it were disabled. Add another stream with realtime_stream_add or stop the session.`,
          )
        }
      }
      return
    }
    if (event.type === 'error') {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'error',
        message: `stream ${event.stream.streamId}: ${event.message}`,
      })
      this.pushEvent('error', `${event.stream.streamId}: ${event.message}`)
    }
  }

  private handleStreamFrame(stream: StreamDesc, frame: StreamFrame): void {
    if (!this.active || this.stopping) return
    this.stats.framesCaptured += 1
    this.stats.framesEmitted += 1
    this.stats.lastAdaptiveFps = frame.adaptiveFps ?? stream.fps
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'stream_frame',
      streamId: frame.streamId,
      seq: frame.seq,
      frameTMs: frame.frameTMs,
      width: frame.width,
      height: frame.height,
      changedBlockRatio: frame.changedBlockRatio,
      reason: frame.reason,
      jpegBytes: Buffer.byteLength(frame.jpegBase64, 'base64'),
      ...frame.adaptiveFps !== undefined ? { adaptiveFps: frame.adaptiveFps } : {},
    })
    if (this.paused) return
    this.jevs.handleFrame(frame)
    this.maybeWakeLoopOnFrame(frame)
  }

  private handleJevDecision(task: JevTask, decision: JevLastDecision, hit: boolean): void {
    this.stats.jevCalls += 1
    if (hit) this.stats.jevHits += 1
    if (decision.label === 'ERROR') {
      this.stats.jevErrors += 1
      this.pushEvent('jev_error', `${task.id} "${task.name}": ${decision.reason}`)
    } else if (hit) {
      this.pushEvent('jev_hit', `${task.id} "${task.name}" -> ${decision.label} (seq ${decision.frameSeq}): ${decision.reason}`)
    }
  }

  private handleTrigger(event: TriggerEvent): void {
    if (!this.isActive() || this.paused) return
    this.stats.triggers += 1
    if (event.deliver === 'executor' || event.deliver === 'both') {
      this.ingress.enqueue(event)
    }
    if ((event.deliver === 'planner' || event.deliver === 'both') && !this.paused) {
      this.pendingPlannerTriggers.push(event)
      if (this.plannerNotifyTimer === null) {
        this.plannerNotifyTimer = setTimeout(() => {
          this.plannerNotifyTimer = null
          const batch = this.pendingPlannerTriggers.splice(0)
          if (batch.length === 0) return
          void this.enqueuePlannerTask(() => this.notifyPlannerOfTriggers(batch))
        }, 100)
      }
    }
  }

  private logWakeBuilt(wake: WakeRequest, mergeMs?: number): void {
    const packetId = `wake-${wake.streamId}-${Math.round(wake.createdAtMs)}`
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'packet_built',
      packetId,
      source: wake.source,
      primaryStreamId: wake.streamId,
      anchorTMs: wake.createdAtMs,
      frameCount: 0,
      frameSeqs: [],
      triggerCount: wake.triggers.length,
      ...mergeMs !== undefined ? { mergeMs } : {},
      directiveVersion: wake.directiveVersion,
    })
    this.pushEvent('packet', `${packetId} ${wake.source} -> ${wake.streamId} (${wake.triggers.length} triggers)`)
  }

  private dispatchWake(wake: WakeRequest): void {
    if (!this.isActive() || this.paused) return
    this.stats.packetsBuilt += 1
    if (wake.source !== 'jev') this.logWakeBuilt(wake)
    this.executor.enqueue(wake)
  }

  private clearLoopTimer(): void {
    if (this.loopTimer !== null) {
      clearTimeout(this.loopTimer)
      this.loopTimer = null
    }
    this.loopTimerStreamId = undefined
    this.loopMinAtMs = 0
  }

  private resetLoopState(): void {
    this.clearLoopTimer()
    this.loopTimerDirectiveVersion = 0
    this.loopTurns = 0
    this.loopIdleSkips = 0
    this.loopNoChangeStreak = 0
    this.loopStalled = false
  }

  private scheduleNextLoopWake(streamId: string, directive: Directive, delayMs: number, minDelayMs: number): void {
    this.clearLoopTimer()
    if (this.loopStalled || !this.isActive() || this.stopping || this.paused) return
    const version = directive.version
    const now = this.nowMs()
    this.loopTimerStreamId = streamId
    this.loopTimerDirectiveVersion = version
    this.loopMinAtMs = now + Math.max(0, minDelayMs)
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null
      if (!this.isActive() || this.stopping || this.paused) return
      if (this.loopStalled) return
      const current = this.directive
      if (current === undefined || current.version !== version || current.mode !== 'loop' || current.targetStreamId !== streamId) return
      if (!this.streams.hasStream(streamId)) return
      this.loopTimerStreamId = undefined
      this.loopMinAtMs = 0
      this.dispatchWake(this.ingress.buildWake(streamId, 'loop'))
    }, Math.max(1, Math.round(delayMs)))
  }

  private maybeWakeLoopOnFrame(frame: StreamFrame): void {
    if (this.loopTimerStreamId === undefined) return
    if (this.loopTimerStreamId !== frame.streamId) return
    if (frame.changedBlockRatio < 0.02) return
    if (this.nowMs() < this.loopMinAtMs) return
    if (this.loopStalled) return
    const directive = this.directive
    if (directive === undefined || directive.mode !== 'loop' || directive.version !== this.loopTimerDirectiveVersion) return
    if (this.loopTimer !== null) {
      clearTimeout(this.loopTimer)
      this.loopTimer = null
    }
    this.loopTimerStreamId = undefined
    this.loopMinAtMs = 0
    this.dispatchWake(this.ingress.buildWake(frame.streamId, 'loop'))
  }

  private scheduleLoopContinuation(report: ExecutorTurnReport, directive: Directive, idleTurn: boolean): void {
    if (!this.isActive() || this.stopping || this.paused || this.loopStalled) return
    if (this.directive?.version !== directive.version || directive.mode !== 'loop') return
    if (!this.streams.hasStream(directive.targetStreamId)) return
    if (idleTurn) {
      const idleDelay = Math.min(
        this.config.loop.maxIdlePollMs,
        this.config.loop.idlePollMs + Math.max(0, this.loopIdleSkips - 1) * 250,
      )
      this.scheduleNextLoopWake(directive.targetStreamId, directive, idleDelay, 0)
      this.pushEvent('loop', `${report.turnId} idle skip ${this.loopIdleSkips}: next frame in ${idleDelay}ms`)
    } else {
      const settleMs = directive.settleMs ?? this.config.loop.settleMs
      this.scheduleNextLoopWake(directive.targetStreamId, directive, settleMs, this.config.loop.minSettleMs)
      this.pushEvent('loop', `${report.turnId} settle ${settleMs}ms before next frame`)
    }
  }

  private async handleLookRequest(streamId: string, request: { readonly count?: number; readonly spanMs?: number }): Promise<void> {
    if (!this.isActive() || this.paused || !this.streams.hasStream(streamId)) return
    await this.streams.requestSnapshot(streamId, 350).catch(() => null)
    if (!this.isActive() || this.paused) return
    this.dispatchWake(this.ingress.buildWake(streamId, 'look', request))
  }

  private handleActionRecord(record: ActionRecord): void {
    if (record.op === 'skip' || record.op === 'done' || record.op === 'look') return
    if (record.fallbackReason === 'skip' || record.fallbackReason === 'done' || record.fallbackReason === 'look') return
    this.stats.actionsDispatched += 1
    if (record.ok) this.stats.actionsSucceeded += 1
    else this.stats.actionFailures += 1
    if (record.executor === 'cua') this.stats.cuaActions += 1
    else this.stats.nativeActions += 1
    if (record.fallbackReason !== undefined && record.fallbackReason.startsWith('cua_failed')) this.stats.cuaFallbacks += 1
    if (record.fallbackReason !== undefined && record.fallbackReason.startsWith('cua_')) {
      const detail = record.fallbackDetail !== undefined ? ` — ${record.fallbackDetail.slice(0, 180)}` : ''
      this.pushEvent('action_degraded', `${record.op} on ${record.streamId}: ${record.fallbackReason}${detail}`)
    }
    if (!record.ok) {
      this.pushEvent('action_error', `${record.op} on ${record.streamId} failed: ${record.error ?? record.fallbackReason ?? 'unknown'}`)
    }
  }

  private handleTurnReport(report: ExecutorTurnReport): void {
    this.stats.executorTurns += 1
    this.pushEvent('turn', `${report.turnId} ${report.endReason}: ${report.actionCount} action(s), ${report.successCount} ok, ${report.failedCount} failed, ${report.durationMs}ms`)
    if (!this.isActive() || this.paused) return
    if (report.endReason === 'interrupted' || report.endReason === 'paused' || report.endReason === 'directive_updated' || report.endReason === 'aborted') return

    const reasons: string[] = []
    const details: string[] = [
      `Executor turn ${report.turnId} (${report.packetId}) on stream ${report.primaryStreamId} ended: ${report.endReason}.`,
      `Actions: ${report.actionCount} total, ${report.successCount} ok, ${report.failedCount} failed, ${report.degradedCount} degraded; duration ${report.durationMs}ms; model ${report.model ?? 'unknown'}.`,
    ]
    if (report.error !== undefined) details.push(`Error: ${report.error}`)
    if (report.doneReason !== undefined) details.push(`Executor reported DONE: ${report.doneReason}`)
    if (report.actions.length > 0) {
      details.push('Actions:')
      for (const action of report.actions.slice(-8)) {
        const detailSuffix = action.fallbackDetail !== undefined
          ? ` (${action.fallbackDetail.length > 220 ? `${action.fallbackDetail.slice(0, 220)}…` : action.fallbackDetail})`
          : ''
        details.push(`- ${action.action} -> ${action.executor}${action.ok ? ' ok' : ` FAILED (${action.error ?? action.fallbackReason ?? 'unknown'})`}${action.fallbackReason !== undefined ? ` [${action.fallbackReason}${detailSuffix}]` : detailSuffix}${action.latencyMs !== undefined ? ` ${action.latencyMs}ms` : ''}`)
      }
    }
    if (report.endReason === 'error') reasons.push('executor_error')
    if (report.endReason === 'done') reasons.push('executor_done')
    if (report.needScope !== undefined) {
      reasons.push('need_scope')
      details.push(report.needScope === 'desktop'
        ? 'Need scope: the target window could not be brought to the foreground for native input. Consider adding the desktop stream (realtime_stream_add with desktop:true) and pointing the directive at it, or wait for the user to bring the window forward.'
        : `Need scope: ${report.needScope}. Consider adjusting streams or directive.`)
    }
    const firstCuaFailure = report.actions.some(action => action.fallbackReason?.startsWith('cua_failed:'))
    if (firstCuaFailure && !this.degradedNotifiedStreams.has(report.primaryStreamId)) {
      this.degradedNotifiedStreams.add(report.primaryStreamId)
      reasons.push('cua_degraded')
      details.push('One or more actions degraded from CUA background input to the guarded native path; window streams that need real input should keep native routing or use a desktop stream.')
    }
    if (report.failedCount > 0 && report.needScope === undefined) reasons.push('action_failed')

    const directive = this.directive
    const loopActive = directive !== undefined && directive.mode === 'loop' && directive.targetStreamId === report.primaryStreamId
    const idleTurn = loopActive && report.actionCount === 0 && (report.skipped === true || report.endReason === 'no_actions')
    const realActions = report.actions.filter(action => action.op !== 'skip' && action.op !== 'done' && action.op !== 'look')
    if (loopActive && idleTurn) {
      // Idle SKIP turns in a loop are normal (e.g. waiting for the next wave); they never count as no-progress.
    } else if (report.successCount === 0) {
      this.noProgressStreak += 1
    } else {
      this.noProgressStreak = 0
    }
    const signature = realActions.map(action => action.action).join('|')
    if (signature.length > 0 && signature === this.lastActionSignature) this.repeatedSignatureCount += 1
    else {
      this.lastActionSignature = signature
      this.repeatedSignatureCount = signature.length > 0 ? 1 : 0
    }
    if (this.noProgressStreak >= 3) {
      reasons.push('no_progress')
      details.push(`No progress: ${this.noProgressStreak} consecutive executor turns had no successful action. Re-check the directive, Jev criteria or whether the target window/stream is still correct.`)
      this.noProgressStreak = 0
    }
    if (this.repeatedSignatureCount >= 3) {
      reasons.push('repeated_actions')
      details.push(`Repeated actions: the same action sequence ran ${this.repeatedSignatureCount} turns in a row (${signature}). The click may not be having the intended effect; inspect the screen with realtime_look and revise the directive/Jevs.`)
      this.repeatedSignatureCount = 0
    }
    if (loopActive) {
      this.loopTurns += 1
      if (idleTurn) {
        this.loopIdleSkips += 1
      } else {
        this.loopIdleSkips = 0
        if (report.actionCount > 0 && report.endReason === 'completed') {
          const ring = this.streams.getFrames(report.primaryStreamId)
          const latest = ring[ring.length - 1]
          const fresh = latest !== undefined && latest.frameTMs > report.startedAtMs
          const changed = fresh && latest.changedBlockRatio >= this.config.loop.noChangeThreshold
          if (changed) this.loopNoChangeStreak = 0
          else this.loopNoChangeStreak += 1
          if (this.loopNoChangeStreak >= this.config.loop.noChangeTurns) {
            this.loopNoChangeStreak = 0
            reasons.push('loop_no_change')
            details.push(`Loop stalled: ${this.config.loop.noChangeTurns} consecutive action turns produced almost no visual change (changedBlockRatio < ${this.config.loop.noChangeThreshold}). Review the directive or the target window.`)
          }
        }
      }
      const maxLoopTurns = directive.maxLoopTurns ?? this.config.loop.maxLoopTurns
      if (this.loopTurns >= maxLoopTurns && reasons.length === 0) {
        reasons.push('loop_max_turns')
        details.push(`Loop reached maxLoopTurns (${maxLoopTurns}) for directive v${directive.version}. Review progress and update the directive to continue.`)
      }
    }
    if (reasons.length === 0) {
      if (loopActive && (report.endReason === 'completed' || report.endReason === 'no_actions')) {
        this.scheduleLoopContinuation(report, directive, idleTurn)
      }
      return
    }
    if (loopActive) {
      this.loopStalled = true
      this.clearLoopTimer()
    }
    const text = details.join('\n')
    const summary = `Executor report (${reasons.join(', ')}): ${report.turnId}`
    void this.enqueuePlannerTask(() => this.wakePlanner('realtime-report', summary, [{ type: 'text', text }], reasons.join(',')))
  }

  private disableJevsForStream(streamId: string, reason: string): void {
    for (const task of this.jevs.listTasks()) {
      if (task.streamId !== streamId || !task.enabled) continue
      try {
        this.jevs.setEnabled(task.id, false)
      } catch { /* ignore */ }
    }
    if (reason === 'stream_closed') this.pushEvent('jev', `disabled Jev tasks on closed stream ${streamId}`)
  }

  private async notifyPlannerOfTriggers(batch: readonly TriggerEvent[]): Promise<void> {
    if (!this.isActive() || this.paused) return
    const header: string[] = [`[REALTIME_JEV_EVENT] ${batch.length} planner-directed Jev trigger(s):`]
    for (const trigger of batch) {
      header.push(`- jev "${trigger.jevName ?? trigger.jevId}" (${trigger.jevId}) hit ${trigger.label} on ${trigger.streamId} seq=${trigger.frameSeq} frameTMs=${trigger.frameTMs} at ${trigger.triggerAtMs}ms: ${trigger.reason}${trigger.directive !== undefined && trigger.directive.length > 0 ? ` | directive: ${trigger.directive}` : ''}`)
    }
    const content: ContentBlock[] = [{ type: 'text', text: header.join('\n') }]
    let imageCount = 0
    const seen = new Set<string>()
    for (const trigger of batch) {
      if (imageCount >= this.config.bundle.maxFrames) break
      const key = `${trigger.streamId}:${trigger.frameSeq}`
      if (seen.has(key)) continue
      seen.add(key)
      const ring = this.streams.getFrames(trigger.streamId)
      const frame = ring.find(item => item.seq === trigger.frameSeq) ?? ring[ring.length - 1]
      if (frame === undefined) continue
      content.push({ type: 'text', text: `[trigger frame stream=${frame.streamId} seq=${frame.seq} frameTMs=${frame.frameTMs} image=${frame.width}x${frame.height} jev="${trigger.jevName ?? trigger.jevId}" label=${trigger.label}]` })
      if (this.attachments !== undefined) {
        try {
          const ref = await this.attachments.saveImage({
            data: Buffer.from(frame.jpegBase64, 'base64'),
            mediaType: 'image/jpeg',
            name: `realtime-${this.runId}-jev-${trigger.jevId}-f${frame.seq}.jpg`,
          })
          content.push({ type: 'image', attachment: ref })
          imageCount += 1
        } catch { /* image optional */ }
      }
    }
    content.push({
      type: 'text',
      text: 'You are the planner (DSH main Agent). These are semantic watchdog hits, not commands. Decide whether to update the directive (realtime_directive), add/remove streams or Jev tasks, or ignore. Use realtime_look for fresh frames; do not call cua tools directly — the executor owns actions.',
    })
    const summary = `Realtime Jev event: ${batch.map(trigger => `${trigger.jevName ?? trigger.jevId}:${trigger.label}`).join(', ')}`
    await this.wakePlanner('realtime-vision', summary, content, 'jev_planner')
  }

  private enqueuePlannerTask(task: () => Promise<void>): Promise<void> {
    const run = this.plannerChain.then(task).catch((error: unknown) => {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'error',
        message: `Planner notification failed: ${errorText(error)}`,
      })
    })
    this.plannerChain = run
    return run
  }

  private enqueuePlannerWake(reason: string, text: string): Promise<void> {
    return this.enqueuePlannerTask(() => this.wakePlanner('realtime-report', `Realtime report (${reason})`, [{ type: 'text', text }], reason))
  }

  private isPlannerBusy(): boolean {
    try {
      if (this.agent.status === 'running') return true
    } catch { /* ignore */ }
    try {
      const agents = (this.ctx as unknown as { get(name: string): unknown }).get('agents') as
        | { turnBoundaryOf?: (session: unknown) => { openTurnStartSeq: number | null } }
        | undefined
      if (typeof agents?.turnBoundaryOf === 'function') {
        return agents.turnBoundaryOf(this.agent.session).openTurnStartSeq !== null
      }
    } catch { /* ignore */ }
    return false
  }

  private queuedWakeMessages(): UserMessage[] {
    try {
      const inbox = this.agent.inbox as unknown as {
        readonly nextStep?: readonly UserMessage[]
        readonly nextTurn?: readonly UserMessage[]
      } | undefined
      if (inbox === undefined) return []
      const list: UserMessage[] = []
      for (const message of [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])]) {
        const kind = noticeKindOf(message)
        if (kind === 'realtime-report' || kind === 'realtime-vision') list.push(message)
      }
      return list
    } catch {
      return []
    }
  }

  private findQueuedWake(): UserMessage | undefined {
    return this.queuedWakeMessages()[0]
  }

  private prunePendingWakeIds(): void {
    const live = new Set<string>()
    try {
      const inbox = this.agent.inbox as unknown as {
        readonly nextStep?: readonly UserMessage[]
        readonly nextTurn?: readonly UserMessage[]
      } | undefined
      for (const message of [...(inbox?.nextStep ?? []), ...(inbox?.nextTurn ?? [])]) live.add(message.id)
    } catch { /* ignore */ }
    for (const id of this.pendingWakeIds) {
      if (!live.has(id)) this.pendingWakeIds.delete(id)
    }
  }

  private purgeQueuedWakes(): number {
    const queued = this.queuedWakeMessages()
    if (queued.length === 0) return 0
    let removed = 0
    try {
      const inbox = this.agent.inbox as unknown as { remove(id: MessageId): boolean }
      for (const message of queued) {
        try {
          if (inbox.remove(message.id)) {
            removed += 1
            this.pendingWakeIds.delete(message.id)
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return removed
  }

  private clearPendingWakes(reason: string): void {
    this.deferredWake = null
    if (this.flushDeferredTimer !== null) {
      clearTimeout(this.flushDeferredTimer)
      this.flushDeferredTimer = null
    }
    this.flushDeferredRetries = 0
    const purged = this.purgeQueuedWakes()
    if (purged > 0) {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'planner_wake_dropped',
        reason,
        count: purged,
      })
      this.pushEvent('planner_wake', `dropped ${purged} stale realtime notice(s): ${reason}`)
    }
  }

  private replaceQueuedWake(existing: UserMessage, content: readonly ContentBlock[], summary: string, sourceKind: 'realtime-report' | 'realtime-vision', reason: string, mergedCount: number): boolean {
    const merged = buildNoticeMessage([
      { type: 'text', text: `[Merged realtime notices] An earlier notice was superseded: ${noticeSummaryOf(existing)}` },
      ...content,
    ], summary, sourceKind)
    let replaced = false
    try {
      const inbox = this.agent.inbox as unknown as { replace(id: MessageId, message: UserMessage): boolean }
      replaced = inbox.replace(existing.id, merged)
    } catch {
      replaced = false
    }
    if (!replaced) return false
    this.pendingWakeIds.delete(existing.id)
    this.pendingWakeIds.add(merged.id)
    this.stats.plannerWakes += 1
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'planner_wake',
      reason,
      summary,
      coalescedInto: noticeSummaryOf(existing),
      ...(mergedCount > 0 ? { mergedCount } : {}),
    })
    this.pushEvent('planner_wake', `${reason}: ${summary}（已合并到待处理通知）`)
    return true
  }

  private deliverPlannerNotice(message: UserMessage, reason: string, summary: string, mergedCount: number): void {
    this.agent.followup(message)
    this.pendingWakeIds.add(message.id)
    this.stats.plannerWakes += 1
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'planner_wake',
      reason,
      summary,
      ...(mergedCount > 0 ? { mergedCount } : {}),
    })
    this.pushEvent('planner_wake', `${reason}: ${summary}${mergedCount > 0 ? `（合并 ${mergedCount} 条更早通知）` : ''}`)
  }

  private async wakePlanner(
    sourceKind: 'realtime-report' | 'realtime-vision',
    summary: string,
    content: readonly ContentBlock[],
    reason: string,
  ): Promise<void> {
    if (!this.isActive() || this.stopping) return
    try {
      this.prunePendingWakeIds()
      const existing = this.findQueuedWake()
      if (existing !== undefined) {
        if (this.replaceQueuedWake(existing, content, summary, sourceKind, reason, 0)) return
      }
      if (this.isPlannerBusy()) {
        // The planner is in the middle of a turn (for example long file/terminal work). Do not enqueue one
        // follow-up per watchdog hit: those stale notices would replay one by one after the turn ends,
        // even after the realtime session stopped. Keep only the latest notice and deliver it once.
        const previous = this.deferredWake
        this.deferredWake = {
          sourceKind,
          summary,
          content,
          reason,
          mergedCount: (previous?.mergedCount ?? 0) + (previous !== undefined ? 1 : 0),
        }
        const dropped = this.purgeQueuedWakes()
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'planner_wake_deferred',
          reason,
          summary,
          ...(previous !== null && previous !== undefined ? { superseded: previous.summary } : {}),
          ...(dropped > 0 ? { droppedQueued: dropped } : {}),
        })
        this.pushEvent('planner_wake', `${reason}: ${summary}（规划者本轮结束后合并发送）`)
        return
      }
      this.deliverPlannerNotice(buildNoticeMessage(content, summary, sourceKind), reason, summary, 0)
    } catch (error: unknown) {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'error',
        message: `Failed to wake planner: ${errorText(error)}`,
      })
    }
  }

  /** Called when a planner turn ends: deliver at most one merged notice for wakes deferred while it ran. */
  handlePlannerTurnEnd(): void {
    if (!this.isActive() || this.stopping) return
    this.flushDeferredWake()
  }

  private flushDeferredWake(): boolean {
    if (!this.isActive() || this.stopping) return true
    const pending = this.deferredWake
    if (pending === null) return true
    if (this.paused && this.pauseReason === 'user_input') {
      this.deferredWake = null
      this.flushDeferredRetries = 0
      return true
    }
    if (this.isPlannerBusy()) {
      if (this.flushDeferredRetries >= 3) {
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'error',
          message: `Failed to deliver deferred planner wake after ${this.flushDeferredRetries} retries: planner remained busy`,
        })
        this.deferredWake = null
        this.flushDeferredRetries = 0
        return false
      }
      this.scheduleDeferredWakeRetry()
      return false
    }
    try {
      this.prunePendingWakeIds()
      const mergedContent: ContentBlock[] = pending.mergedCount > 0
        ? [{ type: 'text', text: `[Merged realtime notices] ${pending.mergedCount} earlier notice(s) were superseded while the planner was busy.` }, ...pending.content]
        : [...pending.content]
      const existing = this.findQueuedWake()
      if (existing !== undefined) {
        if (this.replaceQueuedWake(existing, mergedContent, pending.summary, pending.sourceKind, pending.reason, pending.mergedCount)) {
          this.deferredWake = null
          this.flushDeferredRetries = 0
          return true
        }
      }
      this.deliverPlannerNotice(buildNoticeMessage(mergedContent, pending.summary, pending.sourceKind), pending.reason, pending.summary, pending.mergedCount)
      this.deferredWake = null
      this.flushDeferredRetries = 0
      return true
    } catch (error: unknown) {
      const message = errorText(error)
      const retryable = /cannot reenter/i.test(message) || this.isPlannerBusy()
      if (retryable && this.flushDeferredRetries < 3) {
        this.scheduleDeferredWakeRetry()
        return false
      }
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'error',
        message: `Failed to deliver deferred planner wake${this.flushDeferredRetries > 0 ? ` after ${this.flushDeferredRetries} retries` : ''}: ${message}`,
      })
      this.deferredWake = null
      this.flushDeferredRetries = 0
      return false
    }
  }

  private scheduleDeferredWakeRetry(): void {
    if (this.flushDeferredTimer !== null) return
    this.flushDeferredRetries += 1
    this.flushDeferredTimer = setTimeout(() => {
      this.flushDeferredTimer = null
      if (!this.isActive() || this.stopping) return
      this.flushDeferredWake()
    }, 50)
  }

  // ------------------------------------------------------------------ pre-step utterance context

  /** Attach a chronological frame-sequence context bundle to a genuine planner user turn. */
  async augmentPreStepMessages(
    messages: readonly UserMessage[],
    turn: number,
    signal?: AbortSignal,
  ): Promise<readonly UserMessage[]> {
    if (!this.active || this.stopping) return messages
    const userMessage = [...messages].reverse().find(msg => isGenuineUserMessage(msg))
    if (userMessage === undefined) return messages
    const text = extractUserText(userMessage)
    if (text === undefined) return messages
    const primary = this.primaryStreamId()
    if (primary === undefined) return messages
    if (this.attachments === undefined) return messages
    if (signal?.aborted) return messages
    await this.streams.requestSnapshot(primary, 250).catch(() => null)
    if (signal?.aborted || !this.active || this.stopping) return messages
    const nowMs = this.nowMs()
    let utterance
    try {
      utterance = this.utteranceAssembler.commitText(text, nowMs)
    } catch {
      return messages
    }
    const clip = selectFramesFromRing(this.streams.getFrames(primary), {
      nowMs,
      windowMs: this.config.bundle.windowMs,
      maxFrames: this.config.bundle.maxFrames,
      includeLatestIfOld: this.config.bundle.includeLatestIfOld,
    })
    const entries = clip.entries
    const state = this.stateLabel()
    const directive = this.directive
    const header = [
      `[REALTIME_CONTEXT trigger=user_utterance id=${utterance.id} modality=${utterance.modality} turn=${turn} stream=${primary} frames=${entries.length} span=${clip.spanMs}ms]`,
      `User (${utterance.modality}): "${utterance.text}"`,
      `Goal: ${this.goal}`,
      `Realtime state: ${state}${this.pauseReason !== undefined ? ` (${this.pauseReason})` : ''}; directive: ${directive !== undefined ? `v${directive.version} -> ${directive.targetStreamId}: ${directive.text.slice(0, 200)}` : 'none'}.`,
      `Jev tasks: ${this.jevs.listTasks().map(task => `${task.name}${task.enabled ? '' : '(off)'}->${task.streamId}`).join(', ') || 'none'}.`,
      entries.length > 0
        ? 'Frames are chronological (oldest -> newest); the LAST image is the current screen of the primary stream.'
        : 'No frames are buffered for the primary stream yet.',
    ].join('\n')
    const content: ContentBlock[] = [{ type: 'text', text: header }]
    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx]!
      const sign = entry.tOffsetMs > 0 ? '+' : ''
      content.push({
        type: 'text',
        text: `[frame ${idx + 1}/${entries.length} seq=${entry.frame.seq} t=${sign}${entry.tOffsetMs}ms changed=${Math.round(entry.frame.changedBlockRatio * 100)}% reason=${entry.frame.reason} image=${entry.frame.width}x${entry.frame.height}]`,
      })
      try {
        const ref = await this.attachments.saveImage({
          data: Buffer.from(entry.frame.jpegBase64, 'base64'),
          mediaType: 'image/jpeg',
          name: `realtime-${this.runId}-utter-${utterance.id}-f${entry.frame.seq}.jpg`,
        })
        content.push({ type: 'image', attachment: ref })
      } catch { /* image optional */ }
    }
    const recentActions = this.executor.getState().recentActions
      .filter(record => record.ok)
      .slice(-6)
      .map(record => `${record.action} -> ${record.executor}`)
    if (recentActions.length > 0) content.push({ type: 'text', text: `Recent executor actions: ${recentActions.join(' ; ')}` })
    content.push({
      type: 'text',
      text: state === 'paused'
        ? 'You are the planner. The executor is paused for user input; answer the user and, when the task should continue, call realtime_directive (auto-resumes a user-input pause) or realtime_resume. Use realtime_look for fresh frames.'
        : 'You are the planner. Answer the user; adjust streams, Jevs or the directive with your realtime tools when needed. The executor runs independently and owns all actions.',
    })
    if (signal?.aborted || !this.active || this.stopping) return messages
    const summary = `User utterance ${utterance.id} + ${entries.length} frame(s) from ${primary}`
    return [...messages, buildNoticeMessage(content, summary, 'realtime-utterance')]
  }

  // ------------------------------------------------------------------ monitor / status

  private pushEvent(type: string, message: string): void {
    this.eventSeq += 1
    this.eventRing.push({ seq: this.eventSeq, atMs: this.nowMs(), type, message })
    if (this.eventRing.length > 120) this.eventRing.splice(0, this.eventRing.length - 120)
  }

  private lastModelLabel(): string | undefined {
    if (this.modelState !== undefined) return `${this.modelState.effective.provider}/${this.modelState.effective.model}`
    const selection = this.agent.model.current()
    return selection !== undefined ? `${selection.provider}/${selection.model}` : undefined
  }

  getStats(): RealtimeV2Stats {
    return {
      runId: this.runId,
      sessionId: this.sessionId,
      goal: this.goal,
      active: this.active,
      state: this.stateLabel(),
      ...this.pauseReason !== undefined ? { pauseReason: this.pauseReason } : {},
      startedAtMs: 0,
      framesCaptured: this.stats.framesCaptured,
      framesEmitted: this.stats.framesEmitted,
      framesDropped: this.stats.framesDropped,
      jevCalls: this.stats.jevCalls,
      jevHits: this.stats.jevHits,
      jevErrors: this.stats.jevErrors,
      triggers: this.stats.triggers,
      packetsBuilt: this.stats.packetsBuilt,
      packetsDropped: this.stats.packetsDropped,
      executorTurns: this.stats.executorTurns,
      actionsDispatched: this.stats.actionsDispatched,
      actionsSucceeded: this.stats.actionsSucceeded,
      cuaActions: this.stats.cuaActions,
      nativeActions: this.stats.nativeActions,
      cuaFallbacks: this.stats.cuaFallbacks,
      actionFailures: this.stats.actionFailures,
      directiveVersion: this.directiveVersion,
      lastAdaptiveFps: this.stats.lastAdaptiveFps,
      plannerWakes: this.stats.plannerWakes,
      ...this.logger.filePath !== undefined ? { trajectoryPath: this.logger.filePath } : {},
    }
  }

  /** Concise status for the planner's realtime_status tool. */
  getStatusReport(): Record<string, unknown> {
    const executorState = this.executor.getState()
    const primary = this.primaryStreamId()
    return {
      active: this.active,
      state: this.stateLabel(),
      ...this.pauseReason !== undefined ? { pauseReason: this.pauseReason } : {},
      goal: this.goal,
      primaryStreamId: primary ?? null,
      streams: this.streams.listStreams().map(desc => ({
        streamId: desc.streamId,
        scope: desc.scope,
        title: desc.title,
        process: desc.process ?? null,
        state: desc.state,
        fps: desc.fps,
        lastSeq: desc.lastSeq,
        bounds: desc.bounds,
        primary: desc.streamId === primary,
        jevCount: this.jevs.listTasks().filter(task => task.streamId === desc.streamId).length,
        ...(this.router.degradedReason(desc.streamId) !== undefined ? { cuaDegraded: this.router.degradedReason(desc.streamId) } : {}),
      })),
      jevs: this.jevs.listTasks(),
      jevBatchStatus: this.jevs.getStreamStatus(),
      ...readCuaAnimationsBlocked(this.ctx) === false ? { cuaAnimationsWarning: CUA_ANIMATIONS_WARNING } : {},
      directive: this.directive ?? null,
      executor: {
        state: executorState.state,
        queuedPackets: executorState.queuedPackets,
        currentTurn: executorState.currentTurn ?? null,
        model: executorState.model ?? null,
        recentTurns: executorState.recentTurns.slice(-3).map(turn => ({
          turnId: turn.turnId,
          endReason: turn.endReason,
          actionCount: turn.actionCount,
          successCount: turn.successCount,
          failedCount: turn.failedCount,
          degradedCount: turn.degradedCount,
          durationMs: turn.durationMs,
          ...turn.frameAgeMs !== undefined ? { frameAgeMs: turn.frameAgeMs } : {},
          ...turn.queueWaitMs !== undefined ? { queueWaitMs: turn.queueWaitMs } : {},
          ...turn.truncated ? { truncated: true } : {},
          ...turn.actionName !== undefined ? { actionName: turn.actionName } : {},
        })),
      },
      stats: this.getStats(),
      ...this.logger.filePath !== undefined ? { trajectoryPath: this.logger.filePath } : {},
    }
  }

  getSnapshot(): MonitorSnapshot {
    const nowMs = this.nowMs()
    const primary = this.primaryStreamId()
    const jevs = this.jevs.listTasks()
    const execState = this.executor.getState()
    const cuaAnimationsBlocked = readCuaAnimationsBlocked(this.ctx)
    const executingPrimary = execState.currentTurn?.primaryStreamId
    const streams: MonitorStreamCard[] = this.streams.listStreams().map((desc) => {
      const jevCount = jevs.filter(task => task.streamId === desc.streamId).length
      const degraded = this.router.degradedReason(desc.streamId) ?? desc.cuaDegradedReason
      const pointerOwning = desc.scope === 'desktop' || degraded !== undefined || this.config.executor.mode === 'native'
      const cuaChannel: MonitorStreamCard['cuaChannel'] = desc.scope === 'desktop'
        ? 'native_desktop'
        : degraded !== undefined
          ? 'cua_degraded'
          : this.config.executor.mode === 'native'
            ? 'native_forced'
            : 'cua'
      const thumbnailBase64 = this.streams.getLatestThumb(desc.streamId)
      return {
        streamId: desc.streamId,
        scope: desc.scope,
        title: desc.title,
        ...desc.process !== undefined ? { process: desc.process } : {},
        ...desc.hwnd !== undefined ? { hwnd: desc.hwnd } : {},
        bounds: desc.bounds,
        state: desc.state,
        fps: desc.fps,
        lastSeq: desc.lastSeq,
        primary: desc.streamId === primary,
        jevCount,
        ...thumbnailBase64 !== undefined ? { thumbnailBase64 } : {},
        ...desc.lastFrameTMs !== undefined ? { lastFrameTMs: desc.lastFrameTMs } : {},
        ...desc.lastChangedBlockRatio !== undefined ? { lastChangedBlockRatio: desc.lastChangedBlockRatio } : {},
        ...degraded !== undefined ? { degradedReason: degraded } : {},
        cuaChannel,
        pointerOwning,
        executing: executingPrimary === desc.streamId,
      }
    })
    const turns: MonitorTurnView[] = execState.recentTurns.slice(-20).map(report => ({
      turnId: report.turnId,
      packetId: report.packetId,
      triggerSource: report.triggerSource,
      primaryStreamId: report.primaryStreamId,
      startedAtMs: report.startedAtMs,
      durationMs: report.durationMs,
      actionCount: report.actionCount,
      successCount: report.successCount,
      failedCount: report.failedCount,
      degradedCount: report.degradedCount,
      endReason: report.endReason,
      ...report.error !== undefined ? { error: report.error } : {},
      ...report.doneReason !== undefined ? { doneReason: report.doneReason } : {},
      ...report.truncated ? { truncated: true } : {},
      ...report.skipped ? { skipped: true } : {},
      ...report.frameAgeMs !== undefined ? { frameAgeMs: report.frameAgeMs } : {},
      ...report.queueWaitMs !== undefined ? { queueWaitMs: report.queueWaitMs } : {},
      ...report.actionName !== undefined ? { actionName: report.actionName } : {},
      ...report.model !== undefined ? { model: report.model } : {},
      ...report.modelSource !== undefined ? { modelSource: report.modelSource } : {},
      actions: report.actions,
    }))
    const modelState = execState.model ?? this.modelState
    return {
      sessionId: this.sessionId,
      active: this.active,
      goal: this.goal,
      state: this.stateLabel(),
      ...this.pauseReason !== undefined ? { pauseReason: this.pauseReason } : {},
      startedAtWallMs: this.startedAtWallMs,
      elapsedMs: nowMs,
      stats: this.getStats(),
      streams,
      jevs,
      ...this.directive !== undefined ? { directive: this.directive } : {},
      directiveVersion: this.directiveVersion,
      executionMode: this.directive?.mode ?? 'watch',
      loopStalled: this.loopStalled,
      ...cuaAnimationsBlocked !== undefined ? { cuaAnimationsBlocked } : {},
      jevBatchStatus: this.jevs.getStreamStatus(),
      executor: {
        state: execState.state,
        queuedPackets: execState.queuedPackets,
        ...execState.currentTurn !== undefined ? { currentTurn: execState.currentTurn } : {},
        turns,
        recentActions: execState.recentActions,
        ...modelState !== undefined ? { model: modelState } : {},
        ...execState.sessionModelOverride !== undefined ? { sessionModelOverride: execState.sessionModelOverride } : {},
      },
      ...modelState !== undefined ? { executorModel: modelState } : {},
      ...modelState?.warning !== undefined ? { modelWarning: modelState.warning } : {},
      ...execState.sessionModelOverride !== undefined ? { executorModelOverride: execState.sessionModelOverride } : {},
      events: [...this.eventRing],
      actionLog: execState.recentActions,
    }
  }

  private createMonitorEntry(): MonitorSessionEntry {
    return {
      sessionId: this.sessionId,
      snapshot: () => this.getSnapshot(),
      pause: (reason = 'manual') => {
        this.pause(reason === 'user_input' ? 'user_input' : 'manual', 'panel')
        return { ok: true, snapshot: this.getSnapshot() }
      },
      resume: () => this.resume('panel'),
      stop: async (reason = 'panel_stop') => {
        await this.stop(reason)
        return { ok: true, snapshot: this.getSnapshot() }
      },
      setJevEnabled: (jevId, enabled) => {
        try {
          this.setJevEnabled(jevId, enabled)
          return { ok: true, snapshot: this.getSnapshot() }
        } catch (error: unknown) {
          return { ok: false, error: errorText(error), snapshot: this.getSnapshot() }
        }
      },
      removeJev: (jevId) => {
        try {
          this.removeJev(jevId)
          return { ok: true, snapshot: this.getSnapshot() }
        } catch (error: unknown) {
          return { ok: false, error: errorText(error), snapshot: this.getSnapshot() }
        }
      },
      setExecutorModel: async (provider, model) => {
        try {
          await this.setExecutorModel(provider !== undefined && model !== undefined && provider.length > 0 && model.length > 0 ? { provider, model } : undefined)
          return { ok: true, snapshot: this.getSnapshot() }
        } catch (error: unknown) {
          return { ok: false, error: errorText(error), snapshot: this.getSnapshot() }
        }
      },
      listModels: () => this.listAvailableModels(),
    }
  }

  // ------------------------------------------------------------------ stop

  async stop(reason: string = 'stopped'): Promise<MonitorSnapshot> {
    if (!this.active && !this.stopping) return this.getSnapshot()
    this.stopping = true
    this.active = false
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
    if (this.directiveTimer !== null) {
      clearTimeout(this.directiveTimer)
      this.directiveTimer = null
    }
    if (this.plannerNotifyTimer !== null) {
      clearTimeout(this.plannerNotifyTimer)
      this.plannerNotifyTimer = null
    }
    this.pendingPlannerTriggers.length = 0
    this.resetLoopState()
    this.executor.clearHistory()
    this.clearPendingWakes('session_stopped')
    this.ingress.setAccepting(false)
    this.ingress.clear()
    const streamIds = this.streams.listStreams().map(desc => desc.streamId)
    try { await this.jevs.dispose() } catch { /* ignore */ }
    try { await this.executor.stop('aborted') } catch { /* ignore */ }
    for (const streamId of streamIds) this.router.resetStream(streamId)
    try { await this.streams.dispose() } catch { /* ignore */ }
    this.utteranceAssembler.reset()
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'stopped',
      reason,
    })
    this.pushEvent('stop', reason)
    const snapshot = this.getSnapshot()
    this.unregisterMonitor?.()
    this.unregisterMonitor = undefined
    try { this.onSessionEnded?.(this.getStats(), snapshot) } catch { /* ignore */ }
    return snapshot
  }
}
