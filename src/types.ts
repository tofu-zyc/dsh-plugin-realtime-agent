/**
 * Core type contracts for the Skydive-style realtime visual desktop agent:
 *   Native DXGI event-driven stream -> Classic motion/diff filter & adaptive FPS
 *   -> Visual Jev gate (Qwen4 /v1/systemone with native images)
 *   -> DSH native Agent (user-selected multimodal model) streaming action protocol
 *   -> Real-time stream interceptor (`agent/assistant-stream`) & immediate native SendInput execution
 *   -> Structured JSONL trajectory logging.
 *
 * @module @deepseek-ai/dsh-realtime-agent/types
 */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'

/** Typed error codes emitted by the realtime vision engine. */
export type RealtimeErrorCode =
  | 'REALTIME_DISABLED'
  | 'NATIVE_ENGINE_MISSING'
  | 'NATIVE_ENGINE_FAILED'
  | 'VISION_MODEL_REQUIRED'
  | 'ATTACHMENTS_UNAVAILABLE'
  | 'JEV_UNAVAILABLE'
  | 'JEV_TIMEOUT'
  | 'PROTOCOL_VIOLATION'
  | 'INVALID_ARGUMENTS'
  | 'ACTION_FAILED'
  | 'EXECUTION_INTERRUPTED'

/** Typed error class for all realtime vision engine failures. */
export class RealtimeError extends Error {
  readonly code: RealtimeErrorCode

  constructor(message: string, code: RealtimeErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
    this.code = code
  }
}

/** Capture region target mode. */
export type CaptureTargetMode = 'screen' | 'window'

/** Configuration sent to the native DXGI streaming capture process. */
export interface VisionStreamConfig {
  /** Capture entire primary screen (default) or crop to a matching window title. */
  readonly target: CaptureTargetMode
  /** Case-insensitive window title substring when `target === 'window'`. */
  readonly windowTitle?: string
  /** Minimum interval (ms) during high motion / post-action boost (~66ms = 15 fps). */
  readonly minIntervalMs: number
  /** Maximum idle check interval (ms) when screen is static (DXGI still wakes on dirty rects). */
  readonly maxIntervalMs: number
  /** Minimum spacing (ms) between consecutive keyframes emitted downstream to Jev. */
  readonly minEmitGapMs: number
  /** Fraction of 32x18 blocks that must differ from the last emitted keyframe (default 0.012). */
  readonly diffThreshold: number
  /** Per-block luma delta (0..255) to mark a block changed (default 14). */
  readonly blockDiffThreshold: number
  /** JPEG quality (30..95, default 80). */
  readonly jpegQuality: number
  /** Maximum emitted image width in pixels while preserving aspect ratio (default 1600). */
  readonly maxWidth: number
  /** Optional periodic keepalive frame interval in ms (0 = disabled). */
  readonly keepaliveMs: number
  /** Emit one initial frame immediately on stream start (default true). */
  readonly forceInitial: boolean
  /** v2 capture mode: whole-screen DXGI (default) or single-window WGC (`--wgc-window`). */
  readonly streamMode?: 'dxgi' | 'wgc-window'
  /** v2 stream id echoed in native frames/state events. */
  readonly streamId?: string
  /** Optional decimal HWND selector for WGC window streams. */
  readonly hwnd?: string
  /** Low-bitrate panel thumbnail width (0 disables thumbnails). */
  readonly thumbWidth?: number
  /** Panel thumbnail JPEG quality. */
  readonly thumbQuality?: number
  /** Minimum spacing in ms between emitted thumbnails. */
  readonly thumbIntervalMs?: number
  /** Max width of the low-bitrate Jev input frame in px (default 512). */
  readonly jevMaxWidth?: number
  /** JPEG quality of the low-bitrate Jev input frame (default 50). */
  readonly jevJpegQuality?: number
  /** JPEG quality of the executor frame payload (default 65). */
  readonly executorJpegQuality?: number
}

/** Why a keyframe passed the classic visual motion filter. */
export type FrameEmitReason = 'initial' | 'motion' | 'settled' | 'snapshot' | 'keepalive'

/** Protocol bound shared with the Windows snapshot reader. */
export const MAX_ZOOM_REGIONS = 4

