/**
 * CUA-backed background action execution for the realtime agent.
 *
 * The DXGI vision stream stays the observation source. Actions are dispatched to the window that
 * stream targets through DSH's own CUA pipeline (`cua_run_code` -> `cua`), so clicks are window-directed
 * PostMessage input: they don't move the system pointer or steal foreground and they get DSH's built-in
 * window preview, border and virtual pointer overlays for free.
 *
 * Window streams always try CUA first; CUA itself decides whether it can drive a window. Only CUA failures
 * (or actions CUA does not support, such as scroll and wait) route to the native backend via
 * {@link decideActionRoute}, and a CUA failure degrades later actions of that stream to the guarded native
 * fallback as well.
 *
 * @module @deepseek-ai/dsh-realtime-agent/cua-executor
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {
  SemanticElementDriver,
  SemanticMutationResult,
  SemanticStateRead,
} from './semantic-actions.ts'
import type {
  ActionCoordinateSpace,
  ActionExecutorConfig,
  CuaActionResult,
  CuaActionExecutorLike,
  FrameSrcRect,
  VisionAction,
  WindowBoundsRect,
} from './types.ts'

const RESULT_MARKER = '__RTCUA__'
const DEFAULT_REF_WIDTH = 960
const DEFAULT_REF_HEIGHT = 600
const SEMANTIC_MAX_ELEMENTS = 500

/** Clamp a 0..1000 relative coordinate into CUA's accepted 0..999 range. */
export function clampRelativeCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(999, Math.max(0, Math.round(value)))
}

/**
 * Convert one image-pixel coordinate from the DXGI frame stream into CUA's relative 0..999 window
 * coordinates. When capture ROI and CUA window bounds are known they are mapped through virtual-screen
 * pixels, which also tolerates a window that extends past the captured monitor.
 */
export function mapImagePointToRelative(
  px: number,
  py: number,
  refWidth: number | undefined,
  refHeight: number | undefined,
  src: FrameSrcRect | undefined,
  bounds: WindowBoundsRect | undefined,
): { readonly x: number; readonly y: number } {
  const fw = refWidth !== undefined && refWidth > 0 ? refWidth : DEFAULT_REF_WIDTH
  const fh = refHeight !== undefined && refHeight > 0 ? refHeight : DEFAULT_REF_HEIGHT
  if (src !== undefined && bounds !== undefined && src.w > 0 && src.h > 0 && bounds.width > 0 && bounds.height > 0) {
    const screenX = src.x + (px * src.w) / fw
    const screenY = src.y + (py * src.h) / fh
    return {
      x: clampRelativeCoordinate(((screenX - bounds.x) / bounds.width) * 1000),
      y: clampRelativeCoordinate(((screenY - bounds.y) / bounds.height) * 1000),
    }
  }
  return {
    x: clampRelativeCoordinate((px / fw) * 1000),
    y: clampRelativeCoordinate((py / fh) * 1000),
  }
}

/** Decide which executor should handle one action for the current target window. */
export function decideActionRoute(input: {
  readonly mode: ActionExecutorConfig['mode']
  readonly actionOp: VisionAction['op']
  readonly windowTitle?: string
}): { readonly useCua: boolean; readonly reason?: string } {
  if (input.mode === 'native') return { useCua: false, reason: 'executor_mode_native' }
  if (input.actionOp === 'wait') return { useCua: false, reason: 'wait_runs_on_native_backend' }
  if (input.actionOp === 'scroll') return { useCua: false, reason: 'cua_scroll_uses_system_pointer' }
  if (input.actionOp === 'stroke') return { useCua: false, reason: 'cua_stroke_uses_native_sendinput' }
  if (input.windowTitle === undefined || input.windowTitle.trim().length === 0) {
    return { useCua: false, reason: 'screen_target_uses_native_sendinput' }
  }
  // No app allow/deny list: CUA itself knows which windows it can drive; a CUA failure degrades the
  // stream to the guarded native fallback in ActionRouter.
  return { useCua: true }
}

/** Parse the realtime action KEY combo (e.g. `ctrl+shift+s`, `enter`) into CUA pressKey arguments. */
export function parseKeyCombo(combo: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parts = combo.split('+').map((part) => part.trim().toLowerCase()).filter((part) => part.length > 0)
  if (parts.length === 0) throw new Error('Empty key combo')
  const rawKey = parts[parts.length - 1] ?? ''
  const key = rawKey === 'return' ? 'enter' : rawKey === 'esc' ? 'escape' : rawKey
  const modifiers: string[] = []
  for (const raw of parts.slice(0, -1)) {
    const mod = raw === 'control' ? 'ctrl' : raw === 'meta' || raw === 'cmd' || raw === 'command' ? 'win' : raw
    if (mod !== 'ctrl' && mod !== 'shift' && mod !== 'alt' && mod !== 'win') {
      throw new Error(`Unsupported key modifier "${raw}" in "${combo}"`)
    }
    if (!modifiers.includes(mod)) modifiers.push(mod)
  }
  return { key, modifiers }
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 800 ? `${message.slice(0, 800)}…` : message
}

