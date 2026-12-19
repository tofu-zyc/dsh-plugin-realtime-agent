/**
 * Executor (v2): the single-flight, tool-less, independent LLM stream that turns FramePackets into actions.
 *
 * - One executor per realtime session; exactly one turn (one LLM stream) runs at a time.
 * - Calls `ctx.llm.stream` directly with no tools and no DSH session id, so actions never enter the
 *   planner's conversation log or UI.
 * - Uses the configured executor model (session override > plugin config > main conversation model),
 *   validating image capability and falling back to the main model when allowed.
 * - Streams action lines through `StreamingVisionActionParser` and dispatches each complete line to
 *   the ActionRouter while the model is still generating.
 *
 * @module @deepseek-ai/dsh-realtime-agent/executor
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, GenerateOptions, MessageId } from '@deepseek-ai/dsh-llm'
import { StreamingVisionActionParser, describeVisionAction } from './action-parser.ts'
import type { ActionRouter } from './action-router.ts'
import { selectFramesFromRing, type StreamManager } from './stream-manager.ts'
import type { RealtimeTrajectoryLogger } from './logger.ts'
import {
  RealtimeError,
  type ActionExecutorConfig,
  type ActionRecord,
  type Directive,
  type ExecutorEndReason,
  type ExecutorModelRef,
  type ExecutorModelSelection,
  type ExecutorModelSource,
  type ExecutorModelState,
  type ExecutorTurnReport,
  type FramePacket,
  type FramePacketFrame,
  type StreamFrame,
  type TriggerEvent,
  type VisionAction,
  type WakeRequest,
} from './types.ts'

/** Minimal structural view of DSH's optional `ctx.attachments` service. */
export interface ExecutorAttachmentsService {
  saveImage(input: {
    readonly data: Uint8Array
    readonly mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
    readonly name?: string
  }): Promise<ImageAttachmentRef>
}

function resolveAttachments(ctx: Context): ExecutorAttachmentsService | undefined {
  const value: unknown = ctx.get('attachments')
  if (value !== null && typeof value === 'object' && 'saveImage' in value && typeof (value as { saveImage?: unknown }).saveImage === 'function') {
    return value as ExecutorAttachmentsService
  }
  return undefined
}

/** One available image-capable model for the monitor dropdown. */
export interface ExecutorModelOption {
  readonly provider: string
  readonly model: string
  readonly name: string
  readonly inputModalities?: readonly string[]
}

/** Options for constructing the single-flight executor. */
export interface RealtimeExecutorOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly executorConfig: ActionExecutorConfig
  readonly router: ActionRouter
  readonly streams: StreamManager
  readonly logger: RealtimeTrajectoryLogger
  readonly nowMs: () => number
  readonly maxWatchLooks?: number
  readonly onTurnReport?: (report: ExecutorTurnReport) => void
  readonly onAction?: (record: ActionRecord) => void
  readonly onModelChange?: (state: ExecutorModelState) => void
  readonly onLookRequest?: (streamId: string, request: { readonly count?: number; readonly spanMs?: number }) => void
  readonly onEvent?: (event: { readonly type: 'turn_start' | 'turn_end' | 'packet_dropped' | 'model_fallback' | 'error'; readonly detail?: string }) => void
  /** Current directive source (session-owned, always fresher than packet.directiveVersion). */
  readonly directiveProvider?: () => Directive | undefined
  /** Optional attachments service override (defaults to ctx.get('attachments')). */
  readonly attachments?: ExecutorAttachmentsService
}

/** Mutable per-turn state inside the executor. */
interface ActiveExecutorTurn {
  readonly turnId: string
  readonly wake: WakeRequest
  readonly packet: FramePacket
  readonly startedAtMs: number
  readonly model: ExecutorModelSelection
  frames: FramePacketFrame[]
  readonly actionRecords: ActionRecord[]
  readonly controller: AbortController
  actionQueue: Promise<void>
  actionCount: number
  totalWaitMs: number
  actionName?: string
  skipped: boolean
  doneReason?: string
  lookRequest?: { readonly count?: number; readonly spanMs?: number }
  interrupted: boolean
  interruptReason?: ExecutorEndReason
  blockTerminated: boolean
  truncatedByMaxActions: boolean
  naturalTermination: boolean
  gotText: boolean
  firstTokenMs?: number
  lastError?: string
  modelOutput: string
  frameAgeMs?: number
  queueWaitMs?: number
  latestImageRef?: ImageAttachmentRef
  triggerNote?: string
}

interface SlidingHistoryEntry {
  readonly role: 'user' | 'assistant'
  readonly content: ContentBlock[]
  readonly turnId: string
  readonly hasImage: boolean
  readonly provider?: string
  readonly model?: string
}

function mergeWakeTriggers(older: readonly TriggerEvent[], newer: readonly TriggerEvent[]): TriggerEvent[] {
  const seen = new Set<string>()
  const out: TriggerEvent[] = []
  for (let i = newer.length - 1; i >= 0; i -= 1) {
    const trigger = newer[i]!
    const key = `${trigger.jevId}:${trigger.frameSeq}:${trigger.label}`
    if (seen.has(key)) continue
    seen.add(key)
    out.unshift(trigger)
    if (out.length >= 4) break
  }
  for (let i = older.length - 1; i >= 0 && out.length < 4; i -= 1) {
    const trigger = older[i]!
    const key = `${trigger.jevId}:${trigger.frameSeq}:${trigger.label}`
    if (seen.has(key)) continue
    seen.add(key)
    out.unshift(trigger)
  }
  return out
}

/**
 * Format the executor system prompt: byte-stable for one directiveVersion so the inference
 * backend can hit its KV prefix cache. Dynamic per-turn state belongs in the user message.
 */