/** One read-only crop, expressed in the overview image's coordinate space. */
export type ZoomRegion =
  | { readonly mode: 'cursor' }
  | { readonly mode: 'region'; readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** All regions in a request share one snapshot and the same overview dimensions. */
export interface ZoomRequest {
  readonly zoomId: string
  readonly refWidth: number
  readonly refHeight: number
  readonly regions: readonly ZoomRegion[]
}

/** Returned with its matching overview only. Cursor and rectangle use overview pixels. */
export type ZoomView =
  | { readonly error: string }
  | {
    readonly rect: FrameSrcRect
    readonly width: number
    readonly height: number
    readonly jpegBase64: string
    readonly cursor?: { readonly x: number; readonly y: number }
  }

/** A response keeps request order, including failed crops. */
export interface ZoomResult {
  readonly zoomId: string
  readonly views: readonly ZoomView[]
}

/** Crops are available only to the requester, never to the ordinary stream ring. */
export type SnapshotFrame = StreamFrame & { readonly zoom?: ZoomResult }

/** One filtered keyframe emitted by the native DXGI / GDI streaming engine. */
export interface VisionFrame {
  readonly zoom?: ZoomResult
  /** Monotonically increasing emitted keyframe sequence number. */
  readonly seq: number
  /** Native monotonic timestamp (ms) when the frame was captured/emitted. */
  readonly tMs: number
  /** Encoded JPEG width in pixels. */
  readonly width: number
  /** Encoded JPEG height in pixels. */
  readonly height: number
  /** Capture ROI origin & size on virtual screen (physical pixels). */
  readonly srcX: number
  readonly srcY: number
  readonly srcW: number
  readonly srcH: number
  /** Hardware DXGI dirty+move rect area ratio (0..1). */
  readonly dirtyRatio: number
  /** Fraction of 32x18 luma blocks changed vs last emitted keyframe (0..1). */
  readonly changedBlockRatio: number
  /** Mean absolute luma difference normalized to 0..1. */
  readonly meanAbsDiff: number
  /** Number of changed luma blocks. */
  readonly changedBlocks: number
  /** Total luma grid blocks (typically 576). */
  readonly totalBlocks: number
  /** Smoothed instantaneous motion rate (EMA, 0..1). */
  readonly motionRate: number
  /** Current dynamic adaptive frame rate (fps). */
  readonly adaptiveFps: number
  /** Encoded JPEG byte size. */
  readonly jpegBytes: number
  /** Reason this frame passed the classic filter. */
  readonly reason: FrameEmitReason
  /** Raw Base64-encoded JPEG bytes (without `data:image/jpeg;base64,` prefix). */
  readonly jpegBase64: string
  /** v2: stream id echoed by the native helper. */
  readonly streamId?: string
  /** v2: low-bitrate thumbnail JPEG Base64 for the monitor panel. */
  readonly thumbBase64?: string
}

/** Frame-sequence context bundle configuration delivered to the main LLM each turn. */
export interface RealtimeBundleConfig {
  /** Maximum number of chronological frames attached to one LLM turn (default 6). */
  readonly maxFrames: number
  /** Time window in ms before the trigger used to select frames (default 1000). */
  readonly windowMs: number
  /** Include the latest buffered frame even when it is older than the window (default true). */
  readonly includeLatestIfOld: boolean
}

/** Default frame-sequence bundle configuration. */
export const DEFAULT_BUNDLE_CONFIG: RealtimeBundleConfig = {
  maxFrames: 6,
  windowMs: 1000,
  includeLatestIfOld: true,
}

/** Periodic telemetry from the native DXGI capture engine. */
export interface VisionMetrics {
  readonly tMs: number
  readonly backend: 'dxgi' | 'gdi' | 'mock'
  readonly captured: number
  readonly droppedStatic: number
  readonly emitted: number
  readonly motionRate: number
  readonly adaptiveFps: number
}

/** Whitelisted visual meta-actions streamed by the main DSH LLM (coordinates normalized 0..1000). */
export type VisionAction =
  | { readonly op: 'click'; readonly x: number; readonly y: number }
  | { readonly op: 'double_click'; readonly x: number; readonly y: number }
  | { readonly op: 'right_click'; readonly x: number; readonly y: number }
  | { readonly op: 'move'; readonly x: number; readonly y: number }
  | { readonly op: 'drag'; readonly x: number; readonly y: number; readonly x2: number; readonly y2: number; readonly durationMs?: number }
  | { readonly op: 'stroke'; readonly points: readonly { readonly x: number; readonly y: number }[]; readonly durationMs?: number }
  | { readonly op: 'scroll'; readonly x: number; readonly y: number; readonly dy: number }
  | { readonly op: 'type'; readonly text: string }
  | { readonly op: 'key'; readonly keys: string }
  | { readonly op: 'wait'; readonly ms: number }
  | { readonly op: 'look'; readonly count?: number; readonly spanMs?: number }
  | { readonly op: 'skip'; readonly reason: string }
  | { readonly op: 'done'; readonly reason: string }

/** Result returned by the native SendInput action executor. */
export interface VisionActionExecutionResult {
  /** Native foreground/focus check that stopped keyboard input. */
  readonly inputBlockReason?: string
  readonly id: string
  readonly op: VisionAction['op']
  readonly ok: boolean
  readonly tMs: number
  readonly pxX?: number
  readonly pxY?: number
  readonly actualX?: number
  readonly actualY?: number
  /** Foreground window title observed after the action was dispatched. */
  readonly fgTitle?: string
  /** Foreground window process name observed after the action was dispatched. */
  readonly fgProcess?: string
  /** Window title under the mouse action point. */
  readonly hitTitle?: string
  /** Window process name under the mouse action point. */
  readonly hitProcess?: string
  readonly error?: string
}

/** Optional reference image dimensions passed alongside coordinate actions. */
export interface ActionCoordinateSpace {
  readonly refWidth?: number
  readonly refHeight?: number
}

/** Physical-pixel geometry of the captured frame ROI. */
export interface FrameSrcRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Physical-pixel bounds of a CUA window. */
export interface WindowBoundsRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Action execution routing configuration. */
export interface ExecutorModelRef {
  readonly provider?: string
  readonly model?: string
}

export type ExecutorModelSource = 'config' | 'session' | 'main'

export interface ExecutorModelSelection {
  readonly provider: string
  readonly model: string
  readonly source: ExecutorModelSource
  readonly reasoningEffort?: string
  readonly label: string
  readonly warning?: string
}

export interface ActionExecutorConfig {
  /** `auto`: CUA for window streams with automatic guarded native SendInput fallback; `cua`/`native` force one route. */
  readonly mode: 'auto' | 'cua' | 'native'
  /** Executor model override (provider+model); empty/missing follows the main conversation model. */
  readonly model?: ExecutorModelRef
  /** Fall back to the main model when the configured executor model fails validation or a request (default true). */
  readonly fallbackToMain?: boolean
  /** Max output tokens for one executor turn. */
  readonly maxOutputTokens?: number
  /** Hard cap on executed actions per executor turn (default 12). */
  readonly maxActionsPerTurn?: number
  /** Maximum duration of one block-internal WAIT action in ms (default 250). */
  readonly maxWaitMs?: number
  /** Maximum total WAIT time per executor turn in ms (default 500). */
  readonly maxWaitTotalPerTurnMs?: number
  /** Short-term sliding history turns included in executor requests (default 4; 0 disables). */
  readonly historyTurns?: number
  /** Historical images retained in the sliding history (default 0; the current turn always carries fresh images). */
  readonly historyImages?: number
}

/** Loop/watch control-loop rhythm and stall protection tuning. */
export interface RealtimeLoopConfig {
  /** Default settle wait after actions in loop mode (ms, default 120). */
  readonly settleMs: number
  /** Minimum wait before an early motion frame may wake the next loop turn (ms, default 50). */
  readonly minSettleMs: number
  /** Idle poll interval after a SKIP turn in loop mode (ms, default 350). */
  readonly idlePollMs: number
  /** Maximum adaptive idle poll interval after repeated SKIP turns (ms, default 600). */
  readonly maxIdlePollMs: number
  /** Maximum consecutive loop turns before pausing the loop and waking the planner (default 80). */
  readonly maxLoopTurns: number
  /** Maximum consecutive watch LOOK requests or unified zoom batches (default 2). */
  readonly maxWatchLooks: number
  /** Consecutive action turns with almost no visual change before waking the planner (default 4). */
  readonly noChangeTurns: number
  /** changedBlockRatio below which a frame counts as visually unchanged (default 0.008). */
  readonly noChangeThreshold: number
}

/** Result of one CUA-backed action attempt. */
export interface CuaActionResult extends VisionActionExecutionResult {
  /** True when the executor should stop trying CUA for the rest of the session (unsupported/failed). */
  readonly degrade?: boolean
  readonly code?: string
  /** Which CUA integration path handled the action (raw tool vs legacy program tool). */
  readonly route?: 'raw' | 'program'
}

/** Programmatic CUA executor used by the realtime action router. */
export interface CuaActionExecutorLike {
  /** Decide whether one action should go through CUA (vs the native SendInput backend). */
  route(action: VisionAction): { readonly useCua: boolean; readonly reason?: string }
  /** Execute one action through CUA; failures carry `degrade` so the controller can fall back to native input. */
  execute(
    id: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
    space?: ActionCoordinateSpace,
    frameSrc?: FrameSrcRect,
  ): Promise<CuaActionResult>
}

/** Options for one model-initiated look request (chronological fresh frame sequence). */
export interface RealtimeLookOptions {
  /** Maximum frames to return (1..12, default bundle.maxFrames). */
  readonly count?: number
  /** Time window in ms before now (50..10000, default bundle.windowMs). */
  readonly spanMs?: number
  /** Wait for a fresh snapshot frame before selecting (default true; native backend only). */
  readonly fresh?: boolean
  /** Only include frames with seq strictly greater than this value. */
  readonly afterSeq?: number
}

/** One frame entry returned by a look request. */
export interface RealtimeLookFrame {
  readonly seq: number
  readonly tOffsetMs: number
  readonly width: number
  readonly height: number
  readonly changedBlockRatio: number
  readonly reason: FrameEmitReason
  readonly attachment?: ImageAttachmentRef
  /** v2: source stream id and absolute session-relative capture timestamp. */
  readonly streamId?: string
  readonly frameTMs?: number
}

/** Result returned by a model-initiated look request (`realtime_look` tool or LOOK action). */
export interface RealtimeLookResult {
  readonly ok: boolean
  readonly source: 'session' | 'standalone'
  readonly fresh: boolean
  readonly frameCount: number
  readonly spanMs: number
  readonly latestWidth: number
  readonly latestHeight: number
  readonly frames: readonly RealtimeLookFrame[]
  readonly message?: string
  /** v2: stream that produced these frames. */
  readonly streamId?: string
}

/** Abstract backend providing continuous adaptive vision frames and immediate native input execution. */
export interface VisionBackend {
  readonly backendName: 'dxgi' | 'gdi' | 'mock'
  readonly screenWidth: number
  readonly screenHeight: number
  start(config: VisionStreamConfig): Promise<void>
  stop(): Promise<void>
  snapshot(zoom?: ZoomRequest): Promise<void>
  executeAction(
    id: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>,
    space?: ActionCoordinateSpace,
  ): Promise<VisionActionExecutionResult>
  onFrame(listener: (frame: VisionFrame) => void): () => void
  onMetrics(listener: (metrics: VisionMetrics) => void): () => void
  onError(listener: (message: string) => void): () => void
  dispose(): Promise<void>
}

/** Fixed 3-way visual Jev gate decision. */
export type JevDecision = 'IGNORE' | 'WAIT' | 'ACT'

/** Input passed to the visual Jev router for each filtered keyframe. */
export interface JevVisualInput {
  readonly goal: string
  readonly frame: VisionFrame
  readonly elapsedS: number
  readonly recentActions: readonly string[]
  readonly escalatedTurns: number
}

/** Decision output returned by the visual Jev router. */
export interface JevVisualResult {
  readonly decision: JevDecision
  readonly reason: string
  readonly durationMs: number
  readonly fallback?: boolean
  readonly rawOutput?: string
  readonly confidence?: number
  readonly labelMass?: number
  readonly probabilities?: Readonly<Record<string, number>>
}

/** Pluggable visual Jev decision router interface. */
export interface VisualJevRouter {
  readonly name: string
  decide(input: JevVisualInput, signal: AbortSignal): Promise<JevVisualResult>
}

/** Jev backend configuration inside the realtime preset. */
export interface JevConfig {
  readonly mode: 'systemone' | 'openai-compat' | 'llm' | 'direct'
  /** DSH llm provider route used when mode is 'llm' (e.g. lab-2). */
  readonly provider?: string
  readonly endpoint: string
  readonly model: string
  readonly apiKey?: string
  readonly apiKeyEnv: string
  readonly timeoutMs: number
  readonly disableThinking: boolean
  /** Send the low-bitrate thumbnail frame to Jev judges when available (default true). */
  readonly useThumbFrame?: boolean
}

/** Trajectory logging configuration. */
export interface TrajectoryConfig {
  readonly enabled: boolean
  readonly directory?: string
}

/** v2 trigger/packet/queue tuning. */
export interface RealtimeTriggerConfig {
  /** TriggerIngress coalescing window in ms (default 100). */
  readonly mergeWindowMs: number
  /** Frame history window before anchorTMs included in one packet (default 1000). */
  readonly frameWindowMs: number
  /** Maximum frames attached to one executor packet (default 6). */
  readonly maxPacketFrames: number
  /** Maximum packets queued behind the running executor turn (default 4). */
  readonly maxQueuedPackets: number
  /** Global Jev judge concurrency per session (default 4). */
  readonly jevConcurrency: number
  /** Maximum simultaneous streams per session (default 5). */
  readonly maxStreams: number
  /** Optional planner heartbeat interval in ms (0 = off). */
  readonly plannerHeartbeatMs: number
}

/** Single-model observation and human-yield scheduling configuration. */
export interface UnifiedRealtimeConfig {
  /** Periodic model observation interval while a task is active or someone is speaking, in ms (0 disables). */
  readonly heartbeatMs: number
  /** Minimum spacing between ordinary frame-triggered model wakes, in ms. */
  readonly streamMergeMs: number
  /** Minimum spacing between non-urgent (stream/voice/heartbeat) observation deliveries, in ms. */
  readonly minObservationGapMs: number
  /** Maximum chronological frames attached to one unified turn. */
  readonly maxFrames: number
  /** Minimum non-injected-input quiet period before the model may resume GUI actions. */
  readonly humanIdleMs: number
  /** Include a fresh CUA accessibility tree in unified observations when available. */
  readonly observeAccessibility: boolean
  /** Optional output-token cap for one unified micro-turn; 0 disables the request cap. */
  readonly microTurnMaxTokens: number
  /** Heartbeat interval when no task is active and nobody is speaking, in ms (0 disables idle heartbeats). */
  readonly idleHeartbeatMs: number
}

/** Local streaming voice input configuration for the unified runtime. */
export interface RealtimeVoiceConfig {
  /** Start the local voice input bridge while a unified session is active. */
  readonly enabled: boolean
  /** Streaming voice provider: DSH speech service (SenseVoice/cloud ASR), System.Speech, or WebSocket ASR. */
  readonly provider: 'dsh-speech' | 'system-speech' | 'ws-asr'
  /** Preferred recognizer culture (falls back to zh-* then any installed recognizer). */
  readonly culture: string
  /** WebSocket ASR endpoint used when provider is ws-asr. */
  readonly wsUrl: string
  /** Reconnect delay after a ws-asr disconnect, in ms (0 disables reconnecting). */
  readonly wsReconnectMs: number
  /** Minimum interval between interim-triggered voice wakes, in ms. */
  readonly interimWakeMs: number
  /** Keywords that trigger a hard barge-in while a model turn or action is active. */
  readonly bargeInKeywords: string[]
  /** Short acknowledgements and filler words ignored locally without waking the model. */
  readonly ignoreBackchannels: string[]
}

/** Resolved plugin configuration (main LLM always follows DSH's active agent model). */
export interface RealtimeAgentConfig {
  readonly enabled: boolean
  readonly enableTestPage: boolean
  readonly defaultTimeoutS: number
  readonly maxEscalatedTurns: number
  readonly nativeBinaryPath?: string
  readonly stream: VisionStreamConfig
  readonly bundle: RealtimeBundleConfig
  readonly jev: JevConfig
  readonly trajectory: TrajectoryConfig
  readonly executor: ActionExecutorConfig
  readonly trigger: RealtimeTriggerConfig
  readonly loop: RealtimeLoopConfig
  readonly architecture: { readonly mode: 'unified' | 'legacy' }
  readonly unified: UnifiedRealtimeConfig
  readonly voice: RealtimeVoiceConfig
}

/** Partial user configuration accepted by the Cordis plugin schema. */
export interface RealtimeAgentInputConfig {
  readonly enabled?: boolean
  readonly enableTestPage?: boolean
  readonly defaultTimeoutS?: number
  readonly maxEscalatedTurns?: number
  readonly nativeBinaryPath?: string
  readonly stream?: Partial<VisionStreamConfig>
  readonly bundle?: Partial<RealtimeBundleConfig>
  readonly jev?: Partial<JevConfig>
  readonly trajectory?: Partial<TrajectoryConfig>
  readonly executor?: {
    readonly mode?: ActionExecutorConfig['mode']
    readonly model?: ExecutorModelRef
    readonly fallbackToMain?: boolean
    readonly maxOutputTokens?: number
    readonly maxActionsPerTurn?: number
    readonly maxWaitMs?: number
    readonly maxWaitTotalPerTurnMs?: number
    readonly historyTurns?: number
    readonly historyImages?: number
  }
  readonly trigger?: Partial<RealtimeTriggerConfig>
  readonly loop?: Partial<RealtimeLoopConfig>
  readonly architecture?: { readonly mode?: 'unified' | 'legacy' }
  readonly unified?: Partial<UnifiedRealtimeConfig>
  readonly voice?: Partial<RealtimeVoiceConfig>
}

/** One structured event row written to the local JSONL trajectory log. */
export type RealtimeTrajectoryEvent =
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'session_start'
    readonly goal: string
    readonly target: CaptureTargetMode
    readonly windowTitle?: string
    readonly backend: string
    readonly model?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'frame_emitted'
    readonly seq: number
    readonly width: number
    readonly height: number
    readonly dirtyRatio: number
    readonly changedBlockRatio: number
    readonly motionRate: number
    readonly adaptiveFps: number
    readonly jpegBytes: number
    readonly reason: FrameEmitReason
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'frame_dropped_backpressure'
    readonly seq: number
    readonly replacedSeq: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'metrics'
    readonly backend: string
    readonly captured: number
    readonly droppedStatic: number
    readonly emitted: number
    readonly motionRate: number
    readonly adaptiveFps: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'jev_decision'
    readonly seq: number
    readonly router: string
    readonly decision: JevDecision
    readonly duration_ms: number
    readonly reason: string
    readonly fallback?: boolean
    readonly confidence?: number
    readonly labelMass?: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'llm_escalate'
    readonly seq: number
    readonly turnIndex: number
    readonly model?: string
    readonly trigger?: 'jev_act' | 'model_look' | 'post_action'
    readonly frameSeqs?: readonly number[]
    readonly frameCount?: number
    readonly spanMs?: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'user_utterance'
    readonly id: string
    readonly modality: 'text' | 'voice'
    readonly text: string
    readonly turn: number
    readonly frameSeqs: readonly number[]
    readonly frameOffsetsMs: readonly number[]
    readonly frameCount: number
    readonly spanMs: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'turn_interrupted'
    readonly byMessageId?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'look_request'
    readonly trigger: 'tool' | 'action'
    readonly count: number
    readonly spanMs: number
    readonly fresh: boolean
    readonly afterSeq?: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'look_ready'
    readonly trigger: 'tool' | 'action'
    readonly frameSeqs: readonly number[]
    readonly frameCount: number
    readonly spanMs: number
    readonly waitedMs: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly a: string
    readonly event: 'action_begin'
    readonly name: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly a: string
    readonly event: 'action_dispatched'
    readonly i: number
    readonly op: VisionAction['op']
    readonly detail: string
    readonly streamEnded: boolean
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly a: string
    readonly event: 'action_done'
    readonly i: number
    readonly op: VisionAction['op']
    readonly ok: boolean
    readonly executor?: 'cua' | 'native'
    readonly fallbackReason?: string
    readonly code?: string
    readonly pxX?: number
    readonly pxY?: number
    readonly actualX?: number
    readonly actualY?: number
    readonly error?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly a: string
    readonly event: 'action_end'
    readonly name: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stream_end'
    readonly turnIndex: number
    readonly firstTokenMs?: number
    readonly firstActionDispatchedMs?: number
    readonly streamEndMs: number
    readonly overlapped: boolean
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'completed'
    readonly reason: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stopped'
    readonly reason: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'error'
    readonly message: string
  }
  | RealtimeV2TrajectoryEvent

