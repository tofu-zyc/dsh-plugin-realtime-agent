/**
 * ActionRouter (v2): routes executor actions by stream scope and executor capability.
 *
 * - desktop stream -> native SendInput always (screen coordinates; the UI marks it as pointer-owning).
 * - window stream -> CUA window-directed background input by default; native SendInput only after a
 *   successful foreground check (never blindly clicks through an occluding window).
 * - CUA failures degrade that stream to the guarded native path; foreground denial fails the action
 *   and reports it so the planner can switch to a desktop stream.
 * - All dispatch goes through a process-wide DesktopActionArbiter so concurrent sessions never interleave input.
 *
 * @module @deepseek-ai/dsh-realtime-agent/action-router
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { CuaActionExecutor, decideActionRoute } from './cua-executor.ts'
import { executeSemanticAction, type SemanticCommand, type SemanticOutcome } from './semantic-actions.ts'
import type { StreamBackend } from './stream-manager.ts'
import { describeUnifiedCommand } from './unified-protocol.ts'
import type {
  ActionCoordinateSpace,
  ActionExecutorConfig,
  ActionRecord,
  FrameSrcRect,
  StreamDesc,
  VisionAction,
  VisionActionExecutionResult,
} from './types.ts'

export type { SemanticCommand, SemanticOutcome } from './semantic-actions.ts'

/** Result of waiting for the arbiter lock. */
export type ArbiterResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly busy: true }

/** Process-wide serialization of shell-changing input dispatch across realtime sessions. */
export class DesktopActionArbiter {
  private chain: Promise<void> = Promise.resolve()
  private currentOwner: string | undefined

  /** Whether an action is currently being dispatched by some session. */
  isBusy(): boolean {
    return this.currentOwner !== undefined
  }

  /** Session currently holding the action lock, if any. */
  currentOwnerId(): string | undefined {
    return this.currentOwner
  }

  /**
   * Run `task` once the lock is free. Returns `{ok:false,busy:true}` when the lock is not
   * acquired within `timeoutMs`; a timed-out task never runs later.
   */
  async withLock<T>(owner: string, task: () => Promise<T>, timeoutMs: number = 8000): Promise<ArbiterResult<T>> {
    let release!: () => void
    const gate = new Promise<void>((resolvePromise) => { release = resolvePromise })
    const previous = this.chain
    this.chain = previous.then(() => gate)
    // Only waiting for the lock is bounded by timeoutMs. Once a task owns the lock it runs to
    // completion and its real result is reported; otherwise a slow action (e.g. a first-use CUA
    // consent prompt) would be reported as failed while still clicking later in the background.
    const acquired = await new Promise<boolean>((resolvePromise) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolvePromise(false)
      }, Math.max(1, timeoutMs))
      void previous.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(true)
      })
    })
    if (!acquired) {
      // Our placeholder is still queued in the chain; release it as soon as the current owner finishes.
      void previous.then(() => release())
      return { ok: false, busy: true }
    }
    this.currentOwner = owner
    try {
      return { ok: true, value: await task() }
    } finally {
      this.currentOwner = undefined
      release()
    }
  }
}

/** Shared process-wide arbiter (the plugin runs in one host process). */
export const sharedDesktopActionArbiter = new DesktopActionArbiter()

export interface ActionRouterOptions {
  readonly ctx: Context
  readonly mode: ActionExecutorConfig['mode']
  readonly arbiter?: DesktopActionArbiter
  readonly timeoutMs?: number
  /** Maximum duration of one wait action in ms (default 250). */
  readonly waitMaxMs?: number
  /** Internal tool resolver that bypasses the planner allowlist (used for raw `cua`). */
  readonly resolveInternalTool?: (name: string, scope?: unknown) => ToolDefinition | undefined
}

export interface RoutedActionRequest {
  readonly sessionId: string
  readonly agent: Agent
  readonly stream: StreamDesc
  readonly backend: StreamBackend
  readonly action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>
  readonly actionId: string
  readonly space?: ActionCoordinateSpace
  readonly frameSrc?: FrameSrcRect
  /** Foreground guard forwarded to the session (native helper ensureForeground). */
  readonly ensureForeground: () => Promise<{ readonly ok: boolean }>
  /** Native input epoch captured when the model produced this action. */
  readonly controlEpoch?: number
  /** Session guard rechecked after lock acquisition and immediately before dispatch. */
  readonly assertControlCurrent?: () => boolean
}