function boundsOfWindow(windows: unknown, windowId: string): WindowBoundsRect | undefined {
  if (!Array.isArray(windows)) return undefined
  for (const row of windows) {
    if (row === null || typeof row !== 'object') continue
    const entry = row as { readonly windowId?: unknown; readonly bounds?: unknown }
    if (String(entry.windowId ?? '') !== windowId) continue
    if (entry.bounds === null || typeof entry.bounds !== 'object') return undefined
    const bounds = entry.bounds as { readonly x?: unknown; readonly y?: unknown; readonly width?: unknown; readonly height?: unknown }
    if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number' || typeof bounds.width !== 'number' || typeof bounds.height !== 'number') {
      return undefined
    }
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return undefined
    if (!(bounds.width > 0) || !(bounds.height > 0)) return undefined
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  }
  return undefined
}

/** Read the live ui-cua blockAnimations preference; undefined when the preference service is absent. */
export function readCuaAnimationsBlocked(ctx: Context): boolean | undefined {
  try {
    const preference = (ctx as unknown as { get(name: string): unknown }).get('cuaAnimationPreference') as
      | { readonly blocked?: { readonly get?: () => unknown } }
      | undefined
    const blocked = preference?.blocked
    if (blocked !== undefined && typeof blocked.get === 'function') {
      const value = blocked.get()
      return typeof value === 'boolean' ? value : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

export const CUA_ANIMATIONS_WARNING = 'CUA 操作动画当前开启，每次移动点击会增加 200~600ms 延迟；实时操作建议在 CUA 偏好设置中关闭「显示操作动画」'

/** Options for {@link CuaActionExecutor}. */
export interface CuaActionExecutorOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly windowTitle?: string
  /** Optional process name (without .exe) used as a secondary app-resolution hint. */
  readonly processName?: string
  /** Allow the legacy PTC program path (`cua_run_code`) when the raw `cua` tool is unavailable. Default true; the v2 executor router disables it because PTC dispatch logs corrupt planner sessions outside planner turns. */
  readonly allowProgramPath?: boolean
  /** Internal resolver that bypasses the planner tool allowlist (e.g. allowlist root's resolveInternal). */
  readonly resolveInternalTool?: (name: string, scope?: unknown) => ToolDefinition | undefined
  readonly config: ActionExecutorConfig
}

interface ProgramOutcome {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
  readonly code?: string
}

interface RawCuaSession {
  readonly appHandle: string
  readonly windowId: string
  readonly title: string
  readonly bounds: WindowBoundsRect
  readonly appName: string
}

type RawSessionOutcome =
  | { readonly ok: true; readonly session: RawCuaSession }
  | { readonly ok: false; readonly code: string; readonly message: string }

/**
 * Executes realtime actions through DSH's CUA tool pipeline.
 *
 * Each action runs one small `cua_run_code` program. The first program resolves the CUA application and
 * window, captures one window screenshot (which both establishes the helper's observation requirement and
 * prepares DSH's preview/border overlays) and retains the CUA window object on `globalThis.__rtCua`;
 * later programs reuse it and issue a single window-directed CUA operation.
 */
export class CuaActionExecutor implements CuaActionExecutorLike, SemanticElementDriver {
  private readonly ctx: Context
  private readonly agent: Agent
  private readonly windowTitle: string | undefined
  private readonly processName: string | undefined
  private readonly allowProgramPath: boolean
  private readonly resolveInternalTool: ((name: string, scope?: unknown) => ToolDefinition | undefined) | undefined
  private readonly config: ActionExecutorConfig
  private readonly abortController = new AbortController()
  private tool: ToolDefinition | undefined
  private toolResolved = false
  private rawTool: ToolDefinition | undefined
  private rawToolResolved = false
  private rawSession: RawCuaSession | undefined
  private bounds: WindowBoundsRect | undefined
  private programSeq = 0
  private degradedReason: string | undefined

  constructor(options: CuaActionExecutorOptions) {
    this.ctx = options.ctx
    this.agent = options.agent
    this.windowTitle = options.windowTitle
    this.processName = options.processName
    this.allowProgramPath = options.allowProgramPath !== false
    this.resolveInternalTool = options.resolveInternalTool
    this.config = options.config
  }

  /** Release any in-flight CUA program when the realtime session ends. */
  dispose(): void {
    this.abortController.abort(new Error('CUA action executor disposed'))
  }

  /**
   * Read a fresh accessibility tree for the target window.
   *
   * @returns Current snapshot id, tree text, and window bounds when available.
   */
  async observeState(): Promise<SemanticStateRead> {
    const rawTool = this.resolveRawTool()
    if (rawTool === undefined) {
      return { ok: false, code: 'CUA_TOOL_UNAVAILABLE', error: 'raw cua tool is not available for this agent' }
    }
    const ensured = await this.ensureRawSession(rawTool)
    if (!ensured.ok) return { ok: false, code: ensured.code, error: ensured.message }
    const stateRes = await this.runRawCall(rawTool, 'getState', {
      appHandle: ensured.session.appHandle,
      windowId: ensured.session.windowId,
      maxElements: SEMANTIC_MAX_ELEMENTS,
      details: true,
      includeMenus: true,
    })
    if (!stateRes.ok) {
      return {
        ok: false,
        ...stateRes.code !== undefined ? { code: stateRes.code } : {},
        error: stateRes.error ?? 'getState failed',
      }
    }
    const raw = stateRes.value !== null && typeof stateRes.value === 'object'
      ? stateRes.value as {
        readonly appHandle?: unknown
        readonly windowId?: unknown
        readonly snapshotId?: unknown
        readonly tree?: unknown
        readonly windows?: unknown
        readonly truncated?: unknown
      }
      : undefined
    const snapshotId = typeof raw?.snapshotId === 'string' && raw.snapshotId.length > 0 ? raw.snapshotId : undefined
    const tree = typeof raw?.tree === 'string' ? raw.tree : undefined
    if (snapshotId === undefined || tree === undefined) {
      return { ok: false, code: 'CUA_STATE_INVALID', error: 'getState returned no snapshotId or tree' }
    }
    const appHandle = typeof raw?.appHandle === 'string' && raw.appHandle.length > 0
      ? raw.appHandle
      : ensured.session.appHandle
    const windowId = typeof raw?.windowId === 'string' && raw.windowId.length > 0
      ? raw.windowId
      : ensured.session.windowId
    const windowBounds = boundsOfWindow(raw?.windows, windowId)
    return {
      ok: true,
      appHandle,
      windowId,
      snapshotId,
      tree,
      ...windowBounds !== undefined ? { windowBounds } : {},
      ...raw?.truncated === true ? { truncated: true } : {},
    }
  }

  /**
   * Invoke one element's default accessibility action from the current snapshot.
   *
   * @param elementId - Element id read from the current snapshot.
   * @param snapshotId - Current snapshot id that owns the element id.
   * @returns Whether the CUA call completed and whether it dispatched.
   */
  async invokeElement(elementId: string, snapshotId: string): Promise<SemanticMutationResult> {
    return await this.runSemanticCall('invoke', session => ({
      appHandle: session.appHandle,
      windowId: session.windowId,
      snapshotId,
      elementId,
    }))
  }

  /**
   * Write one element's value from the current snapshot.
   *
   * @param elementId - Element id read from the current snapshot.
   * @param value - Text value to write.
   * @param snapshotId - Current snapshot id that owns the element id.
   * @returns Whether the CUA call completed and whether it dispatched.
   */
  async setValueElement(elementId: string, value: string, snapshotId: string): Promise<SemanticMutationResult> {
    return await this.runSemanticCall('setValue', session => ({
      appHandle: session.appHandle,
      windowId: session.windowId,
      snapshotId,
      elementId,
      value,
    }))
  }

  /**
   * Click one element by id from the current snapshot.
   *
   * @param elementId - Element id read from the current snapshot.
   * @param snapshotId - Current snapshot id that owns the element id.
   * @returns Whether the CUA call completed and whether it dispatched.
   */
  async clickElement(elementId: string, snapshotId: string): Promise<SemanticMutationResult> {
    return await this.runSemanticCall('click', session => ({
      appHandle: session.appHandle,
      windowId: session.windowId,
      snapshotId,
      elementId,
      mouseButton: 'left',
      clickCount: 1,
    }))
  }

  /**
   * Drag between two relative 0..999 window coordinates.
   *
   * @param from - Relative drag start point.
   * @param to - Relative drag end point.
   * @param snapshotId - Current snapshot id associated with the coordinates.
   * @returns Whether the CUA call completed and whether it dispatched.
   */
  async dragRelative(
    from: { readonly x: number; readonly y: number },
    to: { readonly x: number; readonly y: number },
    snapshotId: string,
  ): Promise<SemanticMutationResult> {
    return await this.runSemanticCall('drag', session => ({
      appHandle: session.appHandle,
      windowId: session.windowId,
      snapshotId,
      fromX: from.x,
      fromY: from.y,
      toX: to.x,
      toY: to.y,
      relative: true,
    }))
  }

  private async runSemanticCall(
    method: string,
    buildParams: (session: RawCuaSession) => Record<string, unknown>,
  ): Promise<SemanticMutationResult> {
    const rawTool = this.resolveRawTool()
    if (rawTool === undefined) {
      return { ok: false, code: 'CUA_TOOL_UNAVAILABLE', error: 'raw cua tool is not available for this agent' }
    }
    const ensured = await this.ensureRawSession(rawTool)
    if (!ensured.ok) return { ok: false, code: ensured.code, error: ensured.message }
    const result = await this.runRawCall(rawTool, method, buildParams(ensured.session))
    if (!result.ok) {
      return {
        ok: false,
        ...result.code !== undefined ? { code: result.code } : {},
        error: result.error ?? `${method} failed`,
      }
    }
    const record = result.value !== null && typeof result.value === 'object'
      ? result.value as { readonly dispatched?: unknown }
      : undefined
    return { ok: true, dispatched: record?.dispatched === true }
  }

  /** Decide whether one action goes to CUA or native SendInput. */
  route(action: VisionAction): { readonly useCua: boolean; readonly reason?: string } {
    if (this.degradedReason !== undefined) return { useCua: false, reason: `cua_degraded:${this.degradedReason}` }
    return decideActionRoute({
      mode: this.config.mode,
      actionOp: action.op,
      ...this.windowTitle !== undefined ? { windowTitle: this.windowTitle } : {},
    })
  }

  /** Execute one action through CUA; returns `ok:false` (usually with `degrade`) so the caller can fall back. */
  async execute(
    id: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
    space?: ActionCoordinateSpace,
    frameSrc?: FrameSrcRect,
  ): Promise<CuaActionResult> {
    const startedAt = Date.now()
    let route: 'raw' | 'program' | undefined
    const fail = (message: string, degrade: boolean, code?: string): CuaActionResult => {
      if (degrade) this.degradedReason = code ?? message
      return {
        id,
        op: action.op,
        ok: false,
        tMs: Date.now() - startedAt,
        error: message,
        ...code !== undefined ? { code } : {},
        ...route !== undefined ? { route } : {},
        degrade,
      }
    }

    try {
      // Preferred path: call the raw `cua` tool directly so background executor actions never
      // enter the PTC program pipeline or append events to the planner's DSH session.
      const rawTool = this.resolveRawTool()
      if (rawTool !== undefined) {
        route = 'raw'
        const ensured = await this.ensureRawSession(rawTool)
        if (!ensured.ok) {
          return fail(`CUA window session failed: ${ensured.message}`, true, ensured.code)
        }
        let request: { readonly method: string; readonly params: Record<string, unknown> } | null
        try {
          request = this.rawActionRequest(action, space, frameSrc, ensured.session)
        } catch (error) {
          return fail(errorText(error), false, 'CUA_UNSUPPORTED_ACTION')
        }
        if (request === null) return fail(`CUA does not handle action "${action.op}"`, true, 'CUA_UNSUPPORTED_ACTION')
        const executed = await this.runRawCall(rawTool, request.method, request.params)
        if (!executed.ok) return fail(`CUA action failed: ${executed.error ?? 'unknown error'}`, true, 'CUA_ACTION_FAILED')
        return { id, op: action.op, ok: true, tMs: Date.now() - startedAt, route: 'raw' }
      }

      if (!this.allowProgramPath) {
        const preset = this.composedPresetLabel()
        const programAvailable = this.resolveProgramTool() !== undefined
        return fail(
          `raw cua tool is not exposed for this agent preset (executor refuses the PTC program path to protect the planner session log); composedPreset=${preset ?? 'unknown'}, cua_run_code=${programAvailable ? 'available' : 'missing'}. Check that the DSH profile keeps agentPreset: realtime on cua-windows/cua-macos and ui-cua is enabled.`,
          true,
          'CUA_TOOL_UNAVAILABLE',
        )
      }
      route = 'program'
      // Legacy/program path (`cua_run_code` through PTC): only safe while a DSH turn is open.
      if (!this.isTurnOpen()) {
        return { id, op: action.op, ok: false, tMs: Date.now() - startedAt, error: 'no open DSH turn for CUA logging', code: 'CUA_TURN_CLOSED', degrade: false }
      }
      const tool = this.resolveTool()
      if (tool === undefined) {
        return fail(
          `cua_run_code tool is not registered for this agent (composedPreset=${this.composedPresetLabel() ?? 'unknown'})`,
          true,
          'CUA_TOOL_UNAVAILABLE',
        )
      }

      if (this.bounds === undefined) {
        const ensured = await this.runProgram(tool, this.ensureBody())
        if (!ensured.ok) return fail(`CUA window session failed: ${ensured.error ?? 'unknown error'}`, true, 'CUA_WINDOW_SESSION_FAILED')
        const value = ensured.value as { ok?: boolean; code?: string; message?: string; bounds?: WindowBoundsRect } | undefined
        if (value?.ok !== true || value.bounds === undefined) {
          const detail = [value?.code, value?.message].filter((part): part is string => typeof part === 'string' && part.length > 0).join(': ')
          return fail(`CUA window session failed: ${detail || 'invalid result'}`, true, value?.code ?? 'CUA_WINDOW_SESSION_FAILED')
        }
        this.bounds = value.bounds
      }

      let body: string
      try {
        body = this.actionBody(action, space, frameSrc)
      } catch (error) {
        return fail(errorText(error), false, 'CUA_UNSUPPORTED_ACTION')
      }
      if (body.length === 0) return fail(`CUA does not handle action "${action.op}"`, true, 'CUA_UNSUPPORTED_ACTION')

      const executed = await this.runProgram(tool, body)
      if (!executed.ok) return fail(`CUA action failed: ${executed.error ?? 'unknown error'}`, true, 'CUA_ACTION_FAILED')
      const value = executed.value as { ok?: boolean; code?: string; message?: string } | undefined
      if (value?.ok !== true) {
        const detail = [value?.code, value?.message].filter((part): part is string => typeof part === 'string' && part.length > 0).join(': ')
        return fail(`CUA action failed: ${detail || 'invalid result'}`, true, value?.code ?? 'CUA_ACTION_FAILED')
      }
      return { id, op: action.op, ok: true, tMs: Date.now() - startedAt, route: 'program' }
    } catch (error) {
      return fail(`CUA action failed: ${errorText(error)}`, true, 'CUA_ACTION_FAILED')
    }
  }

  private isTurnOpen(): boolean {
    try {
      const agents = (this.ctx as unknown as { get(name: string): unknown }).get('agents') as
        | { turnBoundaryOf(session: unknown): { openTurnStartSeq: number | null } }
        | undefined
      if (agents === undefined || typeof agents.turnBoundaryOf !== 'function') return true
      return agents.turnBoundaryOf(this.agent.session).openTurnStartSeq !== null
    } catch {
      return true
    }
  }

  private resolveTool(): ToolDefinition | undefined {
    if (this.toolResolved) return this.tool
    this.toolResolved = true
    try {
      this.tool = this.resolveProgramTool()
    } catch {
      this.tool = undefined
    }
    return this.tool
  }

  private resolveRawTool(): ToolDefinition | undefined {
    if (this.rawToolResolved) return this.rawTool
    let tool: ToolDefinition | undefined
    try {
      tool = this.resolveInternalTool?.('cua', this.agent)
    } catch {
      tool = undefined
    }
    if (tool === undefined) {
      try {
        tool = this.ctx.tools.get('cua', this.agent)
      } catch {
        // Raw cua tool not exposed for this agent preset.
      }
    }
    if (tool !== undefined) {
      this.rawTool = tool
      this.rawToolResolved = true
    }
    return this.rawTool
  }

  private resolveProgramTool(): ToolDefinition | undefined {
    try {
      const internal = this.resolveInternalTool?.('cua_run_code', this.agent)
      if (internal !== undefined) return internal
    } catch { /* fall through to the public registry */ }
    try {
      return this.ctx.tools.get('cua_run_code', this.agent)
    } catch {
      return undefined
    }
  }

  private composedPresetLabel(): string | null {
    try {
      const registries = this.ctx.get('agentPresets') as { composedPreset?: (agentCtx: Context) => string | undefined } | undefined
      return registries?.composedPreset?.(this.agent.ctx) ?? null
    } catch {
      return null
    }
  }

  private async runRawCall(
    tool: ToolDefinition,
    method: string,
    params: Record<string, unknown>,
  ): Promise<ProgramOutcome> {
    const args = { method, params }
    const callId = `rtcucaraw-${this.agent.id}-${Date.now().toString(36)}-${++this.programSeq}`
    const exec = {
      callId,
      rootCallId: callId,
      name: 'cua',
      arguments: args,
      agent: this.agent,
      token: Symbol('realtime-cua-raw'),
      signal: this.abortController.signal,
      deferContext() { /* raw CUA operations never defer context */ },
      concludeTurn() { /* raw CUA operations never conclude the turn */ },
    } as unknown as ToolRunContext
    try {
      const result = await tool.execute(args, exec)
      return { ok: true, value: result }
    } catch (error) {
      const structured = error as { readonly code?: unknown; readonly message?: unknown }
      const code = typeof structured?.code === 'string' ? structured.code : undefined
      const message = errorText(error)
      return {
        ok: false,
        ...code !== undefined ? { code } : {},
        error: code !== undefined ? `${code}: ${message}` : message,
      }
    }
  }

  private async ensureRawSession(tool: ToolDefinition): Promise<RawSessionOutcome> {
    if (this.rawSession !== undefined) {
      this.bounds = this.rawSession.bounds
      return { ok: true, session: this.rawSession }
    }
    const appsRes = await this.runRawCall(tool, 'listApps', {})
    if (!appsRes.ok) return { ok: false, code: 'CUA_LIST_APPS_FAILED', message: appsRes.error ?? 'listApps failed' }
    const rows = Array.isArray(appsRes.value) ? appsRes.value as Array<Record<string, unknown>> : []
    const nameOf = (row: Record<string, unknown>): string => String(row.name ?? row.displayName ?? '')
    const titleNeedle = (this.windowTitle ?? '').trim().toLowerCase()
    const processNeedle = (this.processName ?? '').trim().toLowerCase()
    const needles = [titleNeedle, processNeedle].filter(needle => needle.length > 0)
    // Match against every identity field CUA exposes (name, displayName, identity, id/exe path, bundleId)
    // so apps whose display name differs from the window/process name still resolve. Running apps win.
    const fieldsOf = (row: Record<string, unknown>): string[] => {
      const values: string[] = []
      for (const key of ['name', 'displayName', 'identity', 'id', 'bundleId']) {
        const raw = row[key]
        if (typeof raw === 'string' && raw.length > 0) values.push(raw.toLowerCase())
      }
      return values
    }
    const matches = rows
      .filter((row) => {
        const fields = fieldsOf(row)
        if (fields.length === 0) return false
        return needles.some(needle => fields.some((field) => {
          if (field === needle || field.includes(needle)) return true
          const base = (field.split(/[\\/]/).pop() ?? field).replace(/\.(exe|app)$/, '')
          return base.length >= 2 && (base === needle || base.includes(needle) || needle.includes(base))
        }))
      })
      .sort((a, b) => Number(b.isRunning === true) - Number(a.isRunning === true))
    if (matches.length === 0) {
      const available = rows.map(row => nameOf(row) || (typeof row.id === 'string' ? row.id : '')).filter(name => name.length > 0).slice(0, 20).join(', ')
      return {
        ok: false,
        code: 'CUA_APP_NOT_RESOLVED',
        message: `no CUA application matched "${this.windowTitle ?? this.processName ?? ''}"${available.length > 0 ? ` (available: ${available})` : ''}`,
      }
    }
    let lastError = ''
    for (const row of matches) {
      const name = nameOf(row)
      const selector = typeof row.id === 'string' && row.id.length > 0
        ? row.id
        : typeof row.bundleId === 'string' && row.bundleId.length > 0
          ? row.bundleId
          : row.isRunning === true && typeof row.pid === 'number'
            ? String(row.pid)
            : name
      const appRes = await this.runRawCall(tool, 'getApp', { selector })
      if (!appRes.ok) {
        lastError = appRes.error ?? 'getApp failed'
        continue
      }
      const app = appRes.value as { readonly appHandle?: unknown } | undefined
      if (typeof app?.appHandle !== 'string' || app.appHandle.length === 0) {
        lastError = 'getApp returned no appHandle'
        continue
      }
      const appHandle = app.appHandle
      const winsRes = await this.runRawCall(tool, 'listWindows', { appHandle })
      if (!winsRes.ok) {
        lastError = winsRes.error ?? 'listWindows failed'
        continue
      }
      const wins = Array.isArray(winsRes.value) ? winsRes.value as Array<Record<string, unknown>> : []
      const target = wins.find((w) => {
        const t = String(w.title ?? '').toLowerCase()
        return titleNeedle.length > 0 && t.includes(titleNeedle)
      }) ?? wins.find((w) => {
        const t = String(w.title ?? '').toLowerCase()
        return t.length > 0 && needles.some(needle => t.includes(needle) || needle.includes(t))
      }) ?? (titleNeedle.length === 0 && wins.length === 1 ? wins[0] : undefined)
      if (target === undefined) {
        lastError = `application "${name}" has no matching window`
        continue
      }
      const windowId = String(target.windowId ?? '')
      if (windowId.length === 0) {
        lastError = 'window has no windowId'
        continue
      }
      // Screenshot warm-up is best effort: relative coordinates only need the window geometry that
      // listWindows already returned, and a planner model without image input must not block actions.
      const shotRes = await this.runRawCall(tool, 'screenshot', { appHandle, windowId })
      const shot = shotRes.ok ? shotRes.value as { readonly bounds?: WindowBoundsRect } | undefined : undefined
      const rawBounds = shot?.bounds ?? (target.bounds as WindowBoundsRect | undefined)
      if (rawBounds === undefined || !(rawBounds.width > 0) || !(rawBounds.height > 0)) {
        lastError = shotRes.ok ? 'window bounds unavailable' : `window bounds unavailable (screenshot failed: ${shotRes.error ?? 'unknown'})`
        continue
      }
      const session: RawCuaSession = {
        appHandle,
        windowId,
        title: String(target.title ?? this.windowTitle ?? ''),
        bounds: { x: rawBounds.x, y: rawBounds.y, width: rawBounds.width, height: rawBounds.height },
        appName: name,
      }
      this.rawSession = session
      this.bounds = session.bounds
      return { ok: true, session }
    }
    return { ok: false, code: 'CUA_WINDOW_NOT_FOUND', message: lastError || `no matching window for "${this.windowTitle ?? ''}"` }
  }

  private rawActionRequest(
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
    space: ActionCoordinateSpace | undefined,
    frameSrc: FrameSrcRect | undefined,
    session: RawCuaSession,
  ): { readonly method: string; readonly params: Record<string, unknown> } | null {
    const base = { appHandle: session.appHandle, windowId: session.windowId }
    // The window may have moved or resized since the session was established: map against the
    // latest frame's capture geometry instead of cached bounds from the initial screenshot.
    const currentBounds: WindowBoundsRect = frameSrc !== undefined && frameSrc.w > 0 && frameSrc.h > 0
      ? { x: frameSrc.x, y: frameSrc.y, width: frameSrc.w, height: frameSrc.h }
      : session.bounds
    const toRelative = (x: number, y: number): { readonly x: number; readonly y: number } =>
      mapImagePointToRelative(x, y, space?.refWidth, space?.refHeight, frameSrc, currentBounds)
    switch (action.op) {
      case 'click': {
        const p = toRelative(action.x, action.y)
        return { method: 'click', params: { ...base, x: p.x, y: p.y, mouseButton: 'left', clickCount: 1, relative: true } }
      }
      case 'double_click': {
        const p = toRelative(action.x, action.y)
        return { method: 'click', params: { ...base, x: p.x, y: p.y, mouseButton: 'left', clickCount: 2, relative: true } }
      }
      case 'right_click': {
        const p = toRelative(action.x, action.y)
        return { method: 'click', params: { ...base, x: p.x, y: p.y, mouseButton: 'right', clickCount: 1, relative: true } }
      }
      case 'move': {
        const p = toRelative(action.x, action.y)
        return { method: 'mouseMove', params: { ...base, x: p.x, y: p.y, relative: true } }
      }
      case 'drag': {
        const from = toRelative(action.x, action.y)
        const to = toRelative(action.x2, action.y2)
        return { method: 'drag', params: { ...base, fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, relative: true } }
      }
      case 'type':
        return { method: 'typeText', params: { ...base, text: action.text } }
      case 'key': {
        const { key, modifiers } = parseKeyCombo(action.keys)
        return { method: 'pressKey', params: { ...base, key, modifiers: [...modifiers] } }
      }
      default:
        return null
    }
  }

  private async runProgram(tool: ToolDefinition, body: string): Promise<ProgramOutcome> {
    const code = `const __rtOut = await (async () => {\n${body}\n})();\ninspect(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(__rtOut));`
    const description = 'Realtime agent CUA action'
    const callId = `rtcua-${this.agent.id}-${Date.now().toString(36)}-${++this.programSeq}`
    const args = { code, description }
    const exec = {
      callId,
      rootCallId: callId,
      name: 'cua_run_code',
      arguments: args,
      agent: this.agent,
      token: Symbol('realtime-cua'),
      signal: this.abortController.signal,
      deferContext() { /* realtime CUA programs never defer context */ },
      concludeTurn() { /* realtime CUA programs never conclude the turn */ },
    } as unknown as ToolRunContext
    try {
      const result = await tool.execute(args, exec) as { logs?: unknown } | undefined
      const logs = Array.isArray(result?.logs) ? result.logs.map((line) => String(line)) : []
      const joined = logs.join('\n')
      const markerIndex = joined.lastIndexOf(RESULT_MARKER)
      if (markerIndex < 0) {
        return { ok: false, error: `program returned no result (logs: ${joined.slice(0, 300)})` }
      }
      const tail = joined.slice(markerIndex + RESULT_MARKER.length).trimStart()
      const newline = tail.indexOf('\n')
      const jsonLine = (newline >= 0 ? tail.slice(0, newline) : tail).trim()
      try {
        return { ok: true, value: JSON.parse(jsonLine) as unknown }
      } catch (error) {
        return { ok: false, error: `invalid program result: ${errorText(error)}` }
      }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  private ensureBody(): string {
    return `
    const title = ${JSON.stringify(this.windowTitle ?? '')};
    const g = globalThis;
    g.__rtCua = g.__rtCua || {};
    const rt = g.__rtCua;
    if (rt.windowTitle === title && rt.win && rt.bounds) {
      return { ok: true, cached: true, bounds: rt.bounds, windowId: rt.windowId, appName: rt.appName, title: rt.title };
    }
    const apps = await cua.listApps();
    const needle = title.toLowerCase();
    const matches = apps.filter((a) => {
      const n = String(a.displayName || '').toLowerCase();
      return n.length > 0 && (n === needle || needle.includes(n) || n.includes(needle));
    });
    if (matches.length === 0) return { ok: false, code: 'CUA_APP_NOT_RESOLVED', apps: apps.map((a) => String(a.displayName || '')) };
    let lastError = '';
    for (const candidate of matches) {
      try {
        const appObj = await cua.getApp(candidate.id);
        const wins = await appObj.getWindows();
        const w = wins.find((x) => String(x.title || '').toLowerCase().includes(needle));
        if (!w) continue;
        const win = await appObj.getWindow(w.windowId);
        const img = await win.getScreenshot();
        rt.windowTitle = title;
        rt.app = appObj;
        rt.win = win;
        rt.windowId = w.windowId;
        rt.bounds = w.bounds;
        rt.appName = candidate.displayName;
        rt.title = w.title;
        return { ok: true, cached: false, bounds: w.bounds, windowId: w.windowId, appName: candidate.displayName, title: w.title, shot: { width: img.width, height: img.height } };
      } catch (e) {
        lastError = String((e && e.message) || e);
      }
    }
    return { ok: false, code: 'CUA_WINDOW_NOT_FOUND', matches: matches.map((a) => a.displayName), message: lastError };
    `
  }

  private actionBody(
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' | 'look' }>,
    space?: ActionCoordinateSpace,
    frameSrc?: FrameSrcRect,
  ): string {
    const prefix = "const rt = globalThis.__rtCua;\nif (!rt || !rt.win) return { ok: false, code: 'CUA_SESSION_MISSING' };\nconst win = rt.win;\n"
    const currentBounds: WindowBoundsRect | undefined = frameSrc !== undefined && frameSrc.w > 0 && frameSrc.h > 0
      ? { x: frameSrc.x, y: frameSrc.y, width: frameSrc.w, height: frameSrc.h }
      : this.bounds
    const toRelative = (x: number, y: number): { readonly x: number; readonly y: number } =>
      mapImagePointToRelative(x, y, space?.refWidth, space?.refHeight, frameSrc, currentBounds)
    switch (action.op) {
      case 'click': {
        const point = toRelative(action.x, action.y)
        return `${prefix}const res = await win.click([${point.x}, ${point.y}], { relative: true });\nreturn { ok: true, res };`
      }
      case 'double_click': {
        const point = toRelative(action.x, action.y)
        return `${prefix}const res = await win.click([${point.x}, ${point.y}], { relative: true, clickCount: 2 });\nreturn { ok: true, res };`
      }
      case 'right_click': {
        const point = toRelative(action.x, action.y)
        return `${prefix}const res = await win.click([${point.x}, ${point.y}], { relative: true, mouseButton: 'right' });\nreturn { ok: true, res };`
      }
      case 'move': {
        const point = toRelative(action.x, action.y)
        return `${prefix}const res = await win.mouseMove([${point.x}, ${point.y}], { relative: true });\nreturn { ok: true, res };`
      }
      case 'drag': {
        const from = toRelative(action.x, action.y)
        const to = toRelative(action.x2, action.y2)
        return `${prefix}const res = await win.drag([${from.x}, ${from.y}], [${to.x}, ${to.y}], { relative: true });\nreturn { ok: true, res };`
      }
      case 'type':
        return `${prefix}const res = await win.typeText(${JSON.stringify(action.text)});\nreturn { ok: true, res };`
      case 'key': {
        const { key, modifiers } = parseKeyCombo(action.keys)
        return `${prefix}const res = await win.pressKey(${JSON.stringify(key)}, ${JSON.stringify(modifiers)});\nreturn { ok: true, res };`
      }
      default:
        return ''
    }
  }
}