// ============================================================================
// v2 architecture types (Planner / StreamManager / JevRunner / TriggerIngress / Executor)
// ============================================================================

/** Scope of one monitored stream. */
export type StreamScope = 'window' | 'desktop'

/** Lifecycle state reported by a monitored stream. */
export type StreamLifecycleState = 'starting' | 'streaming' | 'minimized' | 'closed'

/** Physical-pixel window/monitor bounds. */
export interface StreamBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Public descriptor of one stream shown in tools and the monitor panel. */
export interface StreamDesc {
  readonly streamId: string
  readonly scope: StreamScope
  title: string
  process?: string
  hwnd?: string
  bounds: StreamBounds
  state: StreamLifecycleState
  fps: number
  lastSeq: number
  deliveredToModel?: boolean
  primary?: boolean
  cuaDegradedReason?: string
  lastFrameTMs?: number
  lastChangedBlockRatio?: number
  /** Original title/hwnd query that created this stream (for re-resolution). */
  sourceQuery?: string
}

/** One captured frame with a session-relative monotonic timestamp. */
export interface StreamFrame {
  readonly streamId: string
  readonly seq: number
  /** Session-relative monotonic capture timestamp in ms (comparable across streams). */
  readonly frameTMs: number
  readonly width: number
  readonly height: number
  /** Physical-pixel capture region (window bounds for WGC streams, monitor rect for desktop). */
  readonly srcRect: FrameSrcRect
  readonly changedBlockRatio: number
  readonly reason: FrameEmitReason
  readonly jpegBase64: string
  /** Low-bitrate panel thumbnail JPEG Base64. */
  readonly thumbBase64?: string
  readonly adaptiveFps?: number
  readonly capturedAtWallMs?: number
}

