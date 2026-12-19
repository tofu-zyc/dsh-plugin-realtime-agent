/**
 * Host-level Remote monitor service (`realtimeMonitor`) for the DSH Realtime panel.
 *
 * Runs at the profile/root composition (row `dsh-plugin-realtime-agent/monitor`) so Typert Gateway
 * discovers it, while sessions live inside the isolated `realtime` preset. Both halves meet through
 * the process-wide monitor registry (monitor-registry.ts).
 *
 * @module @deepseek-ai/dsh-realtime-agent/monitor-service
 */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { getMonitorRegistry, getMonitorSession, getMonitorSnapshot, getRealtimeModelDefaults, getRealtimeModelSettings, getRealtimeModelSettingsOverride, setRealtimeModelSettings, type RealtimeModelSettings } from './monitor-registry.ts'
import type { MonitorCommandResult, MonitorModelOption, MonitorSnapshot } from './monitor-types.ts'
import { OverlayBridge } from './overlay-bridge.ts'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Build a RemoteError with a settings-specific code (the typed map in this DSH version is closed). */
function settingsError(code: string, message: string): Error {
  return new (RemoteError as unknown as new (code: string, message: string) => Error)(code, message)
}

const JEV_MODES = ['systemone', 'openai-compat', 'llm', 'direct'] as const

/** One provider with its image-capable models, shown on the DSH Realtime settings page. */
export interface RealtimeSettingsCatalogProvider {
  readonly id: string
  readonly name?: string
  readonly models: ReadonlyArray<{ readonly id: string; readonly name: string }>
}

/** Settings-page payload: current model values, selectable image models and defaults. */
export interface RealtimeSettingsView {
  readonly models: {
    readonly executor: { readonly provider: string; readonly model: string }
    readonly jev: { readonly mode: 'systemone' | 'openai-compat' | 'llm' | 'direct'; readonly provider: string; readonly model: string; readonly endpoint: string }
  }
  readonly catalog: readonly RealtimeSettingsCatalogProvider[]
  readonly defaultSelection: { readonly provider: string; readonly model: string } | null
  readonly saved: boolean
  readonly warning?: string
}

/** Partial model settings patch accepted by saveSettings. */
export interface RealtimeSettingsPatch {
  readonly executor?: { readonly provider?: string; readonly model?: string }
  readonly jev?: { readonly mode?: string; readonly provider?: string; readonly model?: string; readonly endpoint?: string }
}

interface LlmCatalogLike {
  listProviders?: () => Array<{ readonly id: string; readonly name?: string }>
  listModels?: (provider: string) => Promise<Array<{ readonly id: string; readonly name?: string; readonly inputModalities?: readonly string[] }>>
  resolveModelInfo?: (provider: string, model: string) => Promise<{ readonly inputModalities?: readonly string[] }>
}

interface ConfigEditorLike {
  entries?: () => Array<{ readonly options?: { readonly id?: string } }>
  edit?: (entry: unknown, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>) => Promise<void>
}

function normalizeModelSettings(source: RealtimeModelSettings | undefined): RealtimeSettingsView['models'] {
  const defaults = getRealtimeModelDefaults()
  const executor = source?.executor ?? defaults?.executor ?? { provider: '', model: '' }
  const jev = { mode: 'systemone' as const, provider: '', model: '', endpoint: '', ...(defaults?.jev ?? {}), ...(source?.jev ?? {}) }
  const mode = (JEV_MODES as readonly string[]).includes(jev.mode) ? jev.mode : 'systemone'
  return {
    executor: { provider: (executor.provider ?? '').trim(), model: (executor.model ?? '').trim() },
    jev: {
      mode: mode as RealtimeSettingsView['models']['jev']['mode'],
      provider: (jev.provider ?? '').trim(),
      model: (jev.model ?? '').trim(),
      endpoint: (jev.endpoint ?? '').trim(),
    },
  }
}

