/**
 * Process-wide monitor registry shared between the preset-scoped realtime runtime (index.js)
 * and the host-level Remote monitor service (monitor.js), which run in the same Node process
 * but may be bundled separately. The registry lives on `globalThis` under a `Symbol.for` key.
 *
 * @module @deepseek-ai/dsh-realtime-agent/monitor-registry
 */
import type { MonitorCommandResult, MonitorModelOption, MonitorSnapshot } from './monitor-types.ts'
import { emptyMonitorSnapshot } from './monitor-types.ts'

/** Control face a live realtime session exposes to the host monitor service. */
export interface MonitorSessionEntry {
  readonly sessionId: string
  snapshot(): MonitorSnapshot
  pause(reason?: 'manual' | 'user_input', detail?: string): MonitorCommandResult
  resume(trigger?: string): Promise<MonitorCommandResult> | MonitorCommandResult
  stop(reason?: string): Promise<MonitorCommandResult> | MonitorCommandResult
  setJevEnabled(jevId: string, enabled: boolean): MonitorCommandResult
  removeJev(jevId: string): MonitorCommandResult
  setExecutorModel(provider?: string, model?: string): Promise<MonitorCommandResult>
  listModels(): Promise<MonitorModelOption[]>
  /** Feed live typed text from the floating input box into the active session. */
  typedInput?(text: string, final: boolean, options?: { readonly composing?: boolean; readonly seq?: number }): void
}

/**
 * Control face the realtime preset exposes so the host-level floating ball can start
 * a new realtime session when none is active.
 */
export interface MonitorLauncher {
  /**
   * Start a unified realtime session for a live realtime-preset agent.
   * @param sessionId - Preferred DSH session/agent id (for example the last stopped session).
   * @param goal - Optional goal; falls back to the last stopped goal or a default goal.
   * @returns Command result with the fresh snapshot when the session started.
   */
  start(sessionId?: string, goal?: string): Promise<MonitorCommandResult>
}

/** Model configuration shared between the preset runtime and the DSH settings page. */
export interface RealtimeModelSettings {
  readonly executor?: { readonly provider: string; readonly model: string }
  readonly jev?: {
    readonly mode: 'systemone' | 'openai-compat' | 'llm' | 'direct'
    readonly provider: string
    readonly model: string
    readonly endpoint: string
  }
}

interface MonitorRegistryShape {
  readonly sessions: Map<string, MonitorSessionEntry>
  readonly lastSnapshots: Map<string, MonitorSnapshot>
  /** Baseline models declared by the preset plugin config (used as settings-page default). */
  modelDefaults?: RealtimeModelSettings | undefined
  /** Models saved from the DSH Realtime settings page (override the preset config for new sessions). */
  modelSettings?: RealtimeModelSettings | undefined
  /** Preset runtime entry used to start a stopped session from the floating ball. */
  launcher?: MonitorLauncher | undefined
}

const REGISTRY_KEY = Symbol.for('dsh.realtime.monitor.registry.v1')

/** Obtain the shared registry (created on first use in this process). */
export function getMonitorRegistry(): MonitorRegistryShape {
  const holder = globalThis as unknown as Record<symbol, MonitorRegistryShape | undefined>
  let registry = holder[REGISTRY_KEY]
  if (registry === undefined) {
    registry = { sessions: new Map(), lastSnapshots: new Map() }

    holder[REGISTRY_KEY] = registry
  }
  return registry
}

/** Register (or replace) the live monitor entry for one DSH session. */
export function registerMonitorSession(entry: MonitorSessionEntry): () => void {
  const registry = getMonitorRegistry()
  registry.sessions.set(entry.sessionId, entry)
  registry.lastSnapshots.delete(entry.sessionId)
  return () => {
    if (registry.sessions.get(entry.sessionId) === entry) {
      try {
        registry.lastSnapshots.set(entry.sessionId, entry.snapshot())
      } catch { /* ignore */ }
      registry.sessions.delete(entry.sessionId)
    }
  }
}

/** Look up the live entry for a session. */
export function getMonitorSession(sessionId: string): MonitorSessionEntry | undefined {
  return getMonitorRegistry().sessions.get(sessionId)
}

/** Snapshot for a live session, or the last known snapshot, or an inactive placeholder. */
export function getMonitorSnapshot(sessionId: string): MonitorSnapshot {
  const registry = getMonitorRegistry()
  const live = registry.sessions.get(sessionId)
  if (live !== undefined) {
    try { return live.snapshot() } catch { /* fall through */ }
  }
  return registry.lastSnapshots.get(sessionId) ?? emptyMonitorSnapshot(sessionId)
}

/** Record the preset plugin's baseline model configuration (settings-page defaults). */
export function setRealtimeModelDefaults(settings: RealtimeModelSettings | undefined): void {
  getMonitorRegistry().modelDefaults = settings
}

/** Read the preset plugin's baseline model configuration. */
export function getRealtimeModelDefaults(): RealtimeModelSettings | undefined {
  return getMonitorRegistry().modelDefaults
}

/** Store the models saved from the DSH Realtime settings page (takes effect for new sessions). */
export function setRealtimeModelSettings(settings: RealtimeModelSettings | undefined): void {
  getMonitorRegistry().modelSettings = settings
}

/** Read the saved override only (used by the preset runtime when starting a session). */
export function getRealtimeModelSettingsOverride(): RealtimeModelSettings | undefined {
  return getMonitorRegistry().modelSettings
}

/** Read the effective settings shown on the settings page (saved override or preset baseline). */
export function getRealtimeModelSettings(): RealtimeModelSettings | undefined {
  const registry = getMonitorRegistry()
  return registry.modelSettings ?? registry.modelDefaults
}

/** Register (or replace) the preset launcher used to start a stopped realtime session. */
export function registerMonitorLauncher(launcher: MonitorLauncher): () => void {
  const registry = getMonitorRegistry()
  registry.launcher = launcher
  return () => {
    if (registry.launcher === launcher) registry.launcher = undefined
  }
}

/** Read the active preset launcher registered by the realtime runtime. */
export function getMonitorLauncher(): MonitorLauncher | undefined {
  return getMonitorRegistry().launcher
}