/** Where a Jev trigger is delivered. */
export type JevDeliver = 'executor' | 'planner' | 'both'

/** Last decision recorded for a Jev task. */
export interface JevLastDecision {
  readonly frameSeq: number
  readonly frameTMs: number
  readonly label: string
  readonly reason: string
  readonly atMs: number
  readonly durationMs?: number
  readonly error?: string
}

/** Planner-managed visual watchdog task (one criterion per task). */
export interface JevTask {
  readonly id: string
  name: string
  streamId: string
  criterion: string
  labels: string[]
  deliver: JevDeliver
  sampleFps?: number
  cooldownMs: number
  maxTriggers?: number
  enabled: boolean
  directive?: string
  triggerCount: number
  lastDecision?: JevLastDecision
  recentDecisions?: JevLastDecision[]
  createdAtMs: number
  updatedAtMs?: number
  lastTriggerAtMs?: number
  errors?: number
  disabledReason?: string
}

/** Asynchronous Jev hit waiting to be merged into a FramePacket. */
export interface TriggerEvent {
  readonly jevId: string
  readonly jevName?: string
  readonly streamId: string
  readonly frameSeq: number
  readonly frameTMs: number
  readonly label: string
  readonly reason: string
  readonly confidence?: number
  readonly triggerAtMs: number
  readonly directive?: string
  readonly deliver: JevDeliver
}