/** Remote service exposed to the client panel as `realtimeMonitor/*` over `/api`. */
export class RealtimeMonitorService extends TypertRemoteService {
  private readonly serviceCtx: Context

  constructor(ctx: Context) {
    super(ctx, 'realtimeMonitor')
    this.serviceCtx = ctx
  }

  /** Full snapshot for one DSH session (live or last known). */
  snapshot(sessionId: string): MonitorSnapshot {
    return getMonitorSnapshot(sessionId)
  }

  /** Pause the session (manual pause from the panel). */
  pause(sessionId: string, reason?: string): MonitorCommandResult {
    const entry = getMonitorSession(sessionId)
    if (entry === undefined) return { ok: false, error: 'realtime session is not active', snapshot: getMonitorSnapshot(sessionId) }
    try {
      return entry.pause(reason === 'user_input' ? 'user_input' : 'manual')
    } catch (error: unknown) {
      return { ok: false, error: errorText(error), snapshot: getMonitorSnapshot(sessionId) }
    }
  }

  /** Resume the session from a pause (re-anchors on latest directive/frames). */
  async resume(sessionId: string): Promise<MonitorCommandResult> {
    const entry = getMonitorSession(sessionId)
    if (entry === undefined) return { ok: false, error: 'realtime session is not active', snapshot: getMonitorSnapshot(sessionId) }
    try {
      return await entry.resume()
    } catch (error: unknown) {
      return { ok: false, error: errorText(error), snapshot: getMonitorSnapshot(sessionId) }
    }
  }

  /** Stop the session and free all streams/Jevs. */
  async stop(sessionId: string, reason?: string): Promise<MonitorCommandResult> {
    const entry = getMonitorSession(sessionId)
    if (entry === undefined) return { ok: false, error: 'realtime session is not active', snapshot: getMonitorSnapshot(sessionId) }
    try {
      return await entry.stop(reason ?? 'panel_stop')
    } catch (error: unknown) {
      return { ok: false, error: errorText(error), snapshot: getMonitorSnapshot(sessionId) }
    }
  }

  /** Enable/disable one Jev task from the panel toggle. */
  setJevEnabled(sessionId: string, jevId: string, enabled: boolean): MonitorCommandResult {
    const entry = getMonitorSession(sessionId)
    if (entry === undefined) return { ok: false, error: 'realtime session is not active', snapshot: getMonitorSnapshot(sessionId) }
    return entry.setJevEnabled(jevId, enabled === true)
  }

  /** Remove one Jev task from the panel. */
  removeJev(sessionId: string, jevId: string): MonitorCommandResult {
    const entry = getMonitorSession(sessionId)
    if (entry === undefined) return { ok: false, error: 'realtime session is not active', snapshot: getMonitorSnapshot(sessionId) }
    return entry.removeJev(jevId)
  }

  /** Switch the executor model (or clear the session override when both are empty/omitted). */
  async setExecutorModel(sessionId: string, provider?: string, model?: string): Promise<MonitorCommandResult> {
    const entry = getMonitorSession(sessionId)
    if (entry === undefined) return { ok: false, error: 'realtime session is not active', snapshot: getMonitorSnapshot(sessionId) }
    try {
      return await entry.setExecutorModel(provider, model)
    } catch (error: unknown) {
      return { ok: false, error: errorText(error), snapshot: getMonitorSnapshot(sessionId) }
    }
  }

  /** Enumerate image-capable models for the executor dropdown. */
  async listModels(sessionId?: string): Promise<MonitorModelOption[]> {
    const entry = sessionId !== undefined ? getMonitorSession(sessionId) : undefined
    if (entry !== undefined) {
      try { return await entry.listModels() } catch { return [] }
    }
    for (const candidate of getMonitorRegistry().sessions.values()) {
      try { return await candidate.listModels() } catch { /* try next */ }
    }
    return []
  }