export interface RoutedActionResult {
  readonly result: VisionActionExecutionResult
  readonly executor: 'cua' | 'native'
  readonly fallbackReason?: string
  /** Detail behind fallbackReason, e.g. the CUA failure message that triggered native fallback. */
  readonly fallbackDetail?: string
  readonly foregroundDenied?: boolean
}

/** Input for {@link ActionRouter.observeSemantic}. */
export interface ObserveSemanticRequest {
  readonly agent: Agent
  readonly stream: StreamDesc
}

/** Fresh accessibility tree observation for unified-model `@elementId` targets. */
export interface SemanticObservation {
  readonly ok: boolean
  readonly streamId: string
  readonly tree: string
  readonly snapshotId?: string
  readonly error?: string
}

/** Input for {@link ActionRouter.executeSemantic}. */
export interface ExecuteSemanticRequest {
  readonly sessionId: string
  readonly agent: Agent
  readonly stream: StreamDesc
  readonly backend: StreamBackend
  readonly command: SemanticCommand
  readonly actionId: string
  readonly turnId: string
  readonly index: number
  readonly frameSrc?: FrameSrcRect
  readonly ensureForeground: () => Promise<{ readonly ok: boolean }>
  /** Synchronous control-epoch guard checked immediately before dispatch. */
  readonly assertControlCurrent?: () => boolean
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, Math.max(0, ms)))
}

/** Routes one action to CUA or native SendInput according to stream scope and route state. */
export class ActionRouter {
  private readonly options: ActionRouterOptions
  private readonly arbiter: DesktopActionArbiter
  private readonly cuaExecutors = new Map<string, CuaActionExecutor>()
  private readonly degraded = new Map<string, string>()

  constructor(options: ActionRouterOptions) {
    this.options = options
    this.arbiter = options.arbiter ?? sharedDesktopActionArbiter
  }

  /** Reason a window stream has been degraded to native input, if any. */
  degradedReason(streamId: string): string | undefined {
    return this.degraded.get(streamId)
  }

  /** Forget per-stream CUA executors and degradation state (when a stream is removed/restarted). */
  resetStream(streamId: string): void {
    const executor = this.cuaExecutors.get(streamId)
    if (executor !== undefined && 'dispose' in executor && typeof (executor as { dispose?: unknown }).dispose === 'function') {
      try { (executor as { dispose(): void }).dispose() } catch { /* ignore */ }
    }
    this.cuaExecutors.delete(streamId)
    this.degraded.delete(streamId)
  }

  /**
   * Read a fresh accessibility tree for a window stream's CUA target.
   *
   * @param request - Agent and stream whose CUA accessibility tree is observed.
   * @returns Fresh tree and snapshot id on success; a clear failure for desktop or unavailable CUA.
   */
  async observeSemantic(request: ObserveSemanticRequest): Promise<SemanticObservation> {
    const stream = request.stream
    const unavailable = this.semanticUnavailableReason(stream)
    if (unavailable !== undefined) {
      return { ok: false, streamId: stream.streamId, tree: '', error: unavailable }
    }
    const executor = this.cuaExecutorForStream(request.agent, stream)
    try {
      const state = await executor.observeState()
      if (!state.ok) {
        return {
          ok: false,
          streamId: stream.streamId,
          tree: '',
          error: state.code !== undefined ? `${state.code}: ${state.error}` : state.error,
        }
      }
      return {
        ok: true,
        streamId: stream.streamId,
        tree: state.tree,
        snapshotId: state.snapshotId,
      }
    } catch (error) {
      return { ok: false, streamId: stream.streamId, tree: '', error: messageOf(error) }
    }
  }

  /**
   * Execute one semantic element command through the global arbiter.
   *
   * @param request - Semantic command, target stream, and control-epoch guard.
   * @returns Action record with redacted command description and semantic outcome.
   */
  async executeSemantic(request: ExecuteSemanticRequest): Promise<ActionRecord> {
    const startedAt = Date.now()
    if (!this.controlCurrent(request.assertControlCurrent)) {
      return this.buildSemanticRecord(request, startedAt, { ok: false, error: 'STALE_CONTROL_EPOCH' })
    }
    const unavailable = this.semanticUnavailableReason(request.stream)
    if (unavailable !== undefined) {
      return this.buildSemanticRecord(request, startedAt, { ok: false, error: unavailable })
    }
    const executor = this.cuaExecutorForStream(request.agent, request.stream)
    const outcome = await this.arbiter.withLock(
      request.sessionId,
      () => this.dispatchSemanticLocked(request, executor, startedAt),
      this.options.timeoutMs ?? 8000,
    )
    if (!outcome.ok) {
      return this.buildSemanticRecord(request, startedAt, {
        ok: false,
        error: 'DESKTOP_ACTION_BUSY',
        fallbackReason: 'arbiter_busy',
      })
    }
    return outcome.value
  }

