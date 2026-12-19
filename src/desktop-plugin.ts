/**
 * Standalone DSH Desktop plugin entry (`dsh-plugin-realtime-agent`).
 *
 * Mounts directly inside `@deepseek-ai/dsh-agent-preset` (`id: realtime`) with zero
 * root-realm service leaks and zero bundled copies of `@deepseek-ai/cordis` or `@deepseek-ai/dsh-llm`.
 *
 * @module dsh-plugin-realtime-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  REALTIME_CONFIG_SCHEMA,
  mountRealtimePresetRuntime,
  resolveRealtimeConfig,
} from './runtime.ts'
import type { RealtimeAgentInputConfig } from './types.ts'

/** Cordis plugin name for DSH Desktop loader diagnostics. */
export const name = 'dsh-plugin-realtime-agent'

/** Required DSH host services; optional services (`credentials`, `attachments`) are read via `ctx.get()`. */
export const inject = ['llm', 'tools', 'systemPrompt'] as const

/** Schemastery configuration schema for `dsh-plugin-realtime-agent`. */
export const Config = REALTIME_CONFIG_SCHEMA

/** Cordis plugin entry mounted inside the independent `realtime` preset. */
export function apply(ctx: Context, rawConfig: RealtimeAgentInputConfig = {}): void {
  const resolved = resolveRealtimeConfig({
    ...rawConfig,
    trajectory: {
      enabled: true,
      ...rawConfig.trajectory,
    },
  })
  mountRealtimePresetRuntime(ctx, resolved)
}