  private llmService(): LlmCatalogLike | undefined {
    try {
      return this.serviceCtx.get('llm') as LlmCatalogLike | undefined
    } catch {
      return undefined
    }
  }

  private defaultSelection(): { readonly provider: string; readonly model: string } | null {
    try {
      const service = this.serviceCtx.get('agentDefaultModel') as { currentSelection?: () => { readonly provider?: string; readonly model?: string } | null } | undefined
      const selection = service?.currentSelection?.()
      if (selection?.provider !== undefined && selection.provider.length > 0 && selection.model !== undefined && selection.model.length > 0) {
        return { provider: selection.provider, model: selection.model }
      }
    } catch { /* ignore */ }
    return null
  }

  private async imageCatalog(): Promise<RealtimeSettingsCatalogProvider[]> {
    const llm = this.llmService()
    if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
    let providers: Array<{ readonly id: string; readonly name?: string }> = []
    try { providers = llm.listProviders() } catch { return [] }
    const out: RealtimeSettingsCatalogProvider[] = []
    for (const provider of providers) {
      try {
        const models = await llm.listModels(provider.id)
        const vision = models
          .filter(model => model.inputModalities !== undefined && model.inputModalities.includes('image'))
          .map(model => ({ id: model.id, name: model.name ?? model.id }))
        if (vision.length > 0) out.push({ id: provider.id, ...(provider.name !== undefined ? { name: provider.name } : {}), models: vision })
      } catch { /* skip provider */ }
    }
    return out
  }

