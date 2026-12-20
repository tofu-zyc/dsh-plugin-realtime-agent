/**
 * Native single-agent realtime runtime attached to the current DSH Agent.
 *
 * The conversation's own model is the single realtime model: no hidden `ctx.llm.stream()` loop
 * exists. This runtime owns deterministic desktop capture, human-input attribution, the task
 * queue and notebook, observation injection through DSH pre-step messages, and incremental
 * streaming command decoding from the agent's own assistant stream.
 *
 * @module @deepseek-ai/dsh-realtime-agent/unified-session
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ActionRouter, sharedDesktopActionArbiter, type DesktopActionArbiter } from './action-router.ts'
import type { SemanticCommand, SemanticOutcome } from './semantic-actions.ts'
import { CUA_ANIMATIONS_WARNING, readCuaAnimationsBlocked } from './cua-executor.ts'
import type { RealtimeTrajectoryLogger } from './logger.ts'
import { registerMonitorSession, type MonitorSessionEntry } from './monitor-registry.ts'
import type { MonitorCommandResult, MonitorEvent, MonitorModelOption, MonitorSnapshot, MonitorStreamCard, MonitorTurnView, MonitorVoiceView } from './monitor-types.ts'
import { selectFramesFromRing, StreamManager, type StreamBackendFactory } from './stream-manager.ts'
import type { NativeHumanForeground, NativeHumanInputEvent, NativeWindowInfo } from './vision-backend.ts'
import type { VoiceInputSource } from './voice-input.ts'
import { VoiceRouter, type VoiceStreamEvent } from './voice-router.ts'
import { SpeculativePlanStore } from './speculative-plan.ts'
import { DefaultAppLauncher, type AppLauncher, type AppLaunchTarget } from './app-launcher.ts'
import { classifyInputChange } from './input-intent.ts'
import { existsSync } from 'node:fs'
import { createVoiceStreamProvider, type SpeechServiceLike, type VoiceStreamProvider } from './voice-stream.ts'
import { UnifiedStreamParser, describeUnifiedCommand, type UnifiedCommand, type UnifiedStreamEvent } from './unified-protocol.ts'
import { UnifiedStateStore } from './unified-state.ts'
import { listUnifiedModels } from './unified-model.ts'
import type { SetDirectiveInput, V2AttachmentsService } from './v2-session.ts'
import {
  RealtimeError,
  type ActionRecord,
  type Directive,
  type ExecutorEndReason,
  type ExecutorModelRef,
  type ExecutorModelState,
  type ExecutorTurnReport,
  type FramePacket,
  type FramePacketFrame,
  type JevTask,
  type RealtimeAgentConfig,
  type RealtimeLookOptions,
  type RealtimeLookResult,
  type RealtimeV2Stats,
  type StreamDesc,
  type StreamFrame,
  type VisionAction,
  type VisionActionExecutionResult,
  type ZoomRequest,
  type SnapshotFrame,
  MAX_ZOOM_REGIONS,
  type ZoomRegion,
  type ZoomView,
} from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Runtime-injected realtime observation context carrying frames, tasks, notebook, and action outcomes. */
    'realtime-observation': {
      readonly kind: 'realtime-observation'
      readonly form: 'notice'
      readonly summary: string
      readonly trigger: FramePacket['source']
      readonly streamId: string
      readonly epoch: number
      readonly frameSeqs: readonly number[]
    }
  }
}

type ObservationSource = Extract<UserMessage['source'], { readonly kind: 'realtime-observation' }>

type UnifiedWakeSource = Extract<FramePacket['source'], 'directive' | 'resume' | 'stream' | 'heartbeat' | 'human' | 'user' | 'look' | 'voice_delta' | 'voice_barge_in'> | 'typed_input'

interface UnifiedWake {
  readonly zoom?: ZoomRequest
  readonly source: UnifiedWakeSource
  readonly streamId: string
  readonly requestedAtMs: number
  readonly readyAtMs: number
}

interface HumanActivitySnapshot {
  readonly kind: string
  readonly summary: string
  readonly atMs: number
  readonly agentUi: boolean
}

interface HumanTakeoverBurst {
  readonly group: string
  summary: string
  count: number
  readonly firstAtMs: number
  lastAtMs: number
}

interface ActiveUnifiedTurn {
  readonly zoomRegions: ZoomRegion[]
  readonly turnId: string
  readonly nativeTurn: number
  readonly packetId: string
  readonly wake: UnifiedWake
  readonly startedAtMs: number
  epoch: number
  frames: FramePacketFrame[]
  actionQueue: Promise<void>
  readonly actions: ActionRecord[]
  output: string
  says: string[]
  actionCount: number
  parser: UnifiedStreamParser
  attemptId?: string | undefined
  firstTokenMs?: number
  interrupted: boolean
  stopGeneration: boolean
  bargeIn: boolean
  yielded: boolean
  done: boolean
  finishReason?: string
  protocolError?: string
  queueWaitMs: number
  frameAgeMs?: number
  model?: ExecutorModelState | undefined
  readonly planId: string
  readonly intentEpoch: number
  readonly revision: number
  cancelled: boolean
  cancelReason?: string
  targetBlocked?: string
  /** Latest frame sequence the model saw in this turn's observation. */
  referenceFrameSeq: number
  /** Frame sequence captured when a GUI action was dispatched in this turn. */
  lastGuiActionFrameSeq?: number
  firstCommandLogged: boolean
  planTouched: boolean
  awaitSet: boolean
  /** GUI actions dispatched in this turn (reference identity for repeated WAIT_UNTIL detection). */
  guiActionCount: number
  lastWait?: { readonly condition: string; readonly actionCountAtWait: number; readonly referenceSeq: number; readonly ok: boolean }
}

interface ObservationMeta {
  readonly trigger: FramePacket['source']
  readonly streamId: string
  readonly epoch: number
  readonly frames: FramePacketFrame[]
  readonly frameSeqs: readonly number[]
  readonly frameAgeMs: number
  readonly queueWaitMs: number
}

interface BuiltObservation {
  readonly message: UserMessage
  readonly meta: ObservationMeta
}

interface UnifiedStats {
  framesCaptured: number
  framesEmitted: number
  framesDropped: number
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
}

/** Options owned by one native realtime session attached to a DSH Agent. */
export interface UnifiedRealtimeSessionOptions {
  readonly runId: string
  readonly agent: Agent
  readonly goal: string
  readonly config: RealtimeAgentConfig
  readonly logger: RealtimeTrajectoryLogger
  readonly ctx: Context
  readonly streamBackendFactory?: StreamBackendFactory
  readonly arbiter?: DesktopActionArbiter
  readonly attachments?: V2AttachmentsService
  readonly timeoutS?: number
  readonly resolveInternalTool?: (name: string, scope?: unknown) => ToolDefinition | undefined
  readonly onSessionEnded?: (stats: RealtimeV2Stats, snapshot: MonitorSnapshot) => void
  /** Optional legacy System.Speech voice source factory used by the system-speech provider. */
  readonly voiceInputFactory?: () => VoiceInputSource
  /** Optional complete streaming voice provider factory; overrides config.voice.provider when provided. */
  readonly voiceStreamFactory?: () => VoiceStreamProvider
  /** Optional monotonic session clock in ms (tests / fake clocks). */
  readonly clock?: () => number
  /** Cross-turn duplicate-effect suppression window in ms (default 1500). */
  readonly effectDedupeMs?: number
  /** Typed draft throttle delay in ms (default 120). */
  readonly typedThrottleMs?: number
  /** Maximum wait in ms before a continuously typed draft is delivered anyway (default 450). */
  readonly typedMaxWaitMs?: number
  /** Read-only probe for an available browser launch command (P2 preparation). */
  /** Application resolver/launcher used by OPEN_APP (injectable in tests). */
  readonly appLauncher?: AppLauncher
  /** Draft stability delay before an early model wake in ms (default 150). */
  readonly typedStableMs?: number
  /** Minimum new characters required before a non-final draft wake (default 3). */
  readonly typedMinNewChars?: number
  /** Minimum changedBlockRatio for a frame to satisfy WAIT_UNTIL frame_change (default 0.008). */
  readonly waitChangeThreshold?: number
  /** Timeout in ms waiting for an OPEN_APP window to appear (default 5000). */
  readonly openAppTimeoutMs?: number
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function textOfUserMessage(message: UserMessage): string | undefined {
  const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
  return text.length > 0 ? text : undefined
}

function isGenuineUserMessage(message: UserMessage): boolean {
  return message.role === 'user' && message.source?.kind === 'user'
}

function isObservationMessage(message: UserMessage): boolean {
  return message.role === 'user' && message.source?.kind === 'realtime-observation'
}

function isSpeechServiceLike(value: unknown): value is SpeechServiceLike {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { readonly resolve?: unknown; readonly transcribe?: unknown }
  return typeof record.resolve === 'function' && typeof record.transcribe === 'function'
}

function wakeSourceOf(source: FramePacket['source']): UnifiedWakeSource {
  if (source === 'jev' || source === 'loop') return 'stream'
  return source
}

function wakePriority(source: UnifiedWakeSource): number {
  if (source === 'user') return 100
  if (source === 'voice_barge_in') return 98
  if (source === 'directive' || source === 'resume') return 90
  if (source === 'human') return 80
  if (source === 'typed_input') return 78
  if (source === 'voice_delta') return 75
  if (source === 'look') return 60
  if (source === 'stream') return 50
  return 10
}

function boundedText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return Buffer.from(text.slice(0, maxLength), 'utf16le').toString('utf16le')
}

function assertNever(value: never): never {
  throw new Error(`Unexpected unified command: ${String(value)}`)
}

const TARGET_MISMATCH_ERRORS: ReadonlySet<string> = new Set([
  'TARGET_NOT_FOREGROUND',
  'TARGET_IS_AGENT_UI',
  'AGENT_UI_FOCUS',
  'AGENT_UI_FOCUS_REJECTED',
  'FOCUS_IS_AGENT_UI',
  'TARGET_MISMATCH',
])

const REPEATABLE_KEYS: ReadonlySet<string> = new Set([
  'pagedown', 'pageup', 'left', 'right', 'up', 'down', 'space', 'tab', 'backspace', 'delete', 'enter', 'esc',
])

/** Artifact keys that represent user-parameter-bound results (invalidated on revision). */
function isRevisionBoundArtifactKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (/(window|path|exe|hwnd|app|target|handle)/.test(lower)) return false
  return /(query|keyword|search|text|term|input|phrase|filter)/.test(lower)
}

function normalizeWindowNeedle(query: string): string {
  return query.trim().toLowerCase().replace(/\.exe$/i, '')
}

/** Pick the best matching top-level window for FOCUS_WINDOW / OPEN_APP. */
function bestMatchingWindow(query: string, windows: readonly NativeWindowInfo[]): NativeWindowInfo | undefined {
  const needle = normalizeWindowNeedle(query)
  if (needle.length === 0) return undefined
  const raw = query.trim()
  let best: NativeWindowInfo | undefined
  let bestScore = 0
  for (const window of windows) {
    const title = window.title.toLowerCase()
    const process = window.process.toLowerCase().replace(/\.exe$/i, '')
    let score = 0
    if (window.hwnd === raw) score = 100
    else if (title === needle || process === needle) score = 80
    else if (title.includes(needle) || process.includes(needle)) score = 50
    else if (process.length >= 2 && needle.includes(process)) score = 30
    if (score > bestScore) {
      best = window
      bestScore = score
    }
  }
  return best
}

function sleepMs(ms: number): Promise<void> {
  return new Promise<void>(resolvePromise => setTimeout(resolvePromise, Math.max(0, ms)))
}

function isInputCommand(command: UnifiedCommand): boolean {
  switch (command.kind) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'move':
    case 'drag':
    case 'stroke':
    case 'scroll':
    case 'type':
    case 'key':
    case 'activate':
    case 'fill':
    case 'select':
    case 'menu_select':
    case 'drag_to':
    case 'grab':
      return true
    default:
      return false
  }
}

/** Stable expected-effect key used to suppress duplicate cross-turn clicks/types. */
function effectKeyFor(command: UnifiedCommand): string | undefined {
  switch (command.kind) {
    case 'click':
      return `click:${command.x.toFixed(1)},${command.y.toFixed(1)}`
    case 'double_click':
      return `double_click:${command.x.toFixed(1)},${command.y.toFixed(1)}`
    case 'right_click':
      return `right_click:${command.x.toFixed(1)},${command.y.toFixed(1)}`
    case 'type':
      return `type:${command.text}`
    case 'key': {
      const keys = command.keys.toLowerCase()
      // Paging and navigation keys may legitimately repeat across turns.
      if (REPEATABLE_KEYS.has(keys)) return undefined
      return `key:${keys}`
    }
    case 'activate':
    case 'fill':
    case 'select':
    case 'menu_select':
    case 'drag_to':
    case 'grab':
      return `${command.kind}:${describeUnifiedCommand(command)}`
    default:
      return undefined
  }
}

/** One DSH conversation's native realtime controller; the conversation's own model is the brain. */
export class UnifiedRealtimeSession {
  /** DSH Agent id owning this session. */
  readonly sessionId: string
  /** Unified trajectory run id. */
  readonly runId: string
  /** DSH Agent whose own model and turns execute the realtime loop. */
  readonly agent: Agent
  /** Initial user goal. */
  readonly goal: string
  /** Resolved realtime configuration. */
  readonly config: RealtimeAgentConfig
  /** Append-only trajectory writer. */
  readonly logger: RealtimeTrajectoryLogger
  /** Capture streams and native input backends. */
  readonly streams: StreamManager
  /** Raw and semantic action router. */
  readonly router: ActionRouter
  /** Session-owned tasks, notebook, and causal events. */
  readonly state: UnifiedStateStore
  private readonly ctx: Context
  private readonly attachments: V2AttachmentsService | undefined
  private readonly onSessionEnded: UnifiedRealtimeSessionOptions['onSessionEnded']
  private readonly startedAtWallMs = Date.now()
  private readonly eventRing: MonitorEvent[] = []
  private readonly recentTurns: ExecutorTurnReport[] = []
  private readonly recentActions: ActionRecord[] = []
  private readonly observationMeta = new Map<string, ObservationMeta>()
  private readonly stats: UnifiedStats = {
    framesCaptured: 0,
    framesEmitted: 0,
    framesDropped: 0,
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
  }
  private readonly lastObservedSeqByStream = new Map<string, number>()
  private active = false
  private stopping = false
  private begun = false
  private manualPaused = false
  private fullPaused = false
  private pauseReason: 'manual' | 'user_input' | 'human_input' | 'voice_barge_in' | undefined
  private humanYield = false
  private lastHumanInputAtMs: number | undefined
  private lastUserInstructionAtMs = -Infinity
  private userTurnPending = false
  private userTurnPendingSinceMs = 0
  private goalTaskId: string | undefined
  private pendingWake: UnifiedWake | undefined
  private wakeTimer: ReturnType<typeof setTimeout> | null = null
  private humanIdleTimer: ReturnType<typeof setTimeout> | null = null
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null
  private stopPromise: Promise<MonitorSnapshot> | null = null
  private activeTurn: ActiveUnifiedTurn | undefined
  private turnRunning = false
  private deliveryInFlight = false
  private snapshotInFlight = 0
  private consecutiveZooms = 0
  private lastObservationAtMs = 0
  // Action and observation timestamps can share a millisecond. Track the sequence instead.
  private observedActionCount = 0
  private lastForeground: (NativeHumanForeground & { readonly agentUi: boolean }) | undefined
  private lastHumanActivity: HumanActivitySnapshot | undefined
  private humanBurst: HumanTakeoverBurst | undefined
  private readonly voiceInputFactory: (() => VoiceInputSource) | undefined
  private readonly voiceStreamFactory: (() => VoiceStreamProvider) | undefined
  private voice: VoiceStreamProvider | undefined
  private readonly voiceRouter: VoiceRouter
  private voiceReady = false
  private voiceDetail = ''
  private voiceLastError = ''
  private voiceLastEvent: string | undefined
  private voiceLastTier: string | undefined
  private voiceLastText: string | undefined
  private voiceLastReason: string | undefined
  private voiceBargeInCount = 0
  private typedInputDraft = ''
  private typedInputHistory: string[] = []
  private controlEpochOffset = 0
  private turnSeq = 0
  private taskSeq = 0
  private eventSeq = 0
  private directiveVersion = 0
  private intentEpoch = 0
  private revision = 0
  private inputSeq = 0
  private lastInputText = ''
  private lastInputAtMs = -Infinity
  private lastCommittedTypedFinal: string | undefined
  private typedInputSeq = -1
  private typedInputSeqText = ''
  private typedDraftDirtySinceMs: number | undefined
  private typedDraftDeliveredText: string | undefined
  private typedWakeTimer: ReturnType<typeof setTimeout> | null = null
  private readonly effectHistory = new Map<string, { readonly turnId: string; readonly atMs: number }>()
  private readonly effectDedupeMs: number
  private readonly typedStableMs: number
  private readonly typedMinNewChars: number
  private readonly typedMaxWaitMs: number
  private readonly waitChangeThreshold: number
  private readonly openAppTimeoutMs: number
  private readonly planStore: SpeculativePlanStore
  private readonly appLauncher: AppLauncher
  private awaitMode: 'input' | 'more_context' | 'user_confirmation' | undefined
  private awaitReason: string | undefined
  private modelSeenDraft = ''
  private lastDraftChangeAtMs = 0
  private suppressedDraftText = ''
  private unregisterMonitor: (() => void) | undefined
  private readonly restoreInitialModel: (() => void) | undefined