/** One frame inside a FramePacket with its offset from the packet anchor. */
export interface FramePacketFrame extends StreamFrame {
  readonly tOffsetMs: number
  readonly isTrigger?: boolean
}

/** Ordered frame packet delivered to the single-flight executor. */
export interface FramePacket {
  readonly packetId: string
  readonly primaryStreamId: string
  readonly anchorTMs: number
  readonly frames: readonly FramePacketFrame[]
  readonly triggers: readonly TriggerEvent[]
  readonly contextOnlyFrames?: readonly FramePacketFrame[]
  readonly directiveVersion: number
  readonly source: 'jev' | 'directive' | 'resume' | 'loop' | 'look' | 'human' | 'user' | 'voice_delta' | 'voice_barge_in' | 'typed_input' | 'heartbeat' | 'stream'
  readonly createdAtMs: number
}

/** Lightweight wake request without frame payload; frames are bound just-in-time when a turn starts. */
export interface WakeRequest {
  readonly streamId: string
  readonly source: 'jev' | 'directive' | 'resume' | 'loop' | 'look' | 'human' | 'user' | 'voice_delta' | 'voice_barge_in' | 'typed_input' | 'heartbeat' | 'stream'
  readonly directiveVersion: number
  readonly createdAtMs: number
  readonly triggers: readonly TriggerEvent[]
  readonly count?: number
  readonly spanMs?: number
}