  private async validateImageModel(label: string, provider: string, model: string): Promise<void> {
    const llm = this.llmService()
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return
    let info
    try {
      info = await llm.resolveModelInfo(provider, model)
    } catch (error: unknown) {
      throw settingsError('settings/model', `${label} "${provider}/${model}" 不可用：${errorText(error)}`)
    }
    if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
      throw settingsError('settings/model', `${label} "${provider}/${model}" 未声明图像输入，无法用于视觉任务`)
    }
  }

  /** Current realtime model configuration plus the DSH image-model catalog for the settings page. */
  async describeSettings(): Promise<RealtimeSettingsView> {
    const override = getRealtimeModelSettingsOverride()
    const models = normalizeModelSettings(getRealtimeModelSettings())
    const catalog = await this.imageCatalog()
    let warning: string | undefined
    const llm = this.llmService()
    if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
      const check = async (label: string, provider: string, model: string): Promise<void> => {
        if (provider.length === 0 || model.length === 0) return
        try {
          const info = await llm.resolveModelInfo!(provider, model)
          if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
            warning = `${label} ${provider}/${model} 未声明图像输入`
          }
        } catch (error: unknown) {
          warning = `${label} ${provider}/${model} 不可用：${errorText(error)}`
        }
      }
      if (models.executor.provider.length > 0) await check('执行者模型', models.executor.provider, models.executor.model)
      if (models.jev.mode === 'llm' && models.jev.provider.length > 0) await check('Jev 模型', models.jev.provider, models.jev.model)
    }
    return {
      models,
      catalog,
      defaultSelection: this.defaultSelection(),
      saved: override !== undefined,
      ...(warning !== undefined ? { warning } : {}),
    }
  }

  /** Validate and persist executor + Jev model settings from the DSH settings page. */
  async saveSettings(models: RealtimeSettingsPatch): Promise<RealtimeSettingsView> {
    if (models === null || typeof models !== 'object') throw settingsError('settings/invalid', '缺少模型设置参数')
    const previous = getRealtimeModelSettingsOverride()
    const current = normalizeModelSettings(getRealtimeModelSettings())
    const execInput = models.executor ?? {}
    const executorProvider = typeof execInput.provider === 'string' ? execInput.provider.trim() : current.executor.provider
    const executorModel = typeof execInput.model === 'string' ? execInput.model.trim() : current.executor.model
    if ((executorProvider.length === 0) !== (executorModel.length === 0)) {
      throw settingsError('settings/model', '执行者模型需要同时选择供应商和模型，或都留空以跟随主会话模型')
    }
    if (executorProvider.length > 0) await this.validateImageModel('执行者模型', executorProvider, executorModel)
    const jevInput = models.jev ?? {}
    const jevModeRaw = typeof jevInput.mode === 'string' ? jevInput.mode.trim() : current.jev.mode
    if (!(JEV_MODES as readonly string[]).includes(jevModeRaw)) throw settingsError('settings/model', `不支持的 Jev 模式：${jevModeRaw}`)
    const jevMode = jevModeRaw as RealtimeSettingsView['models']['jev']['mode']
    const jevProvider = typeof jevInput.provider === 'string' ? jevInput.provider.trim() : current.jev.provider
    const jevModel = typeof jevInput.model === 'string' ? jevInput.model.trim() : current.jev.model
    const jevEndpoint = typeof jevInput.endpoint === 'string' ? jevInput.endpoint.trim() : current.jev.endpoint
    if (jevMode === 'llm') {
      if (jevProvider.length === 0 || jevModel.length === 0) throw settingsError('settings/model', 'Jev 使用 DSH 模型时需要选择供应商和模型')
      await this.validateImageModel('Jev 模型', jevProvider, jevModel)
    } else if ((jevMode === 'systemone' || jevMode === 'openai-compat') && jevModel.length === 0) {
      throw settingsError('settings/model', 'Jev 模型不能为空')
    }
    const next: RealtimeModelSettings = {
      executor: { provider: executorProvider, model: executorModel },
      jev: { mode: jevMode, provider: jevProvider, model: jevModel, endpoint: jevEndpoint },
    }
    setRealtimeModelSettings(next)
    let persistenceWarning: string | undefined
    let editor: ConfigEditorLike | undefined
    try { editor = this.serviceCtx.get('configEditor') as ConfigEditorLike | undefined } catch { editor = undefined }
    let entry: { readonly options?: { readonly id?: string } } | undefined
    try {
      entry = typeof editor?.entries === 'function' ? editor.entries().find(item => item?.options?.id === 'realtime-monitor') : undefined
    } catch { entry = undefined }
    if (editor !== undefined && typeof editor.edit === 'function' && entry !== undefined) {
      try {
        await editor.edit(entry, values => ({ ...values, models: next }))
      } catch (error: unknown) {
        setRealtimeModelSettings(previous)
        throw settingsError('settings/rejected', `保存失败：${errorText(error)}`)
      }
    } else {
      persistenceWarning = '当前 profile 不支持从设置页持久化插件配置，设置仅在本次运行内生效。'
    }
    const view = await this.describeSettings()
    return view.warning === undefined && persistenceWarning !== undefined ? { ...view, warning: persistenceWarning } : view
  }
}

// Typert Gateway source-mode discovery reads this descriptor from the prototype.
Object.defineProperty(RealtimeMonitorService.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods', {
  value: Object.freeze({
    version: 1,
    methods: Object.freeze(
      ['snapshot', 'pause', 'resume', 'stop', 'setJevEnabled', 'removeJev', 'setExecutorModel', 'listModels', 'describeSettings', 'saveSettings'].map(method =>
        Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }),
      ),
    ),
  }),
})

/** Cordis plugin name for loader diagnostics. */
export const name = 'dsh-plugin-realtime-agent-monitor'

/** Register the `realtimeMonitor` Remote service on the host context (and load saved model settings). */
export function apply(ctx: Context, config: { readonly models?: RealtimeModelSettings } = {}): void {
  if (config?.models !== undefined) setRealtimeModelSettings(config.models)
  new RealtimeMonitorService(ctx)
  ctx.effect(() => {
    const overlay = new OverlayBridge()
    overlay.start()
    return () => overlay.dispose()
  }, 'realtime.overlay-bridge')
}