  constructor(options: UnifiedRealtimeSessionOptions) {
    this.sessionId = options.agent.id
    const initial = options.agent.model?.current?.()
    this.restoreInitialModel = initial === undefined
      ? undefined
      : () => {
        options.agent.model.select({
          provider: initial.provider,
          model: initial.model,
          ...initial.reasoningEffort !== undefined ? { reasoningEffort: initial.reasoningEffort } : {},
        })
      }
    this.runId = options.runId
    this.agent = options.agent
    this.goal = options.goal
    this.config = options.config
    this.logger = options.logger
    this.ctx = options.ctx
    this.attachments = options.attachments
    this.onSessionEnded = options.onSessionEnded
    this.voiceInputFactory = options.voiceInputFactory
    this.voiceStreamFactory = options.voiceStreamFactory
    this.state = new UnifiedStateStore({ nowMs: () => this.nowMs() })
    this.voiceRouter = new VoiceRouter({
      nowMs: () => this.nowMs(),
      interimWakeMs: options.config.voice.interimWakeMs,
      bargeInKeywords: options.config.voice.bargeInKeywords,
      ignoreBackchannels: options.config.voice.ignoreBackchannels,
    })
    this.streams = new StreamManager({
      ...options.config.nativeBinaryPath !== undefined ? { binaryPath: options.config.nativeBinaryPath } : {},
      ...options.clock !== undefined ? { nowMs: options.clock } : {},
      baseConfig: {
        ...options.config.stream,
        jpegQuality: options.config.stream.executorJpegQuality ?? options.config.stream.jpegQuality,
      },
      maxStreams: 1,
      ...options.streamBackendFactory !== undefined ? { createBackend: options.streamBackendFactory } : {},
      onFrame: (stream, frame) => { this.handleStreamFrame(stream, frame) },
      onEvent: (event) => { this.handleStreamEvent(event) },
      onHumanInput: (stream, event) => { this.handleHumanInput(stream, event) },
    })
    this.effectDedupeMs = options.effectDedupeMs ?? 1500
    this.typedStableMs = options.typedStableMs ?? options.typedThrottleMs ?? 150
    this.typedMinNewChars = Math.max(1, options.typedMinNewChars ?? 3)
    this.typedMaxWaitMs = options.typedMaxWaitMs ?? 900
    this.waitChangeThreshold = options.waitChangeThreshold ?? 0.008
    this.openAppTimeoutMs = options.openAppTimeoutMs ?? 5000
    this.planStore = new SpeculativePlanStore({ nowMs: () => this.nowMs() })
    this.appLauncher = options.appLauncher ?? new DefaultAppLauncher()
    this.router = new ActionRouter({
      ctx: options.ctx,
      mode: options.config.executor.mode,
      arbiter: options.arbiter ?? sharedDesktopActionArbiter,
      waitMaxMs: options.config.executor.maxWaitMs ?? 250,
      ...options.resolveInternalTool !== undefined ? { resolveInternalTool: options.resolveInternalTool } : {},
    })
    if (options.timeoutS !== undefined && options.timeoutS > 0) {
      this.timeoutTimer = setTimeout(() => { void this.stop(`timeout after ${options.timeoutS}s`) }, options.timeoutS * 1000)
    }
  }

  /**
   * Return the session-relative monotonic time in milliseconds.
   * @returns Monotonic milliseconds since session creation.
   */
  nowMs(): number {
    return this.streams.nowMs()
  }