export function buildExecutorSystemPrompt(input: {
  readonly directive: Directive | undefined
  readonly primaryStreamId: string
  readonly primaryStreamLabel: string
}): string {
  const { directive } = input
  const lines: string[] = [
    'You are the realtime EXECUTOR (hands) of a desktop agent. A planner agent owns the goal, the watched windows, the Jev watchdogs and the directive below; you only turn the attached latest screen frame(s) into concrete actions.',
    '',
    'OUTPUT PROTOCOL (strict):',
    '- Output ONLY one streaming action block with a short snake_case semantic name, in the form:',
    '  <action:short_snake_case_name> - begin',
    '  CLICK 480 300',
    '  <action:short_snake_case_name> - end',
    '- The begin and end names MUST match. Choose a descriptive name such as plant_peashooter, collect_sun, select_color_and_draw, focus_and_type, open_menu_item.',
    '- No explanations, no reasoning, no prose, no tool calls.',
    '- Every complete action line executes immediately while you are still generating, so the block order is the execution order.',
    '- Coordinates are EXACT IMAGE PIXELS of the LATEST attached frame (top-left 0 0, bottom-right W-1 H-1). Never normalize to 0..1000.',
    '- Commands: CLICK x y | DOUBLE_CLICK x y | RIGHT_CLICK x y | MOVE x y | DRAG x1 y1 x2 y2 | SCROLL x y dy (positive up) | TYPE "text" | KEY combo (enter, escape, ctrl+s, ...) | WAIT ms | LOOK [count] [spanMs] | SKIP | DONE reason.',
    '- Use SKIP when no action is needed on this frame. Use DONE only when the directive goal is permanently finished.',
    '',
    'ATOMIC COMPOUND ACTIONS (core rule):',
    '- Steps that belong to one logical interaction MUST be emitted together inside the SAME action block; never stop halfway through a compound action.',
    '- Standard examples:',
    '  Card + plant (two clicks):',
    '  <action:plant_seed> - begin',
    '  CLICK 120 70',
    '  WAIT 80',
    '  CLICK 450 352',
    '  <action:plant_seed> - end',
    '  Select tool/color and draw:',
    '  <action:select_color_and_draw> - begin',
    '  CLICK 617 82',
    '  WAIT 60',
    '  DRAG 243 343 330 247',
    '  <action:select_color_and_draw> - end',
    '  Focus an input and submit:',
    '  <action:focus_and_submit> - begin',
    '  CLICK 400 200',
    '  WAIT 60',
    '  TYPE "hello"',
    '  KEY enter',
    '  <action:focus_and_submit> - end',
    '  Single-step action:',
    '  <action:collect_sun> - begin',
    '  CLICK 620 180',
    '  <action:collect_sun> - end',
    '- You may use short WAIT 40..250 ms between compound steps to let the UI update/select/focus; total WAIT must stay <= 500 ms per turn. Never use long sleeps or WAIT instead of SKIP.',
    '- If a submenu or sub-step coordinate is not known yet, finish the known step, name the block accordingly (e.g. open_menu_step1), and complete it on the next frame.',
    '',
    'UNFINISHED INTERMEDIATE STATE (priority rule):',
    '- First check whether the previous turn left an unfinished intermediate state (a seed card held, menu open, dialog awaiting confirmation, input focused). If so, finish or explicitly cancel it (RIGHT_CLICK / KEY escape) before doing anything else; never let a newly appeared secondary target (such as a falling sun) interrupt an unfinished interaction.',
    '',
    'MOVING TARGETS (when 2 frames are attached, t=-250ms and t=0ms):',
    '- Compare the two attached frames. If a target visibly moves, prefer stable or urgent actions and do not repeatedly chase falling/moving targets. If you must click a moving target, lead it by about 300-500 ms along its motion direction instead of clicking behind it.',
    '',
    `PRIMARY STREAM: ${input.primaryStreamId} ${input.primaryStreamLabel}`,
    '',
  ]
  if (directive !== undefined) {
    lines.push(
      `DIRECTIVE v${directive.version}:`,
      directive.text,
      ...directive.allowedOps !== undefined && directive.allowedOps.length > 0 ? [`Allowed ops: ${directive.allowedOps.join(', ')}`] : [],
      ...directive.constraints !== undefined && directive.constraints.length > 0 ? [`Constraints: ${directive.constraints}`] : [],
      ...directive.stopWhen !== undefined && directive.stopWhen.length > 0 ? [`Stop when: ${directive.stopWhen}`] : [],
      '',
    )
  } else {
    lines.push('DIRECTIVE: none supplied yet. Act on the clear visual affordance shown by the trigger, then stop.', '')
  }
  if ((directive?.mode ?? 'watch') === 'loop') {
    lines.push('MODE loop: this is a continuous control loop. After your action block the system automatically waits for input to settle and sends the next latest frame. Do NOT output LOOK. Output SKIP when nothing is actionable on this frame; output DONE only when the directive goal is permanently finished.', '')
  } else {
    lines.push('MODE watch: you run only when a trigger wakes you. LOOK may be used at most twice in a row; prefer SKIP when idle.', '')
  }
  return lines.join('\n')
}

/** Dynamic per-turn executor user text (packet metadata, triggers, recent actions, image reference). */
export function buildExecutorUserText(input: {
  readonly packet: FramePacket
  readonly frameCount: number
  readonly recentActions: readonly string[]
  readonly latestWidth: number
  readonly latestHeight: number
  readonly prevTurnResult?: string
  readonly triggerNote?: string
}): string[] {
  const { packet } = input
  const lines: string[] = []
  if (input.prevTurnResult !== undefined) lines.push(input.prevTurnResult)
  lines.push(`[REALTIME_EXECUTOR_PACKET id=${packet.packetId} source=${packet.source} primary=${packet.primaryStreamId} frames=${input.frameCount} anchorTMs=${packet.anchorTMs} directiveVersion=${packet.directiveVersion}]`)
  if (input.triggerNote !== undefined) lines.push(input.triggerNote)
  if (packet.triggers.length > 0) {
    const triggerLines = packet.triggers.map(trigger =>
      `- jev "${trigger.jevName ?? trigger.jevId}" (id=${trigger.jevId}) hit ${trigger.label} on ${trigger.streamId} seq=${trigger.frameSeq} t=${trigger.frameTMs}ms: ${trigger.reason}${trigger.directive !== undefined && trigger.directive.length > 0 ? ` | directive: ${trigger.directive}` : ''}`)
    lines.push('TRIGGERS:', ...triggerLines)
  } else {
    lines.push('TRIGGERS: none (directive/look/resume packet).')
  }
  if (input.recentActions.length > 0) {
    lines.push(`RECENT ACTIONS (oldest -> newest): ${input.recentActions.slice(-8).join(' ; ')}`)
  }
  lines.push(
    `IMAGE REFERENCE: the LAST attached frame is the current screen (${input.latestWidth}x${input.latestHeight} pixels); use its pixel coordinates.`,
  )
  return lines
}

/** Format one user-message text label for a packet frame. */
export function formatPacketFrameLabel(frame: FramePacketFrame, index: number, total: number): string {
  const sign = frame.tOffsetMs > 0 ? '+' : ''
  return `[frame ${index + 1}/${total} stream=${frame.streamId} seq=${frame.seq} t=${sign}${frame.tOffsetMs}ms frameTMs=${frame.frameTMs} changed=${Math.round(frame.changedBlockRatio * 100)}% reason=${frame.reason} image=${frame.width}x${frame.height}${frame.isTrigger === true ? ' TRIGGER' : ''}]`
}

function isAllowedOp(directive: Directive | undefined, op: VisionAction['op']): boolean {
  if (directive === undefined || directive.allowedOps === undefined || directive.allowedOps.length === 0) return true
  const allowed = new Set(directive.allowedOps.map(entry => entry.trim().toLowerCase()))
  if (allowed.has(op)) return true
  if (op === 'double_click' && allowed.has('click')) return true
  if (op === 'right_click' && allowed.has('click')) return true
  if (op === 'skip' || op === 'done' || op === 'look') return true
  return false
}

