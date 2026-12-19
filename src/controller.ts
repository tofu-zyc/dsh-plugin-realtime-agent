/**
 * Single-agent realtime visual controller hooked directly onto DSH's own `Agent`.
 *
 * Architecture (Skydive-style minimal reproduction):
 *   1. Native Windows DXGI event-driven stream + classic 32x18 motion filter & adaptive FPS
 *   2. Visual Jev gate (`Qwen4-35B-A3B` via `/v1/systemone` native `images`)
 *   3. Wake DSH's OWN active Agent (`agent.followup` with durable `ImageAttachmentRef`)
 *      using whatever multimodal model the user selected in DSH UI
 *   4. Live intercept DSH's `agent/assistant-stream` text-delta chunks, parse whitelisted
 *      action lines on every newline, and immediately dispatch to native `SendInput`
 *      BEFORE the LLM finishes generating
 *   5. Persist complete millisecond-precision JSONL trajectories.
 *
 * @module @deepseek-ai/dsh-realtime-agent/controller
 */

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, LlmAttemptId, MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import { StreamingVisionActionParser, describeVisionAction } from './action-parser.ts'
import { FrameRingBuffer, type FrameClipEntry } from './frame-buffer.ts'
import { RealtimeTrajectoryLogger } from './logger.ts'
import { UtteranceAssembler, type RealtimeUtterance } from './utterance.ts'
import {
  DEFAULT_BUNDLE_CONFIG,
  RealtimeError,
  type ActionCoordinateSpace,
  type CaptureTargetMode,
  type CuaActionExecutorLike,
  type FrameSrcRect,
  type RealtimeBundleConfig,
  type RealtimeLookFrame,
  type RealtimeLookOptions,
  type RealtimeLookResult,
  type RealtimeSessionStats,
  type VisionAction,
  type VisionActionExecutionResult,
  type VisionBackend,
  type VisionFrame,
  type VisionMetrics,
  type VisionStreamConfig,
  type VisualJevRouter,
} from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Visual keyframe delivered by the realtime DXGI + Jev pipeline to wake the DSH Agent. */
    'realtime-vision': {
      readonly kind: 'realtime-vision'
      readonly form: 'notice'
      readonly summary: string
    }
    /** Frame-sequence context bundle attached to a typed/voice user utterance during an active session. */
    'realtime-utterance': {
      readonly kind: 'realtime-utterance'
      readonly form: 'notice'
      readonly summary: string
    }
  }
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

function buildRealtimeUserMessage(
  content: readonly ContentBlock[],
  summary: string,
  kind: 'realtime-vision' | 'realtime-utterance',
): UserMessage {
  return freezeRecursive({
    id: randomUUID() as MessageId,
    role: 'user' as const,
    content: [...content],
    source: {
      kind,
      form: 'notice' as const,
      summary,
    },
  })
}