/** Execution mode of one directive: passive watchdog or continuous control loop. */
export type RealtimeExecutionMode = 'watch' | 'loop'

/** Planner-issued directive = executor task prompt for one primary stream. */
export interface Directive {
  readonly version: number
  readonly targetStreamId: string
  readonly text: string
  /** 'watch': run only on Jev/external triggers; 'loop': settle after actions then continue on a fresh frame. */
  readonly mode: RealtimeExecutionMode
  /** loop mode settle wait after actions in ms (default 120, range 30..2000). */
  readonly settleMs?: number
  /** loop mode maximum consecutive turns before pausing the loop and waking the planner (default 80). */
  readonly maxLoopTurns?: number
  /** Maximum frames attached per turn: loop default 1, watch default 2. */
  readonly maxFrames?: number
  readonly allowedOps?: string[]
  readonly constraints?: string
  readonly stopWhen?: string
  readonly ttlMs?: number
  readonly updatedAt: number
  readonly updatedBy: 'planner' | 'user' | 'model' | 'runtime'
}

/** One executed action in an executor turn. */
export interface ActionRecord {
  readonly inputBlockReason?: string
  readonly turnId: string
  readonly index: number
  readonly atMs: number
  readonly streamId: string
  /** Raw action line, e.g. "CLICK 512 430". */
  readonly action: string
  readonly op: string
  readonly executor: 'cua' | 'native'
  readonly fallbackReason?: string
  /** Human-readable detail for the fallback/degradation reason (e.g. the raw CUA failure message). */
  readonly fallbackDetail?: string
  readonly ok: boolean
  readonly latencyMs?: number
  readonly error?: string
  /** Foreground window title observed after the action was dispatched. */
  readonly fgTitle?: string
  /** Foreground window process name observed after the action was dispatched. */
  readonly fgProcess?: string
  /** Window title under the mouse action point. */
  readonly hitTitle?: string
  /** Window process name under the mouse action point. */
  readonly hitProcess?: string
  /** True only when input/launch was actually dispatched. */
  readonly dispatched?: boolean
  /** Whether input reached the expected window/control; null when unknown. */
  readonly targetMatched?: boolean | null
  /** Whether the expected effect was observed locally; null when unknown. */
  readonly effectVerified?: boolean | null
}

/** Why one executor turn ended. */
export type ExecutorEndReason =
  | 'completed'
  | 'no_actions'
  | 'done'
  | 'interrupted'
  | 'paused'
  | 'directive_updated'
  | 'error'
  | 'aborted'

/** Turn-level report emitted by the executor and used to decide planner wakeups. */
export interface ExecutorTurnReport {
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
  readonly lastFrameSeq: number
  readonly lastFrameTMs: number
  readonly endReason: ExecutorEndReason
  /** DSH turn-end reason kind (for example `completed`, `max-tokens`, `aborted`, `error`). */
  readonly finishReason?: string
  readonly error?: string
  readonly needScope?: 'desktop' | 'window' | 'other'
  readonly doneReason?: string
  /** True when the turn stopped early because maxActionsPerTurn was reached. */
  readonly truncated?: boolean
  /** True when the model ended the block with SKIP. */
  readonly skipped?: boolean
  /** Age of the latest frame at turn start in ms. */
  readonly frameAgeMs?: number
  /** Time spent waiting in the single-slot wake queue in ms. */
  readonly queueWaitMs?: number
  /** Semantic name of the action block (e.g. `plant_peashooter`). */
  readonly actionName?: string
  readonly actions: readonly ActionRecord[]
  readonly model?: string
  readonly modelSource?: ExecutorModelSource
  /** Bounded settled model output shown in the monitor for unified turns. */
  readonly output?: string
}