  private async dispatchSemanticLocked(
    request: ExecuteSemanticRequest,
    executor: CuaActionExecutor,
    startedAt: number,
  ): Promise<ActionRecord> {
    if (!this.controlCurrent(request.assertControlCurrent)) {
      return this.buildSemanticRecord(request, startedAt, { ok: false, error: 'STALE_CONTROL_EPOCH' })
    }
    try {
      const result = await executeSemanticAction(executor, request.command, {
        ...request.assertControlCurrent !== undefined
          ? { assertControlCurrent: request.assertControlCurrent }
          : {},
      })
      return this.buildSemanticRecord(request, startedAt, {
        ok: result.ok,
        ...result.outcome !== undefined ? { outcome: result.outcome } : {},
        ...result.error !== undefined ? { error: result.error } : {},
      })
    } catch (error) {
      return this.buildSemanticRecord(request, startedAt, {
        ok: false,
        outcome: 'UNCERTAIN',
        error: messageOf(error),
      })
    }
  }

  private buildSemanticRecord(
    request: ExecuteSemanticRequest,
    startedAt: number,
    result: {
      readonly ok: boolean
      readonly outcome?: SemanticOutcome
      readonly error?: string
      readonly fallbackReason?: string
    },
  ): ActionRecord {
    return {
      turnId: request.turnId,
      index: request.index,
      atMs: startedAt,
      streamId: request.stream.streamId,
      action: describeUnifiedCommand(request.command),
      op: request.command.kind,
      executor: request.stream.scope === 'desktop' ? 'native' : 'cua',
      ok: result.ok,
      latencyMs: Math.max(0, Date.now() - startedAt),
      ...result.outcome !== undefined ? { outcome: result.outcome } : {},
      ...result.error !== undefined ? { error: result.error } : {},
      ...result.fallbackReason !== undefined ? { fallbackReason: result.fallbackReason } : {},
    }
  }

  private semanticUnavailableReason(stream: StreamDesc): string | undefined {
    if (stream.scope !== 'window') return 'SEMANTIC_REQUIRES_WINDOW_STREAM'
    if (this.options.mode === 'native') return 'SEMANTIC_CUA_DISABLED'
    const degradedReason = this.degraded.get(stream.streamId) ?? stream.cuaDegradedReason
    if (degradedReason !== undefined) return `cua_degraded:${degradedReason}`
    return undefined
  }

  private controlCurrent(callback: (() => boolean) | undefined): boolean {
    if (callback === undefined) return true
    try {
      return callback() === true
    } catch {
      return false
    }
  }

  private staleResult(request: RoutedActionRequest): RoutedActionResult {
    return {
      result: {
        id: request.actionId,
        op: request.action.op,
        ok: false,
        tMs: Date.now(),
        error: 'STALE_CONTROL_EPOCH',
      },
      executor: request.stream.scope === 'desktop' ? 'native' : 'cua',
      fallbackReason: 'stale_control_epoch',
    }
  }

  /** Execute one routed action through the global arbiter. */
  async execute(request: RoutedActionRequest): Promise<RoutedActionResult> {
    if (!this.controlCurrent(request.assertControlCurrent)) return this.staleResult(request)
    if (request.action.op === 'wait') {
      const ms = Math.min(this.options.waitMaxMs ?? 250, Math.max(0, request.action.ms))
      await sleep(ms)
      if (!this.controlCurrent(request.assertControlCurrent)) return this.staleResult(request)
      return {
        result: { id: request.actionId, op: 'wait', ok: true, tMs: Date.now() },
        executor: 'native',
      }
    }
    const outcome = await this.arbiter.withLock(
      request.sessionId,
      () => this.dispatchLocked(request),
      this.options.timeoutMs ?? 8000,
    )
    if (!outcome.ok) {
      return {
        result: {
          id: request.actionId,
          op: request.action.op,
          ok: false,
          tMs: Date.now(),
          error: 'DESKTOP_ACTION_BUSY',
        },
        executor: request.stream.scope === 'desktop' ? 'native' : 'cua',
        fallbackReason: 'arbiter_busy',
      }
    }
    return outcome.value
  }

