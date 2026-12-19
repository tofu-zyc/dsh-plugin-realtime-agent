/**
 * Preset-scoped tool allowlist for the realtime planner Agent.
 *
 * Host plugins (cua, pvz, timeline, ...) register tools into every Agent's own scope, which
 * `tools.restrict()` cannot hide. Mirroring the PvZ player preset, install a filtered root tool
 * registry for the realtime preset scope so Agents only receive realtime_* plus the standard
 * file/terminal tools.
 *
 * @module @deepseek-ai/dsh-realtime-agent/planner-tools
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Every planner tool registered by this plugin (own-scope registrations stay visible through the root). */
export const REALTIME_TOOL_NAMES = [
  'realtime_start',
  'realtime_stop',
  'realtime_status',
  'realtime_windows',
  'realtime_stream_add',
  'realtime_stream_remove',
  'realtime_stream_list',
  'realtime_jev_set',
  'realtime_jev_list',
  'realtime_jev_remove',
  'realtime_directive',
  'realtime_set_executor_model',
  'realtime_pause',
  'realtime_resume',
  'realtime_wait',
  'realtime_look',
  'realtime_test_page',
] as const

/** Standard file and terminal tools the planner may keep for ordinary non-screen work. */
export const STANDARD_PLANNER_TOOL_NAMES = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'read_image',
  'pwsh',
  'bash',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_list',
  'terminal_close',
  'terminal_signal',
] as const

export const PLANNER_TOOL_ALLOWLIST = [...REALTIME_TOOL_NAMES, ...STANDARD_PLANNER_TOOL_NAMES] as const

const ALLOWED_SET = new Set<string>(PLANNER_TOOL_ALLOWLIST)

/** Whether a tool name may be shown to the realtime planner. */
export function isPlannerToolAllowed(name: string): boolean {
  return ALLOWED_SET.has(name)
}

interface ToolSource {
  get?(name: string, scope?: unknown): unknown
  getAll?(scope?: unknown): readonly { readonly name?: string }[] | undefined
}

/** Minimal root tool registry exposing only allowlisted tool names from the live scope registrations. */
export function createAllowlistRoot(allowNames: readonly string[]): {
  include(source: ToolSource): () => void
  get(toolName: string, scope?: unknown): unknown
  getAll(scope?: unknown): unknown[]
  /** Bypass the planner allowlist for internal plugin callers (e.g. raw `cua` execution). */
  resolveInternal(toolName: string, scope?: unknown): unknown
} {
  const allowed = new Set(allowNames)
  const order = new Map(allowNames.map((name, index) => [name, index]))
  const sources = new Set<ToolSource>()
  const sortByAllowlist = (left: { readonly name?: string }, right: { readonly name?: string }): number =>
    (order.get(left.name ?? '') ?? Number.MAX_SAFE_INTEGER) - (order.get(right.name ?? '') ?? Number.MAX_SAFE_INTEGER)
  return {
    include(source: ToolSource) {
      sources.add(source)
      return () => { sources.delete(source) }
    },
    get(toolName: string, scope?: unknown) {
      if (!allowed.has(toolName)) return undefined
      for (const source of sources) {
        const definition = source.get?.(toolName, scope)
        if (definition !== undefined) return definition
      }
      return undefined
    },
    getAll(scope?: unknown) {
      const found = new Map<string, { readonly name?: string }>()
      for (const source of sources) {
        for (const definition of source.getAll?.(scope) ?? []) {
          if (definition === undefined || typeof definition.name !== 'string' || !allowed.has(definition.name) || found.has(definition.name)) continue
          found.set(definition.name, definition)
        }
      }
      return [...found.values()].sort(sortByAllowlist)
    },
    resolveInternal(toolName: string, scope?: unknown) {
      for (const source of sources) {
        const definition = source.get?.(toolName, scope)
        if (definition !== undefined) return definition
      }
      return undefined
    },
  }
}

export interface PlannerToolsContextLike {
  readonly tools: {
    readonly setRoot?: (registry: unknown) => () => void
    readonly restrict?: (filter: { readonly allow?: string[]; readonly deny?: string[] }) => () => void
    readonly get?: (name: string, scope?: unknown) => unknown
  }
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => () => void
}

/** Disposer plus an internal-only tool resolver that bypasses the planner allowlist. */
export interface PlannerToolAllowlistHandle {
  readonly dispose: () => void
  readonly resolveInternalTool: (name: string, scope?: unknown) => ToolDefinition | undefined
}

/**
 * Install the planner tool allowlist on a preset-scoped context.
 * Prefers `tools.setRoot` (filters host-plugin tools registered into Agent own scopes);
 * falls back to `tools.restrict` when the runtime lacks setRoot.
 * The returned handle also exposes an internal resolver for host-plugin tools hidden from the planner.
 */
export function installPlannerToolAllowlist(ctx: PlannerToolsContextLike): PlannerToolAllowlistHandle {
  const tools = ctx.tools as unknown as {
    setRoot?: (registry: unknown) => (() => void) | undefined
    restrict?: (filter: { readonly allow?: string[]; readonly deny?: string[] }) => () => void
    get?: (name: string, scope?: unknown) => unknown
  }
  const fallbackResolve = (name: string, scope?: unknown): ToolDefinition | undefined => {
    try {
      return tools.get?.(name, scope) as ToolDefinition | undefined
    } catch {
      return undefined
    }
  }
  if (typeof tools.setRoot === 'function') {
    try {
      const root = createAllowlistRoot(PLANNER_TOOL_ALLOWLIST)
      const removeRoot = tools.setRoot(root)
      return {
        dispose: () => {
          try { if (typeof removeRoot === 'function') removeRoot() } catch { /* ignore */ }
        },
        resolveInternalTool: (name, scope) => root.resolveInternal(name, scope) as ToolDefinition | undefined,
      }
    } catch (error: unknown) {
      // Unscoped / already-rooted contexts (headless or test mounts) cannot install another root;
      // fall through to restrict() or let the llm/stream request allowlist guard handle it.
      const message = error instanceof Error ? error.message : String(error)
      if (!/Only one root tool registry|requires a scoped context/.test(message)) throw error
    }
  }
  if (typeof tools.restrict === 'function') {
    let dispose: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    let stopped = false
    let running = false
    const tryRestrict = (): void => {
      if (stopped || dispose !== undefined || running) return
      running = true
      try {
        dispose = tools.restrict!({ allow: [...PLANNER_TOOL_ALLOWLIST] })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        if (/names unknown (?:inherited|global) tool/.test(message)) {
          if (attempts < 100 && timer === undefined) {
            attempts += 1
            timer = setTimeout(() => {
              timer = undefined
              tryRestrict()
            }, 50)
          }
        } else {
          // Unscoped contexts cannot restrict; the llm/stream request allowlist still applies.
          stopped = true
        }
      } finally {
        running = false
      }
    }
    tryRestrict()
    const offChange = typeof ctx.on === 'function' ? ctx.on('tools/change', () => { tryRestrict() }) : undefined
    return {
      dispose: () => {
        stopped = true
        if (timer !== undefined) clearTimeout(timer)
        try { if (typeof offChange === 'function') offChange() } catch { /* ignore */ }
        try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
      },
      resolveInternalTool: fallbackResolve,
    }
  }
  return {
    dispose: () => undefined,
    resolveInternalTool: fallbackResolve,
  }
}