/** Effective executor model state shown in the monitor panel. */
export interface ExecutorModelState {
  readonly effective: ExecutorModelSelection
  readonly warning?: string
  readonly fallbackFrom?: string
  readonly updatedAtMs?: number
}

/** Aggregated v2 session telemetry returned by realtime_status. */
export interface RealtimeV2Stats {
  readonly runId: string
  readonly sessionId: string
  readonly goal: string
  readonly active: boolean
  readonly state: 'watching' | 'acting' | 'paused' | 'stopped'
  readonly pauseReason?: 'manual' | 'user_input' | 'human_input' | 'voice_barge_in'
  readonly startedAtMs: number
  readonly framesCaptured: number
  readonly framesEmitted: number
  readonly framesDropped: number
  readonly jevCalls: number
  readonly jevHits: number
  readonly jevErrors: number
  readonly triggers: number
  readonly packetsBuilt: number
  readonly packetsDropped: number
  readonly executorTurns: number
  readonly actionsDispatched: number
  readonly actionsSucceeded: number
  readonly cuaActions: number
  readonly nativeActions: number
  readonly cuaFallbacks: number
  readonly actionFailures: number
  readonly directiveVersion: number
  readonly lastAdaptiveFps: number
  readonly plannerWakes: number
  readonly trajectoryPath?: string
}