  private async dispatchLocked(request: RoutedActionRequest): Promise<RoutedActionResult> {
    if (!this.controlCurrent(request.assertControlCurrent)) return this.staleResult(request)
    const { stream, backend, action, actionId, space, frameSrc } = request
    if (stream.scope === 'desktop') {
      return this.executeNative(request, 'desktop_stream_native_sendinput')
    }

    const combinedTitle = [stream.title, stream.process].filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ')
    const degradedReason = this.degraded.get(stream.streamId) ?? stream.cuaDegradedReason
    if (degradedReason !== undefined) {
      return this.executeNative(request, `cua_degraded:${degradedReason}`)
    }
    const decision = decideActionRoute({
      mode: this.options.mode,
      actionOp: action.op,
      windowTitle: combinedTitle.length > 0 ? combinedTitle : (stream.hwnd ?? 'window'),
    })
    if (!decision.useCua) {
      return decision.reason === 'wait_runs_on_native_backend'
        ? this.executeNative(request)
        : this.executeNative(request, decision.reason)
    }

    if (!this.controlCurrent(request.assertControlCurrent)) return this.staleResult(request)
    const cua = this.cuaExecutorFor(request)
    let cuaResult
    try {
      cuaResult = await cua.execute(actionId, action, space, frameSrc)
    } catch (error) {
      cuaResult = { id: actionId, op: action.op, ok: false, tMs: 0, error: messageOf(error), degrade: true, code: 'CUA_ACTION_FAILED' }
    }
    if (cuaResult.ok) {
      return { result: cuaResult, executor: 'cua' }
    }
    const cuaCode = cuaResult.code ?? cuaResult.error ?? 'cua_failed'
    const cuaRoute = cuaResult.route ?? 'program'
    const degradeReason = `${cuaRoute}:${cuaCode}`
    if (cuaResult.degrade !== false) this.degraded.set(stream.streamId, degradeReason)
    const fallbackReason = `cua_failed:${degradeReason}`
    const fallbackDetail = cuaResult.error ?? cuaCode
    return this.executeNative(request, fallbackReason, backend, fallbackDetail)
  }

  private cuaExecutorFor(request: RoutedActionRequest): CuaActionExecutor {
    return this.cuaExecutorForStream(request.agent, request.stream)
  }

  private cuaExecutorForStream(agent: Agent, stream: StreamDesc): CuaActionExecutor {
    const streamId = stream.streamId
    const existing = this.cuaExecutors.get(streamId)
    if (existing !== undefined) return existing
    const executor = new CuaActionExecutor({
      ctx: this.options.ctx,
      agent,
      windowTitle: stream.title,
      ...stream.process !== undefined ? { processName: stream.process } : {},
      allowProgramPath: false,
      ...this.options.resolveInternalTool !== undefined ? { resolveInternalTool: this.options.resolveInternalTool } : {},
      config: {
        mode: this.options.mode,
      },
    })
    this.cuaExecutors.set(streamId, executor)
    return executor
  }

  private async executeNative(
    request: RoutedActionRequest,
    fallbackReason?: string,
    backend: StreamBackend = request.backend,
    fallbackDetail?: string,
  ): Promise<RoutedActionResult> {
    const detail = fallbackDetail !== undefined ? { fallbackDetail } : {}
    const { stream, action, actionId, space } = request
    if (stream.scope === 'window') {
      let foregroundOk = false
      try {
        const ensured = await request.ensureForeground()
        foregroundOk = ensured.ok
      } catch {
        foregroundOk = false
      }
      if (!foregroundOk) {
        return {
          result: {
            id: actionId,
            op: action.op,
            ok: false,
            tMs: Date.now(),
            error: 'TARGET_NOT_FOREGROUND',
          },
          executor: 'native',
          ...(fallbackReason !== undefined
            ? { fallbackReason: `${fallbackReason}+foreground_denied` }
            : { fallbackReason: 'foreground_denied' }),
          ...detail,
          foregroundDenied: true,
        }
      }
    }
    try {
      const result = await backend.executeAction(
        actionId,
        action,
        space,
        stream.scope === 'window' || request.controlEpoch !== undefined
          ? {
            ...stream.scope === 'window' ? { requireForeground: true } : {},
            ...request.controlEpoch !== undefined ? { controlEpoch: request.controlEpoch } : {},
          }
          : {},
      )
      return {
        result,
        executor: 'native',
        ...fallbackReason !== undefined ? { fallbackReason } : {},
        ...detail,
      }
    } catch (error) {
      return {
        result: {
          id: actionId,
          op: action.op,
          ok: false,
          tMs: Date.now(),
          error: messageOf(error),
        },
        executor: 'native',
        ...fallbackReason !== undefined ? { fallbackReason } : {},
        ...detail,
      }
    }
  }
}