  /** Start local perception and monitoring. No model session is created: the current Agent's model is the brain. */
  async start(): Promise<void> {
    this.active = true
    // realtime_start runs inside a model turn of this Agent; keep observation delivery gated until that turn ends.
    if (this.agent.status === 'running') this.turnRunning = true
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'session_start',
      goal: this.goal,
      target: 'screen',
      backend: 'native-agent',
      ...this.currentModelState() !== undefined ? { model: this.currentModelState()!.effective.label } : {},
    })
    this.pushEvent('start', `native realtime goal: ${this.goal}`)
    if (readCuaAnimationsBlocked(this.ctx) === false) this.pushEvent('cua', CUA_ANIMATIONS_WARNING)
    this.unregisterMonitor = registerMonitorSession(this.createMonitorEntry())
  }

  /** Add and activate the initial user goal after the desktop stream exists. */
  begin(): void {
    if (!this.isActive() || this.begun) return
    this.begun = true
    this.startVoiceInput()
    if (this.goalTaskId === undefined) {
      this.goalTaskId = this.nextTaskId()
      this.state.addTask({
        id: this.goalTaskId,
        title: boundedText(this.goal, 256),
        priority: 90,
        createdBy: 'user',
        ...this.primaryStreamId() !== undefined ? { streamId: this.primaryStreamId()! } : {},
      })
    }
    if (this.state.snapshot().activeTaskId === undefined) this.state.activateTask(this.goalTaskId)
    this.state.appendEvent({ actor: 'runtime', kind: 'start', summary: boundedText(this.goal, 256) })
    this.requestWake('directive', this.primaryStreamId(), 0, true)
  }

  /**
   * Return whether this session still accepts observations and control commands.
   * @returns True while the session is active and not stopping.
   */
  isActive(): boolean {
    return this.active && !this.stopping
  }

  private currentModelState(): ExecutorModelState | undefined {
    const selection = this.agent.model?.current?.()
    if (selection === undefined) return undefined
    return {
      effective: {
        provider: selection.provider,
        model: selection.model,
        source: 'main',
        label: `${selection.provider}/${selection.model} (this agent)`,
        ...selection.reasoningEffort !== undefined ? { reasoningEffort: String(selection.reasoningEffort) } : {},
      },
    }
  }

  private updateHumanYield(): void {
    if (!this.humanYield || this.lastHumanInputAtMs === undefined) return
    if (this.nowMs() - this.lastHumanInputAtMs < this.config.unified.humanIdleMs) return
    this.humanYield = false
    this.humanBurst = undefined
    if (this.pauseReason === 'human_input') this.pauseReason = undefined
  }

  /**
   * Return the current watching, acting, paused, or stopped state.
   * @returns Current lifecycle and human-yield state.
   */
  stateLabel(): 'watching' | 'acting' | 'paused' | 'stopped' {
    this.updateHumanYield()
    if (!this.active) return 'stopped'
    if (this.manualPaused || this.humanYield) return 'paused'
    return this.turnRunning && this.activeTurn !== undefined ? 'acting' : 'watching'
  }

  /**
   * Return the primary desktop stream id.
   * @returns The desktop stream id, or undefined when no stream is open.
   */
  primaryStreamId(): string | undefined {
    const list = this.streams.listStreams()
    return list.find(desc => desc.scope === 'desktop' && desc.state !== 'closed')?.streamId
      ?? list.find(desc => desc.state !== 'closed')?.streamId
      ?? list[0]?.streamId
  }

  /**
   * Return the effective model selection of the hosting DSH Agent.
   * @returns Effective model state, or undefined before a selection exists.
   */
  getModelState(): ExecutorModelState | undefined {
    return this.currentModelState()
  }

  /** Snapshot of the active speculative plan, or undefined when none is active. */
  getSpeculativePlan() {
    return this.planStore.snapshot()
  }

  /** Bounded speculative-plan statistics for status reports. */
  getPlanStats() {
    return this.planStore.stats()
  }

  /** Current model-requested await state. */
  getAwaitingState() {
    return { mode: this.awaitMode, reason: this.awaitReason }
  }

  /**
   * Reject window streams: the realtime architecture records the whole desktop only.
   * @returns Never returns normally; always throws RealtimeError.
   */
  async addWindowStream(): Promise<StreamDesc> {
    throw new RealtimeError('Realtime Agent records only the desktop (whole-screen DXGI stream).', 'INVALID_ARGUMENTS')
  }

  /**
   * Add the whole-screen DXGI desktop stream whose actions use native SendInput.
   * @returns The created or existing desktop stream descriptor.
   */
  async addDesktopStream(): Promise<StreamDesc> {
    if (!this.isActive()) throw new RealtimeError('No active realtime session', 'REALTIME_DISABLED')
    const stream = await this.streams.addDesktopStream()
    this.pushEvent('stream', 'added desktop stream (whole desktop; native SendInput)')
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'stream_added',
      streamId: stream.streamId,
      scope: stream.scope,
      title: stream.title,
      bounds: stream.bounds,
    })
    return stream
  }

  /**
   * Remove one stream and discard its pending wake and CUA state.
   * @param streamId - Stream to remove.
   * @param reason - Removal reason recorded in the monitor timeline.
   * @returns True when the stream existed and was removed.
   */
  async removeStream(streamId: string, reason: string = 'user_removed'): Promise<boolean> {
    const removed = await this.streams.removeStream(streamId, reason)
    if (removed) {
      this.router.resetStream(streamId)
      this.pushEvent('stream', `removed ${streamId} (${reason})`)
      if (this.pendingWake?.streamId === streamId) this.clearPendingWake()
      if (this.activeTurn?.wake.streamId === streamId) this.interruptTurn('interrupted')
    }
    return removed
  }

  /**
   * List top-level windows visible to the native helper.
   * @returns Current native window catalog.
   */
  listWindows(): Promise<NativeWindowInfo[]> {
    return this.streams.listWindows()
  }

  /**
   * Return a fresh chronological frame clip for host inspection.
   * @param streamId - Optional stream id; defaults to the primary stream.
   * @param options - Frame count, time window, freshness, and sequence filters.
   * @returns Frame clip with attachment references, or null when no stream exists.
   */
  async look(streamId: string | undefined, options: RealtimeLookOptions = {}): Promise<RealtimeLookResult | null> {
    const target = streamId ?? this.primaryStreamId()
    if (target === undefined) return null
    if (!this.streams.hasStream(target)) throw new RealtimeError(`Unknown streamId "${target}"`, 'INVALID_ARGUMENTS')
    return this.streams.buildLookResult(target, options, async (frame) => {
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
  }

  /**
   * Return an empty list because native realtime sessions do not create Jev tasks.
   * @returns Always an empty array.
   */
  listJevs(): JevTask[] {
    return []
  }

  /**
   * Reject legacy Jev creation in the unified architecture.
   * @returns Never returns normally; always throws RealtimeError.
   */
  upsertJev(): never {
    throw new RealtimeError('The unified architecture does not use Jev watchdogs.', 'REALTIME_DISABLED')
  }

  /**
   * Return false because no Jev task can be removed.
   * @returns Always false.
   */
  removeJev(): boolean {
    return false
  }

  /**
   * Reject legacy Jev enablement in the unified architecture.
   * @returns Never returns normally; always throws RealtimeError.
   */
  setJevEnabled(): never {
    throw new RealtimeError('The unified architecture does not use Jev watchdogs.', 'REALTIME_DISABLED')
  }

  /**
   * Project the active unified task as the legacy monitor's directive view.
   * @returns Active task projected as a directive, or undefined without an active task.
   */
  getDirective(): Directive | undefined {
    const activeId = this.state.snapshot().activeTaskId
    const active = activeId === undefined ? undefined : this.state.getTask(activeId)
    const targetStreamId = active?.streamId ?? this.primaryStreamId()
    if (active === undefined || targetStreamId === undefined) return undefined
    return {
      version: active.revision,
      targetStreamId,
      text: active.title,
      mode: 'loop',
      maxFrames: this.config.unified.maxFrames,
      updatedAt: active.updatedAtMs,
      updatedBy: active.createdBy,
    }
  }

  /**
   * Add and activate a high-priority user task through the legacy directive tool.
   * @param input - Target stream and task text.
   * @returns The activated task projected as a directive.
   */
  async setDirective(input: SetDirectiveInput): Promise<Directive> {
    if (!this.isActive()) throw new RealtimeError('No active realtime session', 'REALTIME_DISABLED')
    const targetStreamId = input.targetStreamId.trim()
    if (!this.streams.hasStream(targetStreamId)) throw new RealtimeError(`Unknown streamId "${targetStreamId}"`, 'INVALID_ARGUMENTS')
    const text = input.text.trim()
    if (text.length === 0) throw new RealtimeError('Directive text must not be empty', 'INVALID_ARGUMENTS')
    const task = this.state.addTask({
      id: this.nextTaskId(),
      title: text,
      priority: 95,
      streamId: targetStreamId,
      createdBy: 'user',
    })
    this.state.activateTask(task.id)
    this.state.appendEvent({ actor: 'user', kind: 'directive', summary: boundedText(text, 512), taskId: task.id })
    this.directiveVersion += 1
    this.begun = true
    this.manualPaused = false
    this.pauseReason = undefined
    this.humanYield = false
    this.humanBurst = undefined
    if (this.activeTurn !== undefined) this.activeTurn.stopGeneration = true
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'directive_set',
      version: this.directiveVersion,
      targetStreamId,
      text: boundedText(text, 2048),
    })
    this.requestWake('directive', targetStreamId, 0, true)
    return {
      version: this.directiveVersion,
      targetStreamId,
      text,
      mode: input.mode ?? 'loop',
      ...input.settleMs !== undefined ? { settleMs: input.settleMs } : {},
      ...input.maxLoopTurns !== undefined ? { maxLoopTurns: input.maxLoopTurns } : {},
      ...input.maxFrames !== undefined ? { maxFrames: input.maxFrames } : {},
      ...input.allowedOps !== undefined ? { allowedOps: [...input.allowedOps] } : {},
      ...input.constraints !== undefined ? { constraints: input.constraints } : {},
      ...input.stopWhen !== undefined ? { stopWhen: input.stopWhen } : {},
      ...input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {},
      updatedAt: Date.now(),
      updatedBy: 'user',
    }
  }

  /**
   * Pause new observation turns and GUI dispatch while local capture continues.
   * @param reason - Manual or user-input pause reason.
   * @param detail - Optional diagnostic detail shown in the monitor.
   */
  pause(reason: 'manual' | 'user_input' | 'voice_barge_in' = 'manual', detail?: string): void {
    if (!this.isActive()) return
    this.manualPaused = true
    this.pauseReason = reason
    this.interruptTurn('paused')
    this.clearPendingWake()
    this.clearTypedWakeTimer()
    if (this.humanIdleTimer !== null) {
      clearTimeout(this.humanIdleTimer)
      this.humanIdleTimer = null
    }
    if (reason === 'manual' && !this.fullPaused) {
      this.fullPaused = true
      if (this.activeTurn !== undefined || this.turnRunning) {
        try {
          this.agent.cancel({ kind: 'user' }, { keepInbox: true })
        } catch (error: unknown) {
          this.pushEvent('error', `failed to abort active model turn: ${errorText(error)}`)
        }
      }
      this.stopVoiceForFullPause()
      this.streams.setPaused(true)
      void this.streams.suspend().catch((error: unknown) => {
        this.pushEvent('error', `failed to suspend capture: ${errorText(error)}`)
      })
    }
    this.state.appendEvent({
      actor: reason === 'manual' ? 'runtime' : 'user',
      kind: 'pause',
      summary: detail ?? reason,
    })
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'paused',
      reason,
      ...detail !== undefined ? { detail } : {},
    })
    this.pushEvent('pause', detail ?? reason)
  }

  private stopVoiceForFullPause(): void {
    if (this.voice !== undefined) {
      try { this.voice.stop() } catch { /* voice shutdown is best effort */ }
      this.voice = undefined
    }
    this.voiceReady = false
    this.voiceDetail = ''
    this.voiceRouter.resetLive()
  }

  private async restartAfterFullPause(): Promise<void> {
    this.streams.setPaused(false)
    try {
      await this.streams.resume()
    } catch (error: unknown) {
      this.pushEvent('error', `failed to resume capture: ${errorText(error)}`)
    }
    if (this.config.voice.enabled) this.startVoiceInput()
    await this.ensureFreshFrame(500)
  }

  /**
   * Resume unified observation and action authority from the latest state.
   * @param trigger - Resume initiator recorded in the causal ledger.
   * @returns Command result with the latest monitor snapshot.
   */
  async resume(trigger: string = 'manual'): Promise<MonitorCommandResult> {
    if (!this.isActive()) return { ok: false, error: 'realtime session is not active', snapshot: this.getSnapshot() }
    const wasFullPaused = this.fullPaused
    this.fullPaused = false
    this.manualPaused = false
    this.humanYield = false
    this.humanBurst = undefined
    this.pauseReason = undefined
    if (wasFullPaused) {
      await this.restartAfterFullPause()
      if (!this.isActive()) return { ok: false, error: 'realtime session is not active', snapshot: this.getSnapshot() }
    }
    this.state.appendEvent({ actor: 'runtime', kind: 'resume', summary: trigger })
    this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'resumed', trigger })
    this.pushEvent('resume', trigger)
    this.requestWake('resume', this.primaryStreamId(), 0, true)
    return { ok: true, snapshot: this.getSnapshot() }
  }

  /**
   * Record a genuine user message inserted into the DSH inbox: clear human yield, add a task,
   * and let the native inbox turn carry the instruction with a fresh observation.
   * @param message - User message received from the DSH inbox.
   */
  handleUserInput(message: UserMessage): void {
    if (!this.isActive() || !isGenuineUserMessage(message)) return
    const text = textOfUserMessage(message)
    if (text === undefined) return
    const now = this.nowMs()
    const inputId = this.nextInputId('user_message')
    const change = classifyInputChange(this.lastInputText, text, { final: true })
    this.lastInputText = boundedText(text, 1024)
    this.revision += 1
    if (change.intentEpochBump) this.intentEpoch += 1
    this.awaitMode = undefined
    this.awaitReason = undefined
    const cancelledPlan = this.planStore.invalidateForIntent(this.intentEpoch, 'user_message')
    if (cancelledPlan !== undefined) this.logPlanUpdate(cancelledPlan.planId, 'invalidated', { reason: 'user_message' })
    else this.applyPlanRevision()
    this.planStore.resolveMissing(text)
    this.effectHistory.clear()
    this.clearTypedWakeTimer()
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'input_arrival',
      inputId,
      source: 'user_message',
      final: true,
      intentEpoch: this.intentEpoch,
      revision: this.revision,
      textLength: text.length,
      changeKind: change.kind,
    })
    if (this.activeTurn !== undefined) {
      this.cancelQueuedTurn(this.activeTurn, 'USER_MESSAGE')
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'input_invalidated',
        inputId,
        reason: 'user_message',
        intentEpoch: this.intentEpoch,
        turnId: this.activeTurn.turnId,
      })
    }
    this.lastUserInstructionAtMs = now
    this.humanYield = false
    this.humanBurst = undefined
    this.lastHumanActivity = {
      kind: 'user_message',
      summary: 'user sent a message in the agent UI',
      atMs: now,
      agentUi: true,
    }
    this.clearPauseForUserMessage()
    if (this.humanIdleTimer !== null) {
      clearTimeout(this.humanIdleTimer)
      this.humanIdleTimer = null
    }
    if (this.activeTurn !== undefined) this.activeTurn.stopGeneration = true
    this.userTurnPending = true
    this.userTurnPendingSinceMs = now
    this.clearPendingWake()
    try {
      this.state.appendEvent({ actor: 'user', kind: 'user_input', summary: boundedText(text, 512) })
      const task = this.state.addTask({
        id: this.nextTaskId(),
        title: boundedText(text, 256),
        priority: 100,
        createdBy: 'user',
        ...this.primaryStreamId() !== undefined ? { streamId: this.primaryStreamId()! } : {},
      })
      this.state.activateTask(task.id)
    } catch (error: unknown) {
      this.pushEvent('error', `failed to record user task: ${errorText(error)}`)
    }
    this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'user_input', text: boundedText(text, 512) })
    this.pushEvent('user', boundedText(text, 200))
  }

  private clearPauseForUserMessage(): void {
    const wasFullPaused = this.fullPaused
    this.fullPaused = false
    if (this.manualPaused) {
      const reason = this.pauseReason
      this.manualPaused = false
      this.pauseReason = undefined
      const trigger = reason === 'voice_barge_in' ? 'user_message_after_voice_barge_in' : 'user_message'
      this.state.appendEvent({ actor: 'user', kind: 'resume', summary: trigger })
      this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'resumed', trigger })
      this.pushEvent('resume', '用户消息恢复实时会话')
    } else if (this.pauseReason === 'human_input') {
      this.pauseReason = undefined
    }
    if (wasFullPaused) void this.restartAfterFullPause()
  }

  /** Ignore planner turn completion because unified sessions have no planner wake path. */
  handlePlannerTurnEnd(): void {
    // Unified sessions do not wake a separate planner.
  }

  /**
   * Inject a fresh realtime observation into the agent's next pre-step, or adopt an observation
   * message that the runtime previously queued.
   * @param messages - Messages proposed by the DSH pre-step.
   * @param turn - Native turn number.
   * @param step - Native step number.
   * @param signal - Turn cancellation signal.
   * @returns Messages including exactly one fresh realtime observation context.
   */
  async augmentPreStepMessages(
    messages: readonly UserMessage[],
    turn: number,
    step: number,
    signal?: AbortSignal,
  ): Promise<readonly UserMessage[]> {
    if (!this.isActive() || !this.begun) return messages
    const genuineUser = messages.find(isGenuineUserMessage)
    const existingObservation = messages.find(isObservationMessage)

    if (genuineUser !== undefined) {
      this.userTurnPending = false
      this.clearPendingWake()
      this.humanYield = false
      this.clearPauseForUserMessage()
      if (this.humanIdleTimer !== null) {
        clearTimeout(this.humanIdleTimer)
        this.humanIdleTimer = null
      }
      await this.ensureFreshFrame(350)
      if (!this.isActive()) return messages
      const built = await this.buildObservationMessage({ source: 'user', streamId: this.primaryStreamId() ?? 'desktop', requestedAtMs: this.nowMs(), readyAtMs: this.nowMs() })
      if (built === undefined) return messages
      this.dropRedundantStreamWake()
      this.observationMeta.set(built.message.id, built.meta)
      this.prepareNativeTurn(turn, built.meta, step)
      return [...messages, built.message]
    }

    if (existingObservation !== undefined) {
      const source = existingObservation.source as ObservationSource
      const meta = this.observationMeta.get(String(existingObservation.id)) ?? this.fallbackObservationMeta(source)
      this.observationMeta.delete(String(existingObservation.id))
      this.prepareNativeTurn(turn, meta, step)
      return messages
    }

    // Pre-step fires for every model step of the same native turn (for example after a tool call).
    // Observation context belongs to the turn, not to each step: never inject or reset the active
    // turn again for later steps of the same native turn.
    if (step > 1 && this.activeTurn?.nativeTurn === turn) return messages

    if (this.manualPaused) return messages
    const wake = this.consumeWakeForStep()
    if (wake === undefined) return messages
    if (wake.source === 'stream' && this.stats.actionsDispatched > this.observedActionCount) {
      await this.ensureFreshFrame(350)
    }
    if (!this.isActive() || signal?.aborted === true) return messages
    const built = await this.buildObservationMessage(wake)
    if (built === undefined) return messages
    this.observationMeta.set(built.message.id, built.meta)
    this.prepareNativeTurn(turn, built.meta, step)
    return [...messages, built.message]
  }

  private fallbackObservationMeta(source: ObservationSource): ObservationMeta {
    const streamId = source.streamId
    const ring = this.streams.getFrames(streamId)
    const latest = ring.at(-1)
    const frames: FramePacketFrame[] = latest === undefined
      ? []
      : [{ ...latest, tOffsetMs: 0 }]
    return {
      trigger: source.trigger,
      streamId,
      epoch: source.epoch,
      frames,
      frameSeqs: source.frameSeqs,
      frameAgeMs: latest === undefined ? 0 : Math.max(0, this.nowMs() - latest.frameTMs),
      queueWaitMs: 0,
    }
  }

  private prepareNativeTurn(nativeTurn: number, meta: ObservationMeta, _step: number): void {
    if (meta.trigger !== 'look') this.consecutiveZooms = 0
    const previous = this.activeTurn
    if (previous !== undefined && previous.nativeTurn !== nativeTurn) {
      // A newer native turn supersedes the old one: revoke anything still queued so a late
      // completion callback cannot touch the new turn or fire duplicate effects.
      this.cancelQueuedTurn(previous, 'TURN_SUPERSEDED')
      this.recentTurns.push(this.buildTurnReport(previous, previous.interrupted ? 'interrupted' : 'completed'))
      if (this.recentTurns.length > 20) this.recentTurns.splice(0, this.recentTurns.length - 20)
    }
    this.turnSeq += 1
    const now = this.nowMs()
    const turn: ActiveUnifiedTurn = {
      zoomRegions: [],
      turnId: `realtime-${this.turnSeq}`,
      nativeTurn,
      packetId: `realtime-packet-${this.turnSeq}`,
      wake: { source: wakeSourceOf(meta.trigger), streamId: meta.streamId, requestedAtMs: now, readyAtMs: now },
      startedAtMs: now,
      epoch: meta.epoch,
      frames: meta.frames,
      actionQueue: Promise.resolve(),
      actions: [],
      output: '',
      says: [],
      actionCount: 0,
      parser: new UnifiedStreamParser({ strict: false }),
      interrupted: false,
      stopGeneration: false,
      bargeIn: false,
      yielded: false,
      done: false,
      queueWaitMs: meta.queueWaitMs,
      frameAgeMs: meta.frameAgeMs,
      model: this.currentModelState(),
      planId: this.planStore.snapshot()?.planId ?? '',
      intentEpoch: this.intentEpoch,
      revision: this.revision,
      cancelled: false,
      referenceFrameSeq: meta.frameSeqs.length > 0 ? Math.max(...meta.frameSeqs) : 0,
      firstCommandLogged: false,
      planTouched: false,
      awaitSet: false,
      guiActionCount: 0,
    }
    this.activeTurn = turn
    this.turnRunning = true
    this.stats.executorTurns += 1
    this.stats.packetsBuilt += 1
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'executor_turn_start',
      turnId: turn.turnId,
      packetId: turn.packetId,
      primaryStreamId: turn.wake.streamId,
      directiveVersion: this.directiveVersion,
      triggerSource: turn.wake.source,
      model: turn.model?.effective.label ?? 'agent',
      modelSource: 'main',
      frameCount: turn.frames.length,
      frameAgeMs: meta.frameAgeMs,
      queueWaitMs: meta.queueWaitMs,
      frameSeqs: meta.frameSeqs,
    })
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'model_request_started',
      turnId: turn.turnId,
      wakeSource: turn.wake.source,
      intentEpoch: this.intentEpoch,
      revision: this.revision,
      ...turn.planId.length > 0 ? { planId: turn.planId } : {},
      referenceFrameSeq: turn.referenceFrameSeq,
    })
  }

  /**
   * Parse text deltas from the agent's own assistant stream into executable command lines.
   * @param frame - Live assistant stream frame from DSH.
   */
  handleAssistantStream(frame: AssistantStreamFrame): void {
    const turn = this.activeTurn
    if (!this.isActive() || turn === undefined) return
    if (frame.type === 'start') {
      if (frame.turn !== turn.nativeTurn) return
      turn.attemptId = frame.attemptId
      turn.parser = new UnifiedStreamParser({ strict: false })
      return
    }
    if (turn.attemptId === undefined || frame.attemptId !== turn.attemptId) return
    if (frame.type === 'chunk') {
      if (frame.chunk.type !== 'text-delta' || frame.chunk.text.length === 0) return
      if (turn.firstTokenMs === undefined) {
        turn.firstTokenMs = Math.max(0, this.nowMs() - turn.startedAtMs)
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'first_token',
          turnId: turn.turnId,
          latencyMs: turn.firstTokenMs,
        })
      }
      if (!turn.cancelled) turn.output = `${turn.output}${frame.chunk.text}`.slice(0, 16_384)
      if (this.canConsumeModelOutput(turn)) {
        this.handleParserEvents(turn, turn.parser.push(frame.chunk.text))
      }
      return
    }
    if (frame.type === 'end') {
      if (frame.outcome.kind === 'committed' && this.canConsumeModelOutput(turn)) {
        this.handleParserEvents(turn, turn.parser.finish())
      }
      turn.attemptId = undefined
    }
  }

  /**
   * Track native agent turn boundaries so the runtime injects observations only between turns.
   * @param event - Committed session event for this session.
   */
  handleSessionEvent(event: SessionEvent): void {
    if (event.type === 'turn/start') {
      this.turnRunning = true
      return
    }
    if (event.type !== 'turn/end') return
    const turn = this.activeTurn
    if (turn !== undefined && turn.nativeTurn === event.data.turn) {
      const reason = event.data.reason
      const error = reason.kind === 'error' ? reason.error.message : undefined
      // Keep turnRunning set until the turn's queued actions drain: a new observation turn
      // must never start while the previous turn still owns the action queue.
      void this.completeTurn(turn, reason.kind, error)
      return
    }
    this.turnRunning = false
    this.scheduleDelivery()
  }

  private async completeTurn(turn: ActiveUnifiedTurn, reasonKind: string, error?: string): Promise<void> {
    try { await turn.actionQueue } catch { /* action failure is recorded */ }
    turn.finishReason = reasonKind
    if (this.activeTurn === turn) this.activeTurn = undefined
    // A newer native turn may have superseded this one while its queue drained; never clear
    // the newer turn's running flag or schedule wakes on its behalf.
    if (this.activeTurn === undefined) this.turnRunning = false
    const pruneBefore = this.nowMs() - this.effectDedupeMs
    for (const [key, entry] of this.effectHistory) {
      if (entry.atMs < pruneBefore) this.effectHistory.delete(key)
    }
    let endReason: ExecutorEndReason
    if (turn.done) endReason = 'done'
    else if (turn.interrupted) endReason = 'interrupted'
    else if (reasonKind === 'error') endReason = 'error'
    else if (reasonKind === 'aborted') endReason = 'interrupted'
    else if (turn.protocolError !== undefined) endReason = 'error'
    else if (turn.actions.length === 0) endReason = 'no_actions'
    else endReason = 'completed'
    const finishError = turn.protocolError ?? error
    const report = this.buildTurnReport(turn, endReason, finishError)
    this.recentTurns.push(report)
    if (this.recentTurns.length > 20) this.recentTurns.splice(0, this.recentTurns.length - 20)
    if (turn.output.trim().length > 0 && !turn.cancelled) {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'model_output',
        turnId: turn.turnId,
        text: boundedText(turn.output, 16_384),
        ...finishError !== undefined ? { error: finishError } : {},
      })
    }
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'executor_turn_end',
      turnId: turn.turnId,
      packetId: turn.packetId,
      durationMs: report.durationMs,
      actionCount: report.actionCount,
      successCount: report.successCount,
      failedCount: report.failedCount,
      degradedCount: report.degradedCount,
      endReason,
      ...report.finishReason !== undefined ? { finishReason: report.finishReason } : {},
      ...finishError !== undefined ? { error: finishError } : {},
    })
    if (!this.isActive() || this.manualPaused) return
    if (this.activeTurn !== undefined) {
      this.scheduleDelivery()
      return
    }
    if (!turn.cancelled && turn.actions.length === 0 && !turn.planTouched && !turn.awaitSet && turn.yielded
      && (turn.wake.source === 'typed_input' || turn.wake.source === 'voice_delta')) {
      // A NOOP without an explicit await command becomes an implicit more-context hold for the same draft.
      this.awaitMode = 'more_context'
      this.awaitReason = 'implicit_noop'
    }
    if (this.userTurnPending && this.nowMs() - this.userTurnPendingSinceMs < 5000) {
      // The queued user turn will run pre-step and consume its own fresh observation.
      return
    }
    const hasGuiAction = turn.actions.some(record => record.op !== 'wait' && record.op !== 'wait_until')
    const reference = turn.frames.at(-1)
    if (reference && turn.zoomRegions.length > 0 && !turn.cancelled && !turn.interrupted && !turn.bargeIn
      && turn.intentEpoch === this.intentEpoch && turn.revision === this.revision && !this.humanYield
      && endReason !== 'error' && endReason !== 'interrupted' && this.consecutiveZooms < this.config.loop.maxWatchLooks) {
      this.consecutiveZooms += 1
      this.requestWake('look', turn.wake.streamId, hasGuiAction ? this.config.loop.settleMs : 0, true, false, {
        zoomId: randomUUID(), refWidth: reference.width, refHeight: reference.height, regions: turn.zoomRegions,
      })
    } else if (hasGuiAction) {
      const settleMs = this.config.loop.settleMs ?? 120
      this.requestWake('stream', this.primaryStreamId() ?? 'desktop', settleMs, true)
    } else if (this.pendingWake === undefined) {
      // A heartbeat turn with no actions means nothing changed; stop the heartbeat chain until
      // an external event (frame/voice/user/human input) triggers a new observation.
      if (turn.wake.source !== 'heartbeat' || turn.actions.length > 0) this.scheduleHeartbeat()
    }
    this.scheduleDelivery()
  }

  private heartbeatDelayMs(): number {
    const speaking = this.voiceRouter.snapshot().isSpeaking
    const activeTask = this.state.snapshot().activeTaskId !== undefined
    return !speaking && !activeTask ? this.config.unified.idleHeartbeatMs : this.config.unified.heartbeatMs
  }

  private scheduleHeartbeat(): void {
    const streamId = this.primaryStreamId()
    if (streamId === undefined) return
    // Local hold: while a draft/await state is pending there is nothing new to ask the model.
    if (this.isHoldingLocal()) return
    const delayMs = this.heartbeatDelayMs()
    if (delayMs <= 0) return
    this.requestWake('heartbeat', streamId, delayMs)
  }

  private buildTurnReport(turn: ActiveUnifiedTurn, endReason: ExecutorEndReason, error?: string): ExecutorTurnReport {
    const latest = turn.frames.at(-1)
    return {
      turnId: turn.turnId,
      packetId: turn.packetId,
      triggerSource: turn.wake.source,
      primaryStreamId: turn.wake.streamId,
      startedAtMs: turn.startedAtMs,
      durationMs: Math.max(0, this.nowMs() - turn.startedAtMs),
      actionCount: turn.actions.length,
      successCount: turn.actions.filter(record => record.ok).length,
      failedCount: turn.actions.filter(record => !record.ok).length,
      degradedCount: turn.actions.filter(record => record.fallbackReason?.startsWith('cua_') === true).length,
      lastFrameSeq: latest?.seq ?? 0,
      lastFrameTMs: latest?.frameTMs ?? turn.startedAtMs,
      endReason,
      ...turn.finishReason !== undefined ? { finishReason: turn.finishReason } : {},
      ...error !== undefined ? { error } : {},
      ...turn.done ? { doneReason: 'model_done' } : {},
      ...turn.yielded ? { skipped: true } : {},
      ...turn.frameAgeMs !== undefined ? { frameAgeMs: turn.frameAgeMs } : {},
      queueWaitMs: turn.queueWaitMs,
      actions: turn.actions,
      ...!turn.cancelled && turn.output.trim().length > 0 ? { output: boundedText(turn.output.trim(), 2000) } : {},
      ...turn.model !== undefined ? { model: turn.model.effective.label, modelSource: turn.model.effective.source } : {},
    }
  }

  /**
   * Override the hosting agent's model selection, or restore its initial selection when omitted.
   * @param ref - Optional provider and model override.
   * @returns The newly effective model state.
   */
  async setExecutorModel(ref: ExecutorModelRef | undefined): Promise<ExecutorModelState> {
    if (ref !== undefined && ref.provider !== undefined && ref.provider.length > 0 && ref.model !== undefined && ref.model.length > 0) {
      this.agent.model.select({ provider: ref.provider, model: ref.model })
    } else {
      this.restoreInitialModel?.()
    }
    const state = this.currentModelState()
    if (state === undefined) throw new RealtimeError('No model selection is available for this Agent', 'INVALID_ARGUMENTS')
    this.pushEvent('model', `realtime model -> ${state.effective.label}`)
    return state
  }

  /**
   * Enumerate image-capable models for the monitor selector.
   * @returns Selectable image-capable provider and model pairs.
   */
  listAvailableModels(): Promise<MonitorModelOption[]> {
    return listUnifiedModels(this.ctx)
  }

  private nextTaskId(): string {
    this.taskSeq += 1
    return `task-${this.taskSeq}`
  }

  private handleStreamEvent(event: import('./stream-manager.ts').StreamManagerEvent): void {
    if (event.type === 'error') {
      this.pushEvent('error', `native stream: ${event.message}`)
      this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'error', message: `native stream: ${event.message}` })
      try { this.state.appendEvent({ actor: 'environment', kind: 'stream_error', summary: boundedText(event.message, 256) }) } catch { /* ignore */ }
    }
    if (event.type === 'state' && event.stream.state === 'closed') {
      this.pushEvent('stream', `${event.stream.streamId} closed${event.message !== undefined ? `: ${event.message}` : ''}`)
      this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'stream_state', streamId: event.stream.streamId, state: 'closed', title: event.stream.title, bounds: event.stream.bounds, ...event.message !== undefined ? { message: event.message } : {} })
      try { this.state.appendEvent({ actor: 'environment', kind: 'stream_closed', summary: `${event.stream.streamId} closed` }) } catch { /* ignore */ }
      if (this.pendingWake?.streamId === event.stream.streamId) this.clearPendingWake()
      if (this.activeTurn?.wake.streamId === event.stream.streamId) this.interruptTurn('interrupted')
    }
  }

  private handleStreamFrame(stream: StreamDesc, frame: StreamFrame): void {
    if (!this.isActive()) return
    this.stats.framesCaptured += 1
    this.stats.framesEmitted += 1
    this.stats.lastAdaptiveFps = frame.adaptiveFps ?? stream.fps
    if (!this.begun || this.manualPaused) return
    this.updateHumanYield()
    if (this.humanYield) return
    // Frames produced by our own snapshot request are attached to the observation being built;
    // they must not enqueue an extra model wake.
    if (this.snapshotInFlight > 0) return
    this.requestWake('stream', stream.streamId)
  }

  private scheduleHumanIdleWake(): void {
    if (this.humanIdleTimer !== null) clearTimeout(this.humanIdleTimer)
    const elapsed = this.lastHumanInputAtMs === undefined ? this.config.unified.humanIdleMs : this.nowMs() - this.lastHumanInputAtMs
    const delay = Math.max(1, this.config.unified.humanIdleMs - elapsed + 1)
    this.humanIdleTimer = setTimeout(() => {
      this.humanIdleTimer = null
      if (!this.isActive() || this.manualPaused) return
      this.updateHumanYield()
      if (this.humanYield) {
        this.scheduleHumanIdleWake()
        return
      }
      this.requestWake('human', this.primaryStreamId(), 0, true)
    }, delay)
  }

  private startVoiceInput(): void {
    if (!this.config.voice.enabled || this.voice !== undefined) return
    const rawSpeechToText: unknown = this.ctx.get('speechToText')
    const speechToText = isSpeechServiceLike(rawSpeechToText) ? rawSpeechToText : undefined
    const provider = this.voiceStreamFactory?.() ?? createVoiceStreamProvider(
      this.config.voice,
      {
        ...(this.voiceInputFactory !== undefined ? { sourceFactory: this.voiceInputFactory } : {}),
        ...(speechToText !== undefined ? { speechToText } : {}),
      },
    )
    this.voice = provider
    this.voiceReady = false
    this.voiceDetail = ''
    this.voiceLastError = ''
    try {
      provider.start({
        onReady: (detail) => {
          if (this.voice !== provider) return
          this.voiceReady = true
          this.voiceDetail = detail
          this.voiceLastError = ''
          this.pushEvent('voice', `listening (${detail})`)
        },
        onEvent: (event) => {
          if (this.voice === provider) this.handleVoiceEvent(event)
        },
        onError: (message) => {
          if (this.voice !== provider) return
          this.voiceReady = false
          this.voiceLastError = message
          this.pushEvent('error', `voice input: ${message}`)
        },
      })
    } catch (error: unknown) {
      const message = errorText(error)
      this.voiceReady = false
      this.voiceLastError = message
      this.pushEvent('error', `failed to start voice input: ${message}`)
      this.voice = undefined
    }
  }

  private hasActiveWork(): boolean {
    if (this.activeTurn?.bargeIn === true) return false
    return this.activeTurn !== undefined || this.turnRunning || this.pendingWake !== undefined || this.deliveryInFlight
  }

  private handleVoiceEvent(event: VoiceStreamEvent): void {
    if (!this.isActive()) return
    const decision = this.voiceRouter.process(event, { busy: this.hasActiveWork() })
    if (event.type !== 'vad_start' && event.type !== 'vad_end') {
      this.voiceLastEvent = event.type
      this.voiceLastTier = decision.tier
      this.voiceLastText = decision.text.length > 0 ? boundedText(decision.text, 512) : undefined
      this.voiceLastReason = decision.reason
    }
    if (event.type === 'vad_start') {
      this.pushEvent('voice', 'speech detected')
      return
    }
    if (event.type === 'vad_end') return
    if (decision.stale === true) {
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: 1,
        event: 'voice_input',
        kind: event.type,
        text: boundedText(decision.text, 512),
        tier: 'IGNORE',
        reason: 'stale_utterance',
      })
      return
    }
    if (decision.tier === 'IGNORE') {
      if (decision.reason !== 'throttled') {
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'voice_input',
          kind: event.type,
          text: boundedText(decision.text, 512),
          tier: decision.tier,
          ...decision.reason !== undefined ? { reason: decision.reason } : {},
        })
      }
      return
    }
    this.pushEvent('voice', `${event.type === 'final' ? 'heard' : 'listening'}: ${boundedText(decision.text, 120)}`)
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'voice_input',
      kind: event.type,
      text: boundedText(decision.text, 512),
      tier: decision.tier,
    })
    const inputId = this.nextInputId('voice')
    const final = event.type === 'final'
    const change = classifyInputChange(this.lastInputText, decision.text, { final })
    const repeatFinal = final && change.kind === 'ignored'
    if (change.kind !== 'ignored') {
      this.applyInputChange('voice', inputId, decision.text, change, final)
    } else {
      this.auditInput('voice', inputId, decision.text.length, final ? 'confirm' : change.kind, final)
    }
    if (final) {
      this.awaitMode = undefined
      this.awaitReason = undefined
      this.planStore.resolveMissing(decision.text)
      this.logPlanUpdate(this.planStore.snapshot()?.planId ?? 'session', 'submitted', {})
    }
    if (change.kind === 'ignored' && !final) return
    if (this.awaitMode === 'user_confirmation' && !final) {
      this.logWakeSuppressed('voice_delta', 'await_user_confirmation')
      return
    }
    const urgent = final || change.intentEpochBump
    if (repeatFinal && !urgent) return
    this.requestWake('voice_delta', this.primaryStreamId(), 0, urgent, urgent)
  }

  private effectiveEpoch(streamId: string): number {
    return this.streams.controlEpoch(streamId) + this.controlEpochOffset
  }

  private formatVoiceStreamForPrompt(): string {
    const snapshot = this.voiceRouter.snapshot()
    const committed = snapshot.committedSinceLastTurn.length > 0
      ? JSON.stringify(boundedText(snapshot.committedSinceLastTurn.join(' | '), 1024))
      : '(none)'
    const live = snapshot.liveUtterance.length > 0
      ? JSON.stringify(boundedText(snapshot.liveUtterance, 512))
      : '(none)'
    const history = snapshot.recentHistory.length > 0
      ? JSON.stringify(boundedText(snapshot.recentHistory.join(' | '), 1024))
      : '(none)'
    return [
      '[VOICE STREAM]',
      `speaking: ${snapshot.isSpeaking}`,
      `new_committed: ${committed}`,
      `live_unfinalized: ${live}`,
      `recent_history: ${history}`,
    ].join('\n')
  }

  private formatTypedInputForPrompt(): string {
    const live = this.typedInputDraft.length > 0 ? JSON.stringify(boundedText(this.typedInputDraft, 1024)) : '(none)'
    const recent = this.typedInputHistory.length > 0
      ? JSON.stringify(boundedText(this.typedInputHistory.join(' | '), 1024))
      : '(none)'
    return ['[TYPED INPUT]', `live: ${live}`, `recent: ${recent}`].join('\n')
  }

  private nextInputId(source: string): string {
    this.inputSeq += 1
    return `${source}-${this.inputSeq}`
  }

  private canConsumeModelOutput(turn: ActiveUnifiedTurn): boolean {
    return !turn.stopGeneration && !turn.done && !turn.interrupted && !turn.cancelled
      && this.activeTurn === turn && turn.intentEpoch === this.intentEpoch
  }

  private cancelQueuedTurn(turn: ActiveUnifiedTurn, reason: string): void {
    turn.cancelled = true
    turn.cancelReason = reason
    turn.stopGeneration = true
    turn.interrupted = true
  }

  private clearTypedWakeTimer(): void {
    if (this.typedWakeTimer !== null) {
      clearTimeout(this.typedWakeTimer)
      this.typedWakeTimer = null
    }
    this.typedDraftDirtySinceMs = undefined
  }

  private auditInput(
    source: 'typed' | 'voice' | 'user_message' | 'human',
    inputId: string,
    textLength: number,
    changeKind: string,
    final: boolean,
  ): void {
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'input_arrival',
      inputId,
      source,
      final,
      intentEpoch: this.intentEpoch,
      revision: this.revision,
      textLength,
      changeKind,
    })
  }

  private logInputInvalidated(inputId: string, reason: string, turnId?: string): void {
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'input_invalidated',
      ...inputId.length > 0 ? { inputId } : {},
      reason,
      intentEpoch: this.intentEpoch,
      ...turnId !== undefined ? { turnId } : {},
    })
  }

  private invalidateInFlight(inputId: string, reason: string): void {
    const turn = this.activeTurn
    if (turn !== undefined) {
      this.cancelQueuedTurn(turn, reason)
      this.logInputInvalidated(inputId, reason, turn.turnId)
      try {
        this.agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error: unknown) {
        this.pushEvent('error', `failed to cancel superseded model turn: ${errorText(error)}`)
      }
    } else {
      this.logInputInvalidated(inputId, reason)
    }
    const cancelledPlan = this.planStore.invalidateForIntent(this.intentEpoch, reason)
    if (cancelledPlan !== undefined) this.logPlanUpdate(cancelledPlan.planId, 'invalidated', { reason })
    this.awaitMode = undefined
    this.awaitReason = undefined
    this.clearPendingWake()
    this.clearTypedWakeTimer()
    this.effectHistory.clear()
  }

  private applyInputChange(
    source: 'typed' | 'voice',
    inputId: string,
    text: string,
    change: ReturnType<typeof classifyInputChange>,
    final: boolean,
  ): void {
    this.lastInputText = text
    if (text.length > 0) this.lastInputAtMs = this.nowMs()
    if (change.intentEpochBump) {
      this.intentEpoch += 1
      this.revision += 1
    } else if (change.revisionBump) {
      this.revision += 1
    }
    this.auditInput(source, inputId, text.length, change.kind, final)
    if (final) this.effectHistory.clear()
    if (change.intentEpochBump) {
      this.invalidateInFlight(inputId, change.reason)
    } else if (change.revisionBump) {
      this.applyPlanRevision()
    }
    if (text.length > 0) this.planStore.resolveMissing(text)
  }

  private applyPlanRevision(): void {
    const plan = this.planStore.snapshot()
    if (plan === undefined) return
    const result = this.planStore.applyRevision(this.revision)
    if (!result.changed) return
    if (result.retained > 0 || result.invalidated > 0) {
      this.logPlanUpdate(plan.planId, result.retained > 0 ? 'reused' : 'updated', {
        ...result.invalidated > 0 ? { reason: 'parameter_revision' } : {},
        reused: result.retained > 0,
        stepCount: result.retained,
      })
    }
  }

  private logPlanUpdate(
    planId: string,
    action: 'created' | 'updated' | 'prepared' | 'reused' | 'invalidated' | 'cancelled' | 'dispatched' | 'verified' | 'submitted',
    extra: {
      readonly reason?: string
      readonly reused?: boolean
      readonly stepCount?: number
      readonly missingCount?: number
      readonly browser?: string
      readonly windowTitle?: string
      readonly queryLength?: number
    } = {},
  ): void {
    const plan = this.planStore.snapshot()
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'plan_update',
      planId,
      action,
      intentEpoch: this.intentEpoch,
      revision: this.revision,
      ...plan !== undefined ? { stepCount: plan.preparedSteps.length, missingCount: plan.missingInformation.length } : {},
      ...extra,
    })
  }

  private logWakeSuppressed(source: string, reason: string): void {
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'wake_suppressed',
      source,
      reason,
      intentEpoch: this.intentEpoch,
      revision: this.revision,
    })
  }

  private isHoldingLocal(): boolean {
    return this.typedInputDraft.length > 0 || this.awaitMode !== undefined
  }

  private scheduleTypedDraftWake(): void {
    if (this.typedDraftDirtySinceMs === undefined) this.typedDraftDirtySinceMs = this.nowMs()
    if (this.typedWakeTimer !== null) {
      clearTimeout(this.typedWakeTimer)
      this.typedWakeTimer = null
    }
    const now = this.nowMs()
    const sinceChange = now - this.lastDraftChangeAtMs
    const remainingStable = Math.max(0, this.typedStableMs - sinceChange)
    const remainingMax = Math.max(0, this.typedMaxWaitMs - (now - this.typedDraftDirtySinceMs))
    const delay = Math.min(remainingStable, remainingMax)
    if (delay <= 0) {
      this.flushTypedDraftWake()
      return
    }
    this.typedWakeTimer = setTimeout(() => {
      this.typedWakeTimer = null
      this.flushTypedDraftWake()
    }, delay)
  }

  private newDraftChars(draft: string): number {
    if (draft.startsWith(this.modelSeenDraft)) return draft.length - this.modelSeenDraft.length
    return draft.length
  }

  private flushTypedDraftWake(): void {
    if (!this.isActive() || this.manualPaused) return
    const draft = this.typedInputDraft
    if (draft.length === 0) return
    if (draft === this.modelSeenDraft || draft === this.typedDraftDeliveredText) {
      this.typedDraftDirtySinceMs = undefined
      return
    }
    if (this.awaitMode === 'user_confirmation') {
      if (this.suppressedDraftText !== draft) {
        this.suppressedDraftText = draft
        this.logWakeSuppressed('typed_input', 'await_user_confirmation')
      }
      this.typedDraftDirtySinceMs = undefined
      return
    }
    const newChars = this.newDraftChars(draft)
    if (newChars < this.typedMinNewChars) {
      if (this.suppressedDraftText !== draft) {
        this.suppressedDraftText = draft
        this.logWakeSuppressed('typed_input', 'insufficient_delta')
      }
      this.typedDraftDirtySinceMs = undefined
      return
    }
    this.typedDraftDeliveredText = draft
    this.typedDraftDirtySinceMs = undefined
    this.awaitMode = undefined
    this.awaitReason = undefined
    this.suppressedDraftText = ''
    const inputId = this.nextInputId('typed')
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'stable_prefix_detected',
      inputId,
      prefixLength: draft.length,
      newChars,
      stableMs: Math.max(0, this.nowMs() - this.lastDraftChangeAtMs),
    })
    const streamId = this.primaryStreamId()
    if (streamId !== undefined) this.requestWake('typed_input', streamId, 0, true, true)
  }

  private deliverTypedNow(text: string): void {
    this.clearTypedWakeTimer()
    if (text.length > 0) this.typedDraftDeliveredText = text
    this.awaitMode = undefined
    this.awaitReason = undefined
    this.suppressedDraftText = ''
    const streamId = this.primaryStreamId()
    if (streamId !== undefined) this.requestWake('typed_input', streamId, 0, true, true)
  }

  /**
   * Accept live text typed in the floating input box. Drafts only wake the model after a
   * stable pause and a meaningful new delta, bounded by typedMaxWaitMs; Enter commits and
   * wakes immediately. Intent-changing corrections revoke in-flight actions at arrival.
   * @param text - Current input box text.
   * @param final - True when the user pressed Enter to commit.
   * @param options - Optional IME composition flag and overlay sequence number.
   */
  handleTypedInput(text: string, final: boolean, options: { readonly composing?: boolean; readonly seq?: number } = {}): void {
    if (!this.isActive()) return
    const bounded = boundedText(text.trim(), 1024)
    if (options.seq !== undefined) {
      if (options.seq <= this.typedInputSeq) {
        // Same sequence and same text: a replayed write. Different text: the overlay restarted its counter.
        if (bounded === this.typedInputSeqText) return
        this.typedInputSeq = options.seq - 1
      }
      this.typedInputSeq = options.seq
      this.typedInputSeqText = bounded
    }
    const composing = options.composing === true
    const previous = this.lastInputText
    const now = this.nowMs()
    if (!final) {
      if (bounded === this.typedInputDraft) return
      this.typedInputDraft = bounded
      this.lastDraftChangeAtMs = now
      const change = classifyInputChange(previous, bounded, { final: false })
      if (change.kind === 'ignored') return
      if (composing) return
      const inputId = this.nextInputId('typed')
      this.applyInputChange('typed', inputId, bounded, change, false)
      if (change.intentEpochBump) {
        this.deliverTypedNow(bounded)
      } else {
        this.scheduleTypedDraftWake()
      }
      return
    }
    this.clearTypedWakeTimer()
    const change = classifyInputChange(previous, bounded, { final: true })
    const duplicateFinal = bounded.length > 0 && bounded === this.lastCommittedTypedFinal && bounded === previous
    const inputId = this.nextInputId('typed')
    if (duplicateFinal) {
      // A repeated Enter on already submitted text: no second submit, history entry or wake.
      this.typedInputDraft = ''
      this.auditInput('typed', inputId, bounded.length, 'duplicate_final', true)
      return
    }
    if (bounded.length > 0) {
      this.typedInputHistory.push(bounded)
      if (this.typedInputHistory.length > 6) this.typedInputHistory.shift()
      this.state.appendEvent({ actor: 'user', kind: 'typed_input', summary: bounded })
      this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'typed_input', text: bounded, final: true })
      this.pushEvent('user', `输入：${bounded.slice(0, 120)}`)
    }
    this.typedInputDraft = ''
    if (change.kind !== 'ignored') {
      this.applyInputChange('typed', inputId, bounded, change, true)
    } else {
      // Same text confirmed with Enter: explicit submission state advances without a revision bump.
      this.auditInput('typed', inputId, bounded.length, 'confirm', true)
    }
    this.lastCommittedTypedFinal = bounded.length > 0 ? bounded : undefined
    this.effectHistory.clear()
    this.planStore.resolveMissing(bounded)
    const planNow = this.planStore.snapshot()
    this.logPlanUpdate(planNow?.planId ?? 'session', 'submitted', {
      ...(planNow !== undefined ? { stepCount: planNow.preparedSteps.length } : {}),
    })
    this.deliverTypedNow(bounded)
  }

  private recordHumanEvent(stream: StreamDesc, event: NativeHumanInputEvent, detail: string, summary: string): void {
    try {
      this.state.appendEvent({
        actor: 'human',
        kind: event.kind,
        summary: boundedText(`${stream.streamId} ${summary}`, 512),
        epoch: event.epoch,
      })
    } catch (error: unknown) {
      this.pushEvent('error', `failed to record human input in state: ${errorText(error)}`)
    }
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'human_input',
      streamId: stream.streamId,
      kind: event.kind,
      epoch: event.epoch,
      detail: boundedText(summary.length > 0 ? summary : detail, 512),
    })
    this.pushEvent('human', `${stream.streamId}: ${summary} (epoch ${event.epoch})`)
  }

  private isAgentUiEvent(event: NativeHumanInputEvent): boolean {
    if (event.agentUi === true) return true
    const processName = event.foreground?.process?.trim().toLowerCase()
    if (processName !== undefined && (processName === 'realtime-overlay' || processName === 'realtime-overlay.exe')) return true
    const title = event.foreground?.title
    return title !== undefined && /deepseek\s+harness/i.test(title)
  }

  private describeHumanTarget(event: NativeHumanInputEvent, agentUi: boolean): string {
    const fg = event.foreground
    const parts: string[] = []
    if (fg?.title !== undefined && fg.title.trim().length > 0) parts.push(JSON.stringify(fg.title.trim()))
    if (fg?.process !== undefined && fg.process.trim().length > 0) parts.push(`(${fg.process.trim()})`)
    const where = parts.length > 0 ? ` in ${parts.join(' ')}` : ''
    return `${where}${agentUi ? ' [agent UI]' : ''}`
  }

  private describeHumanActivity(event: NativeHumanInputEvent, agentUi: boolean): string {
    const coords = event.x !== undefined && event.y !== undefined ? ` at (${event.x},${event.y}) image px` : ''
    const where = this.describeHumanTarget(event, agentUi)
    if (event.kind === 'key_down') return `typing (${event.detail ?? event.key ?? 'key'})${where}`
    if (event.kind === 'mouse_down') return `${event.button ?? 'mouse'} click${coords}${where}`
    if (event.kind === 'mouse_wheel') return `scroll${event.button !== undefined ? ` ${event.button}` : ''}${coords}${where}`
    if (event.kind === 'mouse_move') return `mouse move${coords}${where}`
    return `${event.kind}${coords}${where}`
  }

  private humanActivityGroup(kind: string): string {
    if (kind === 'key_down') return 'typing'
    if (kind === 'mouse_down') return 'click'
    if (kind === 'mouse_wheel') return 'scroll'
    return kind
  }

  private handleHumanInput(stream: StreamDesc, event: NativeHumanInputEvent): void {
    if (!this.isActive()) return
    const detail = [event.kind, event.button, event.key, event.detail].filter(part => part !== undefined).join(':')
    const agentUi = this.isAgentUiEvent(event)
    if (event.foreground !== undefined) this.lastForeground = { ...event.foreground, agentUi }
    if (event.kind === 'emergency_stop') {
      this.controlEpochOffset += 1
      this.recordHumanEvent(stream, event, detail, 'emergency stop')
      this.interruptTurn('aborted')
      try {
        this.agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error: unknown) {
        this.pushEvent('error', `failed to abort active model turn: ${errorText(error)}`)
      }
      void this.stop('emergency_escape')
      return
    }
    const now = this.nowMs()
    // Mouse movement is context, not a takeover: update USER ACTIVITY without pausing or cancelling actions.
    if (event.kind === 'mouse_move') {
      this.lastHumanActivity = {
        kind: event.kind,
        summary: this.describeHumanActivity(event, agentUi),
        atMs: now,
        agentUi,
      }
      return
    }
    // The keystroke that submits a chat message can reach the low-level hook slightly after the
    // user message itself; ignore keyboard input in this short grace window so an explicit user
    // instruction is never immediately cancelled by its own Enter key.
    if (event.kind === 'key_down' && now - this.lastUserInstructionAtMs <= 300) {
      if (this.activeTurn !== undefined) this.activeTurn.epoch = this.effectiveEpoch(stream.streamId)
      return
    }
    const summary = this.describeHumanActivity(event, agentUi)
    this.lastHumanActivity = {
      kind: event.kind,
      summary,
      atMs: now,
      agentUi,
    }
    // Typing or clicking in the agent's own chat UI is chat input, not a desktop takeover.
    if (agentUi) return
    this.humanYield = true
    this.pauseReason = 'human_input'
    this.lastHumanInputAtMs = now
    this.scheduleHumanIdleWake()
    const group = this.humanActivityGroup(event.kind)
    if (this.humanBurst !== undefined && this.humanBurst.group === group) {
      this.humanBurst.count += 1
      this.humanBurst.lastAtMs = now
      this.humanBurst.summary = summary
      return
    }
    this.humanBurst = { group, summary, count: 1, firstAtMs: now, lastAtMs: now }
    this.effectHistory.clear()
    this.auditInput('human', this.nextInputId('human'), 0, `human_${group}`, true)
    this.recordHumanEvent(stream, event, detail, summary)
  }

  private formatUserActivityForPrompt(): string {
    const now = this.nowMs()
    const lines = ['USER ACTIVITY']
    const fg = this.lastForeground
    if (fg !== undefined) {
      const labelParts: string[] = []
      if (fg.title !== undefined && fg.title.trim().length > 0) labelParts.push(JSON.stringify(fg.title.trim()))
      if (fg.process !== undefined && fg.process.trim().length > 0) labelParts.push(`(${fg.process.trim()})`)
      lines.push(`- foreground: ${labelParts.length > 0 ? labelParts.join(' ') : 'unknown window'}${fg.agentUi ? ' [agent UI]' : ''}`)
    } else {
      lines.push('- foreground: unknown')
    }
    const activity = this.lastHumanActivity
    if (activity !== undefined) {
      const age = Math.max(0, now - activity.atMs)
      lines.push(`- recent input: ${activity.summary} | ${age}ms ago${activity.agentUi ? ' | agent UI interaction (not a takeover)' : ''}`)
    } else {
      lines.push('- recent input: none yet')
    }
    if (this.humanYield) {
      const burst = this.humanBurst
      const count = burst === undefined ? '' : `, ${burst.count} event${burst.count === 1 ? '' : 's'}`
      lines.push(`- control: human takeover (${burst?.group ?? 'input'}${count}) | auto-resume after ${this.config.unified.humanIdleMs}ms quiet`)
    } else {
      lines.push('- control: agent | mouse movement and agent-UI chat do not revoke actions')
    }
    return lines.join('\n')
  }

  private interruptTurn(reason: ExecutorEndReason): void {
    const turn = this.activeTurn
    if (turn === undefined) return
    turn.interrupted = true
    turn.stopGeneration = true
    void reason
  }

  private clearWakeTimer(): void {
    if (this.wakeTimer !== null) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
  }

  private clearPendingWake(): void {
    this.pendingWake = undefined
    this.clearWakeTimer()
  }

  private consumeWakeForStep(): UnifiedWake | undefined {
    const wake = this.pendingWake
    if (wake === undefined) {
      const streamId = this.primaryStreamId()
      if (streamId === undefined) return undefined
      if (this.lastObservationAtMs === 0) {
        return { source: 'directive', streamId, requestedAtMs: this.nowMs(), readyAtMs: this.nowMs() }
      }
      return { source: 'stream', streamId, requestedAtMs: this.nowMs(), readyAtMs: this.nowMs() }
    }
    this.clearPendingWake()
    return wake
  }

  private requestWake(source: UnifiedWakeSource, streamId: string | undefined, delayMs = 0, force = false, urgent = false, zoom?: ZoomRequest): void {
    if (!this.isActive() || !this.begun || streamId === undefined || !this.streams.hasStream(streamId)) return
    if (this.manualPaused && source !== 'user' && source !== 'directive' && source !== 'resume') return
    const now = this.nowMs()
    const existing = this.pendingWake
    let readyAtMs = now + Math.max(0, delayMs)
    if (!urgent && source === 'stream' && delayMs === 0) {
      readyAtMs = Math.max(readyAtMs, this.lastObservationAtMs + this.config.unified.streamMergeMs)
    }
    if (!urgent && (source === 'stream' || source === 'heartbeat' || source === 'voice_delta' || source === 'typed_input')) {
      const minGap = this.config.unified.minObservationGapMs ?? 0
      if (minGap > 0) readyAtMs = Math.max(readyAtMs, this.lastObservationAtMs + minGap)
    }
    if (existing !== undefined) {
      const existingPriority = wakePriority(existing.source)
      const priority = wakePriority(source)
      // A pending higher-priority input must never be overwritten, even by a forced lower-priority wake.
      if (existingPriority > priority) return
      if (!force && existingPriority === priority && existing.readyAtMs <= readyAtMs) {
        if (existing.source === source) return
      }
    }
    this.pendingWake = {
      source,
      streamId,
      ...zoom !== undefined ? { zoom } : {},
      requestedAtMs: existing !== undefined && existing.source === source ? existing.requestedAtMs : now,
      readyAtMs,
    }
    this.scheduleDelivery()
  }

  private restoreWake(wake: UnifiedWake): void {
    if (this.pendingWake === undefined) this.pendingWake = wake
  }

  private scheduleDelivery(): void {
    this.clearWakeTimer()
    if (!this.isActive() || !this.begun || this.manualPaused || this.turnRunning || this.userTurnPending || this.deliveryInFlight) return
    const wake = this.pendingWake
    if (wake === undefined) return
    const delay = Math.max(0, wake.readyAtMs - this.nowMs())
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      void this.tryDeliverObservation()
    }, delay)
  }

  private async tryDeliverObservation(): Promise<void> {
    if (!this.isActive() || !this.begun || this.manualPaused || this.turnRunning || this.userTurnPending || this.deliveryInFlight) return
    const wake = this.pendingWake
    if (wake === undefined) return
    if (wake.readyAtMs > this.nowMs()) {
      this.scheduleDelivery()
      return
    }
    this.pendingWake = undefined
    this.deliveryInFlight = true
    try {
      if (!this.streams.hasStream(wake.streamId)) return
      if (!wake.zoom && this.stats.actionsDispatched > this.observedActionCount) await this.ensureFreshFrame(350)
      if (!this.isActive() || this.manualPaused || this.turnRunning) {
        if (this.isActive() && !this.manualPaused) this.restoreWake(wake)
        return
      }
      const built = await this.buildObservationMessage(wake)
      if (built === undefined) return
      this.dropRedundantStreamWake()
      if (!this.isActive() || this.manualPaused || this.turnRunning) {
        if (this.isActive() && !this.manualPaused) this.restoreWake(wake)
        return
      }
      this.observationMeta.set(built.message.id, built.meta)
      // Reserve the turn before followup so another frame cannot schedule a duplicate observation.
      this.turnRunning = true
      try {
        this.agent.followup(built.message)
      } catch (followupError: unknown) {
        this.turnRunning = false
        throw followupError
      }
    } catch (error: unknown) {
      this.pushEvent('error', `failed to inject realtime observation: ${errorText(error)}`)
      this.scheduleHeartbeat()
    } finally {
      this.deliveryInFlight = false
      if (this.pendingWake !== undefined) this.scheduleDelivery()
    }
  }

  /** A stream wake requested before the latest observation was built is already covered by it. */
  private dropRedundantStreamWake(): void {
    const wake = this.pendingWake
    if (wake !== undefined && wake.source === 'stream' && wake.requestedAtMs <= this.lastObservationAtMs) {
      this.clearPendingWake()
    }
  }

  private async ensureFreshFrame(timeoutMs: number, streamId = this.primaryStreamId(), zoom?: ZoomRequest): Promise<SnapshotFrame | null | undefined> {
    if (streamId === undefined || !this.streams.hasStream(streamId)) return
    this.snapshotInFlight += 1
    try {
      return await this.streams.requestSnapshot(streamId, timeoutMs, zoom)
    } catch {
      // Snapshot is best-effort; the latest ring frame remains available.
    } finally {
      this.snapshotInFlight = Math.max(0, this.snapshotInFlight - 1)
    }
  }

  private async buildObservationMessage(wake: UnifiedWake): Promise<BuiltObservation | undefined> {
    if (!this.isActive()) return undefined
    const streamId = wake.streamId
    if (!this.streams.hasStream(streamId)) return undefined
    const requested = wake.zoom
    const actionCount = this.stats.actionsDispatched
    const revision = this.revision
    const intent = this.intentEpoch
    const detailFrame = requested && await this.ensureFreshFrame(1200, streamId, requested)
    if (requested && (!this.isActive() || this.manualPaused || this.userTurnPending || this.humanYield
      || revision !== this.revision || intent !== this.intentEpoch)) return undefined
    const ring = this.streams.getFrames(streamId)
    const latest = ring.at(-1)
    if (latest === undefined) return undefined
    const previousSeq = this.lastObservedSeqByStream.get(streamId)
    const changed = previousSeq === undefined ? ring : ring.filter(frame => frame.seq > previousSeq)
    const candidates = changed.length === 0 ? ring : changed
    const selectionAtMs = this.nowMs()
    const selected = selectFramesFromRing(candidates, {
      nowMs: selectionAtMs,
      windowMs: 1000,
      maxFrames: requested ? 1 : this.config.unified.maxFrames,
      endTMs: latest.frameTMs,
      includeLatestIfOld: true,
    })
    const shouldAttach = changed.length > 0 || wake.source === 'user' || wake.source === 'directive' || wake.source === 'resume' || wake.source === 'look' || wake.source === 'voice_barge_in' || wake.source === 'typed_input'
    const frames: FramePacketFrame[] = selected.entries.map(entry => ({ ...entry.frame, tOffsetMs: entry.tOffsetMs }))
    const frameAgeMs = Math.max(0, this.nowMs() - latest.frameTMs)
    const epoch = this.effectiveEpoch(streamId)
    const queueWaitMs = Math.max(0, this.nowMs() - wake.requestedAtMs)

    const header = [
      `[REALTIME OBSERVATION source=${wake.source} stream=${streamId} frame=${latest.seq} epoch=${epoch} frameAge=${frameAgeMs}ms queueWait=${queueWaitMs}ms]`,
      `[CONTROL state=${this.stateLabel()} humanYield=${this.humanYield} lastHumanInput=${this.lastHumanInputAtMs ?? 'never'} manualPaused=${this.manualPaused} pauseReason=${this.pauseReason ?? 'none'}]`,
      this.formatUserActivityForPrompt(),
      this.formatVoiceStreamForPrompt(),
      this.formatTypedInputForPrompt(),
      ...this.planStore.promptBlock() !== undefined ? [this.planStore.promptBlock()!] : [],
      `[AWAIT] mode=${this.awaitMode ?? 'none'}${this.awaitReason !== undefined ? ` reason=${this.awaitReason}` : ''}`,
      this.state.consumeStateDiff(),
      'ACCESSIBILITY TREE: unavailable (desktop-only capture; use pixel coordinates from the latest image).',
      this.config.loop.maxWatchLooks <= 0 || (requested && this.consecutiveZooms >= this.config.loop.maxWatchLooks)
        ? 'Zoom limit reached. Use the overview and do not request another zoom this turn.'
        : `For detail, batch up to ${MAX_ZOOM_REGIONS} ZOOM x y width height (overview pixels, top-left) or ZOOM_CURSOR (current pointer, no movement) commands together. End the turn after them. Only act in the LAST full image.`,
      'ACTIONS: Write commands as uppercase keywords with space-separated arguments; whitespace (newlines or spaces) separates commands, and each command executes as soon as its required arguments are complete. Put WAIT 200 between consecutive discrete GUI inputs (KEY, CLICK, DRAG) in one turn so each input is processed. Other text is your reply. Coordinates use the latest attached image pixel space: read the actual image=WxH from the frame label (the image is automatically scaled from the user screen aspect ratio; never assume a fixed size). [TYPED INPUT] carries live text typed by the user in the floating input box (act on clear intent even before Enter; recent holds submitted text). Outcomes in RECENT EVENTS: SUCCEEDED, HUMAN_YIELD, STALE_CONTROL_EPOCH, UNCERTAIN, or error; outcomes also name the foreground/hit window that received the input (e.g. SUCCEEDED → Chrome (chrome)). Click the visual center of small targets; when unsure, MOVE over it, WAIT 400, and check the next observation for a tooltip before clicking. Use DRAG for straight lines/shape drags and STROKE for smooth freehand curves (optional durationMs). Never claim success or failure before seeing the outcome.',
    ].join('\n')
    const content: ContentBlock[] = [{ type: 'text', text: header }]
    const frameSeqs: number[] = []
    if (shouldAttach && selected.entries.length > 0) {
      for (let index = 0; index < selected.entries.length; index += 1) {
        const frame = selected.entries[index]!.frame
        frameSeqs.push(frame.seq)
        const label = `[frame ${index + 1}/${selected.entries.length} stream=${streamId} seq=${frame.seq} t=${selected.entries[index]!.tOffsetMs}ms frameTMs=${frame.frameTMs} image=${frame.width}x${frame.height}]`
        if (this.attachments !== undefined) {
          try {
            const ref = await this.attachments.saveImage({
              data: Buffer.from(frame.jpegBase64, 'base64'),
              mediaType: 'image/jpeg',
              name: `realtime-${this.runId}-${streamId}-f${frame.seq}.jpg`,
            })
            // Never expose a crop as the only image or as an input coordinate reference.
            if (requested) {
              const detail = detailFrame?.seq === frame.seq ? detailFrame.zoom : undefined
              const crops = await Promise.all(requested.regions.map((_, index) =>
                this.zoomBlocks(frame, detail?.views[index], index + 1, requested.regions.length)))
              content.push(...crops.flat())
            }
            content.push({ type: 'text', text: label }, { type: 'image', attachment: ref })
          } catch (error: unknown) {
            this.pushEvent('error', `failed to attach frame ${frame.seq}: ${errorText(error)}`)
            content.push({ type: 'text', text: `${label} IMAGE UNAVAILABLE: failed to attach overview.` })
          }
        } else {
          content.push({ type: 'text', text: 'IMAGE UNAVAILABLE: attachments service is not mounted.' })
          break
        }
      }
      if (content.at(-1)?.type === 'image') content.push({ type: 'text', text: 'The LAST image is current. Emit your next reply and command lines now.' })
    } else {
      content.push({ type: 'text', text: `No new frame since seq ${previousSeq ?? latest.seq}; the last attached image is still current (frame age ${frameAgeMs}ms).` })
    }
    const summary = `realtime observation (${wake.source}) frame=${latest.seq}`
    const message: UserMessage = {
      id: randomUUID() as MessageId,
      role: 'user',
      content,
      source: {
        kind: 'realtime-observation',
        form: 'notice',
        summary,
        trigger: wake.source,
        streamId,
        epoch,
        frameSeqs: frameSeqs.length > 0 ? frameSeqs : [latest.seq],
      },
    }
    this.voiceRouter.markConsumed(`realtime-${this.turnSeq + 1}`)
    // The model now knows the current draft; further wakes require new meaningful characters.
    this.modelSeenDraft = this.typedInputDraft
    this.suppressedDraftText = ''
    this.lastObservedSeqByStream.set(streamId, latest.seq)
    this.observedActionCount = actionCount
    this.lastObservationAtMs = this.nowMs()
    return {
      message,
      meta: {
        trigger: wake.source,
        streamId,
        epoch,
        frames,
        frameSeqs: frameSeqs.length > 0 ? frameSeqs : [latest.seq],
        frameAgeMs,
        queueWaitMs,
      },
    }
  }

  private async zoomBlocks(frame: StreamFrame, zoom: ZoomView | undefined, index: number, count: number): Promise<ContentBlock[]> {
    const label = `ZOOM ${index}/${count} seq=${frame.seq}`
    if (!zoom || 'error' in zoom || !this.attachments) {
      const reason = zoom && 'error' in zoom ? zoom.error : 'no matching fresh snapshot'
      return [{ type: 'text', text: `[${label} UNAVAILABLE: ${reason}. Use the overview.]` }]
    }
    const { x, y, w, h } = zoom.rect
    const pointer = zoom.cursor
      ? ` cursorInOverview=(${zoom.cursor.x},${zoom.cursor.y}) cursorInDetail=(${Math.floor((zoom.cursor.x - x) * zoom.width / w)},${Math.floor((zoom.cursor.y - y) * zoom.height / h)})`
      : ''
    try {
      const attachment = await this.attachments.saveImage({
        data: Buffer.from(zoom.jpegBase64, 'base64'),
        mediaType: 'image/jpeg',
        name: `realtime-${this.runId}-${frame.streamId}-f${frame.seq}-zoom-${index}.jpg`,
      })
      return [{
        type: 'text',
        text: `[${label} overviewRect=(x=${x},y=${y},w=${w},h=${h})${pointer} detail=${zoom.width}x${zoom.height}] Read only. Use the final full overview for action coordinates.`,
      }, { type: 'image', attachment }]
    } catch (error: unknown) {
      this.pushEvent('error', `failed to attach zoom: ${errorText(error)}`)
      return [{ type: 'text', text: `[${label} UNAVAILABLE: attachment failed. Use the overview.]` }]
    }
  }

  private handleParserEvents(turn: ActiveUnifiedTurn, events: readonly UnifiedStreamEvent[]): void {
    for (const event of events) {
      if (turn.stopGeneration || turn.interrupted) return
      if (event.kind === 'error') {
        turn.protocolError = `${event.code}: ${event.message}`
        turn.stopGeneration = true
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'unified_protocol_error',
          turnId: turn.turnId,
          code: event.code,
          message: event.message,
        })
        return
      }
      if (!turn.firstCommandLogged) {
        turn.firstCommandLogged = true
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'first_complete_command',
          turnId: turn.turnId,
          command: describeUnifiedCommand(event.command),
          commandIndex: event.command.id,
        })
      }
      turn.actionQueue = turn.actionQueue.then(async () => {
        if (turn.bargeIn) {
          const index = ++turn.actionCount
          this.recordAction(turn, this.pseudoRecord(turn, event.command, index, false, 'STALE_CONTROL_EPOCH', 'STALE_TARGET'))
          return
        }
        if (turn.cancelled || this.activeTurn !== turn || turn.intentEpoch !== this.intentEpoch) {
          const index = ++turn.actionCount
          this.recordAction(turn, this.pseudoRecord(turn, event.command, index, false, 'INTENT_SUPERSEDED', 'STALE_TARGET'))
          this.logActionValidation(turn, index, event.command, false, turn.cancelReason ?? 'INTENT_SUPERSEDED')
          return
        }
        if (turn.stopGeneration || turn.interrupted || turn.done || !this.isActive()) return
        if (this.commandRequiresCurrentRevision(event.command) && turn.revision !== this.revision) {
          const index = ++turn.actionCount
          this.recordAction(turn, this.pseudoRecord(turn, event.command, index, false, 'STALE_REVISION', 'STALE_TARGET'))
          this.logActionValidation(turn, index, event.command, false, 'STALE_REVISION')
          return
        }
        if (turn.targetBlocked !== undefined && isInputCommand(event.command)) {
          const index = ++turn.actionCount
          this.recordAction(turn, this.pseudoRecord(turn, event.command, index, false, turn.targetBlocked, 'STALE_TARGET'))
          this.logActionValidation(turn, index, event.command, false, turn.targetBlocked, false, null)
          return
        }
        try {
          await this.executeCommand(turn, event.command)
        } catch (error: unknown) {
          this.recordCommandError(turn, event.command, error)
        }
      })
    }
  }

  private canAct(turn: ActiveUnifiedTurn): boolean {
    this.updateHumanYield()
    if (!this.isActive() || this.manualPaused || turn.interrupted || turn.done || turn.stopGeneration) return false
    if (turn.cancelled || this.activeTurn !== turn || turn.intentEpoch !== this.intentEpoch) return false
    if (turn.epoch !== this.effectiveEpoch(turn.wake.streamId)) return false
    return !this.humanYield
  }

  /** Commands whose payload depends on the current user parameter revision. */
  private commandRequiresCurrentRevision(command: UnifiedCommand): boolean {
    switch (command.kind) {
      case 'type':
      case 'fill':
        return true
      case 'key':
        return command.keys.toLowerCase() === 'enter'
      default:
        return false
    }
  }

  private logEffectVerified(turn: ActiveUnifiedTurn, index: number, op: string, verified: boolean | null, reason?: string): void {
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'effect_verified',
      turnId: turn.turnId,
      actionId: `${turn.turnId}-a${index}`,
      op,
      verified,
      ...reason !== undefined ? { reason } : {},
    })
  }

  private logActionValidation(
    turn: ActiveUnifiedTurn,
    index: number,
    command: UnifiedCommand,
    ok: boolean,
    reason?: string,
    targetMatched: boolean | null = null,
    effectVerified: boolean | null = null,
  ): void {
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'action_validation',
      turnId: turn.turnId,
      actionId: `${turn.turnId}-a${index}`,
      action: describeUnifiedCommand(command),
      ok,
      targetMatched,
      effectVerified,
      ...reason !== undefined ? { reason } : {},
      intentEpoch: this.intentEpoch,
      revision: this.revision,
    })
  }

  private recordCommandError(turn: ActiveUnifiedTurn, command: UnifiedCommand, error: unknown): void {
    const index = ++turn.actionCount
    const record = this.pseudoRecord(turn, command, index, false, boundedText(errorText(error), 512), 'UNCERTAIN')
    this.recordAction(turn, record)
  }

  private async executeCommand(turn: ActiveUnifiedTurn, command: UnifiedCommand): Promise<void> {
    if (turn.stopGeneration || turn.interrupted || turn.done || !this.isActive()) return
    if (turn.cancelled || this.activeTurn !== turn || turn.intentEpoch !== this.intentEpoch) return
    // Once a batch starts, do not act on a detail image the model hasn't seen yet.
    if (turn.zoomRegions.length && command.kind !== 'zoom' && command.kind !== 'zoom_cursor') return
    switch (command.kind) {
      case 'zoom':
      case 'zoom_cursor': {
        if (this.consecutiveZooms >= this.config.loop.maxWatchLooks) {
          turn.stopGeneration = true
          this.state.appendEvent({ actor: 'runtime', kind: 'zoom_limit', summary: 'Zoom limit reached. Use the overview.' })
          return
        }
        const region: ZoomRegion = command.kind === 'zoom_cursor'
          ? { mode: 'cursor' }
          : { mode: 'region', x: command.x, y: command.y, width: command.width, height: command.height }
        if (turn.zoomRegions.length >= MAX_ZOOM_REGIONS) return
        if (turn.zoomRegions.some(other => other.mode === 'cursor' ? region.mode === 'cursor'
          : region.mode === 'region' && other.x === region.x && other.y === region.y
            && other.width === region.width && other.height === region.height)) return
        turn.zoomRegions.push(region)
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'command', turnId: turn.turnId, command: describeUnifiedCommand(command) })
        return
      }
      case 'task_add': {
        const task = this.state.addTask({
          id: this.nextTaskId(),
          title: command.title,
          priority: command.priority,
          createdBy: 'model',
          ...command.streamId !== undefined ? { streamId: command.streamId } : {},
        })
        this.state.appendEvent({ actor: 'model', kind: 'task_add', summary: task.title, taskId: task.id })
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'task_changed',
          turnId: turn.turnId,
          action: 'add',
          taskId: task.id,
          title: task.title,
          priority: task.priority,
        })
        return
      }
      case 'task_activate':
        this.state.activateTask(command.taskId)
        this.state.appendEvent({ actor: 'model', kind: 'task_activate', summary: command.taskId, taskId: command.taskId })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'task_changed', turnId: turn.turnId, action: 'activate', taskId: command.taskId })
        return
      case 'task_complete':
        this.state.completeTask(command.taskId, command.evidence)
        this.state.appendEvent({ actor: 'model', kind: 'task_complete', summary: command.evidence, taskId: command.taskId })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'task_changed', turnId: turn.turnId, action: 'complete', taskId: command.taskId, detail: command.evidence })
        return
      case 'task_block':
        this.state.blockTask(command.taskId, command.reason)
        this.state.appendEvent({ actor: 'model', kind: 'task_block', summary: command.reason, taskId: command.taskId })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'task_changed', turnId: turn.turnId, action: 'block', taskId: command.taskId, detail: command.reason })
        return
      case 'note_set':
        this.state.setNote({
          key: command.key,
          value: command.value,
          kind: command.noteKind ?? 'fact',
          source: 'model',
        })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'note_changed', turnId: turn.turnId, action: 'set', key: command.key, value: command.value, kind: command.noteKind ?? 'fact' })
        return
      case 'note_append':
        this.state.appendNote({ key: command.key, text: command.value, source: 'model' })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'note_changed', turnId: turn.turnId, action: 'append', key: command.key, value: command.value })
        return
      case 'note_delete':
        this.state.deleteNote(command.key)
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'note_changed', turnId: turn.turnId, action: 'delete', key: command.key })
        return
      case 'say':
        turn.says.push(command.text)
        this.state.appendEvent({ actor: 'model', kind: 'say', summary: command.text })
        this.pushEvent('say', command.text)
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'say', turnId: turn.turnId, text: command.text })
        return
      case 'noop':
        turn.yielded = true
        this.state.appendEvent({ actor: 'model', kind: 'noop', summary: command.reason ?? 'observing' })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'command', turnId: turn.turnId, command: describeUnifiedCommand(command) })
        return
      case 'yield':
        turn.yielded = true
        turn.stopGeneration = true
        this.state.appendEvent({ actor: 'model', kind: 'yield', summary: command.reason ?? 'yielding' })
        this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'command', turnId: turn.turnId, command: describeUnifiedCommand(command) })
        return
      case 'done': {
        turn.done = true
        turn.stopGeneration = true
        const activeId = this.state.snapshot().activeTaskId
        if (activeId !== undefined) this.state.completeTask(activeId, command.summary ?? 'model reported done')
        this.state.appendEvent({ actor: 'model', kind: 'done', summary: command.summary ?? 'done' })
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'say',
          turnId: turn.turnId,
          text: command.summary ?? 'done',
        })
        return
      }
      case 'plan': {
        turn.planTouched = true
        const plan = this.planStore.create(command.goal, { intentEpoch: this.intentEpoch, revision: this.revision })
        this.logPlanUpdate(plan.planId, 'created', {})
        this.pushEvent('plan', `计划：${boundedText(command.goal, 120)}`)
        return
      }
      case 'plan_update': {
        turn.planTouched = true
        const plan = this.planStore.updateGoal(command.goal, { intentEpoch: this.intentEpoch, revision: this.revision })
        this.logPlanUpdate(plan.planId, 'updated', {})
        return
      }
      case 'plan_cancel': {
        turn.planTouched = true
        const cancelled = this.planStore.cancel(command.reason ?? 'model_cancelled')
        if (cancelled !== undefined) this.logPlanUpdate(cancelled.planId, 'cancelled', { ...command.reason !== undefined ? { reason: command.reason } : {} })
        this.awaitMode = undefined
        this.awaitReason = undefined
        return
      }
      case 'plan_assume': {
        turn.planTouched = true
        const plan = this.planStore.addAssumption(command.text, { intentEpoch: this.intentEpoch, revision: this.revision })
        this.logPlanUpdate(plan.planId, 'updated', {})
        return
      }
      case 'plan_missing': {
        turn.planTouched = true
        const plan = this.planStore.addMissing(command.text, { intentEpoch: this.intentEpoch, revision: this.revision })
        this.logPlanUpdate(plan.planId, 'updated', {})
        return
      }
      case 'plan_next': {
        turn.planTouched = true
        const plan = this.planStore.setNext(command.text, { intentEpoch: this.intentEpoch, revision: this.revision })
        this.logPlanUpdate(plan.planId, 'updated', {})
        return
      }
      case 'plan_prepare': {
        turn.planTouched = true
        const before = this.planStore.snapshot()
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'preparation_started',
          ...before !== undefined ? { planId: before.planId } : {},
          keyLength: command.key.length,
          intentEpoch: this.intentEpoch,
          revision: this.revision,
        })
        const revisionBound = isRevisionBoundArtifactKey(command.key)
        const plan = this.planStore.prepare(command.key, command.value, {
          intentEpoch: this.intentEpoch,
          revision: this.revision,
          reusableAfterChange: !revisionBound,
          ...revisionBound ? { dependsOnInputs: ['user_parameters'] } : {},
        })
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: 1,
          event: 'preparation_completed',
          planId: plan.planId,
          key: command.key,
          valueLength: command.value.length,
          intentEpoch: this.intentEpoch,
          revision: this.revision,
        })
        this.logPlanUpdate(plan.planId, 'prepared', {})
        this.pushEvent('plan', `已准备：${command.key}`)
        return
      }
      case 'await': {
        turn.awaitSet = true
        this.awaitMode = command.mode
        this.awaitReason = command.reason
        this.state.appendEvent({ actor: 'model', kind: 'await', summary: `await_${command.mode}` })
        this.logPlanUpdate(this.planStore.snapshot()?.planId ?? 'session', 'updated', { reason: `await_${command.mode}` })
        return
      }
      case 'open_app':
        await this.executeOpenApp(turn, command)
        return
      case 'focus_window':
        await this.executeFocusWindow(turn, command)
        return
      case 'wait_until':
        await this.executeWaitUntil(turn, command)
        return
      case 'wait':
        await this.executeWait(turn, command)
        return
      case 'click':
        await this.executeRawAction(turn, command, { op: 'click', x: command.x, y: command.y })
        return
      case 'double_click':
        await this.executeRawAction(turn, command, { op: 'double_click', x: command.x, y: command.y })
        return
      case 'right_click':
        await this.executeRawAction(turn, command, { op: 'right_click', x: command.x, y: command.y })
        return
      case 'move':
        await this.executeRawAction(turn, command, { op: 'move', x: command.x, y: command.y })
        return
      case 'drag':
        await this.executeRawAction(turn, command, {
          op: 'drag',
          x: command.x,
          y: command.y,
          x2: command.x2,
          y2: command.y2,
          ...command.durationMs !== undefined ? { durationMs: command.durationMs } : {},
        })
        return
      case 'stroke':
        await this.executeRawAction(turn, command, {
          op: 'stroke',
          points: command.points,
          ...command.durationMs !== undefined ? { durationMs: command.durationMs } : {},
        })
        return
      case 'scroll':
        await this.executeRawAction(turn, command, { op: 'scroll', x: command.x, y: command.y, dy: command.dy })
        return
      case 'scroll_up':
        await this.executeRawAction(turn, command, { op: 'scroll', x: command.x, y: command.y, dy: command.amount })
        return
      case 'scroll_down':
        await this.executeRawAction(turn, command, { op: 'scroll', x: command.x, y: command.y, dy: -command.amount })
        return
      case 'type':
        await this.executeRawAction(turn, command, { op: 'type', text: command.text })
        return
      case 'key':
        await this.executeRawAction(turn, command, { op: 'key', keys: command.keys })
        return
      case 'activate':
      case 'fill':
      case 'select':
      case 'menu_select':
      case 'drag_to':
      case 'grab':
        await this.executeSemanticAction(turn, command)
        return
      default:
        assertNever(command)
    }
  }

  private async executeWait(turn: ActiveUnifiedTurn, command: Extract<UnifiedCommand, { readonly kind: 'wait' }>): Promise<void> {
    this.updateHumanYield()
    const index = ++turn.actionCount
    const startedAt = this.nowMs()
    const deadline = startedAt + command.ms
    let pausedByHuman = false
    while (this.nowMs() < deadline && !turn.interrupted && !turn.cancelled && !turn.stopGeneration && this.isActive()) {
      if (this.humanYield) {
        pausedByHuman = true
        break
      }
      const remaining = deadline - this.nowMs()
      await new Promise<void>(resolvePromise => setTimeout(resolvePromise, Math.min(50, Math.max(1, remaining))))
    }
    const finishedAt = this.nowMs()
    const ok = pausedByHuman || (finishedAt >= deadline && !turn.interrupted && !turn.cancelled && !turn.stopGeneration && this.isActive())
    const failure = turn.cancelled ? (turn.cancelReason ?? 'INTENT_SUPERSEDED') : turn.interrupted ? 'HUMAN_INTERRUPTED' : 'WAIT_ABORTED'
    const record = this.pseudoRecord(turn, command, index, ok, ok ? undefined : failure, ok ? 'SUCCEEDED' : 'UNCERTAIN')
    this.recordAction(turn, { ...record, latencyMs: Math.max(0, finishedAt - startedAt) })
  }

  private isDuplicateEffect(turn: ActiveUnifiedTurn, effectKey: string | undefined): boolean {
    if (effectKey === undefined) return false
    const previous = this.effectHistory.get(effectKey)
    if (previous === undefined) return false
    if (previous.turnId === turn.turnId) return false
    if (this.nowMs() - previous.atMs > this.effectDedupeMs) return false
    if (this.lastUserInstructionAtMs >= previous.atMs || this.lastInputAtMs >= previous.atMs) return false
    return true
  }

  private targetMatchedFromResult(op: string, result: VisionActionExecutionResult): boolean | null {
    if (!result.ok) return result.error !== undefined && TARGET_MISMATCH_ERRORS.has(result.error) ? false : null
    const isAgentUiName = (value: string | undefined): boolean => {
      if (value === undefined) return false
      const trimmed = value.trim().toLowerCase()
      return trimmed === 'realtime-overlay' || trimmed === 'realtime-overlay.exe' || /deepseek\s+harness/.test(trimmed)
    }
    const isPointerOp = op === 'click' || op === 'double_click' || op === 'right_click'
    const targetTitle = isPointerOp ? result.hitTitle : result.fgTitle
    const targetProcess = isPointerOp ? result.hitProcess : result.fgProcess
    if (isAgentUiName(targetTitle) || isAgentUiName(targetProcess)) return false
    if ((targetTitle !== undefined && targetTitle.trim().length > 0) || (targetProcess !== undefined && targetProcess.trim().length > 0)) return true
    return null
  }

  private async executeRawAction(
    turn: ActiveUnifiedTurn,
    command: Extract<UnifiedCommand, { readonly kind: 'click' | 'double_click' | 'right_click' | 'move' | 'drag' | 'stroke' | 'scroll' | 'scroll_up' | 'scroll_down' | 'type' | 'key' }>,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
  ): Promise<void> {
    const index = ++turn.actionCount
    const effectKey = effectKeyFor(command)
    const startedAt = this.nowMs()
    const stream = this.streams.getStream(turn.wake.streamId)
    const backend = this.streams.getBackend(turn.wake.streamId)
    let record: ActionRecord
    if (stream === undefined || backend === undefined) {
      record = this.pseudoRecord(turn, command, index, false, 'STREAM_UNAVAILABLE')
    } else if (!this.canAct(turn)) {
      const stale = turn.epoch !== this.effectiveEpoch(turn.wake.streamId)
      const reason = stale ? 'STALE_CONTROL_EPOCH' : this.humanYield ? 'HUMAN_YIELD' : 'PAUSED_OR_STOPPED'
      record = this.pseudoRecord(turn, command, index, false, reason, 'STALE_TARGET')
      this.logActionValidation(turn, index, command, false, reason)
    } else if (this.commandRequiresCurrentRevision(command) && turn.revision !== this.revision) {
      record = this.pseudoRecord(turn, command, index, false, 'STALE_REVISION', 'STALE_TARGET')
      this.logActionValidation(turn, index, command, false, 'STALE_REVISION')
    } else if (this.isDuplicateEffect(turn, effectKey)) {
      record = this.pseudoRecord(turn, command, index, false, 'DUPLICATE_EFFECT', 'STALE_TARGET')
      this.logActionValidation(turn, index, command, false, 'DUPLICATE_EFFECT')
    } else {
      turn.lastGuiActionFrameSeq = this.streams.getLatestFrame(turn.wake.streamId)?.seq ?? 0
      const routed = await this.router.execute({
        sessionId: this.sessionId,
        agent: this.agent,
        stream,
        backend,
        action,
        actionId: `${turn.turnId}-a${index}`,
        space: { refWidth: turn.frames.at(-1)?.width ?? 960, refHeight: turn.frames.at(-1)?.height ?? 600 },
        ...turn.frames.at(-1)?.srcRect !== undefined ? { frameSrc: turn.frames.at(-1)!.srcRect } : {},
        controlEpoch: this.streams.controlEpoch(turn.wake.streamId),
        assertControlCurrent: () => this.canAct(turn) && (!this.commandRequiresCurrentRevision(command) || turn.revision === this.revision),
        ensureForeground: () => this.streams.ensureForeground(turn.wake.streamId),
      })
      const resultError = routed.result.error
      const isTargetMismatch = !routed.result.ok && resultError !== undefined && TARGET_MISMATCH_ERRORS.has(resultError)
      if (isTargetMismatch) turn.targetBlocked = resultError
      const targetMatched = isTargetMismatch ? false : this.targetMatchedFromResult(action.op, routed.result)
      const effectVerified: boolean | null = null
      this.logActionValidation(turn, index, command, routed.result.ok, routed.result.ok ? undefined : resultError, targetMatched, effectVerified)
      if (effectVerified !== null) this.logEffectVerified(turn, index, action.op, effectVerified)
      if (effectKey !== undefined) this.effectHistory.set(effectKey, { turnId: turn.turnId, atMs: this.nowMs() })
      record = {
        turnId: turn.turnId,
        index,
        atMs: startedAt,
        streamId: turn.wake.streamId,
        action: describeUnifiedCommand(command),
        op: action.op,
        executor: routed.executor,
        ok: routed.result.ok,
        latencyMs: Math.max(0, this.nowMs() - startedAt),
        ...routed.fallbackReason !== undefined ? { fallbackReason: routed.fallbackReason } : {},
        ...routed.fallbackDetail !== undefined ? { fallbackDetail: routed.fallbackDetail } : {},
        ...routed.result.error !== undefined ? { error: routed.result.error } : {},
        ...routed.result.inputBlockReason !== undefined ? { inputBlockReason: routed.result.inputBlockReason } : {},
        ...routed.result.fgTitle !== undefined ? { fgTitle: routed.result.fgTitle } : {},
        ...routed.result.fgProcess !== undefined ? { fgProcess: routed.result.fgProcess } : {},
        ...routed.result.hitTitle !== undefined ? { hitTitle: routed.result.hitTitle } : {},
        ...routed.result.hitProcess !== undefined ? { hitProcess: routed.result.hitProcess } : {},
        outcome: routed.result.ok ? 'SUCCEEDED' : 'UNCERTAIN',
        dispatched: routed.result.ok,
        targetMatched,
        effectVerified,
      }
    }
    this.recordAction(turn, record)
  }

  private async executeSemanticAction(turn: ActiveUnifiedTurn, command: SemanticCommand): Promise<void> {
    const index = ++turn.actionCount
    const stream = this.streams.getStream(turn.wake.streamId)
    const backend = this.streams.getBackend(turn.wake.streamId)
    let record: ActionRecord
    if (stream === undefined || backend === undefined) {
      record = this.pseudoRecord(turn, command, index, false, 'STREAM_UNAVAILABLE')
    } else if (!this.canAct(turn)) {
      const stale = turn.epoch !== this.effectiveEpoch(turn.wake.streamId)
      record = this.pseudoRecord(turn, command, index, false, stale ? 'STALE_CONTROL_EPOCH' : this.humanYield ? 'HUMAN_YIELD' : 'PAUSED_OR_STOPPED', 'STALE_TARGET')
    } else if (this.commandRequiresCurrentRevision(command) && turn.revision !== this.revision) {
      record = this.pseudoRecord(turn, command, index, false, 'STALE_REVISION', 'STALE_TARGET')
      this.logActionValidation(turn, index, command, false, 'STALE_REVISION')
    } else {
      this.markGuiAction(turn)
      record = await this.router.executeSemantic({
        sessionId: this.sessionId,
        agent: this.agent,
        stream,
        backend,
        command,
        actionId: `${turn.turnId}-a${index}`,
        turnId: turn.turnId,
        index,
        ...turn.frames.at(-1)?.srcRect !== undefined ? { frameSrc: turn.frames.at(-1)!.srcRect } : {},
        assertControlCurrent: () => this.canAct(turn) && (!this.commandRequiresCurrentRevision(command) || turn.revision === this.revision),
        ensureForeground: () => this.streams.ensureForeground(turn.wake.streamId),
      })
    }
    const semanticMismatch = !record.ok && record.error !== undefined && TARGET_MISMATCH_ERRORS.has(record.error)
    if (semanticMismatch) turn.targetBlocked = record.error ?? 'TARGET_MISMATCH'
    const semanticTarget = semanticMismatch ? false : null
    this.logActionValidation(turn, index, command, record.ok, record.ok ? undefined : record.error, semanticTarget, null)
    this.recordAction(turn, { ...record, dispatched: record.ok, targetMatched: semanticTarget, effectVerified: null })
  }

  private pseudoRecord(
    turn: ActiveUnifiedTurn,
    command: UnifiedCommand,
    index: number,
    ok: boolean,
    error?: string,
    outcome?: SemanticOutcome,
  ): ActionRecord {
    return {
      turnId: turn.turnId,
      index,
      atMs: this.nowMs(),
      streamId: turn.wake.streamId,
      action: describeUnifiedCommand(command),
      op: command.kind,
      executor: 'native',
      ok,
      latencyMs: 0,
      ...error !== undefined ? { error } : {},
      ...outcome !== undefined ? { outcome } : {},
    }
  }

  private latestFrameSeq(streamId: string): number {
    return this.streams.getLatestFrame(streamId)?.seq ?? 0
  }

  private markGuiAction(turn: ActiveUnifiedTurn): void {
    turn.guiActionCount += 1
    turn.lastGuiActionFrameSeq = this.latestFrameSeq(turn.wake.streamId)
  }

  /** Latest frame after `referenceSeq` that changed enough to count as a real visual change. */
  private findMeaningfulFrameChange(streamId: string, referenceSeq: number): { readonly seq: number; readonly ratio: number } | undefined {
    const frames = this.streams.getFrames(streamId)
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      const frame = frames[index]!
      if (frame.seq <= referenceSeq) continue
      if (frame.reason === 'keepalive') continue
      if (frame.changedBlockRatio >= this.waitChangeThreshold) return { seq: frame.seq, ratio: frame.changedBlockRatio }
    }
    return undefined
  }

  private async executeWaitUntil(turn: ActiveUnifiedTurn, command: Extract<UnifiedCommand, { readonly kind: 'wait_until' }>): Promise<void> {
    const index = ++turn.actionCount
    const startedAt = this.nowMs()
    const streamId = turn.wake.streamId
    const stream = this.streams.getStream(streamId)
    const backend = this.streams.getBackend(streamId)
    const actionCountAtWait = turn.guiActionCount
    const hasAction = turn.lastGuiActionFrameSeq !== undefined
    const referenceSeq = turn.lastGuiActionFrameSeq ?? turn.referenceFrameSeq
    let ok = false
    let failure = 'WAIT_TIMEOUT'
    let latestSeq = this.latestFrameSeq(streamId)
    let changeRatio: number | undefined
    const deadline = startedAt + command.timeoutMs
    const abortReason = (): string => turn.cancelled ? (turn.cancelReason ?? 'INTENT_SUPERSEDED') : 'HUMAN_INTERRUPTED'
    if (command.condition === 'frame_change') {
      const already = this.findMeaningfulFrameChange(streamId, referenceSeq)
      const previousWait = turn.lastWait
      if (already !== undefined) {
        ok = true
        latestSeq = Math.max(latestSeq, already.seq)
        changeRatio = already.ratio
      } else if (previousWait !== undefined && previousWait.condition === 'frame_change' && previousWait.actionCountAtWait === actionCountAtWait && previousWait.referenceSeq === referenceSeq) {
        failure = 'WAIT_DUPLICATE'
      } else if (!hasAction) {
        failure = 'WAIT_NO_TRIGGER'
      } else {
        while (this.nowMs() < deadline && !turn.interrupted && !turn.cancelled && !turn.stopGeneration && this.isActive()) {
          if (turn.epoch !== this.effectiveEpoch(streamId)) { failure = 'STALE_CONTROL_EPOCH'; break }
          this.updateHumanYield()
          if (this.humanYield) { failure = 'HUMAN_YIELD'; break }
          const change = this.findMeaningfulFrameChange(streamId, referenceSeq)
          if (change !== undefined) { ok = true; latestSeq = Math.max(latestSeq, change.seq); changeRatio = change.ratio; break }
          await sleepMs(40)
        }
        latestSeq = Math.max(latestSeq, this.latestFrameSeq(streamId))
        if (!ok && failure === 'WAIT_TIMEOUT' && (turn.cancelled || turn.interrupted)) failure = abortReason()
      }
      turn.lastWait = { condition: command.condition, actionCountAtWait, referenceSeq, ok }
    } else if (command.condition === 'human_idle') {
      const satisfied = (): boolean => {
        const last = this.lastHumanInputAtMs
        return last === undefined || this.nowMs() - last >= this.config.unified.humanIdleMs
      }
      if (satisfied()) ok = true
      else {
        while (this.nowMs() < deadline && !turn.interrupted && !turn.cancelled && !turn.stopGeneration && this.isActive()) {
          if (turn.epoch !== this.effectiveEpoch(streamId)) { failure = 'STALE_CONTROL_EPOCH'; break }
          if (satisfied()) { ok = true; break }
          await sleepMs(50)
        }
        if (!ok && failure === 'WAIT_TIMEOUT' && (turn.cancelled || turn.interrupted)) failure = abortReason()
      }
    } else if (command.condition.startsWith('ax:') && stream !== undefined && backend !== undefined) {
      while (this.nowMs() < deadline && !turn.interrupted && !turn.cancelled && !turn.stopGeneration && this.isActive()) {
        if (turn.epoch !== this.effectiveEpoch(streamId)) { failure = 'STALE_CONTROL_EPOCH'; break }
        const observation = await this.router.observeSemantic({ agent: this.agent, stream })
        if (observation.ok && observation.tree.toLowerCase().includes(command.condition.slice(3).toLowerCase())) { ok = true; break }
        failure = observation.ok ? 'WAIT_TIMEOUT' : (observation.error ?? 'WAIT_TIMEOUT')
        await sleepMs(100)
      }
    } else {
      failure = 'UNKNOWN_CONDITION'
    }
    const latencyMs = Math.max(0, this.nowMs() - startedAt)
    const actionId = `${turn.turnId}-a${index}`
    if (ok) {
      this.logger.append({
        t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'wait_completed',
        turnId: turn.turnId, actionId, condition: command.condition, latencyMs,
        referenceFrameSeq: referenceSeq, latestFrameSeq: latestSeq,
        ...changeRatio !== undefined ? { changeRatio } : {},
      })
    } else {
      this.logger.append({
        t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'wait_timeout',
        turnId: turn.turnId, actionId, condition: command.condition, timeoutMs: command.timeoutMs,
        referenceFrameSeq: referenceSeq, latestFrameSeq: latestSeq, reason: failure,
      })
    }
    const outcome = ok ? 'SUCCEEDED' : (turn.cancelled || turn.interrupted ? 'STALE_TARGET' : 'UNCERTAIN')
    const record: ActionRecord = {
      ...this.pseudoRecord(turn, command, index, ok, ok ? undefined : failure, outcome),
      latencyMs,
      dispatched: false,
      targetMatched: null,
      effectVerified: null,
    }
    this.logActionValidation(turn, index, command, ok, ok ? undefined : failure, null, null)
    this.recordAction(turn, record)
  }

  private async focusMatchedWindow(streamId: string, target: NativeWindowInfo): Promise<{
    readonly ok: boolean
    readonly dispatched: boolean
    readonly targetMatched: boolean | null
    readonly effectVerified: boolean | null
    readonly error?: string
    readonly fgTitle?: string
    readonly fgProcess?: string
  }> {
    try {
      const result = await this.streams.focusWindow(streamId, { hwnd: target.hwnd, title: target.title })
      if (!result.ok) {
        return { ok: false, dispatched: false, targetMatched: false, effectVerified: false, error: 'WINDOW_FOCUS_FAILED', fgTitle: target.title, fgProcess: target.process }
      }
      const fgMatch = result.foregroundHwnd === undefined ? null : result.foregroundHwnd === target.hwnd
      return {
        ok: true,
        dispatched: true,
        targetMatched: fgMatch,
        effectVerified: fgMatch,
        fgTitle: target.title,
        fgProcess: target.process,
      }
    } catch (error: unknown) {
      return { ok: false, dispatched: false, targetMatched: false, effectVerified: false, error: errorText(error) }
    }
  }

  private async executeFocusWindow(turn: ActiveUnifiedTurn, command: Extract<UnifiedCommand, { readonly kind: 'focus_window' }>): Promise<void> {
    const index = ++turn.actionCount
    const startedAt = this.nowMs()
    let record: ActionRecord
    if (!this.canAct(turn)) {
      const stale = turn.epoch !== this.effectiveEpoch(turn.wake.streamId)
      const reason = stale ? 'STALE_CONTROL_EPOCH' : this.humanYield ? 'HUMAN_YIELD' : 'PAUSED_OR_STOPPED'
      record = this.pseudoRecord(turn, command, index, false, reason, 'STALE_TARGET')
      this.logActionValidation(turn, index, command, false, reason)
    } else {
      this.markGuiAction(turn)
      let windows: NativeWindowInfo[] = []
      try { windows = await this.streams.listWindows() } catch { windows = [] }
      const target = bestMatchingWindow(command.query, windows)
      if (target === undefined) {
        record = this.pseudoRecord(turn, command, index, false, 'WINDOW_NOT_FOUND')
        this.logActionValidation(turn, index, command, false, 'WINDOW_NOT_FOUND')
      } else {
        const focused = await this.focusMatchedWindow(turn.wake.streamId, target)
        this.logActionValidation(turn, index, command, focused.ok, focused.error, focused.targetMatched, focused.effectVerified)
        if (focused.effectVerified !== null) this.logEffectVerified(turn, index, 'focus_window', focused.effectVerified, focused.error)
        record = {
          turnId: turn.turnId, index, atMs: startedAt, streamId: turn.wake.streamId,
          action: describeUnifiedCommand(command), op: 'focus_window', executor: 'native',
          ok: focused.ok, latencyMs: Math.max(0, this.nowMs() - startedAt),
          ...focused.error !== undefined ? { error: focused.error } : {},
          ...focused.fgTitle !== undefined ? { fgTitle: focused.fgTitle } : {},
          ...focused.fgProcess !== undefined ? { fgProcess: focused.fgProcess } : {},
          outcome: focused.ok ? 'SUCCEEDED' : 'UNCERTAIN',
          dispatched: focused.dispatched, targetMatched: focused.targetMatched, effectVerified: focused.effectVerified,
        }
      }
    }
    this.recordAction(turn, record)
  }

  private async executeOpenApp(turn: ActiveUnifiedTurn, command: Extract<UnifiedCommand, { readonly kind: 'open_app' }>): Promise<void> {
    const index = ++turn.actionCount
    const startedAt = this.nowMs()
    let record: ActionRecord
    if (!this.canAct(turn)) {
      const stale = turn.epoch !== this.effectiveEpoch(turn.wake.streamId)
      const reason = stale ? 'STALE_CONTROL_EPOCH' : this.humanYield ? 'HUMAN_YIELD' : 'PAUSED_OR_STOPPED'
      record = this.pseudoRecord(turn, command, index, false, reason, 'STALE_TARGET')
      this.logActionValidation(turn, index, command, false, reason)
    } else {
      this.markGuiAction(turn)
      const lower = command.name.trim().toLowerCase()
      const artifact = this.planStore.findArtifact(key => {
        const lowerKey = key.toLowerCase()
        return lowerKey === `app_path:${lower}` || lowerKey === `app_exe:${lower}` || lowerKey === `open_app:${lower}` || lowerKey === `app:${lower}`
      })
      let windows: NativeWindowInfo[] = []
      try { windows = await this.streams.listWindows() } catch { windows = [] }
      let match = bestMatchingWindow(command.name, windows)
      let reusedPreparation = false
      if (match !== undefined) {
        const focused = await this.focusMatchedWindow(turn.wake.streamId, match)
        const effectVerified = focused.ok ? (focused.effectVerified ?? true) : false
        this.logActionValidation(turn, index, command, focused.ok, focused.error, focused.targetMatched, effectVerified)
        this.logEffectVerified(turn, index, 'open_app', effectVerified, focused.ok ? 'existing_window' : focused.error)
        record = {
          turnId: turn.turnId, index, atMs: startedAt, streamId: turn.wake.streamId,
          action: describeUnifiedCommand(command), op: 'open_app', executor: 'native',
          ok: focused.ok, latencyMs: Math.max(0, this.nowMs() - startedAt),
          ...focused.error !== undefined ? { error: focused.error } : {},
          fgTitle: match.title, fgProcess: match.process,
          outcome: focused.ok ? 'SUCCEEDED' : 'UNCERTAIN',
          dispatched: focused.dispatched, targetMatched: focused.targetMatched, effectVerified,
        }
      } else {
        let launchTarget: AppLaunchTarget | undefined
        if (artifact !== undefined && existsSync(artifact.value)) {
          launchTarget = { name: command.name, exePath: artifact.value, args: [] }
          reusedPreparation = true
        } else {
          try { launchTarget = await this.appLauncher.resolve(command.name) } catch { launchTarget = undefined }
        }
        if (launchTarget === undefined) {
          record = this.pseudoRecord(turn, command, index, false, 'APP_NOT_FOUND')
          this.logActionValidation(turn, index, command, false, 'APP_NOT_FOUND')
        } else {
          let launched = false
          let launchError: string | undefined
          try {
            const launchResult = await this.appLauncher.launch(launchTarget)
            launched = launchResult.ok
            launchError = launchResult.error
          } catch (error: unknown) {
            launchError = errorText(error)
          }
          if (!launched) {
            const reason = launchError ?? 'APP_LAUNCH_FAILED'
            record = this.pseudoRecord(turn, command, index, false, reason)
            this.logActionValidation(turn, index, command, false, reason)
          } else {
            const deadline = this.nowMs() + this.openAppTimeoutMs
            let failure: string | undefined
            while (this.nowMs() < deadline) {
              if (!this.canAct(turn)) { failure = 'HUMAN_INTERRUPTED'; break }
              await sleepMs(120)
              try { windows = await this.streams.listWindows() } catch { windows = [] }
              match = bestMatchingWindow(command.name, windows)
              if (match !== undefined) break
            }
            if (match === undefined) {
              const reason = failure ?? 'APP_WINDOW_NOT_FOUND'
              this.logActionValidation(turn, index, command, false, reason, null, false)
              this.logEffectVerified(turn, index, 'open_app', false, reason)
              record = {
                ...this.pseudoRecord(turn, command, index, false, reason),
                latencyMs: Math.max(0, this.nowMs() - startedAt),
                dispatched: true, targetMatched: null, effectVerified: false,
              }
            } else {
              const focused = await this.focusMatchedWindow(turn.wake.streamId, match)
              const effectVerified = true
              this.logActionValidation(turn, index, command, true, undefined, focused.targetMatched, effectVerified)
              this.logEffectVerified(turn, index, 'open_app', true, reusedPreparation ? 'prepared_app_reused' : 'app_window_observed')
              const activePlan = this.planStore.snapshot()
              if (activePlan !== undefined) {
                this.planStore.setStatus('dispatched')
                this.logPlanUpdate(activePlan.planId, 'dispatched', { reused: reusedPreparation })
              }
              record = {
                turnId: turn.turnId, index, atMs: startedAt, streamId: turn.wake.streamId,
                action: describeUnifiedCommand(command), op: 'open_app', executor: 'native',
                ok: true, latencyMs: Math.max(0, this.nowMs() - startedAt),
                fgTitle: match.title, fgProcess: match.process,
                outcome: 'SUCCEEDED', dispatched: true, targetMatched: focused.targetMatched, effectVerified,
              }
            }
          }
        }
      }
    }
    this.recordAction(turn, record)
  }

  private recordAction(turn: ActiveUnifiedTurn, record: ActionRecord): void {
    turn.actions.push(record)
    this.recentActions.push(record)
    if (this.recentActions.length > 80) this.recentActions.splice(0, this.recentActions.length - 80)
    this.stats.actionsDispatched += 1
    if (record.ok) this.stats.actionsSucceeded += 1
    else this.stats.actionFailures += 1
    if (record.executor === 'cua') this.stats.cuaActions += 1
    else this.stats.nativeActions += 1
    if (record.fallbackReason?.startsWith('cua_') === true) this.stats.cuaFallbacks += 1
    const outcome = record.outcome ?? (record.ok ? 'SUCCEEDED' : record.error ?? 'UNCERTAIN')
    const targetTitle = record.hitTitle ?? record.fgTitle
    const targetProcess = record.hitTitle !== undefined ? record.hitProcess : record.fgProcess
    const foregroundLabel = targetTitle !== undefined || targetProcess !== undefined
      ? [targetTitle ?? '', targetProcess !== undefined ? `(${targetProcess})` : ''].filter(part => part.length > 0).join(' ')
      : undefined
    const outcomeWithForeground = foregroundLabel !== undefined ? `${outcome} → ${foregroundLabel}` : outcome
    try {
      this.state.appendEvent({
        actor: 'model',
        kind: 'action',
        summary: boundedText(record.action, 512),
        outcome: boundedText(outcomeWithForeground, 256),
        epoch: this.effectiveEpoch(turn.wake.streamId),
      })
    } catch (error: unknown) {
      this.pushEvent('error', `failed to record action outcome: ${errorText(error)}`)
    }
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: 1,
      event: 'action_recorded',
      turnId: record.turnId,
      index: record.index,
      streamId: record.streamId,
      action: record.action,
      op: record.op,
      executor: record.executor,
      ok: record.ok,
      outcome: boundedText(outcome, 256),
      ...record.fallbackReason !== undefined ? { fallbackReason: record.fallbackReason } : {},
      ...record.fallbackDetail !== undefined ? { fallbackDetail: record.fallbackDetail } : {},
      ...record.latencyMs !== undefined ? { latencyMs: record.latencyMs } : {},
      ...record.error !== undefined ? { error: record.error } : {},
      ...record.inputBlockReason !== undefined ? { inputBlockReason: record.inputBlockReason } : {},
      ...record.fgTitle !== undefined ? { fgTitle: record.fgTitle } : {},
      ...record.fgProcess !== undefined ? { fgProcess: record.fgProcess } : {},
      ...record.hitTitle !== undefined ? { hitTitle: record.hitTitle } : {},
      ...record.hitProcess !== undefined ? { hitProcess: record.hitProcess } : {},
    })
  }

  /**
   * Return aggregated capture, turn, action, and routing statistics.
   * @returns Current unified session statistics.
   */
  getStats(): RealtimeV2Stats {
    return {
      runId: this.runId,
      sessionId: this.sessionId,
      goal: this.goal,
      active: this.active,
      state: this.stateLabel(),
      ...this.pauseReason !== undefined ? { pauseReason: this.pauseReason } : {},
      startedAtMs: this.startedAtWallMs,
      framesCaptured: this.stats.framesCaptured,
      framesEmitted: this.stats.framesEmitted,
      framesDropped: this.stats.framesDropped,
      jevCalls: 0,
      jevHits: 0,
      jevErrors: 0,
      triggers: 0,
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
      plannerWakes: 0,
      ...this.logger.filePath !== undefined ? { trajectoryPath: this.logger.filePath } : {},
    }
  }

  private buildVoiceView(): MonitorVoiceView {
    const snapshot = this.voiceRouter.snapshot()
    return {
      enabled: this.config.voice.enabled,
      configuredProvider: this.config.voice.provider,
      running: this.voice !== undefined,
      ready: this.voiceReady,
      ...(this.voiceDetail.length > 0 ? { detail: this.voiceDetail } : {}),
      speaking: snapshot.isSpeaking,
      liveUtterance: snapshot.liveUtterance,
      committedPending: snapshot.committedSinceLastTurn,
      recentHistory: snapshot.recentHistory,
      ...(this.voiceLastEvent !== undefined ? { lastEvent: this.voiceLastEvent } : {}),
      ...(this.voiceLastTier !== undefined ? { lastTier: this.voiceLastTier } : {}),
      ...(this.voiceLastText !== undefined ? { lastText: this.voiceLastText } : {}),
      ...(this.voiceLastReason !== undefined ? { lastReason: this.voiceLastReason } : {}),
      ...(this.voiceLastError.length > 0 ? { lastError: this.voiceLastError } : {}),
      bargeInCount: this.voiceBargeInCount,
    }
  }

  /**
   * Return the host tool's concise unified status report.
   * @returns Current lifecycle, streams, unified state, model, and statistics.
   */
  getStatusReport(): Record<string, unknown> {
    const model = this.currentModelState()
    return {
      active: this.active,
      architecture: 'unified',
      engine: 'native-agent',
      state: this.stateLabel(),
      ...this.pauseReason !== undefined ? { pauseReason: this.pauseReason } : {},
      goal: this.goal,
      primaryStreamId: this.primaryStreamId() ?? null,
      streams: this.streams.listStreams(),
      unified: this.state.snapshot(),
      humanYield: this.humanYield,
      voice: this.buildVoiceView(),
      pendingObservation: this.pendingWake !== undefined,
      speculativePlan: this.planStore.stats(),
      awaiting: this.getAwaitingState(),
      executor: {
        state: this.activeTurn === undefined ? 'idle' : 'running',
        queuedPackets: this.pendingWake === undefined ? 0 : 1,
        currentTurn: this.activeTurn === undefined ? null : {
          turnId: this.activeTurn.turnId,
          packetId: this.activeTurn.packetId,
          primaryStreamId: this.activeTurn.wake.streamId,
          startedAtMs: this.activeTurn.startedAtMs,
          model: this.activeTurn.model?.effective.label ?? 'agent',
          actionCount: this.activeTurn.actions.length,
        },
        model: model ?? null,
      },
      model: model ?? null,
      stats: this.getStats(),
      ...this.logger.filePath !== undefined ? { trajectoryPath: this.logger.filePath } : {},
    }
  }

  /**
   * Return the complete monitor snapshot, including tasks, notes, and human-yield state.
   * @returns Current monitor view of this session.
   */
  getSnapshot(): MonitorSnapshot {
    const primary = this.primaryStreamId()
    const cuaAnimationsBlocked = readCuaAnimationsBlocked(this.ctx)
    const executingPrimary = this.activeTurn?.wake.streamId
    const streams: MonitorStreamCard[] = this.streams.listStreams().map((desc) => {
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
        jevCount: 0,
        ...thumbnailBase64 !== undefined ? { thumbnailBase64 } : {},
        ...desc.lastFrameTMs !== undefined ? { lastFrameTMs: desc.lastFrameTMs } : {},
        ...desc.lastChangedBlockRatio !== undefined ? { lastChangedBlockRatio: desc.lastChangedBlockRatio } : {},
        ...degraded !== undefined ? { degradedReason: degraded } : {},
        cuaChannel,
        pointerOwning,
        executing: executingPrimary === desc.streamId,
      }
    })
    const turns: MonitorTurnView[] = this.recentTurns.slice(-20).map(report => ({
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
      ...report.finishReason !== undefined ? { finishReason: report.finishReason } : {},
      ...report.error !== undefined ? { error: report.error } : {},
      ...report.doneReason !== undefined ? { doneReason: report.doneReason } : {},
      ...report.truncated ? { truncated: true } : {},
      ...report.skipped ? { skipped: true } : {},
      ...report.frameAgeMs !== undefined ? { frameAgeMs: report.frameAgeMs } : {},
      ...report.queueWaitMs !== undefined ? { queueWaitMs: report.queueWaitMs } : {},
      ...report.output !== undefined ? { output: report.output } : {},
      ...report.model !== undefined ? { model: report.model } : {},
      ...report.modelSource !== undefined ? { modelSource: report.modelSource } : {},
      actions: report.actions,
    }))
    const directive = this.getDirective()
    const modelState = this.currentModelState()
    return {
      sessionId: this.sessionId,
      active: this.active,
      goal: this.goal,
      state: this.stateLabel(),
      ...this.pauseReason !== undefined ? { pauseReason: this.pauseReason } : {},
      startedAtWallMs: this.startedAtWallMs,
      elapsedMs: this.nowMs(),
      stats: this.getStats(),
      streams,
      jevs: [],
      ...directive !== undefined ? { directive } : {},
      directiveVersion: this.directiveVersion,
      executionMode: 'loop',
      loopStalled: false,
      ...cuaAnimationsBlocked !== undefined ? { cuaAnimationsBlocked } : {},
      jevBatchStatus: [],
      executor: {
        state: this.activeTurn === undefined ? 'idle' : 'running',
        queuedPackets: this.pendingWake === undefined ? 0 : 1,
        ...this.activeTurn !== undefined ? {
          currentTurn: {
            turnId: this.activeTurn.turnId,
            packetId: this.activeTurn.packetId,
            primaryStreamId: this.activeTurn.wake.streamId,
            startedAtMs: this.activeTurn.startedAtMs,
            model: this.activeTurn.model?.effective.label ?? 'agent',
            actionCount: this.activeTurn.actions.length,
          },
        } : {},
        turns,
        recentActions: this.recentActions,
        ...modelState !== undefined ? { model: modelState } : {},
      },
      ...modelState !== undefined ? { executorModel: modelState } : {},
      architecture: 'unified',
      unified: {
        state: this.state.snapshot(),
        controlEpoch: primary === undefined ? 0 : this.effectiveEpoch(primary),
        humanYield: this.humanYield,
        ...this.lastHumanInputAtMs !== undefined ? { lastHumanInputAtMs: this.lastHumanInputAtMs } : {},
        pendingWake: this.pendingWake !== undefined,
        ...this.pendingWake !== undefined ? { pendingWakeSource: this.pendingWake.source } : {},
      },
      voice: this.buildVoiceView(),
      events: [...this.eventRing],
      actionLog: this.recentActions,
    }
  }

  private createMonitorEntry(): MonitorSessionEntry {
    return {
      sessionId: this.sessionId,
      snapshot: () => this.getSnapshot(),
      pause: (reason = 'manual', detail) => {
        this.pause(reason === 'user_input' ? 'user_input' : 'manual', detail ?? 'panel')
        return { ok: true, snapshot: this.getSnapshot() }
      },
      resume: (trigger = 'panel') => this.resume(trigger),
      stop: async (reason = 'panel_stop') => {
        await this.stop(reason)
        return { ok: true, snapshot: this.getSnapshot() }
      },
      setJevEnabled: () => ({ ok: false, error: 'Jev is not used by the unified architecture', snapshot: this.getSnapshot() }),
      removeJev: () => ({ ok: false, error: 'Jev is not used by the unified architecture', snapshot: this.getSnapshot() }),
      setExecutorModel: async (provider, model) => {
        try {
          await this.setExecutorModel(provider !== undefined && model !== undefined && provider.length > 0 && model.length > 0 ? { provider, model } : undefined)
          return { ok: true, snapshot: this.getSnapshot() }
        } catch (error: unknown) {
          return { ok: false, error: errorText(error), snapshot: this.getSnapshot() }
        }
      },
      listModels: () => this.listAvailableModels(),
      typedInput: (text, final, options) => { this.handleTypedInput(text, final, options ?? {}) },
    }
  }

  private pushEvent(type: string, message: string): void {
    this.eventSeq += 1
    this.eventRing.push({ seq: this.eventSeq, atMs: this.nowMs(), type, message })
    if (this.eventRing.length > 120) this.eventRing.splice(0, this.eventRing.length - 120)
  }

  /**
   * Stop the session and await shared quiescent cleanup across concurrent callers.
   * @param reason - Stop reason recorded in the trajectory and monitor.
   * @returns Final monitor snapshot after streams and pending commands stop.
   */
  async stop(reason: string = 'stopped'): Promise<MonitorSnapshot> {
    if (this.stopPromise !== null) return this.stopPromise
    if (!this.active && !this.stopping) return this.getSnapshot()
    this.stopping = true
    this.active = false
    this.stopPromise = this.stopInternal(reason)
    return this.stopPromise
  }

  private async stopInternal(reason: string): Promise<MonitorSnapshot> {
    this.clearPendingWake()
    this.clearTypedWakeTimer()
    this.fullPaused = false
    if (this.voice !== undefined) {
      try { this.voice.stop() } catch { /* voice process shutdown is best effort */ }
      this.voice = undefined
    }
    this.voiceReady = false
    if (this.humanIdleTimer !== null) {
      clearTimeout(this.humanIdleTimer)
      this.humanIdleTimer = null
    }
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
    this.interruptTurn('aborted')
    const turn = this.activeTurn
    if (turn !== undefined) {
      try { await turn.actionQueue } catch { /* action failure is already recorded */ }
    }
    for (const stream of this.streams.listStreams()) this.router.resetStream(stream.streamId)
    try { await this.streams.dispose() } catch { /* native disposal is best effort */ }
    this.logger.append({ t_ms: this.logger.elapsedMs(), run: this.runId, rev: 1, event: 'stopped', reason })
    this.pushEvent('stop', reason)
    const snapshot = this.getSnapshot()
    this.unregisterMonitor?.()
    this.unregisterMonitor = undefined
    try { this.onSessionEnded?.(this.getStats(), snapshot) } catch { /* session owner cleanup */ }
    return snapshot
  }
}