/** JSONL trajectory events introduced by the v2 architecture. */
export type RealtimeV2TrajectoryEvent =
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stream_added'
    readonly streamId: string
    readonly scope: StreamScope
    readonly title: string
    readonly process?: string
    readonly hwnd?: string
    readonly bounds?: StreamBounds
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stream_removed'
    readonly streamId: string
    readonly reason: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stream_state'
    readonly streamId: string
    readonly state: StreamLifecycleState
    readonly title?: string
    readonly process?: string
    readonly bounds?: StreamBounds
    readonly message?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stream_frame'
    readonly streamId: string
    readonly seq: number
    readonly frameTMs: number
    readonly width: number
    readonly height: number
    readonly changedBlockRatio: number
    readonly reason: FrameEmitReason
    readonly jpegBytes: number
    readonly adaptiveFps?: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'jev_task_decision'
    readonly jevId: string
    readonly streamId: string
    readonly frameSeq: number
    readonly frameTMs: number
    readonly label: string
    readonly reason: string
    readonly durationMs: number
    readonly hit: boolean
    readonly error?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'trigger_enqueued'
    readonly jevId: string
    readonly streamId: string
    readonly frameSeq: number
    readonly frameTMs: number
    readonly label: string
    readonly reason: string
    readonly triggerAtMs: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'packet_built'
    readonly packetId: string
    readonly source: FramePacket['source']
    readonly primaryStreamId: string
    readonly anchorTMs: number
    readonly frameCount: number
    readonly frameSeqs: readonly number[]
    readonly triggerCount: number
    readonly mergeMs?: number
    readonly directiveVersion: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'packet_dropped'
    readonly packetId: string
    readonly reason: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'executor_turn_start'
    readonly turnId: string
    readonly packetId: string
    readonly primaryStreamId: string
    readonly directiveVersion: number
    readonly triggerSource: FramePacket['source']
    readonly model: string
    readonly modelSource: ExecutorModelSource
    readonly frameCount: number
    readonly frameAgeMs?: number
    readonly queueWaitMs?: number
    readonly frameSeqs?: readonly number[]
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'executor_turn_end'
    readonly turnId: string
    readonly packetId: string
    readonly durationMs: number
    readonly actionCount: number
    readonly successCount: number
    readonly failedCount: number
    readonly degradedCount: number
    readonly endReason: ExecutorEndReason
    readonly finishReason?: string
    readonly truncated?: boolean
    readonly actionName?: string
    readonly error?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'executor_turn_truncated'
    readonly turnId: string
    readonly maxActionsPerTurn: number
    readonly skippedAction: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'action_recorded'
    readonly inputBlockReason?: string
    readonly turnId: string
    readonly index: number
    readonly streamId: string
    readonly action: string
    readonly op: string
    readonly executor: 'cua' | 'native'
    readonly fallbackReason?: string
    readonly ok: boolean
    readonly latencyMs?: number
    readonly error?: string
    readonly outcome?: string
    readonly fgTitle?: string
    readonly fgProcess?: string
    readonly hitTitle?: string
    readonly hitProcess?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'paused'
    readonly reason: 'manual' | 'user_input' | 'voice_barge_in'
    readonly detail?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'resumed'
    readonly trigger?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'executor_model_changed'
    readonly provider?: string
    readonly model?: string
    readonly source: ExecutorModelSource
    readonly warning?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'executor_model_fallback'
    readonly fromProvider: string
    readonly fromModel: string
    readonly toProvider: string
    readonly toModel: string
    readonly reason: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'planner_wake'
    readonly reason: string
    readonly summary: string
    readonly coalescedInto?: string
    readonly mergedCount?: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'planner_wake_deferred'
    readonly reason: string
    readonly summary: string
    readonly superseded?: string
    readonly droppedQueued?: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'planner_wake_dropped'
    readonly reason: string
    readonly count: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'directive_set'
    readonly version: number
    readonly targetStreamId: string
    readonly text: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'human_input'
    readonly streamId: string
    readonly kind: string
    readonly epoch: number
    readonly detail?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'model_output'
    readonly turnId: string
    readonly text: string
    readonly endReason?: ExecutorEndReason
    readonly error?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'task_changed'
    readonly turnId: string
    readonly action: 'add' | 'activate' | 'complete' | 'block'
    readonly taskId: string
    readonly title?: string
    readonly priority?: number
    readonly detail?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'note_changed'
    readonly turnId: string
    readonly action: 'set' | 'append' | 'delete'
    readonly key: string
    readonly value?: string
    readonly kind?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'say'
    readonly turnId: string
    readonly text: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'command'
    readonly turnId: string
    readonly command: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'user_input'
    readonly text: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'typed_input'
    readonly text: string
    readonly final: boolean
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'voice_input'
    readonly kind: 'interim' | 'final'
    readonly text: string
    readonly tier: string
    readonly reason?: string
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'voice_barge_in'
    readonly text: string
    readonly controlEpochOffset: number
  }
  | {
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'unified_protocol_error'
    readonly turnId: string
    readonly code: string
    readonly message: string
  }
  | {
    /** User-input arrival on the event path; never stores the typed/voice text itself. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'input_arrival'
    readonly inputId: string
    readonly source: 'typed' | 'voice' | 'user_message' | 'human'
    readonly final: boolean
    readonly intentEpoch: number
    readonly revision: number
    readonly textLength: number
    readonly changeKind?: string
  }
  | {
    /** In-flight actions were revoked because the input intent changed, was cancelled, or stopped. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'input_invalidated'
    readonly inputId?: string
    readonly reason: string
    readonly intentEpoch: number
    readonly turnId?: string
  }
  | {
    /** First streamed text delta of one model turn. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'first_token'
    readonly turnId: string
    readonly latencyMs: number
  }
  | {
    /** Pre-dispatch validation of one action, including target match and effect verification. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'action_validation'
    readonly turnId: string
    readonly actionId: string
    readonly action: string
    readonly ok: boolean
    readonly targetMatched: boolean | null
    readonly effectVerified: boolean | null
    readonly reason?: string
    readonly intentEpoch: number
    readonly revision: number
  }
  | {
    /** Early-preparation plan lifecycle (prepared / reused / invalidated / submitted). */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'plan_update'
    readonly planId: string
    readonly action: 'created' | 'updated' | 'prepared' | 'reused' | 'invalidated' | 'cancelled' | 'dispatched' | 'verified' | 'submitted'
    readonly intentEpoch: number
    readonly revision: number
    readonly browser?: string
    readonly windowTitle?: string
    readonly queryLength?: number
    readonly reused?: boolean
    readonly reason?: string
    readonly stepCount?: number
    readonly missingCount?: number
  }
  | {
    /** A stable prefix of an in-progress draft was detected and scheduled for early reasoning. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'stable_prefix_detected'
    readonly inputId: string
    readonly prefixLength: number
    readonly newChars: number
    readonly stableMs: number
  }
  | {
    /** A model observation request was handed to the agent loop. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'model_request_started'
    readonly turnId: string
    readonly wakeSource: string
    readonly intentEpoch: number
    readonly revision: number
    readonly planId?: string
    readonly referenceFrameSeq?: number
  }
  | {
    /** First complete command parsed from a model turn. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'first_complete_command'
    readonly turnId: string
    readonly command: string
    readonly commandIndex: number
  }
  | {
    /** Local or model-requested preparation started. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'preparation_started'
    readonly planId?: string
    readonly keyLength: number
    readonly intentEpoch: number
    readonly revision: number
  }
  | {
    /** One preparation result was stored as a reusable artifact. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'preparation_completed'
    readonly planId?: string
    readonly key: string
    readonly valueLength: number
    readonly intentEpoch: number
    readonly revision: number
  }
  | {
    /** Deterministic effect verification result for one action. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'effect_verified'
    readonly turnId: string
    readonly actionId: string
    readonly op: string
    readonly verified: boolean | null
    readonly reason?: string
  }
  | {
    /** A model wake was deliberately suppressed to avoid redundant requests. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'wake_suppressed'
    readonly source: string
    readonly reason: string
    readonly intentEpoch: number
    readonly revision: number
  }
  | {
    /** WAIT_UNTIL finished with its condition satisfied. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'wait_completed'
    readonly turnId: string
    readonly actionId: string
    readonly condition: string
    readonly latencyMs: number
    readonly referenceFrameSeq: number
    readonly latestFrameSeq: number
    readonly changeRatio?: number
  }
  | {
    /** WAIT_UNTIL ended without satisfying its condition. */
    readonly t_ms: number
    readonly run: string
    readonly rev: number
    readonly event: 'wait_timeout'
    readonly turnId: string
    readonly actionId: string
    readonly condition: string
    readonly timeoutMs: number
    readonly referenceFrameSeq: number
    readonly latestFrameSeq: number
    readonly reason?: string
  }

/** Aggregated metrics for one realtime session run. */
export interface RealtimeSessionStats {
  readonly runId: string
  readonly rev: number
  readonly active: boolean
  readonly goal: string
  readonly target: CaptureTargetMode
  readonly windowTitle?: string
  readonly backend: string
  readonly model?: string
  readonly startedAtMs: number
  readonly framesCaptured: number
  readonly framesDroppedStatic: number
  readonly framesEmitted: number
  readonly framesDroppedBackpressure: number
  readonly jevCalls: number
  readonly jevIgnoreCount: number
  readonly jevWaitCount: number
  readonly jevActCount: number
  readonly llmEscalations: number
  readonly utteranceTurns: number
  readonly framesBundled: number
  readonly lookRequests: number
  readonly actionsDispatched: number
  readonly actionsSucceeded: number
  readonly cuaActions: number
  readonly nativeActions: number
  readonly cuaFallbacks: number
  readonly overlappedActionCount: number
  readonly lastAdaptiveFps: number
  readonly lastMotionRate: number
  readonly trajectoryPath?: string
  readonly status: 'watching' | 'acting' | 'completed' | 'stopped' | 'timed_out' | 'error'
  readonly endReason?: string
}