/** Extract concatenated text blocks from one user message. */
function extractMessageText(message: UserMessage): string | undefined {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** Whether a DSH inbox message is a genuine user utterance (typed chat input; voice will map here too). */
function isGenuineUserMessage(message: UserMessage): boolean {
  return message.role === 'user' && message.source?.kind === 'user'
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}
/** Minimal structural view of DSH's optional `ctx.attachments` service. */
export interface OptionalAttachmentsService {
  saveImage(input: {
    readonly data: Uint8Array
    readonly mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
    readonly name?: string
  }): Promise<ImageAttachmentRef>
}

/** Structured text + per-frame labels rendered around chronological frame images. */
export interface FrameBundleFormat {
  readonly headerText: string
  readonly frameLabels: readonly string[]
  readonly footerText: string
  readonly latestWidth: number
  readonly latestHeight: number
}

function formatFrameLabel(entry: FrameClipEntry, index: number, total: number): string {
  const { frame } = entry
  const sign = entry.tOffsetMs > 0 ? '+' : ''
  return `[frame ${index + 1}/${total} seq=${frame.seq} t=${sign}${entry.tOffsetMs}ms changed=${Math.round(frame.changedBlockRatio * 100)}% reason=${frame.reason} image=${frame.width}x${frame.height}]`
}

function recentActionsLine(recentActions: readonly string[]): string {
  return recentActions.length === 0 ? 'none' : recentActions.slice(-5).join(' ; ')
}

/** Format the strict autonomous frame-sequence prompt attached alongside consecutive frames. */
export function formatRealtimeFramePrompt(params: {
  readonly goal: string
  readonly entries: readonly FrameClipEntry[]
  readonly recentActions: readonly string[]
  readonly turnIndex: number
  readonly spanMs?: number
}): FrameBundleFormat {
  const latest = params.entries[params.entries.length - 1]?.frame
  const w = latest?.width ?? 960
  const h = latest?.height ?? 600
  const count = params.entries.length
  const spanMs = params.spanMs ?? 0
  const headerText = [
    `[REALTIME_FRAME seq=${latest?.seq ?? 0} turn=${params.turnIndex} frames=${count} span=${spanMs}ms image=${w}x${h} changed=${Math.round((latest?.changedBlockRatio ?? 0) * 100)}% fps=${latest?.adaptiveFps ?? 0}]`,
    `Goal: ${params.goal}`,
    'Frames are chronological (oldest -> newest), each labeled below with seq, tMs relative to the latest trigger frame (t=0 is the current frame), changed ratio and image size. The LAST image is the current screen.',
  ].join('\n')
  const frameLabels = params.entries.map((entry, idx) => formatFrameLabel(entry, idx, count))
  const footerText = [
    `Recent actions: ${recentActionsLine(params.recentActions)}`,
    `Output ONLY ONE compact streaming action block using EXACT IMAGE PIXEL coordinates of the LATEST attached ${w}x${h} image (x in 0..${w - 1}, y in 0..${h - 1}; top-left is 0 0, bottom-right is ${w - 1} ${h - 1}). NO tools, NO prose, NO WAIT/sleep.`,
    'If multiple targets are actionable right now, emit consecutive CLICK/KEY lines in one burst. If nothing is actionable on this frame, emit SKIP (0ms return to live stream). Emit DONE only when the entire goal is permanently finished.',
    '<action:act> - begin',
    `CLICK ${Math.round(w / 2)} ${Math.round(h / 2)}`,
    '<action:act> - end',
  ].join('\n')
  return { headerText, frameLabels, footerText, latestWidth: w, latestHeight: h }
}

/** Format the collaborative user-utterance prompt attached alongside its chronological frame clip. */
export function formatUtteranceFramePrompt(params: {
  readonly goal: string
  readonly utterance: RealtimeUtterance
  readonly entries: readonly FrameClipEntry[]
  readonly recentActions: readonly string[]
  readonly turn: number
  readonly spanMs?: number
  readonly fallbackWidth?: number
  readonly fallbackHeight?: number
}): FrameBundleFormat {
  const latest = params.entries[params.entries.length - 1]?.frame
  const w = latest?.width ?? params.fallbackWidth ?? 960
  const h = latest?.height ?? params.fallbackHeight ?? 600
  const count = params.entries.length
  const spanMs = params.spanMs ?? 0
  const headerText = [
    `[REALTIME_CONTEXT trigger=user_utterance id=${params.utterance.id} modality=${params.utterance.modality} turn=${params.turn} frames=${count} span=${spanMs}ms image=${w}x${h}]`,
    `User (${params.utterance.modality}): "${params.utterance.text}"`,
    `Goal: ${params.goal}`,
    count > 0
      ? 'Frames are chronological (oldest -> newest), each labeled below with seq, tMs relative to the utterance, changed ratio and image size. The LAST image is the current screen.'
      : 'No frames are buffered yet; no images are attached to this turn.',
  ].join('\n')
  const frameLabels = params.entries.map((entry, idx) => formatFrameLabel(entry, idx, count))
  const footerText = [
    `Recent actions: ${recentActionsLine(params.recentActions)}`,
    `You are in a live collaborative session. Reply to the user naturally in text when appropriate. If the user asks you to operate the screen, play a game, or take an action, include ONE streaming action block using EXACT IMAGE PIXEL coordinates of the LATEST attached image (${w}x${h}; x in 0..${w - 1}, y in 0..${h - 1}; top-left is 0 0). Each complete action line executes immediately while you stream. Do NOT emit WAIT. If no action is needed, omit the action block or emit SKIP inside one; text outside action blocks is shown to the user.`,
    '<action:act> - begin',
    `CLICK ${Math.round(w / 2)} ${Math.round(h / 2)}`,
    '<action:act> - end',
  ].join('\n')
  return { headerText, frameLabels, footerText, latestWidth: w, latestHeight: h }
}

/** Options to start one realtime vision session attached to a live DSH Agent. */
export interface StartRealtimeVisionOptions {
  readonly runId: string
  readonly agent: Agent
  readonly goal: string
  readonly streamConfig: VisionStreamConfig
  readonly timeoutS: number
  readonly maxEscalatedTurns: number
  readonly bundle?: RealtimeBundleConfig
  readonly backend: VisionBackend
  readonly jevRouter: VisualJevRouter
  readonly logger: RealtimeTrajectoryLogger
  readonly attachments?: OptionalAttachmentsService
  readonly onSessionEnded?: (stats: RealtimeSessionStats) => void
  /** Optional CUA action executor; when absent every action uses the native SendInput backend. */
  readonly cuaExecutor?: CuaActionExecutorLike
}

interface ActiveTurnStream {
  readonly kind: 'frame' | 'utterance'
  readonly turnIndex: number
  readonly rev: number
  frameWidth: number
  frameHeight: number
  /** Capture ROI geometry of the latest frame the model saw (for image-pixel -> window mapping). */
  frameSrc?: FrameSrcRect
  readonly parser: StreamingVisionActionParser
  readonly startedAtMs: number
  attemptId?: LlmAttemptId
  firstTokenMs?: number
  firstActionDispatchedMs?: number
  streamEnded: boolean
  overlapped: boolean
  doneReason?: string
  interrupted: boolean
  bundleBuilt: boolean
  utteranceId?: string
  triggerSeq?: number
  lookRequest?: { readonly count?: number; readonly spanMs?: number }
  actionQueue: Promise<void>
  actionCounter: number
  realActionCount: number
}

/**
 * Owns one active realtime visual stream bound to a single DSH Agent.
 */
export class RealtimeVisionSession {
  readonly runId: string
  readonly agent: Agent
  readonly goal: string
  readonly streamConfig: VisionStreamConfig
  readonly logger: RealtimeTrajectoryLogger

  private readonly backend: VisionBackend
  private readonly jevRouter: VisualJevRouter
  private readonly attachments: OptionalAttachmentsService | undefined
  private readonly cuaExecutor: CuaActionExecutorLike | undefined
  private readonly maxEscalatedTurns: number
  private readonly bundleConfig: RealtimeBundleConfig
  private readonly onSessionEnded: ((stats: RealtimeSessionStats) => void) | undefined

  private rev = 1
  private active = false
  private state: 'watching' | 'jev_in_flight' | 'agent_acting' | 'completed' | 'stopped' | 'timed_out' | 'error' = 'watching'
  /** Bumped whenever the session state changes so stale async Jev/save results can detect preemption. */
  private stateEpoch = 0
  private endReason: string | undefined
  private readonly startedAtMs = Date.now()
  private abortController = new AbortController()
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null

  private pendingLatestFrame: VisionFrame | null = null
  private pendingMessageId: MessageId | null = null
  private pendingFrameDims: { readonly width: number; readonly height: number } = { width: 960, height: 600 }
  private pendingFrameSrc: FrameSrcRect | undefined
  private activeEscalatedTurn: number | null = null
  private activeTurnStream: ActiveTurnStream | null = null
  private pendingTriggerSeq: number | undefined
  private readonly recentActions: string[] = []
  private readonly frameBuffer = new FrameRingBuffer(24)
  private readonly utteranceAssembler = new UtteranceAssembler()
  private readonly frameWaiters = new Set<(frame: VisionFrame | null) => void>()

  // Telemetry counters
  private framesCaptured = 0
  private framesDroppedStatic = 0
  private framesEmitted = 0
  private framesDroppedBackpressure = 0
  private jevCalls = 0
  private jevIgnoreCount = 0
  private jevWaitCount = 0
  private jevActCount = 0
  private llmEscalations = 0
  private utteranceTurns = 0
  private framesBundled = 0
  private lookRequests = 0
  private actionsDispatched = 0
  private actionsSucceeded = 0
  private cuaActions = 0
  private nativeActions = 0
  private cuaFallbacks = 0
  private overlappedActionCount = 0
  private lastAdaptiveFps = 1.67
  private lastMotionRate = 0

  private readonly disposers: Array<() => void> = []

  constructor(options: StartRealtimeVisionOptions) {
    this.runId = options.runId
    this.agent = options.agent
    this.goal = options.goal
    this.streamConfig = options.streamConfig
    this.backend = options.backend
    this.jevRouter = options.jevRouter
    this.logger = options.logger
    this.attachments = options.attachments
    this.cuaExecutor = options.cuaExecutor
    this.maxEscalatedTurns = options.maxEscalatedTurns
    this.bundleConfig = options.bundle ?? DEFAULT_BUNDLE_CONFIG
    this.onSessionEnded = options.onSessionEnded

    this.timeoutTimer = setTimeout(() => {
      void this.finish('timed_out', `timeout after ${options.timeoutS}s`)
    }, Math.max(1, options.timeoutS) * 1000)
  }

  /** Start the native DXGI capture stream and attach frame/metrics listeners. */
  async start(): Promise<void> {
    this.active = true
    const selection = this.agent.model.current()
    const modelLabel = selection !== undefined ? `${selection.provider}/${selection.model}` : undefined

    this.disposers.push(this.backend.onFrame((frame) => { this.handleIncomingFrame(frame) }))
    this.disposers.push(this.backend.onMetrics((metrics) => { this.handleMetrics(metrics) }))
    this.disposers.push(this.backend.onError((message) => { this.handleBackendError(message) }))

    await this.backend.start(this.streamConfig)

    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'session_start',
      goal: this.goal,
      target: this.streamConfig.target,
      ...this.streamConfig.windowTitle !== undefined ? { windowTitle: this.streamConfig.windowTitle } : {},
      backend: this.backend.backendName,
      ...modelLabel !== undefined ? { model: modelLabel } : {},
    })
  }

  /** Return a live snapshot of session statistics. */
  getStats(): RealtimeSessionStats {
    const selection = this.agent.model.current()
    const modelLabel = selection !== undefined ? `${selection.provider}/${selection.model}` : undefined
    let status: RealtimeSessionStats['status'] = 'watching'
    if (this.state === 'agent_acting') status = 'acting'
    else if (this.state === 'completed') status = 'completed'
    else if (this.state === 'stopped') status = 'stopped'
    else if (this.state === 'timed_out') status = 'timed_out'
    else if (this.state === 'error') status = 'error'

    return {
      runId: this.runId,
      rev: this.rev,
      active: this.active,
      goal: this.goal,
      target: this.streamConfig.target,
      ...this.streamConfig.windowTitle !== undefined ? { windowTitle: this.streamConfig.windowTitle } : {},
      backend: this.backend.backendName,
      ...modelLabel !== undefined ? { model: modelLabel } : {},
      startedAtMs: this.startedAtMs,
      framesCaptured: this.framesCaptured,
      framesDroppedStatic: this.framesDroppedStatic,
      framesEmitted: this.framesEmitted,
      framesDroppedBackpressure: this.framesDroppedBackpressure,
      jevCalls: this.jevCalls,
      jevIgnoreCount: this.jevIgnoreCount,
      jevWaitCount: this.jevWaitCount,
      jevActCount: this.jevActCount,
      llmEscalations: this.llmEscalations,
      utteranceTurns: this.utteranceTurns,
      framesBundled: this.framesBundled,
      lookRequests: this.lookRequests,
      actionsDispatched: this.actionsDispatched,
      actionsSucceeded: this.actionsSucceeded,
      cuaActions: this.cuaActions,
      nativeActions: this.nativeActions,
      cuaFallbacks: this.cuaFallbacks,
      overlappedActionCount: this.overlappedActionCount,
      lastAdaptiveFps: this.lastAdaptiveFps,
      lastMotionRate: this.lastMotionRate,
      ...this.logger.filePath !== undefined ? { trajectoryPath: this.logger.filePath } : {},
      status,
      ...this.endReason !== undefined ? { endReason: this.endReason } : {},
    }
  }

  /** Whether this session is currently inside a strict autonomous `[REALTIME_FRAME]` model turn. */
  isInEscalatedTurn(): boolean {
    return this.active && (
      this.pendingMessageId !== null ||
      (this.activeTurnStream !== null && this.activeTurnStream.kind === 'frame')
    )
  }

  private latestFrameSrc(): FrameSrcRect | undefined {
    const frame = this.frameBuffer.latest?.frame ?? this.pendingLatestFrame
    if (frame === null || frame === undefined) return undefined
    return { x: frame.srcX, y: frame.srcY, w: frame.srcW, h: frame.srcH }
  }

  private createTurnStream(kind: 'frame' | 'utterance', turnIndex: number, width: number, height: number, triggerSeq?: number): ActiveTurnStream {
    const frameSrc = this.pendingFrameSrc ?? this.latestFrameSrc()
    return {
      kind,
      turnIndex,
      rev: this.rev,
      frameWidth: width,
      frameHeight: height,
      ...frameSrc !== undefined ? { frameSrc } : {},
      parser: new StreamingVisionActionParser(),
      startedAtMs: this.logger.elapsedMs(),
      streamEnded: false,
      overlapped: false,
      interrupted: false,
      bundleBuilt: kind === 'frame',
      ...triggerSeq !== undefined ? { triggerSeq } : {},
      actionQueue: Promise.resolve(),
      actionCounter: 0,
      realActionCount: 0,
    }
  }

  /** Called by the host plugin when DSH claims a queued user message for a turn. */
  handleInboxClaimed(message: UserMessage, turn: number): void {
    if (!this.active) return
    if (this.pendingMessageId !== null && message.id === this.pendingMessageId) {
      this.pendingMessageId = null
      this.activeEscalatedTurn = turn
      this.activeTurnStream = this.createTurnStream('frame', this.llmEscalations, this.pendingFrameDims.width, this.pendingFrameDims.height, this.pendingTriggerSeq)
      return
    }
    if (isGenuineUserMessage(message)) {
      const text = extractMessageText(message)
      if (text === undefined || text.trim().length === 0) return
      this.beginUtteranceTurn(turn)
    }
  }

  /** Start (or replace) an utterance-driven collaborative turn for a genuine user message. */
  private beginUtteranceTurn(turn: number): void {
    if (this.activeTurnStream !== null && this.activeTurnStream.rev === this.rev) {
      this.activeTurnStream.interrupted = true
    }
    this.utteranceTurns += 1
    const latest = this.frameBuffer.latest?.frame
    this.activeEscalatedTurn = turn
    this.activeTurnStream = this.createTurnStream(
      'utterance',
      this.utteranceTurns,
      latest?.width ?? this.pendingFrameDims.width,
      latest?.height ?? this.pendingFrameDims.height,
    )
    this.state = 'agent_acting'
    this.stateEpoch += 1
  }

  /** Mark the currently active turn's remaining actions as cancelled (user input takes priority). */
  private interruptActiveTurn(byMessageId?: string): boolean {
    const turnStream = this.activeTurnStream
    if (turnStream === null || turnStream.interrupted) return false
    turnStream.interrupted = true
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'turn_interrupted',
      ...byMessageId !== undefined ? { byMessageId } : {},
    })
    return true
  }

  /** Called when DSH inserts a user message into the inbox (before it is claimed for a turn). */
  handleUserMessageInserted(message: UserMessage): void {
    if (!this.active) return
    if (!isGenuineUserMessage(message)) return
    const text = extractMessageText(message)
    if (text === undefined || text.trim().length === 0) return
    this.interruptActiveTurn(message.id)
  }

  /** Resolve once a fresh frame arrives after a native snapshot request (or on timeout/abort). */
  private requestFreshSnapshot(timeoutMs = 300, signal?: AbortSignal): Promise<void> {
    if (!this.active) return Promise.resolve()
    return new Promise<void>((resolvePromise) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        this.frameWaiters.delete(wake)
        signal?.removeEventListener('abort', onAbort)
        resolvePromise()
      }
      const wake = (_frame: VisionFrame | null) => finish()
      const onAbort = () => finish()
      this.frameWaiters.add(wake)
      timer = setTimeout(finish, Math.max(1, timeoutMs))
      if (signal !== undefined) {
        if (signal.aborted) {
          finish()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        void this.backend.snapshot().catch(() => finish())
      } catch (_snapshotErr) {
        finish()
      }
    })
  }

  /**
   * DSH pre-step waterfall hook: when a genuine user message is about to enter a model step
   * during an active session, attach a chronological frame-sequence context bundle message.
   */
  async augmentPreStepMessages(
    messages: readonly UserMessage[],
    turn: number,
    signal?: AbortSignal,
  ): Promise<readonly UserMessage[]> {
    if (!this.active) return messages
    const userMessage = [...messages].reverse().find(msg => isGenuineUserMessage(msg))
    if (userMessage === undefined) return messages
    const text = extractMessageText(userMessage)
    if (text === undefined || text.trim().length === 0) return messages

    if (this.activeEscalatedTurn !== turn || this.activeTurnStream === null || this.activeTurnStream.kind !== 'utterance') {
      this.beginUtteranceTurn(turn)
    }
    const turnStream = this.activeTurnStream
    if (turnStream === null || turnStream.kind !== 'utterance' || turnStream.bundleBuilt) return messages

    if (this.backend.backendName !== 'mock') {
      await this.requestFreshSnapshot(300, signal)
    }
    if (signal?.aborted || !this.active || this.rev !== turnStream.rev || turnStream.interrupted) return messages

    const nowMs = this.logger.elapsedMs()
    let utterance: RealtimeUtterance
    try {
      utterance = this.utteranceAssembler.commitText(text, nowMs)
    } catch (_emptyUtterance) {
      return messages
    }
    const clip = this.frameBuffer.select({
      nowMs,
      windowMs: this.bundleConfig.windowMs,
      maxFrames: this.bundleConfig.maxFrames,
      includeLatestIfOld: this.bundleConfig.includeLatestIfOld,
    })
    const formatted = formatUtteranceFramePrompt({
      goal: this.goal,
      utterance,
      entries: clip.entries,
      recentActions: this.recentActions,
      turn,
      spanMs: clip.spanMs,
      fallbackWidth: this.pendingFrameDims.width,
      fallbackHeight: this.pendingFrameDims.height,
    })
    const refs = await this.saveFrameAttachments(clip.entries, `realtime-${this.runId}-${utterance.id}`, false)
    if (signal?.aborted || !this.active || this.rev !== turnStream.rev) return messages

    const content: ContentBlock[] = [{ type: 'text', text: formatted.headerText }]
    for (let idx = 0; idx < clip.entries.length; idx += 1) {
      const label = formatted.frameLabels[idx]
      if (label !== undefined) content.push({ type: 'text', text: label })
      const ref = refs[idx]
      if (ref !== undefined) content.push({ type: 'image', attachment: ref })
    }
    content.push({ type: 'text', text: formatted.footerText })

    const latestFrame = clip.entries[clip.entries.length - 1]?.frame
    turnStream.frameWidth = latestFrame?.width ?? formatted.latestWidth
    turnStream.frameHeight = latestFrame?.height ?? formatted.latestHeight
    if (latestFrame !== undefined) {
      turnStream.triggerSeq = latestFrame.seq
      this.pendingTriggerSeq = latestFrame.seq
      turnStream.frameSrc = { x: latestFrame.srcX, y: latestFrame.srcY, w: latestFrame.srcW, h: latestFrame.srcH }
      this.pendingFrameSrc = turnStream.frameSrc
    }
    this.pendingFrameDims = { width: turnStream.frameWidth, height: turnStream.frameHeight }
    turnStream.bundleBuilt = true
    turnStream.utteranceId = utterance.id
    this.framesBundled += clip.entries.length
    this.logger.append({
      t_ms: nowMs,
      run: this.runId,
      rev: this.rev,
      event: 'user_utterance',
      id: utterance.id,
      modality: utterance.modality,
      text: utterance.text,
      turn,
      frameSeqs: clip.entries.map(entry => entry.frame.seq),
      frameOffsetsMs: clip.entries.map(entry => entry.tOffsetMs),
      frameCount: clip.entries.length,
      spanMs: clip.spanMs,
    })
    const firstSeq = clip.entries[0]?.frame.seq
    const lastSeq = clip.entries[clip.entries.length - 1]?.frame.seq
    const summary = `User utterance ${utterance.id} (${utterance.modality}) + ${clip.entries.length} frame(s) [${firstSeq ?? '-'}..${lastSeq ?? '-'}]`
    const contextMessage = buildRealtimeUserMessage(content, summary, 'realtime-utterance')
    return [...messages, contextMessage]
  }

  /** Save JPEG attachments for a frame clip in chronological order; optionally swallow per-frame errors. */
  private async saveFrameAttachments(
    entries: readonly FrameClipEntry[],
    namePrefix: string,
    throwOnError: boolean,
  ): Promise<Array<ImageAttachmentRef | undefined>> {
    if (this.attachments === undefined) return entries.map(() => undefined)
    const refs: Array<ImageAttachmentRef | undefined> = []
    for (const entry of entries) {
      try {
        const ref = await this.attachments.saveImage({
          data: Buffer.from(entry.frame.jpegBase64, 'base64'),
          mediaType: 'image/jpeg',
          name: `${namePrefix}-f${entry.frame.seq}.jpg`,
        })
        refs.push(ref)
      } catch (error: unknown) {
        if (throwOnError) throw error
        const msg = error instanceof Error ? error.message : String(error)
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: this.rev,
          event: 'error',
          message: `Failed to save frame attachment (seq ${entry.frame.seq}): ${msg}`,
        })
        refs.push(undefined)
      }
    }
    return refs
  }

  /** Called by the host plugin if DSH discards our queued wakeup message before claiming it. */
  handleInboxDiscarded(message: UserMessage): void {
    if (!this.active) return
    if (this.pendingMessageId !== null && message.id === this.pendingMessageId) {
      this.pendingMessageId = null
      void this.finish('stopped', 'wakeup_message_discarded')
    }
  }

  /**
   * Called synchronously by DSH's `agent/assistant-stream` hook on every live stream frame.
   * Parses complete action lines immediately on `\n` and dispatches to native `SendInput`
   * BEFORE the LLM stream completes.
   */
  handleAssistantStream(frame: AssistantStreamFrame): void {
    if (!this.active) return
    if (this.activeEscalatedTurn === null) return
    const turnStream = this.activeTurnStream
    if (turnStream === null || turnStream.rev !== this.rev) return

    if (frame.type === 'start') {
      if (frame.turn === this.activeEscalatedTurn) {
        turnStream.attemptId = frame.attemptId
        turnStream.streamEnded = false
      }
      return
    }

    if (turnStream.attemptId === undefined || frame.attemptId !== turnStream.attemptId) return

    if (frame.type === 'chunk') {
      if (frame.chunk.type === 'text-delta' && frame.chunk.text.length > 0) {
        if (turnStream.firstTokenMs === undefined) {
          turnStream.firstTokenMs = this.logger.elapsedMs()
        }
        const events = turnStream.parser.push(frame.chunk.text)
        this.processParsedEvents(turnStream, events)
      }
      return
    }

    if (frame.type === 'end') {
      turnStream.streamEnded = true
      const streamEndMs = this.logger.elapsedMs()
      if (frame.outcome.kind === 'committed') {
        const trailing = turnStream.parser.finish()
        this.processParsedEvents(turnStream, trailing)
      }
      this.logger.append({
        t_ms: streamEndMs,
        run: this.runId,
        rev: turnStream.rev,
        event: 'stream_end',
        turnIndex: turnStream.turnIndex,
        ...turnStream.firstTokenMs !== undefined ? { firstTokenMs: turnStream.firstTokenMs } : {},
        ...turnStream.firstActionDispatchedMs !== undefined ? { firstActionDispatchedMs: turnStream.firstActionDispatchedMs } : {},
        streamEndMs,
        overlapped: turnStream.overlapped,
      })

      const settledRev = turnStream.rev
      const settledOutcome = frame.outcome.kind
      if (settledOutcome === 'abandoned') {
        void turnStream.actionQueue.finally(() => {
          if (!this.active || this.rev !== settledRev || this.activeTurnStream !== turnStream) return
          void this.finish('stopped', 'assistant_stream_abandoned')
        })
      }
      // A committed attempt end may be a transient failed attempt (e.g. IMAGE_OFFLOAD_REQUIRED
      // triggers an automatic offload + retry inside the same DSH turn). Keep the active turn
      // alive and let handleTurnEnd(turn/end) be the single authority for completion/LOOK/resume.
    }
  }

  /** Called when DSH appends `turn/end` to this agent's session log (catches user Stop & model errors). */
  handleTurnEnd(turn: number, reasonKind: string, errorMessage?: string): void {
    if (!this.active) return
    if (reasonKind === 'aborted') {
      void this.finish('stopped', 'user_cancelled')
      return
    }
    if (this.activeEscalatedTurn === null || turn !== this.activeEscalatedTurn) return

    if (reasonKind === 'error') {
      const msg = errorMessage ?? 'DSH model turn failed'
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: this.rev,
        event: 'error',
        message: msg,
      })
      this.activeEscalatedTurn = null
      this.activeTurnStream = null
      this.pendingMessageId = null
      if (msg.includes('does not support image') || msg.includes('UNSUPPORTED_CONTENT')) {
        void this.finish('error', msg)
        return
      }
      this.state = 'watching'
      this.drainPendingLatestFrame()
      return
    }

    const turnStream = this.activeTurnStream
    if (turnStream === null) {
      this.activeEscalatedTurn = null
      this.pendingMessageId = null
      if (this.state === 'agent_acting') {
        this.state = 'watching'
        this.drainPendingLatestFrame()
      }
      return
    }
    // Completed / blocked / max-tokens turn: after its action queue settles, either finish (DONE),
    // honor a coalesced LOOK request, or resume watching. This also covers DSH internal retries
    // (e.g. image-offload retry) that emit multiple assistant attempts within one DSH turn.
    void turnStream.actionQueue.finally(() => {
      if (!this.active || this.activeTurnStream !== turnStream) return
      if (turnStream.doneReason !== undefined) {
        void this.finish('completed', turnStream.doneReason)
        return
      }
      this.settleTurnAfterActions(turnStream)
    })
  }

  /** Finalize a finished turn: complete, honor coalesced LOOK request, or resume Jev watching. */
  private settleTurnAfterActions(turnStream: ActiveTurnStream): void {
    if (!this.active || this.activeTurnStream !== turnStream) return
    this.activeEscalatedTurn = null
    this.activeTurnStream = null
    const look = turnStream.lookRequest
    if (look !== undefined && !turnStream.interrupted) {
      void this.escalateModelLook(look, turnStream.rev, turnStream.triggerSeq)
      return
    }
    if (this.state === 'agent_acting') {
      this.state = 'watching'
      this.drainPendingLatestFrame()
    }
  }

  /** Model-initiated LOOK action: capture a fresh frame sequence bypassing Jev and wake the Agent directly. */
  private async escalateModelLook(
    request: { readonly count?: number; readonly spanMs?: number },
    rev: number,
    afterSeq?: number,
  ): Promise<void> {
    if (!this.active || this.rev !== rev) return
    const count = clampInt(request.count ?? this.bundleConfig.maxFrames, 1, 12)
    const spanMs = clampInt(request.spanMs ?? this.bundleConfig.windowMs, 50, 10000)
    if (this.llmEscalations >= this.maxEscalatedTurns) {
      await this.finish('stopped', `max escalated turns (${this.maxEscalatedTurns}) reached`)
      return
    }
    this.state = 'agent_acting'
    this.stateEpoch += 1
    const epoch = this.stateEpoch
    this.lookRequests += 1
    const startedMs = Date.now()
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'look_request',
      trigger: 'action',
      count,
      spanMs,
      fresh: true,
      ...afterSeq !== undefined ? { afterSeq } : {},
    })

    if (this.backend.backendName !== 'mock') {
      await this.requestFreshSnapshot(300)
    }
    if (!this.active || this.rev !== rev || this.stateEpoch !== epoch) return

    const nowMs = this.logger.elapsedMs()
    const clip = this.frameBuffer.select({
      nowMs,
      windowMs: spanMs,
      maxFrames: count,
      includeLatestIfOld: true,
      ...afterSeq !== undefined ? { afterSeq } : {},
    })
    let entries: readonly FrameClipEntry[] = clip.entries
    let spanMsUsed = clip.spanMs
    if (entries.length === 0) {
      const latest = this.frameBuffer.latest
      if (latest === undefined) {
        if (this.stateEpoch === epoch) {
          this.state = 'watching'
          this.drainPendingLatestFrame()
        }
        return
      }
      entries = [{ frame: latest.frame, tMs: latest.tMs, tOffsetMs: latest.tMs - nowMs }]
      spanMsUsed = 0
    }

    if (this.attachments === undefined) {
      await this.finish('error', 'DSH attachments service is unavailable; cannot send image frames to the active Agent.')
      return
    }
    const turnIndex = this.llmEscalations + 1
    let refs: Array<ImageAttachmentRef | undefined>
    try {
      refs = await this.saveFrameAttachments(entries, `realtime-${this.runId}-look-t${turnIndex}`, true)
    } catch (error: unknown) {
      if (!this.active || this.rev !== rev || this.stateEpoch !== epoch) return
      const msg = error instanceof Error ? error.message : String(error)
      await this.finish('error', `Failed to save vision frame attachment: ${msg}`)
      return
    }
    if (!this.active || this.rev !== rev || this.stateEpoch !== epoch) return
    if (refs.some(ref => ref === undefined)) {
      await this.finish('error', 'Failed to save one or more vision frame attachments.')
      return
    }

    const formatted = formatRealtimeFramePrompt({
      goal: this.goal,
      entries,
      recentActions: this.recentActions,
      turnIndex,
      spanMs: spanMsUsed,
    })
    const content: ContentBlock[] = [{ type: 'text', text: formatted.headerText }]
    for (let idx = 0; idx < entries.length; idx += 1) {
      const label = formatted.frameLabels[idx]
      if (label !== undefined) content.push({ type: 'text', text: label })
      const ref = refs[idx]
      if (ref !== undefined) content.push({ type: 'image', attachment: ref })
    }
    content.push({ type: 'text', text: formatted.footerText })

    const firstSeq = entries[0]?.frame.seq
    const lastSeq = entries[entries.length - 1]?.frame.seq
    const latestLookFrame = entries[entries.length - 1]?.frame
    const summary = `Realtime look frames #${firstSeq}..#${lastSeq} (${entries.length} frame(s)) -> model LOOK`
    const wakeupMessage = buildRealtimeUserMessage(content, summary, 'realtime-vision')
    const selection = this.agent.model.current()
    const modelLabel = selection !== undefined ? `${selection.provider}/${selection.model}` : undefined
    const waitedMs = Date.now() - startedMs
    this.llmEscalations = turnIndex
    this.pendingMessageId = wakeupMessage.id
    this.pendingFrameDims = { width: formatted.latestWidth, height: formatted.latestHeight }
    if (latestLookFrame !== undefined) this.pendingFrameSrc = { x: latestLookFrame.srcX, y: latestLookFrame.srcY, w: latestLookFrame.srcW, h: latestLookFrame.srcH }
    if (lastSeq !== undefined) this.pendingTriggerSeq = lastSeq
    this.framesBundled += entries.length
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'look_ready',
      trigger: 'action',
      frameSeqs: entries.map(entry => entry.frame.seq),
      frameCount: entries.length,
      spanMs: spanMsUsed,
      waitedMs,
    })
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'llm_escalate',
      seq: lastSeq ?? 0,
      turnIndex,
      ...modelLabel !== undefined ? { model: modelLabel } : {},
      trigger: 'model_look',
      frameSeqs: entries.map(entry => entry.frame.seq),
      frameCount: entries.length,
      spanMs: spanMsUsed,
    })
    try {
      this.agent.followup(wakeupMessage)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      await this.finish('error', `Failed to wake DSH Agent: ${msg}`)
    }
  }

  /** Tool-triggered look: return a fresh chronological frame sequence from this active session. */
  async look(options: RealtimeLookOptions = {}): Promise<RealtimeLookResult> {
    const count = clampInt(options.count ?? this.bundleConfig.maxFrames, 1, 12)
    const spanMs = clampInt(options.spanMs ?? this.bundleConfig.windowMs, 50, 10000)
    const fresh = options.fresh ?? true
    const afterSeq = options.afterSeq !== undefined && Number.isFinite(options.afterSeq)
      ? Math.floor(options.afterSeq)
      : undefined
    const startedMs = Date.now()
    this.lookRequests += 1
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'look_request',
      trigger: 'tool',
      count,
      spanMs,
      fresh,
      ...afterSeq !== undefined ? { afterSeq } : {},
    })
    if (!this.active) {
      return {
        ok: false,
        source: 'session',
        fresh,
        frameCount: 0,
        spanMs: 0,
        latestWidth: 0,
        latestHeight: 0,
        frames: [],
        message: 'Realtime session is no longer active.',
      }
    }
    if (fresh && this.backend.backendName !== 'mock') {
      await this.requestFreshSnapshot(300)
    }
    if (!this.active) {
      return {
        ok: false,
        source: 'session',
        fresh,
        frameCount: 0,
        spanMs: 0,
        latestWidth: 0,
        latestHeight: 0,
        frames: [],
        message: 'Realtime session ended while capturing frames.',
      }
    }
    const nowMs = this.logger.elapsedMs()
    const clip = this.frameBuffer.select({
      nowMs,
      windowMs: spanMs,
      maxFrames: count,
      includeLatestIfOld: true,
      ...afterSeq !== undefined ? { afterSeq } : {},
    })
    const entries = clip.entries
    if (entries.length === 0) {
      return {
        ok: false,
        source: 'session',
        fresh,
        frameCount: 0,
        spanMs: 0,
        latestWidth: 0,
        latestHeight: 0,
        frames: [],
        message: 'No frames available for this look request.',
      }
    }
    const refs = await this.saveFrameAttachments(entries, `realtime-${this.runId}-look-tool`, false)
    const waitedMs = Date.now() - startedMs
    this.framesBundled += entries.length
    const latest = entries[entries.length - 1]!.frame
    this.pendingFrameDims = { width: latest.width, height: latest.height }
    this.pendingFrameSrc = { x: latest.srcX, y: latest.srcY, w: latest.srcW, h: latest.srcH }
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'look_ready',
      trigger: 'tool',
      frameSeqs: entries.map(entry => entry.frame.seq),
      frameCount: entries.length,
      spanMs: clip.spanMs,
      waitedMs,
    })
    const frames: RealtimeLookFrame[] = entries.map((entry, idx) => ({
      seq: entry.frame.seq,
      tOffsetMs: entry.tOffsetMs,
      width: entry.frame.width,
      height: entry.frame.height,
      changedBlockRatio: entry.frame.changedBlockRatio,
      reason: entry.frame.reason,
      ...refs[idx] !== undefined ? { attachment: refs[idx] } : {},
    }))
    return {
      ok: true,
      source: 'session',
      fresh,
      frameCount: frames.length,
      spanMs: clip.spanMs,
      latestWidth: latest.width,
      latestHeight: latest.height,
      frames,
    }
  }

  /** Immediately stop watching, invalidate queued actions, and halt native capture. */
  async stop(reason: string = 'manual_stop'): Promise<RealtimeSessionStats> {
    await this.finish('stopped', reason)
    return this.getStats()
  }

  private handleMetrics(metrics: VisionMetrics): void {
    if (!this.active) return
    this.framesCaptured = metrics.captured
    this.framesDroppedStatic = metrics.droppedStatic
    this.lastAdaptiveFps = metrics.adaptiveFps
    this.lastMotionRate = metrics.motionRate
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'metrics',
      backend: metrics.backend,
      captured: metrics.captured,
      droppedStatic: metrics.droppedStatic,
      emitted: metrics.emitted,
      motionRate: metrics.motionRate,
      adaptiveFps: metrics.adaptiveFps,
    })
  }

  private handleBackendError(message: string): void {
    if (!this.active) return
    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'error',
      message,
    })
  }

  private handleIncomingFrame(frame: VisionFrame): void {
    if (!this.active) return
    const arrivedMs = this.logger.elapsedMs()
    this.frameBuffer.push(frame, arrivedMs)
    const isSnapshotFrame = frame.reason === 'snapshot'
    if (this.frameWaiters.size > 0) {
      const waiters = [...this.frameWaiters]
      this.frameWaiters.clear()
      for (const wake of waiters) wake(frame)
    }
    this.framesEmitted += 1
    this.lastAdaptiveFps = frame.adaptiveFps
    this.lastMotionRate = frame.motionRate

    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: this.rev,
      event: 'frame_emitted',
      seq: frame.seq,
      width: frame.width,
      height: frame.height,
      dirtyRatio: frame.dirtyRatio,
      changedBlockRatio: frame.changedBlockRatio,
      motionRate: frame.motionRate,
      adaptiveFps: frame.adaptiveFps,
      jpegBytes: frame.jpegBytes,
      reason: frame.reason,
    })

    // Explicit snapshot frames serve look/utterance requests; never let Jev or backpressure consume them.
    if (isSnapshotFrame) return

    if (this.state !== 'watching') {
      if (this.pendingLatestFrame !== null) {
        this.framesDroppedBackpressure += 1
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: this.rev,
          event: 'frame_dropped_backpressure',
          seq: frame.seq,
          replacedSeq: this.pendingLatestFrame.seq,
        })
      }
      this.pendingLatestFrame = frame
      return
    }

    void this.processFrameThroughJev(frame)
  }

  private drainPendingLatestFrame(): void {
    if (!this.active || this.state !== 'watching') return
    if (this.pendingLatestFrame === null) return
    const latest = this.pendingLatestFrame
    this.pendingLatestFrame = null
    void this.processFrameThroughJev(latest)
  }

  private async processFrameThroughJev(frame: VisionFrame): Promise<void> {
    if (!this.active) return
    const myRev = this.rev
    this.state = 'jev_in_flight'
    this.stateEpoch += 1
    const jevEpoch = this.stateEpoch
    this.jevCalls += 1

    let result
    try {
      result = await this.jevRouter.decide(
        {
          goal: this.goal,
          frame,
          elapsedS: (Date.now() - this.startedAtMs) / 1000,
          recentActions: this.recentActions,
          escalatedTurns: this.llmEscalations,
        },
        this.abortController.signal,
      )
    } catch (error: unknown) {
      if (!this.active || this.rev !== myRev || this.stateEpoch !== jevEpoch || this.abortController.signal.aborted) return
      const msg = error instanceof Error ? error.message : String(error)
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: myRev,
        event: 'error',
        message: `Jev failed: ${msg}`,
      })
      this.state = 'watching'
      this.drainPendingLatestFrame()
      return
    }

    if (!this.active || this.rev !== myRev || this.stateEpoch !== jevEpoch) return

    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: myRev,
      event: 'jev_decision',
      seq: frame.seq,
      router: this.jevRouter.name,
      decision: result.decision,
      duration_ms: result.durationMs,
      reason: result.reason,
      ...result.fallback === true ? { fallback: true } : {},
      ...result.confidence !== undefined ? { confidence: result.confidence } : {},
      ...result.labelMass !== undefined ? { labelMass: result.labelMass } : {},
    })

    if (result.decision === 'IGNORE') {
      this.jevIgnoreCount += 1
      this.state = 'watching'
      this.drainPendingLatestFrame()
      return
    }

    if (result.decision === 'WAIT') {
      this.jevWaitCount += 1
      this.state = 'watching'
      this.drainPendingLatestFrame()
      return
    }

    // Decision === 'ACT' -> wake DSH's OWN Agent with the visual keyframe!
    this.jevActCount += 1
    if (this.llmEscalations >= this.maxEscalatedTurns) {
      await this.finish('stopped', `max escalated turns (${this.maxEscalatedTurns}) reached`)
      return
    }

    this.state = 'agent_acting'
    this.stateEpoch += 1
    const actEpoch = this.stateEpoch
    const turnIndex = this.llmEscalations + 1

    const clip = this.frameBuffer.select({
      nowMs: this.logger.elapsedMs(),
      endSeq: frame.seq,
      windowMs: this.bundleConfig.windowMs,
      maxFrames: this.bundleConfig.maxFrames,
      includeLatestIfOld: true,
    })
    const entries: readonly FrameClipEntry[] = clip.entries.length > 0
      ? clip.entries
      : [{ frame, tMs: this.logger.elapsedMs(), tOffsetMs: 0 }]

    if (this.attachments === undefined) {
      await this.finish('error', 'DSH attachments service is unavailable; cannot send image frames to the active Agent.')
      return
    }

    let refs: Array<ImageAttachmentRef | undefined>
    try {
      refs = await this.saveFrameAttachments(entries, `realtime-${this.runId}-t${turnIndex}`, true)
    } catch (error: unknown) {
      if (!this.active || this.rev !== myRev || this.stateEpoch !== actEpoch) return
      const msg = error instanceof Error ? error.message : String(error)
      await this.finish('error', `Failed to save vision frame attachment: ${msg}`)
      return
    }
    if (!this.active || this.rev !== myRev || this.stateEpoch !== actEpoch) return
    if (refs.some(ref => ref === undefined)) {
      await this.finish('error', 'Failed to save one or more vision frame attachments.')
      return
    }

    const formatted = formatRealtimeFramePrompt({
      goal: this.goal,
      entries,
      recentActions: this.recentActions,
      turnIndex,
      spanMs: clip.spanMs,
    })
    const content: ContentBlock[] = [{ type: 'text', text: formatted.headerText }]
    for (let idx = 0; idx < entries.length; idx += 1) {
      const label = formatted.frameLabels[idx]
      if (label !== undefined) content.push({ type: 'text', text: label })
      const ref = refs[idx]
      if (ref !== undefined) content.push({ type: 'image', attachment: ref })
    }
    content.push({ type: 'text', text: formatted.footerText })

    const firstSeq = entries[0]?.frame.seq ?? frame.seq
    const lastSeq = entries[entries.length - 1]?.frame.seq ?? frame.seq
    const latestActFrame = entries[entries.length - 1]?.frame ?? frame
    const summary = `Realtime keyframes #${firstSeq}..#${lastSeq} (${entries.length} frame(s)) -> Jev ACT`
    const wakeupMessage = buildRealtimeUserMessage(content, summary, 'realtime-vision')

    const selection = this.agent.model.current()
    const modelLabel = selection !== undefined ? `${selection.provider}/${selection.model}` : undefined
    this.llmEscalations = turnIndex
    this.pendingMessageId = wakeupMessage.id
    this.pendingFrameDims = { width: formatted.latestWidth, height: formatted.latestHeight }
    this.pendingFrameSrc = { x: latestActFrame.srcX, y: latestActFrame.srcY, w: latestActFrame.srcW, h: latestActFrame.srcH }
    this.pendingTriggerSeq = frame.seq
    this.framesBundled += entries.length

    this.logger.append({
      t_ms: this.logger.elapsedMs(),
      run: this.runId,
      rev: myRev,
      event: 'llm_escalate',
      seq: frame.seq,
      turnIndex,
      ...modelLabel !== undefined ? { model: modelLabel } : {},
      trigger: 'jev_act',
      frameSeqs: entries.map(entry => entry.frame.seq),
      frameCount: entries.length,
      spanMs: clip.spanMs,
    })

    try {
      this.agent.followup(wakeupMessage)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      await this.finish('error', `Failed to wake DSH Agent: ${msg}`)
    }
  }

  private processParsedEvents(
    turnStream: ActiveTurnStream,
    events: ReturnType<StreamingVisionActionParser['push']>,
  ): void {
    for (const ev of events) {
      if (!this.active || this.rev !== turnStream.rev) return
      if (turnStream.interrupted && ev.kind === 'action') continue

      if (ev.kind === 'begin') {
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: turnStream.rev,
          a: ev.actionId,
          event: 'action_begin',
          name: ev.name,
        })
        continue
      }

      if (ev.kind === 'end') {
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: turnStream.rev,
          a: ev.actionId,
          event: 'action_end',
          name: ev.name,
        })
        continue
      }

      if (ev.kind === 'error') {
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: turnStream.rev,
          event: 'error',
          message: `Action protocol error (${ev.code}): ${ev.message}`,
        })
        continue
      }

      if (ev.kind === 'action') {
        const action = ev.action
        const actionId = ev.actionId
        const seqIndex = ev.index
        const detail = describeVisionAction(action)
        const dispatchedWhileStreaming = !turnStream.streamEnded
        if (dispatchedWhileStreaming) {
          turnStream.overlapped = true
          this.overlappedActionCount += 1
        }
        if (turnStream.firstActionDispatchedMs === undefined) {
          turnStream.firstActionDispatchedMs = this.logger.elapsedMs()
        }

        if (action.op === 'done') {
          turnStream.doneReason = action.reason
          this.actionsDispatched += 1
          this.actionsSucceeded += 1
          this.recentActions.push(detail)
          this.logger.append({
            t_ms: this.logger.elapsedMs(),
            run: this.runId,
            rev: turnStream.rev,
            a: actionId,
            event: 'action_dispatched',
            i: seqIndex,
            op: 'done',
            detail,
            streamEnded: turnStream.streamEnded,
          })
          continue
        }

        if (action.op === 'skip') {
          this.logger.append({
            t_ms: this.logger.elapsedMs(),
            run: this.runId,
            rev: turnStream.rev,
            a: actionId,
            event: 'action_dispatched',
            i: seqIndex,
            op: 'skip',
            detail,
            streamEnded: turnStream.streamEnded,
          })
          continue
        }

        if (action.op === 'look') {
          turnStream.lookRequest = {
            ...action.count !== undefined ? { count: action.count } : {},
            ...action.spanMs !== undefined ? { spanMs: action.spanMs } : {},
          }
          this.logger.append({
            t_ms: this.logger.elapsedMs(),
            run: this.runId,
            rev: turnStream.rev,
            a: actionId,
            event: 'action_dispatched',
            i: seqIndex,
            op: 'look',
            detail,
            streamEnded: turnStream.streamEnded,
          })
          continue
        }

        // Prevent traditional CUA-style WAIT(4000ms) calls from freezing the realtime loop:
        // - Standalone WAIT before any real click/key becomes an instant 0ms SKIP;
        // - Post-click/inter-click WAIT is hard-clamped to <= 120ms.
        if (action.op === 'wait') {
          if (turnStream.realActionCount === 0) {
            this.logger.append({
              t_ms: this.logger.elapsedMs(),
              run: this.runId,
              rev: turnStream.rev,
              a: actionId,
              event: 'action_dispatched',
              i: seqIndex,
              op: 'skip',
              detail: `SKIP(clamped standalone ${detail})`,
              streamEnded: turnStream.streamEnded,
            })
            continue
          }
          const clampedMs = Math.min(action.ms, 120)
          const clampedAction: VisionAction = { op: 'wait', ms: clampedMs }
          this.enqueueNativeAction(
            turnStream,
            actionId,
            seqIndex,
            clampedAction,
            describeVisionAction(clampedAction),
            turnStream.streamEnded,
          )
          continue
        }

        turnStream.realActionCount += 1
        this.enqueueNativeAction(turnStream, actionId, seqIndex, action, detail, turnStream.streamEnded)
      }
    }
  }

  /** Dispatch one action through the CUA executor when eligible, falling back to native SendInput on refusal/failure. */
  private async executeActionRouted(
    nativeId: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
    space: ActionCoordinateSpace,
    frameSrc?: FrameSrcRect,
  ): Promise<{ readonly result: VisionActionExecutionResult; readonly executor: 'cua' | 'native'; readonly fallbackReason?: string }> {
    const cua = this.cuaExecutor
    if (cua !== undefined) {
      const decision = cua.route(action)
      if (decision.useCua) {
        const cuaResult = await cua.execute(nativeId, action, space, frameSrc)
        if (cuaResult.ok) {
          this.cuaActions += 1
          return { result: cuaResult, executor: 'cua' }
        }
        this.cuaFallbacks += 1
        const fallbackReason = cuaResult.code ?? cuaResult.error ?? 'cua_failed'
        const nativeResult = await this.backend.executeAction(nativeId, action, space)
        this.nativeActions += 1
        return { result: nativeResult, executor: 'native', fallbackReason }
      }
      const nativeResult = await this.backend.executeAction(nativeId, action, space)
      this.nativeActions += 1
      return {
        result: nativeResult,
        executor: 'native',
        ...decision.reason !== undefined ? { fallbackReason: decision.reason } : {},
      }
    }
    const nativeResult = await this.backend.executeAction(nativeId, action, space)
    this.nativeActions += 1
    return { result: nativeResult, executor: 'native' }
  }

  private enqueueNativeAction(
    turnStream: ActiveTurnStream,
    actionId: string,
    seqIndex: number,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
    detail: string,
    streamEndedAtParse: boolean,
  ): void {
    const myRev = turnStream.rev
    turnStream.actionCounter += 1
    const nativeId = `${this.runId}-t${turnStream.turnIndex}-${actionId}-${seqIndex}`

    turnStream.actionQueue = turnStream.actionQueue.then(async () => {
      if (!this.active || this.rev !== myRev || turnStream.interrupted) return
      this.actionsDispatched += 1
      this.logger.append({
        t_ms: this.logger.elapsedMs(),
        run: this.runId,
        rev: myRev,
        a: actionId,
        event: 'action_dispatched',
        i: seqIndex,
        op: action.op,
        detail,
        streamEnded: streamEndedAtParse,
      })

      try {
        const space: ActionCoordinateSpace = {
          refWidth: turnStream.frameWidth,
          refHeight: turnStream.frameHeight,
        }
        const routed = await this.executeActionRouted(nativeId, action, space, turnStream.frameSrc)
        const execResult = routed.result
        if (!this.active || this.rev !== myRev) return
        if (execResult.ok) {
          this.actionsSucceeded += 1
          this.recentActions.push(`${detail} @${Math.round((Date.now() - this.startedAtMs) / 100) / 10}s`)
        }
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: myRev,
          a: actionId,
          event: 'action_done',
          i: seqIndex,
          op: action.op,
          ok: execResult.ok,
          executor: routed.executor,
          ...routed.fallbackReason !== undefined ? { fallbackReason: routed.fallbackReason } : {},
          ...execResult.pxX !== undefined ? { pxX: execResult.pxX } : {},
          ...execResult.pxY !== undefined ? { pxY: execResult.pxY } : {},
          ...execResult.actualX !== undefined ? { actualX: execResult.actualX } : {},
          ...execResult.actualY !== undefined ? { actualY: execResult.actualY } : {},
          ...execResult.error !== undefined ? { error: execResult.error } : {},
        })
      } catch (error: unknown) {
        if (!this.active || this.rev !== myRev) return
        const errMsg = error instanceof Error ? error.message : String(error)
        this.logger.append({
          t_ms: this.logger.elapsedMs(),
          run: this.runId,
          rev: myRev,
          a: actionId,
          event: 'action_done',
          i: seqIndex,
          op: action.op,
          ok: false,
          error: errMsg,
        })
      }
    })
  }

  private async finish(
    finalState: 'completed' | 'stopped' | 'timed_out' | 'error',
    reason: string,
  ): Promise<void> {
    if (!this.active && this.endReason !== undefined) return
    this.active = false
    this.rev += 1
    this.state = finalState
    this.endReason = reason
    this.pendingLatestFrame = null
    this.pendingMessageId = null
    this.pendingTriggerSeq = undefined
    if (this.activeTurnStream !== null) this.activeTurnStream.interrupted = true
    this.activeEscalatedTurn = null
    this.activeTurnStream = null
    this.utteranceAssembler.reset()
    if (this.frameWaiters.size > 0) {
      const waiters = [...this.frameWaiters]
      this.frameWaiters.clear()
      for (const wake of waiters) wake(null)
    }

    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
    this.abortController.abort(new RealtimeError(reason, 'EXECUTION_INTERRUPTED'))

    for (const dispose of this.disposers) {
      try {
        dispose()
      } catch (_disposeErr) {
        // Ignore cleanup errors.
      }
    }
    this.disposers.length = 0

    try {
      await this.backend.stop()
    } catch (_stopErr) {
      // Ignore native stop errors on teardown.
    }

    const tMs = this.logger.elapsedMs()
    if (finalState === 'completed') {
      this.logger.append({ t_ms: tMs, run: this.runId, rev: this.rev, event: 'completed', reason })
    } else if (finalState === 'error') {
      this.logger.append({ t_ms: tMs, run: this.runId, rev: this.rev, event: 'error', message: reason })
    } else {
      this.logger.append({ t_ms: tMs, run: this.runId, rev: this.rev, event: 'stopped', reason })
    }

    const finalStats = this.getStats()
    this.logger.appendSummary(finalStats)
    if (this.onSessionEnded !== undefined) {
      try {
        this.onSessionEnded(finalStats)
      } catch (_cbErr) {
        // Ignore callback errors.
      }
    }
  }
}

