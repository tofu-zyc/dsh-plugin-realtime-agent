/**
 * DeepSeek Harness Cordis Service entry for `@deepseek-ai/dsh-realtime-agent`.
 *
 * @module @deepseek-ai/dsh-realtime-agent
 */

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Realtime visual agent runtime service (isolated inside the `realtime` preset). */
    realtimeAgent: RealtimeAgentService
  }
}

import { Service, type Context } from '@deepseek-ai/cordis'
import type { OptionalAttachmentsService } from './controller.ts'
import type { JevJudge } from './jev-runner.ts'
import type { StreamBackendFactory } from './stream-manager.ts'
import {
  REALTIME_CONFIG_SCHEMA,
  mountRealtimePresetRuntime,
  resolveRealtimeConfig,
} from './runtime.ts'
import type { RealtimeV2Coordinator } from './v2-coordinator.ts'
import type { V2AttachmentsService } from './v2-session.ts'
import type {
  RealtimeAgentConfig,
  RealtimeAgentInputConfig,
  VisionBackend,
  VisualJevRouter,
} from './types.ts'

/**
 * Cordis Service for `@deepseek-ai/dsh-realtime-agent` (isolated inside the `realtime` preset).
 */
export class RealtimeAgentService extends Service<RealtimeAgentInputConfig> {
  static readonly inject = ['llm', 'tools', 'systemPrompt'] as const
  static readonly Config = REALTIME_CONFIG_SCHEMA

  readonly resolved: RealtimeAgentConfig
  readonly coordinator: RealtimeV2Coordinator
  private customBackend: VisionBackend | null = null
  private customJevRouter: VisualJevRouter | null = null
  private customAttachments: OptionalAttachmentsService | undefined
  private customJudge: JevJudge | null = null
  private customStreamBackendFactory: StreamBackendFactory | undefined

  constructor(ctx: Context, config: RealtimeAgentInputConfig = {}) {
    super(ctx, 'realtimeAgent')
    this.resolved = resolveRealtimeConfig(config)
    const mounted = mountRealtimePresetRuntime(ctx, this.resolved, {
      getBackend: () => this.customBackend,
      getJevRouter: () => this.customJevRouter,
      getAttachments: () => this.customAttachments as V2AttachmentsService | undefined,
      getJudge: () => this.customJudge,
      getStreamBackendFactory: () => this.customStreamBackendFactory,
    })
    this.coordinator = mounted.coordinator
  }

  /** Inject a custom VisionBackend (e.g. `MockVisionBackend` in unit/integration tests). */
  setBackend(backend: VisionBackend | null): () => void {
    this.customBackend = backend
    return () => { if (this.customBackend === backend) this.customBackend = null }
  }

  /** Inject a custom v1 VisualJevRouter (legacy tests/ablation tooling). */
  setJevRouter(router: VisualJevRouter | null): () => void {
    this.customJevRouter = router
    return () => { if (this.customJevRouter === router) this.customJevRouter = null }
  }

  /** Inject a custom v2 Jev judge (deterministic tests). */
  setJudge(judge: JevJudge | null): () => void {
    this.customJudge = judge
    return () => { if (this.customJudge === judge) this.customJudge = null }
  }

  /** Inject a custom stream backend factory (mock WGC/DXGI streams in tests). */
  setStreamBackendFactory(factory: StreamBackendFactory | undefined): () => void {
    this.customStreamBackendFactory = factory
    return () => { if (this.customStreamBackendFactory === factory) this.customStreamBackendFactory = undefined }
  }

  /** Inject a custom AttachmentsService (for minimal test harnesses without attachment-local). */
  setAttachments(attachments: OptionalAttachmentsService | undefined): () => void {
    this.customAttachments = attachments
    return () => { if (this.customAttachments === attachments) this.customAttachments = undefined }
  }
}

export default RealtimeAgentService

export * from './types.ts'
export * from './action-parser.ts'
export * from './vision-backend.ts'
export * from './jev.ts'
export * from './logger.ts'
export * from './controller.ts'
export * from './frame-buffer.ts'
export * from './utterance.ts'
export * from './runtime.ts'
export * from './cua-executor.ts'
export * from './action-router.ts'
export * from './stream-manager.ts'
export * from './trigger-ingress.ts'
export * from './executor.ts'
export * from './v2-session.ts'
export * from './v2-coordinator.ts'
export * from './unified-state.ts'
export * from './voice-router.ts'
export * from './voice-stream.ts'
export * from './input-intent.ts'
export * from './speculative-plan.ts'
export * from './app-launcher.ts'
export {
  UnifiedStreamParser,
  parseUnifiedCommandLine,
  describeUnifiedCommand,
  buildUnifiedProtocolPrompt,
  type TaskPriority,
  type UnifiedProtocolErrorCode,
  type UnifiedCommand,
  type UnifiedStreamEvent,
} from './unified-protocol.ts'
export * from './monitor-types.ts'
export * from './monitor-registry.ts'
export * from './mock-report-page.ts'