function dropOldestNonTriggerFrame(frames: readonly FramePacketFrame[]): FramePacketFrame[] {
  if (frames.length <= 1) return [...frames]
  const index = frames.findIndex(frame => frame.isTrigger !== true && frame.reason !== 'snapshot')
  const dropAt = index >= 0 ? index : 0
  return frames.filter((_, idx) => idx !== dropAt)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Single-flight tool-less executor bound to one realtime session. */
export class RealtimeExecutor {
  private readonly options: RealtimeExecutorOptions
  private readonly pendingByStream = new Map<string, WakeRequest>()
  private readonly pendingOrder: string[] = []
  private readonly maxActionsPerTurn: number
  private readonly maxWaitMs: number
  private readonly maxWaitTotalPerTurnMs: number
  private readonly maxWatchLooks: number
  private readonly historyTurns: number
  private readonly historyImages: number
  private readonly recentTurns: ExecutorTurnReport[] = []
  private readonly recentActions: string[] = []
  private readonly recentActionRecords: ActionRecord[] = []
  private slidingHistory: SlidingHistoryEntry[] = []
  private prevTurnResultLine: string | undefined
  private historyDirectiveVersion: number | undefined
  private historyStreamId: string | undefined
  private consecutiveLooks = 0
  private sessionModelOverride: ExecutorModelRef | undefined
  private modelWarning: string | undefined
  private modelFallbackFrom: string | undefined
  private modelState: ExecutorModelState | undefined
  private accepting = true
  private stopped = false
  private running = false
  private activeTurn: ActiveExecutorTurn | undefined
  private turnSeq = 0

  constructor(options: RealtimeExecutorOptions) {
    this.options = options
    this.maxActionsPerTurn = Math.max(1, Math.round(options.executorConfig.maxActionsPerTurn ?? 12))
    this.maxWaitMs = Math.max(1, Math.round(options.executorConfig.maxWaitMs ?? 250))
    this.maxWaitTotalPerTurnMs = Math.max(0, Math.round(options.executorConfig.maxWaitTotalPerTurnMs ?? 500))
    this.maxWatchLooks = Math.max(0, Math.round(options.maxWatchLooks ?? 2))
    this.historyTurns = Math.max(0, Math.round(options.executorConfig.historyTurns ?? 4))
    this.historyImages = Math.max(0, Math.round(options.executorConfig.historyImages ?? 0))
  }

  /** Clear short-term sliding history (directive/stream switch, pause, resume, stop). */
  clearHistory(): void {
    this.slidingHistory = []
    this.prevTurnResultLine = undefined
    this.historyDirectiveVersion = undefined
    this.historyStreamId = undefined
    this.consecutiveLooks = 0
  }

  /** Current executor state for status tool and monitor panel. */
  getState(): {
    readonly state: 'idle' | 'running' | 'stopped'
    readonly queuedPackets: number
    readonly currentTurn?: { readonly turnId: string; readonly packetId: string; readonly primaryStreamId: string; readonly startedAtMs: number; readonly model: string; readonly actionCount: number }
    readonly recentTurns: readonly ExecutorTurnReport[]
    readonly recentActions: readonly ActionRecord[]
    readonly model: ExecutorModelState | undefined
    readonly sessionModelOverride: ExecutorModelRef | undefined
  } {
    return {
      state: this.stopped ? 'stopped' : this.running ? 'running' : 'idle',
      queuedPackets: this.pendingByStream.size,
      ...this.activeTurn !== undefined ? {
        currentTurn: {
          turnId: this.activeTurn.turnId,
          packetId: this.activeTurn.packet.packetId,
          primaryStreamId: this.activeTurn.packet.primaryStreamId,
          startedAtMs: this.activeTurn.startedAtMs,
          model: `${this.activeTurn.model.provider}/${this.activeTurn.model.model}`,
          actionCount: this.activeTurn.actionCount,
        },
      } : {},
      recentTurns: [...this.recentTurns],
      recentActions: [...this.recentActionRecords],
      model: this.modelState,
      sessionModelOverride: this.sessionModelOverride,
    }
  }

  /** Latest resolved model state (effective model, source, warning). */
  getModelState(): ExecutorModelState | undefined {
    return this.modelState
  }

  /** Pause intake and abort the current turn; queued wake slots are cleared. */
  interrupt(reason: ExecutorEndReason, clearQueue: boolean = true): void {
    this.accepting = false
    if (clearQueue) {
      this.pendingByStream.clear()
      this.pendingOrder.length = 0
      this.clearHistory()
    }
    const turn = this.activeTurn
    if (turn !== undefined) {
      turn.interrupted = true
      turn.interruptReason = reason
      try { turn.controller.abort(new RealtimeError(`executor turn interrupted: ${reason}`, 'EXECUTION_INTERRUPTED')) } catch { /* ignore */ }
    }
  }

  /** Resume intake after a pause; does not enqueue anything by itself. */
  resumeAccepting(): void {
    if (this.stopped) return
    this.accepting = true
  }

  /** Permanently stop the executor (session stop): abort current turn and drop queue. */
  async stop(reason: ExecutorEndReason = 'aborted'): Promise<void> {
    this.stopped = true
    this.accepting = false
    this.interrupt(reason, true)
    const turn = this.activeTurn
    if (turn !== undefined) {
      try { await turn.actionQueue } catch { /* ignore */ }
    }
  }

  /**
   * Enqueue one lightweight WakeRequest in the per-stream single slot. A newer wake for the same
   * stream overwrites the pending slot and merges the latest four deduped triggers.
   */
  enqueue(wake: WakeRequest): void {
    if (this.stopped || !this.accepting) return
    const existing = this.pendingByStream.get(wake.streamId)
    if (existing !== undefined) {
      this.pendingByStream.set(wake.streamId, {
        ...wake,
        triggers: mergeWakeTriggers(existing.triggers, wake.triggers),
        ...wake.count === undefined && existing.count !== undefined ? { count: existing.count } : {},
        ...wake.spanMs === undefined && existing.spanMs !== undefined ? { spanMs: existing.spanMs } : {},
      })
      this.options.onEvent?.({ type: 'packet_dropped', detail: `wake-${wake.streamId}:merged` })
      this.options.logger.append({
        t_ms: this.options.logger.elapsedMs(),
        run: this.options.logger.runId ?? 'realtime',
        rev: 1,
        event: 'packet_dropped',
        packetId: `wake-${wake.streamId}`,
        reason: 'merged_into_next_same_stream',
      })
    } else {
      this.pendingByStream.set(wake.streamId, wake)
      this.pendingOrder.push(wake.streamId)
    }
    void this.pump()
  }

  /** Set (or clear) the per-session executor model override after validating it supports images. */
  async setSessionModel(ref: ExecutorModelRef | undefined): Promise<ExecutorModelState> {
    if (ref === undefined || ((ref.provider ?? '').trim().length === 0 && (ref.model ?? '').trim().length === 0)) {
      this.sessionModelOverride = undefined
      this.modelWarning = undefined
      this.modelFallbackFrom = undefined
      const resolved = await this.resolveModelSelection()
      this.applyModelState(resolved)
      this.options.logger.append({
        t_ms: this.options.logger.elapsedMs(),
        run: this.options.logger.runId,
        rev: 1,
        event: 'executor_model_changed',
        source: resolved.effective.source,
        ...resolved.warning !== undefined ? { warning: resolved.warning } : {},
      })
      this.options.onModelChange?.(resolved)
      return resolved
    }
    const provider = (ref.provider ?? '').trim()
    const model = (ref.model ?? '').trim()
    if (provider.length === 0 || model.length === 0) {
      throw new RealtimeError('executor model requires both provider and model', 'INVALID_ARGUMENTS')
    }
    await this.validateModelRef(provider, model)
    this.sessionModelOverride = { provider, model }
    this.modelWarning = undefined
    this.modelFallbackFrom = undefined
    const resolved = await this.resolveModelSelection()
    this.applyModelState(resolved)
    this.options.logger.append({
      t_ms: this.options.logger.elapsedMs(),
      run: this.options.logger.runId,
      rev: 1,
      event: 'executor_model_changed',
      provider,
      model,
      source: resolved.effective.source,
      ...resolved.warning !== undefined ? { warning: resolved.warning } : {},
    })
    this.options.onModelChange?.(resolved)
    return resolved
  }

  /** Validate a provider/model pair exists and declares image input. */
  async validateModelRef(provider: string, model: string): Promise<void> {
    let info
    try {
      info = await this.options.ctx.llm.resolveModelInfo(provider, model)
    } catch (error: unknown) {
      throw new RealtimeError(`Executor model "${provider}/${model}" is unavailable: ${errorMessage(error)}`, 'INVALID_ARGUMENTS')
    }
    if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
      throw new RealtimeError(`Executor model "${provider}/${model}" does not declare image input; the executor needs a vision-capable model.`, 'VISION_MODEL_REQUIRED')
    }
  }

  /** Enumerate image-capable models available in DSH's llm service (for the panel dropdown). */
  async listAvailableModels(): Promise<ExecutorModelOption[]> {
    const llm = this.options.ctx.llm as unknown as {
      listProviders?: () => Array<{ readonly id: string; readonly name?: string }>
      listModels?: (provider: string) => Promise<Array<{ readonly provider?: string; readonly id: string; readonly name?: string; readonly inputModalities?: readonly string[] }>>
    }
    if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
    const out: ExecutorModelOption[] = []
    let providers: Array<{ readonly id: string; readonly name?: string }> = []
    try { providers = llm.listProviders() } catch { return [] }
    for (const provider of providers) {
      try {
        const models = await llm.listModels(provider.id)
        for (const model of models) {
          if (model.inputModalities !== undefined && model.inputModalities.includes('image')) {
            out.push({
              provider: provider.id,
              model: model.id,
              name: model.name ?? model.id,
              inputModalities: model.inputModalities,
            })
          }
        }
      } catch { /* skip provider with unavailable catalog */ }
    }
    return out
  }

  /** Resolve and cache the effective executor model selection now (for status/panel). */
  async refreshModelState(): Promise<ExecutorModelState> {
    const resolved = await this.resolveModelSelection()
    this.applyModelState(resolved)
    return resolved
  }

  private applyModelState(state: ExecutorModelState): void {
    this.modelState = state
  }

  /** Resolve effective model with config/session/main precedence and fallback-to-main rules. */
  async resolveModelSelection(): Promise<ExecutorModelState> {
    const mainSelection = this.options.agent.model.current() as { readonly provider?: string; readonly model?: string } | undefined
    const main = mainSelection !== undefined && typeof mainSelection.provider === 'string' && mainSelection.provider.length > 0 && typeof mainSelection.model === 'string' && mainSelection.model.length > 0
      ? { provider: mainSelection.provider, model: mainSelection.model }
      : undefined
    const sessionRef = this.sessionModelOverride
    const configRef = this.options.executorConfig.model
    let configuredRef: { readonly provider: string; readonly model: string } | undefined
    let source: ExecutorModelSource = 'main'
    if (sessionRef !== undefined && typeof sessionRef.provider === 'string' && sessionRef.provider.length > 0 && typeof sessionRef.model === 'string' && sessionRef.model.length > 0) {
      configuredRef = { provider: sessionRef.provider, model: sessionRef.model }
      source = 'session'
    } else if (configRef !== undefined && typeof configRef.provider === 'string' && configRef.provider.length > 0 && typeof configRef.model === 'string' && configRef.model.length > 0) {
      configuredRef = { provider: configRef.provider, model: configRef.model }
      source = 'config'
    }
    const chosen = configuredRef ?? main
    if (chosen === undefined) {
      throw new RealtimeError('No executor model available: select a vision-capable model in DSH or configure executor.model.', 'VISION_MODEL_REQUIRED')
    }
    const label = `${chosen.provider}/${chosen.model}`
    const fallbackAllowed = this.options.executorConfig.fallbackToMain !== false
    let warning: string | undefined
    let effectiveProvider = chosen.provider
    let effectiveModel = chosen.model
    let effectiveSource: ExecutorModelSource = source
    try {
      await this.validateModelRef(chosen.provider, chosen.model)
      if (this.modelWarning !== undefined && source !== 'main') warning = this.modelWarning
      if (this.modelFallbackFrom !== undefined && source !== 'main') warning = `using main model after fallback from ${this.modelFallbackFrom}`
    } catch (error: unknown) {
      if (source !== 'main' && fallbackAllowed && main !== undefined) {
        const reason = errorMessage(error)
        effectiveProvider = main.provider
        effectiveModel = main.model
        effectiveSource = 'main'
        warning = `${label} unusable (${reason}); falling back to main model ${main.provider}/${main.model}`
        this.modelFallbackFrom = label
        this.modelWarning = warning
        this.options.logger.append({
          t_ms: this.options.logger.elapsedMs(),
          run: this.options.logger.runId,
          rev: 1,
          event: 'executor_model_fallback',
          fromProvider: chosen.provider,
          fromModel: chosen.model,
          toProvider: main.provider,
          toModel: main.model,
          reason,
        })
        this.options.onEvent?.({ type: 'model_fallback', detail: warning })
      } else {
        throw error instanceof RealtimeError
          ? error
          : new RealtimeError(`Executor model "${label}" is unusable: ${errorMessage(error)}`, 'VISION_MODEL_REQUIRED')
      }
    }
    return {
      effective: {
        provider: effectiveProvider,
        model: effectiveModel,
        source: effectiveSource,
        label: effectiveSource === 'main' && main !== undefined && effectiveProvider === main.provider && effectiveModel === main.model ? `${effectiveProvider}/${effectiveModel} (main)` : `${effectiveProvider}/${effectiveModel}`,
        ...warning !== undefined ? { warning } : {},
      },
      ...warning !== undefined ? { warning } : {},
      ...this.modelFallbackFrom !== undefined ? { fallbackFrom: this.modelFallbackFrom } : {},
      updatedAtMs: Date.now(),
    }
  }

  private async pump(): Promise<void> {
    if (this.running || this.stopped) return
    this.running = true
    try {
      while (!this.stopped && this.accepting && this.pendingByStream.size > 0) {
        const streamId = this.pendingOrder.shift()
        if (streamId === undefined) break
        const wake = this.pendingByStream.get(streamId)
        if (wake === undefined) continue
        this.pendingByStream.delete(streamId)
        try {
          await this.runTurn(wake)
        } catch (error: unknown) {
          const message = errorMessage(error)
          this.options.logger.append({ t_ms: this.options.logger.elapsedMs(), run: this.options.logger.runId, rev: 1, event: 'error', message: `Executor turn crashed: ${message}` })
          const turn = this.activeTurn
          if (turn !== undefined) await this.finalizeTurn(turn, 'error', message)
          else this.options.onEvent?.({ type: 'error', detail: message })
        }
      }
    } finally {
      this.running = false
      if (!this.stopped && this.accepting && this.pendingByStream.size > 0) void this.pump()
    }
  }

  private async bindFrames(wake: WakeRequest, directive: Directive | undefined): Promise<{
    readonly frames: FramePacketFrame[]
    readonly latest?: StreamFrame
    readonly triggerNote?: string
  }> {
    if (wake.source === 'directive' || wake.source === 'resume') {
      const streams = this.options.streams as unknown as {
        requestSnapshot?: (streamId: string, timeoutMs?: number) => Promise<unknown>
      }
      if (typeof streams.requestSnapshot === 'function') {
        try { await streams.requestSnapshot(wake.streamId, 200) } catch { /* snapshot is best effort */ }
      }
    }
    const ring = this.options.streams.getFrames(wake.streamId)
    if (ring.length === 0) return { frames: [] }
    const latest = ring[ring.length - 1]!
    const mode = directive?.mode ?? 'watch'
    const triggerFrames = wake.triggers.filter(trigger => trigger.streamId === wake.streamId)
    let latestTrigger: TriggerEvent | undefined
    for (const trigger of triggerFrames) {
      if (latestTrigger === undefined || trigger.frameTMs >= latestTrigger.frameTMs) latestTrigger = trigger
    }
    let chosen: StreamFrame[] = []
    if (wake.source === 'look') {
      const clip = selectFramesFromRing(ring, {
        nowMs: this.options.nowMs(),
        windowMs: Math.max(50, Math.round(wake.spanMs ?? 1000)),
        maxFrames: Math.max(1, Math.min(12, Math.round(wake.count ?? (mode === 'loop' ? 1 : 2)))),
        endTMs: latest.frameTMs,
        includeLatestIfOld: true,
      })
      chosen = clip.entries.map(entry => entry.frame)
    } else if (mode === 'loop') {
      const maxFrames = directive?.maxFrames === 2 ? 2 : 1
      if (maxFrames === 1) {
        chosen = [latest]
      } else {
        const targetTMs = latest.frameTMs - 250
        let ref: StreamFrame | undefined
        for (const frame of ring) {
          if (frame.seq === latest.seq && frame.streamId === latest.streamId) continue
          if (ref === undefined || Math.abs(frame.frameTMs - targetTMs) < Math.abs(ref.frameTMs - targetTMs)) ref = frame
        }
        chosen = ref !== undefined && ref.frameTMs <= latest.frameTMs ? [ref, latest] : [latest]
      }
    } else {
      const maxFrames = Math.max(1, Math.min(2, Math.round(directive?.maxFrames ?? 2)))
      if (maxFrames === 1) {
        chosen = [latest]
      } else {
        let ref: StreamFrame | undefined
        if (latestTrigger !== undefined) {
          const triggerFrame = ring.find(frame => frame.streamId === latestTrigger.streamId && frame.seq === latestTrigger.frameSeq)
          if (triggerFrame !== undefined && triggerFrame.seq !== latest.seq && latest.frameTMs - triggerFrame.frameTMs <= 1500 && triggerFrame.frameTMs <= latest.frameTMs) {
            ref = triggerFrame
          }
        }
        if (ref === undefined) {
          const targetTMs = latest.frameTMs - 250
          for (const frame of ring) {
            if (frame.seq === latest.seq && frame.streamId === latest.streamId) continue
            if (frame.frameTMs > latest.frameTMs) continue
            if (ref === undefined || Math.abs(frame.frameTMs - targetTMs) < Math.abs(ref.frameTMs - targetTMs)) ref = frame
          }
        }
        chosen = ref !== undefined && ref.frameTMs <= latest.frameTMs ? [ref, latest] : [latest]
      }
    }
    const seen = new Set<string>()
    const deduped: StreamFrame[] = []
    for (const frame of chosen) {
      const key = `${frame.streamId}:${frame.seq}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(frame)
    }
    deduped.sort((a, b) => (a.frameTMs - b.frameTMs) || (a.seq - b.seq))
    if (!deduped.some(frame => frame.streamId === latest.streamId && frame.seq === latest.seq)) deduped.push(latest)
    const triggerSeqs = new Set(triggerFrames.map(trigger => trigger.frameSeq))
    const frames: FramePacketFrame[] = deduped.map(frame => ({
      ...frame,
      tOffsetMs: frame.frameTMs - latest.frameTMs,
      ...triggerSeqs.has(frame.seq) ? { isTrigger: true } : {},
    }))
    let triggerNote: string | undefined
    if (latestTrigger !== undefined && (latest.seq > latestTrigger.frameSeq || latest.frameTMs > latestTrigger.frameTMs)) {
      const deltaMs = Math.max(0, latest.frameTMs - latestTrigger.frameTMs)
      triggerNote = `[trigger seq=${latestTrigger.frameSeq} (+${deltaMs}ms ago); latest seq=${latest.seq} (now)]`
    }
    return { frames, latest, ...triggerNote !== undefined ? { triggerNote } : {} }
  }

  private buildHistoryMessages(): GenerateOptions['messages'] {
    if (this.slidingHistory.length === 0) return []
    let imagesRemaining = this.historyImages
    const out: GenerateOptions['messages'] = []
    for (let i = this.slidingHistory.length - 1; i >= 0; i -= 1) {
      const entry = this.slidingHistory[i]!
      const content: ContentBlock[] = []
      for (const block of entry.content) {
        if (block.type === 'image') {
          if (imagesRemaining > 0) {
            imagesRemaining -= 1
            content.push(block)
          }
          continue
        }
        content.push(block)
      }
      if (entry.role === 'assistant') {
        out.push({
          id: randomUUID() as MessageId,
          role: 'assistant',
          content,
          source: {
            kind: 'model',
            provider: entry.provider ?? this.modelState?.effective.provider ?? 'realtime',
            model: entry.model ?? this.modelState?.effective.model ?? 'executor',
          },
        })
      } else {
        out.push({ role: 'user', content })
      }
    }
    return out.reverse()
  }

  private recordSlidingHistory(turn: ActiveExecutorTurn, report: ExecutorTurnReport): void {
    const lastFrame = turn.frames[turn.frames.length - 1]
    const output = turn.modelOutput.trim()
    if (this.historyTurns > 0 && output.length > 0) {
      const actionSuffix = turn.actionName !== undefined ? ` action=${turn.actionName}` : ''
      const summary = `[${turn.turnId} t=${(turn.startedAtMs / 1000).toFixed(1)}s stream=${turn.packet.primaryStreamId} frame#${lastFrame?.seq ?? 0} ${lastFrame?.width ?? 0}x${lastFrame?.height ?? 0}${actionSuffix}]`
      const userContent: ContentBlock[] = [{ type: 'text', text: summary }]
      if (this.historyImages > 0 && turn.latestImageRef !== undefined) {
        userContent.push({ type: 'image', attachment: turn.latestImageRef })
      }
      const hasImage = userContent.some(block => block.type === 'image')
      this.slidingHistory.push({ role: 'user', content: userContent, turnId: turn.turnId, hasImage })
      this.slidingHistory.push({
        role: 'assistant',
        content: [{ type: 'text', text: output }],
        turnId: turn.turnId,
        hasImage: false,
        provider: turn.model.provider,
        model: turn.model.model,
      })
      const maxEntries = this.historyTurns * 2
      if (this.slidingHistory.length > maxEntries) {
        this.slidingHistory.splice(0, this.slidingHistory.length - maxEntries)
      }
    }
    const records = turn.actionRecords.filter(record => record.op !== 'look')
    if (records.length > 0) {
      const parts = records.slice(-8).map((record) => {
        if (record.fallbackReason === 'skip' || record.fallbackReason === 'done') return `${record.op.toUpperCase()}`
        if (record.op === 'wait') return record.ok ? `${record.action} -> ok(${record.latencyMs ?? 0}ms)` : `${record.action} -> FAILED(${record.error ?? 'wait failed'})`
        if (!record.ok) return `${record.action} -> FAILED(${record.error ?? record.fallbackReason ?? 'error'})`
        const detail = record.latencyMs !== undefined ? `${record.latencyMs}ms, ${record.executor}` : record.executor
        return `${record.action} -> ok(${detail})`
      })
      const actionLabel = turn.actionName !== undefined ? ` action=${turn.actionName}` : ' result'
      this.prevTurnResultLine = `[prev ${turn.turnId}${actionLabel}: ${parts.join(' ; ')}]`
    } else if (report.skipped === true) {
      const actionLabel = turn.actionName !== undefined ? ` action=${turn.actionName}` : ' result'
      this.prevTurnResultLine = `[prev ${turn.turnId}${actionLabel}: SKIP]`
    } else {
      this.prevTurnResultLine = undefined
    }
  }

  private async runTurn(wake: WakeRequest): Promise<void> {
    this.turnSeq += 1
    const turnId = `turn-${this.turnSeq}`
    const packetId = `pkt-${this.turnSeq}`
    const startedAtMs = this.options.nowMs()
    const logger = this.options.logger
    const runId = logger.runId ?? 'realtime'
    const directive = this.options.directiveProvider?.()
    const directiveVersion = directive?.version ?? wake.directiveVersion

    if (this.historyDirectiveVersion !== directiveVersion || this.historyStreamId !== wake.streamId) {
      this.clearHistory()
      this.historyDirectiveVersion = directiveVersion
      this.historyStreamId = wake.streamId
    }

    let modelState: ExecutorModelState
    try {
      modelState = await this.refreshModelState()
    } catch (error: unknown) {
      const message = errorMessage(error)
      const report: ExecutorTurnReport = {
        turnId,
        packetId,
        triggerSource: wake.source,
        primaryStreamId: wake.streamId,
        startedAtMs,
        durationMs: 0,
        actionCount: 0,
        successCount: 0,
        failedCount: 0,
        degradedCount: 0,
        lastFrameSeq: 0,
        lastFrameTMs: wake.createdAtMs,
        endReason: 'error',
        error: message,
        actions: [],
      }
      this.recordTurnReport(report)
      logger.append({ t_ms: logger.elapsedMs(), run: runId, rev: 1, event: 'error', message: `Executor model resolution failed: ${message}` })
      return
    }
    const model = modelState.effective
    const bound = await this.bindFrames(wake, directive)
    const latestFrame = bound.latest
    const frameAgeMs = latestFrame !== undefined ? Math.max(0, this.options.nowMs() - latestFrame.frameTMs) : undefined
    const queueWaitMs = Math.max(0, this.options.nowMs() - wake.createdAtMs)
    const packet: FramePacket = {
      packetId,
      primaryStreamId: wake.streamId,
      anchorTMs: latestFrame?.frameTMs ?? startedAtMs,
      frames: bound.frames,
      triggers: wake.triggers,
      directiveVersion,
      source: wake.source,
      createdAtMs: wake.createdAtMs,
    }
    const turn: ActiveExecutorTurn = {
      turnId,
      wake,
      packet,
      startedAtMs,
      model,
      frames: [...packet.frames],
      actionRecords: [],
      controller: new AbortController(),
      actionQueue: Promise.resolve(),
      actionCount: 0,
      totalWaitMs: 0,
      skipped: false,
      interrupted: false,
      blockTerminated: false,
      truncatedByMaxActions: false,
      naturalTermination: false,
      gotText: false,
      modelOutput: '',
      ...frameAgeMs !== undefined ? { frameAgeMs } : {},
      queueWaitMs,
      ...bound.triggerNote !== undefined ? { triggerNote: bound.triggerNote } : {},
    }
    this.activeTurn = turn

    logger.append({
      t_ms: logger.elapsedMs(),
      run: runId,
      rev: 1,
      event: 'executor_turn_start',
      turnId,
      packetId,
      primaryStreamId: packet.primaryStreamId,
      directiveVersion,
      triggerSource: packet.source,
      model: `${model.provider}/${model.model}`,
      modelSource: model.source,
      frameCount: turn.frames.length,
      ...frameAgeMs !== undefined ? { frameAgeMs } : {},
      queueWaitMs,
      frameSeqs: turn.frames.map(frame => frame.seq),
    })
    this.options.onEvent?.({ type: 'turn_start', detail: turnId })

    const attachments = this.options.attachments ?? resolveAttachments(this.options.ctx)
    if (attachments === undefined) {
      await this.finalizeTurn(turn, 'error', 'DSH attachments service is unavailable; cannot send frame images to the executor.')
      return
    }

    // Save frame attachments once; retries reuse them.
    const refs = new Map<string, ImageAttachmentRef | undefined>()
    for (const frame of turn.frames) {
      const key = `${frame.streamId}:${frame.seq}`
      if (refs.has(key)) continue
      try {
        const ref = await attachments.saveImage({
          data: Buffer.from(frame.jpegBase64, 'base64'),
          mediaType: 'image/jpeg',
          name: `realtime-${packet.primaryStreamId}-f${frame.seq}.jpg`,
        })
        refs.set(key, ref)
      } catch (error: unknown) {
        logger.append({
          t_ms: logger.elapsedMs(),
          run: runId,
          rev: 1,
          event: 'error',
          message: `Failed to save executor frame attachment (stream ${frame.streamId} seq ${frame.seq}): ${errorMessage(error)}`,
        })
        refs.set(key, undefined)
      }
    }
    const latestBoundFrame = turn.frames[turn.frames.length - 1]
    if (latestBoundFrame !== undefined) {
      const latestRef = refs.get(`${latestBoundFrame.streamId}:${latestBoundFrame.seq}`)
      if (latestRef !== undefined) turn.latestImageRef = latestRef
    }
    if (turn.interrupted || this.stopped) {
      await this.finalizeTurn(turn, turn.interruptReason ?? 'interrupted')
      return
    }

    let finishError: string | undefined
    let lastReasonKind: string = 'stop'
    let attempt = 0
    while (!turn.interrupted && !this.stopped) {
      let reducedFramesThisAttempt = false
      const frames = turn.frames
      const latest = frames[frames.length - 1]
      if (latest === undefined) {
        finishError = 'packet has no frames'
        break
      }
      const primaryDesc = this.options.streams.getStream(packet.primaryStreamId)
      const streamLabel = primaryDesc === undefined
        ? 'unknown stream'
        : `(${primaryDesc.scope}${primaryDesc.process !== undefined ? `, ${primaryDesc.process}` : ''}; window "${primaryDesc.title}")`
      const systemPrompt = buildExecutorSystemPrompt({
        directive,
        primaryStreamId: packet.primaryStreamId,
        primaryStreamLabel: streamLabel,
      })
      const userText = buildExecutorUserText({
        packet,
        frameCount: frames.length,
        recentActions: this.recentActions,
        latestWidth: latest.width,
        latestHeight: latest.height,
        ...this.prevTurnResultLine !== undefined ? { prevTurnResult: this.prevTurnResultLine } : {},
        ...turn.triggerNote !== undefined ? { triggerNote: turn.triggerNote } : {},
      })
      const content: ContentBlock[] = [{
        type: 'text',
        text: userText.join('\n'),
      }]
      for (let idx = 0; idx < frames.length; idx += 1) {
        const frame = frames[idx]!
        content.push({ type: 'text', text: formatPacketFrameLabel(frame, idx, frames.length) })
        const ref = refs.get(`${frame.streamId}:${frame.seq}`)
        if (ref !== undefined) content.push({ type: 'image', attachment: ref })
      }
      content.push({
        type: 'text',
        text: `Latest frame is ${latest.width}x${latest.height}. Reply with ONLY <action:act> - begin ... <action:act> - end using exact image pixel coordinates.`,
      })
      const historyMessages = this.buildHistoryMessages()
      const userMessage = { role: 'user' as const, content }
      const options: GenerateOptions = {
        provider: model.provider,
        model: model.model,
        system: systemPrompt,
        messages: [...historyMessages, userMessage],
        maxTokens: this.options.executorConfig.maxOutputTokens ?? 512,
        temperature: 0,
        signal: turn.controller.signal,
      }
      const parser = new StreamingVisionActionParser()
      turn.gotText = false
      let streamError: string | undefined
      try {
        for await (const chunk of this.options.ctx.llm.stream(options)) {
          if (turn.interrupted || turn.blockTerminated || this.stopped) break
          if (chunk.type === 'text-delta' && chunk.text.length > 0) {
            if (turn.modelOutput.length < 4000) {
              turn.modelOutput = (turn.modelOutput + chunk.text).slice(0, 4000)
            }
            if (!turn.gotText) {
              turn.gotText = true
              turn.firstTokenMs = this.options.nowMs() - startedAtMs
            }
            const events = parser.push(chunk.text)
            this.handleParserEvents(turn, events, directive, packet)
          } else if (chunk.type === 'finish') {
            lastReasonKind = chunk.reason.kind
            if (chunk.reason.kind === 'error') {
              streamError = `${chunk.reason.failure.code}: ${chunk.reason.failure.message}`
              const offload = chunk.reason.failure.code === 'IMAGE_OFFLOAD_REQUIRED'
              if (offload && !turn.gotText && turn.frames.length > 1 && attempt < 4) {
                const reduced = dropOldestNonTriggerFrame(turn.frames)
                if (reduced.length < turn.frames.length) {
                  attempt += 1
                  reducedFramesThisAttempt = true
                  turn.frames = reduced
                  for (const frame of reduced) {
                    const key = `${frame.streamId}:${frame.seq}`
                    if (!refs.has(key)) {
                      try {
                        const ref = await attachments.saveImage({
                          data: Buffer.from(frame.jpegBase64, 'base64'),
                          mediaType: 'image/jpeg',
                          name: `realtime-${packet.primaryStreamId}-f${frame.seq}.jpg`,
                        })
                        refs.set(key, ref)
                      } catch { refs.set(key, undefined) }
                    }
                  }
                }
              }
            } else if (chunk.reason.kind === 'aborted') {
              streamError = chunk.reason.failure?.message ?? 'aborted'
            }
          }
        }
        if (!streamError && lastReasonKind === 'stop' && !turn.blockTerminated) {
          const trailing = parser.finish()
          this.handleParserEvents(turn, trailing, directive, packet)
        }
      } catch (error: unknown) {
        if (turn.interrupted || turn.controller.signal.aborted) {
          // Expected abort: fall through to finalize with the interrupt reason.
        } else {
          streamError = errorMessage(error)
        }
      }

      if (turn.interrupted || this.stopped) break
      if (streamError !== undefined) {
        const offloadRetry = reducedFramesThisAttempt && lastReasonKind === 'error' && streamError.startsWith('IMAGE_OFFLOAD_REQUIRED') && !turn.gotText
        if (offloadRetry && attempt < 4) continue
        finishError = streamError
        break
      }
      break
    }

    try { await turn.actionQueue } catch { /* individual action failures are recorded */ }

    if (finishError !== undefined && !turn.interrupted) {
      turn.lastError = finishError
      await this.finalizeTurn(turn, 'error', finishError)
      return
    }
    if (turn.interrupted || this.stopped) {
      await this.finalizeTurn(turn, turn.interruptReason ?? 'interrupted')
      return
    }
    if (turn.doneReason !== undefined) {
      await this.finalizeTurn(turn, 'done')
      return
    }
    if (turn.actionRecords.length === 0) {
      await this.finalizeTurn(turn, 'no_actions')
      return
    }
    await this.finalizeTurn(turn, 'completed')
  }

  private handleParserEvents(
    turn: ActiveExecutorTurn,
    events: ReturnType<StreamingVisionActionParser['push']>,
    directive: Directive | undefined,
    packet: FramePacket,
  ): void {
    const logger = this.options.logger
    const runId = logger.runId ?? 'realtime'
    for (const ev of events) {
      if (turn.interrupted || turn.blockTerminated) return
      if (ev.kind === 'error') {
        logger.append({
          t_ms: logger.elapsedMs(),
          run: runId,
          rev: 1,
          event: 'error',
          message: `Executor action protocol error (${ev.code}): ${ev.message}`,
        })
        continue
      }
      if (ev.kind === 'begin') {
        turn.actionName = ev.name
        continue
      }
      if (ev.kind !== 'action') continue
      const action = ev.action
      const rawLine = ev.rawLine
      if (action.op === 'skip') {
        turn.skipped = true
        this.consecutiveLooks = 0
        this.recordPseudoAction(turn, 'skip', rawLine, true, undefined, 'skip')
        this.terminateActionBlock(turn, 'executor_skip')
        return
      }
      if (action.op === 'done') {
        turn.doneReason = action.reason
        this.consecutiveLooks = 0
        this.recordPseudoAction(turn, 'done', rawLine, true, undefined, 'done')
        this.terminateActionBlock(turn, 'executor_done')
        return
      }
      if (action.op === 'look') {
        if (directive?.mode === 'loop') continue
        if (this.consecutiveLooks >= this.maxWatchLooks) {
          logger.append({
            t_ms: logger.elapsedMs(),
            run: runId,
            rev: 1,
            event: 'error',
            message: `Executor LOOK ignored: consecutive LOOK limit (${this.maxWatchLooks}) reached in watch mode`,
          })
          continue
        }
        this.consecutiveLooks += 1
        turn.lookRequest = {
          ...action.count !== undefined ? { count: action.count } : {},
          ...action.spanMs !== undefined ? { spanMs: action.spanMs } : {},
        }
        this.recordPseudoAction(turn, 'look', rawLine, true, undefined, 'look')
        continue
      }
      if (!isAllowedOp(directive, action.op)) {
        const record: ActionRecord = {
          turnId: turn.turnId,
          index: ++turn.actionCount,
          atMs: this.options.nowMs(),
          streamId: packet.primaryStreamId,
          action: rawLine,
          op: action.op,
          executor: 'native',
          ok: false,
          error: `OP_NOT_ALLOWED:${action.op}`,
          fallbackReason: 'allowed_ops',
        }
        turn.actionRecords.push(record)
        this.recordActionRecord(record)
        continue
      }
      if (turn.actionCount >= this.maxActionsPerTurn) {
        turn.truncatedByMaxActions = true
        this.terminateActionBlock(turn, 'executor_max_actions_reached')
        logger.append({
          t_ms: logger.elapsedMs(),
          run: runId,
          rev: 1,
          event: 'executor_turn_truncated',
          turnId: turn.turnId,
          maxActionsPerTurn: this.maxActionsPerTurn,
          skippedAction: rawLine,
        })
        return
      }
      this.consecutiveLooks = 0
      let effectiveAction: VisionAction = action
      if (action.op === 'wait') {
        const remainingWaitMs = Math.max(0, this.maxWaitTotalPerTurnMs - turn.totalWaitMs)
        const waitMs = Math.max(0, Math.min(this.maxWaitMs, Math.round(action.ms), remainingWaitMs))
        turn.totalWaitMs += waitMs
        effectiveAction = { op: 'wait', ms: waitMs }
      }
      const actionIndex = ++turn.actionCount
      const actionId = `${turn.turnId}-a${actionIndex}`
      turn.actionQueue = turn.actionQueue.then(async () => {
        if (turn.interrupted || this.stopped) return
        const stream = this.options.streams.getStream(packet.primaryStreamId)
        const backend = this.options.streams.getBackend(packet.primaryStreamId)
        const startedAt = this.options.nowMs()
        let record: ActionRecord
        if (stream === undefined || backend === undefined) {
          record = {
            turnId: turn.turnId,
            index: actionIndex,
            atMs: startedAt,
            streamId: packet.primaryStreamId,
            action: rawLine,
            op: effectiveAction.op,
            executor: 'native',
            ok: false,
            latencyMs: 0,
            error: `STREAM_UNAVAILABLE:${packet.primaryStreamId}`,
            fallbackReason: 'stream_removed',
          }
        } else {
          const routed = await this.options.router.execute({
            sessionId: this.options.agent.id,
            agent: this.options.agent,
            stream,
            backend,
            action: effectiveAction,
            actionId,
            space: { refWidth: turn.frames[turn.frames.length - 1]?.width ?? 960, refHeight: turn.frames[turn.frames.length - 1]?.height ?? 600 },
            ...turn.frames[turn.frames.length - 1]?.srcRect !== undefined ? { frameSrc: turn.frames[turn.frames.length - 1]!.srcRect } : {},
            ensureForeground: () => this.options.streams.ensureForeground(packet.primaryStreamId),
          })
          record = {
            turnId: turn.turnId,
            index: actionIndex,
            atMs: startedAt,
            streamId: packet.primaryStreamId,
            action: rawLine,
            op: effectiveAction.op,
            executor: routed.executor,
            ok: routed.result.ok,
            latencyMs: Math.max(0, this.options.nowMs() - startedAt),
            ...routed.fallbackReason !== undefined ? { fallbackReason: routed.fallbackReason } : {},
            ...routed.fallbackDetail !== undefined ? { fallbackDetail: routed.fallbackDetail } : {},
            ...routed.result.error !== undefined ? { error: routed.result.error } : {},
          }
        }
        turn.actionRecords.push(record)
        this.recordActionRecord(record)
        if (record.ok) {
          this.recentActions.push(`${describeVisionAction(effectiveAction)} @${Math.round((this.options.nowMs() - turn.startedAtMs) / 10) / 100}s`)
          if (this.recentActions.length > 20) this.recentActions.splice(0, this.recentActions.length - 20)
        }
      })
    }
  }

  /** Stop accepting further lines from the current action block and abort remaining generation. */
  private terminateActionBlock(turn: ActiveExecutorTurn, reason: string): void {
    turn.blockTerminated = true
    turn.naturalTermination = true
    turn.controller.abort(new Error(reason))
  }

  private recordPseudoAction(
    turn: ActiveExecutorTurn,
    op: VisionAction['op'],
    rawLine: string,
    ok: boolean,
    error: string | undefined,
    reason: string,
  ): void {
    const record: ActionRecord = {
      turnId: turn.turnId,
      index: turn.actionRecords.length + 1,
      atMs: this.options.nowMs(),
      streamId: turn.packet.primaryStreamId,
      action: rawLine,
      op,
      executor: 'native',
      ok,
      fallbackReason: reason,
      ...error !== undefined ? { error } : {},
    }
    turn.actionRecords.push(record)
    this.recordActionRecord(record)
  }

  private recordActionRecord(record: ActionRecord): void {
    this.recentActionRecords.push(record)
    if (this.recentActionRecords.length > 80) this.recentActionRecords.splice(0, this.recentActionRecords.length - 80)
    this.options.logger.append({
      t_ms: this.options.logger.elapsedMs(),
      run: this.options.logger.runId ?? 'realtime',
      rev: 1,
      event: 'action_recorded',
      turnId: record.turnId,
      index: record.index,
      streamId: record.streamId,
      action: record.action,
      op: record.op,
      executor: record.executor,
      ok: record.ok,
      ...record.fallbackReason !== undefined ? { fallbackReason: record.fallbackReason } : {},
      ...record.fallbackDetail !== undefined ? { fallbackDetail: record.fallbackDetail } : {},
      ...record.latencyMs !== undefined ? { latencyMs: record.latencyMs } : {},
      ...record.error !== undefined ? { error: record.error } : {},
    })
    try { this.options.onAction?.(record) } catch { /* ignore */ }
  }

  private async finalizeTurn(turn: ActiveExecutorTurn, endReason: ExecutorEndReason, error?: string): Promise<void> {
    const durationMs = Math.max(0, this.options.nowMs() - turn.startedAtMs)
    const lastFrame = turn.frames[turn.frames.length - 1]
    const actions = turn.actionRecords.filter(record => record.op !== 'done' && record.op !== 'skip' && record.op !== 'look')
    const failed = actions.filter(record => !record.ok)
    const degraded = actions.filter(record => record.fallbackReason !== undefined && (record.fallbackReason.startsWith('cua_') || record.fallbackReason.includes('foreground_denied')))
    const foregroundDenied = actions.some(record => record.error === 'TARGET_NOT_FOREGROUND' || (record.fallbackReason ?? '').includes('foreground_denied'))
    const report: ExecutorTurnReport = {
      turnId: turn.turnId,
      packetId: turn.packet.packetId,
      triggerSource: turn.packet.source,
      primaryStreamId: turn.packet.primaryStreamId,
      startedAtMs: turn.startedAtMs,
      durationMs,
      actionCount: actions.length,
      successCount: actions.filter(record => record.ok).length,
      failedCount: failed.length,
      degradedCount: degraded.length,
      lastFrameSeq: lastFrame?.seq ?? 0,
      lastFrameTMs: lastFrame?.frameTMs ?? turn.packet.anchorTMs,
      endReason,
      ...error !== undefined ? { error } : {},
      ...foregroundDenied ? { needScope: 'desktop' as const } : {},
      ...turn.doneReason !== undefined ? { doneReason: turn.doneReason } : {},
      ...turn.truncatedByMaxActions ? { truncated: true } : {},
      ...turn.skipped ? { skipped: true } : {},
      ...turn.frameAgeMs !== undefined ? { frameAgeMs: turn.frameAgeMs } : {},
      ...turn.queueWaitMs !== undefined ? { queueWaitMs: turn.queueWaitMs } : {},
      ...turn.actionName !== undefined ? { actionName: turn.actionName } : {},
      actions,
      model: `${turn.model.provider}/${turn.model.model}`,
      modelSource: turn.model.source,
    }
    this.options.logger.append({
      t_ms: this.options.logger.elapsedMs(),
      run: this.options.logger.runId ?? 'realtime',
      rev: 1,
      event: 'executor_turn_end',
      turnId: turn.turnId,
      packetId: turn.packet.packetId,
      durationMs,
      actionCount: report.actionCount,
      successCount: report.successCount,
      failedCount: report.failedCount,
      degradedCount: report.degradedCount,
      endReason,
      ...turn.truncatedByMaxActions ? { truncated: true } : {},
      ...turn.actionName !== undefined ? { actionName: turn.actionName } : {},
      ...error !== undefined ? { error } : {},
    })
    if (endReason !== 'interrupted' && endReason !== 'paused' && endReason !== 'aborted' && endReason !== 'directive_updated') {
      this.recordSlidingHistory(turn, report)
    }
    this.recordTurnReport(report)
    if (this.activeTurn === turn) this.activeTurn = undefined
    this.options.onEvent?.({ type: 'turn_end', detail: `${turn.turnId}:${endReason}` })
    if (endReason !== 'interrupted' && endReason !== 'paused' && endReason !== 'directive_updated' && endReason !== 'aborted') {
      if (turn.lookRequest !== undefined) {
        try { this.options.onLookRequest?.(turn.packet.primaryStreamId, turn.lookRequest) } catch { /* ignore */ }
      }
    }
    try { this.options.onTurnReport?.(report) } catch { /* ignore */ }
  }

  private recordTurnReport(report: ExecutorTurnReport): void {
    this.recentTurns.push(report)
    if (this.recentTurns.length > 20) this.recentTurns.splice(0, this.recentTurns.length - 20)
  }
}

