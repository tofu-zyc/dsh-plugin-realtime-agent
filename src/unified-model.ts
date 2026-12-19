/**
 * Vision-model resolution for the unified realtime brain.
 *
 * @module @deepseek-ai/dsh-realtime-agent/unified-model
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  RealtimeError,
  type ActionExecutorConfig,
  type ExecutorModelRef,
  type ExecutorModelSource,
  type ExecutorModelState,
} from './types.ts'
import type { MonitorModelOption } from './monitor-types.ts'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function validateVisionModel(ctx: Context, provider: string, model: string): Promise<void> {
  let info
  try {
    info = await ctx.llm.resolveModelInfo(provider, model)
  } catch (error: unknown) {
    throw new RealtimeError(`Unified model "${provider}/${model}" is unavailable: ${errorText(error)}`, 'INVALID_ARGUMENTS')
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    throw new RealtimeError(`Unified model "${provider}/${model}" does not declare image input.`, 'VISION_MODEL_REQUIRED')
  }
}

/**
 * Resolve the single vision model used for planning, observation, waiting, and action.
 * @param input - DSH context, owning Agent, model configuration, and optional session override.
 * @returns The validated effective model and any fallback warning.
 */
export async function resolveUnifiedModel(input: {
  readonly ctx: Context
  readonly agent: Agent
  readonly config: ActionExecutorConfig
  readonly override?: ExecutorModelRef
}): Promise<ExecutorModelState> {
  const current = input.agent.model.current() as { readonly provider?: string; readonly model?: string } | undefined
  const main = current !== undefined && typeof current.provider === 'string' && current.provider.length > 0
    && typeof current.model === 'string' && current.model.length > 0
    ? { provider: current.provider, model: current.model }
    : undefined
  const session = input.override
  const configured = input.config.model
  let selected = main
  let source: ExecutorModelSource = 'main'
  if (session !== undefined && session.provider !== undefined && session.provider.length > 0 && session.model !== undefined && session.model.length > 0) {
    selected = { provider: session.provider, model: session.model }
    source = 'session'
  } else if (configured !== undefined && configured.provider !== undefined && configured.provider.length > 0 && configured.model !== undefined && configured.model.length > 0) {
    selected = { provider: configured.provider, model: configured.model }
    source = 'config'
  }
  if (selected === undefined) {
    throw new RealtimeError('No unified model available: select a vision-capable model in DSH or configure executor.model.', 'VISION_MODEL_REQUIRED')
  }
  try {
    await validateVisionModel(input.ctx, selected.provider, selected.model)
  } catch (error: unknown) {
    if (source === 'main' || input.config.fallbackToMain === false || main === undefined) throw error
    const warning = `${selected.provider}/${selected.model} unusable (${errorText(error)}); falling back to main model ${main.provider}/${main.model}`
    await validateVisionModel(input.ctx, main.provider, main.model)
    return {
      effective: { ...main, source: 'main', label: `${main.provider}/${main.model} (main)`, warning },
      warning,
      fallbackFrom: `${selected.provider}/${selected.model}`,
      updatedAtMs: Date.now(),
    }
  }
  const label = source === 'main' ? `${selected.provider}/${selected.model} (main)` : `${selected.provider}/${selected.model}`
  return {
    effective: { ...selected, source, label },
    updatedAtMs: Date.now(),
  }
}

/**
 * Enumerate image-capable models for the unified-model selector.
 * @param ctx - DSH context exposing the LLM provider catalog.
 * @returns Image-capable provider and model pairs.
 */
export async function listUnifiedModels(ctx: Context): Promise<MonitorModelOption[]> {
  const llm = ctx.llm as unknown as {
    listProviders?: () => Array<{ readonly id: string; readonly name?: string }>
    listModels?: (provider: string) => Promise<Array<{ readonly id: string; readonly name?: string; readonly inputModalities?: readonly string[] }>>
  }
  if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
  const result: MonitorModelOption[] = []
  let providers: Array<{ readonly id: string; readonly name?: string }> = []
  try { providers = llm.listProviders() } catch { return [] }
  for (const provider of providers) {
    try {
      const models = await llm.listModels(provider.id)
      for (const model of models) {
        if (model.inputModalities === undefined || !model.inputModalities.includes('image')) continue
        result.push({ provider: provider.id, model: model.id, name: model.name ?? model.id })
      }
    } catch { /* an unavailable provider does not hide the remaining catalog */ }
  }
  return result
}