/**
 * Coordinates active `RealtimeVisionSession` instances across DSH Agents inside the `realtime` preset
 * and wires DSH's native `agent/inbox/claimed`, `agent/assistant-stream`, `session/event`, and `agent/disposed` hooks.
 */
export class RealtimeAgentCoordinator {
  private readonly sessions = new Map<string, RealtimeVisionSession>()
  private readonly lastStats = new Map<string, RealtimeSessionStats>()

  /** Attach Cordis listeners inside the `realtime` preset scope. */
  attach(ctx: Context): () => void {
    const offs: Array<() => void> = []

    offs.push(ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      this.sessions.get(agent.id)?.handleUserMessageInserted(message)
    }))

    offs.push(ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      this.sessions.get(agent.id)?.handleInboxClaimed(message, turn)
    }))

    offs.push(ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      this.sessions.get(agent.id)?.handleInboxDiscarded(message)
    }))

    offs.push(ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const session = this.sessions.get(agent.id)
      if (session === undefined) return decision
      const augmented = await session.augmentPreStepMessages(decision.messages, turn, signal)
      if (augmented === decision.messages) return decision
      return { ...decision, messages: [...augmented] }
    }))

    offs.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      this.sessions.get(agent.id)?.handleAssistantStream(frame)
    }))

    offs.push(ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') {
        const reason = event.data.reason
        const errorMsg = reason.kind === 'error' ? reason.error.message : undefined
        this.sessions.get(session.id)?.handleTurnEnd(event.data.turn, reason.kind, errorMsg)
      }
    }))

    offs.push(ctx.on('agent/disposed', ({ agent }) => {
      const active = this.sessions.get(agent.id)
      if (active !== undefined) {
        this.sessions.delete(agent.id)
        void active.stop('agent_disposed')
      }
    }))

    return () => {
      for (const off of offs) {
        try {
          off()
        } catch (_offErr) {
          // Ignore.
        }
      }
      for (const session of this.sessions.values()) {
        void session.stop('plugin_unloaded')
      }
      this.sessions.clear()
    }
  }

  /** Start (or replace) a realtime vision stream for the given Agent. */
  async startSession(options: StartRealtimeVisionOptions): Promise<RealtimeSessionStats> {
    const prev = this.sessions.get(options.agent.id)
    if (prev !== undefined) {
      this.sessions.delete(options.agent.id)
      await prev.stop('replaced_by_new_watch')
    }

    const session = new RealtimeVisionSession({
      ...options,
      onSessionEnded: (stats) => {
        this.lastStats.set(options.agent.id, stats)
        if (this.sessions.get(options.agent.id) === session) {
          this.sessions.delete(options.agent.id)
        }
        options.onSessionEnded?.(stats)
      },
    })

    this.sessions.set(options.agent.id, session)
    try {
      await session.start()
    } catch (error: unknown) {
      if (this.sessions.get(options.agent.id) === session) {
        this.sessions.delete(options.agent.id)
      }
      await session.stop('start_failed')
      throw error
    }
    return session.getStats()
  }

  /** Stop the active realtime vision stream for the given Agent. */
  async stopSession(agentId: string, reason: string = 'user_requested_stop'): Promise<RealtimeSessionStats | null> {
    const active = this.sessions.get(agentId)
    if (active === undefined) return this.lastStats.get(agentId) ?? null
    this.sessions.delete(agentId)
    const stats = await active.stop(reason)
    this.lastStats.set(agentId, stats)
    return stats
  }

  /** Inspect live or most recent stats for the given Agent. */
  getStatus(agentId: string): RealtimeSessionStats | null {
    const active = this.sessions.get(agentId)
    if (active !== undefined) return active.getStats()
    return this.lastStats.get(agentId) ?? null
  }

  /** Capture frames on demand for the given Agent if a realtime session is active; null when none. */
  async look(agentId: string, options: RealtimeLookOptions = {}): Promise<RealtimeLookResult | null> {
    const active = this.sessions.get(agentId)
    if (active === undefined) return null
    return active.look(options)
  }

  /** Whether the given Agent is currently executing an escalated `[REALTIME_FRAME]` turn. */
  isEscalatedTurnActive(agentId: string): boolean {
    return this.sessions.get(agentId)?.isInEscalatedTurn() === true
  }
}

function isOptionalAttachments(value: unknown): value is OptionalAttachmentsService {
  return value !== null && typeof value === 'object' && 'saveImage' in value && typeof value.saveImage === 'function'
}

/** Check if an optional attachments service object is structurally valid. */
export function asOptionalAttachments(value: unknown): OptionalAttachmentsService | undefined {
  return isOptionalAttachments(value) ? value : undefined
}

/** Convenience helper to verify a capture target string. */
export function parseCaptureTarget(raw: string | undefined): CaptureTargetMode {
  return raw === 'window' ? 'window' : 'screen'
}
