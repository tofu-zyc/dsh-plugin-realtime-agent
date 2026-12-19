/**
 * RealtimeV2Coordinator: multi-session registry and DSH hook wiring for unified and legacy sessions.
 *
 * @module @deepseek-ai/dsh-realtime-agent/v2-coordinator
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { DesktopActionArbiter } from './action-router.ts'
import type { JevJudge } from './jev-runner.ts'
import type { RealtimeTrajectoryLogger } from './logger.ts'
import type { MonitorSnapshot } from './monitor-types.ts'
import type { StreamBackendFactory } from './stream-manager.ts'
import {
  RealtimeV2Session,
  type V2AttachmentsService,
} from './v2-session.ts'
import { UnifiedRealtimeSession } from './unified-session.ts'
import type {
  RealtimeAgentConfig,
  RealtimeLookOptions,
  RealtimeLookResult,
  RealtimeV2Stats,
} from './types.ts'

export interface StartV2SessionOptions {
  readonly ctx: Context
  readonly runId: string
  readonly agent: Agent
  readonly goal: string
  readonly config: RealtimeAgentConfig
  readonly logger: RealtimeTrajectoryLogger
  readonly judge?: JevJudge
  readonly streamBackendFactory?: StreamBackendFactory
  readonly arbiter?: DesktopActionArbiter
  readonly attachments?: V2AttachmentsService
  readonly timeoutS?: number
  readonly resolveInternalTool?: (name: string, scope?: unknown) => ToolDefinition | undefined
}

/** Active session implementation selected by the realtime architecture configuration. */
export type RealtimeSession = RealtimeV2Session | UnifiedRealtimeSession

/** Optional hooks wired into the DSH coordinator. */
export interface AttachV2Options {
  /** Called before each pre-step while no session is active for the Agent (unified auto-start). */
  readonly ensureSession?: (agent: Agent, messages: readonly UserMessage[]) => Promise<void>
}

/** Coordinates unified or legacy realtime sessions across DSH Agents inside the realtime preset. */
export class RealtimeV2Coordinator {
  private readonly sessions = new Map<string, RealtimeSession>()
  private readonly lastStats = new Map<string, RealtimeV2Stats>()
  private readonly lastSnapshots = new Map<string, MonitorSnapshot>()

  /** Attach DSH hooks (user-input auto-yield, pre-step utterance context, agent disposal). */
  attach(ctx: Context, options: AttachV2Options = {}): () => void {
    const offs: Array<() => void> = []

    offs.push(ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      this.sessions.get(agent.id)?.handleUserInput(message)
    }))

    offs.push(ctx.on('agent/pre-step', async ({ agent, turn, step, signal, messages }, next) => {
      if (options.ensureSession !== undefined && this.sessions.get(agent.id) === undefined) {
        try {
          await options.ensureSession(agent, messages)
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          try { ctx.logger.error(`[realtime-agent] unified auto-start failed: ${message}`) } catch { /* logging must not break the turn */ }
        }
      }
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const session = this.sessions.get(agent.id)
      if (session === undefined) return decision
      if (session instanceof UnifiedRealtimeSession) {
        const augmented = await session.augmentPreStepMessages(decision.messages, turn, step, signal)
        if (augmented === decision.messages) return decision
        return { ...decision, messages: [...augmented] }
      }
      const augmented = await session.augmentPreStepMessages(decision.messages, turn, signal)
      if (augmented === decision.messages) return decision
      return { ...decision, messages: [...augmented] }
    }))

    offs.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const session = this.sessions.get(agent.id)
      if (session instanceof UnifiedRealtimeSession) session.handleAssistantStream(frame)
    }))

    offs.push(ctx.on('session/event', (session, event) => {
      const active = this.sessions.get(session.id)
      if (active instanceof UnifiedRealtimeSession) {
        active.handleSessionEvent(event)
        return
      }
      if (event.type !== 'turn/end') return
      if (active === undefined) return
      if (event.data.reason.kind === 'aborted') {
        active.pause('user_input', 'planner_turn_aborted')
      }
      // Wait for the session-store turn/end publication to finish before enqueuing a follow-up;
      // a synchronous followup here re-enters session append and throws.
      setImmediate(() => {
        if (this.sessions.get(session.id) === active) active.handlePlannerTurnEnd()
      })
    }))

    offs.push(ctx.on('agent/disposed', ({ agent }) => {
      const active = this.sessions.get(agent.id)
      if (active !== undefined) {
        this.sessions.delete(agent.id)
        void active.stop('agent_disposed').catch(() => undefined)
      }
    }))

    return () => {
      for (const off of offs) {
        try { off() } catch { /* ignore */ }
      }
      for (const session of this.sessions.values()) {
        void session.stop('plugin_unloaded').catch(() => undefined)
      }
      this.sessions.clear()
    }
  }

  /** Start (or replace) the realtime session bound to one DSH Agent. */
  async startSession(options: StartV2SessionOptions): Promise<RealtimeSession> {
    const previous = this.sessions.get(options.agent.id)
    if (previous !== undefined) {
      this.sessions.delete(options.agent.id)
      await previous.stop('replaced_by_new_session')
    }
    const onSessionEnded = (stats: RealtimeV2Stats, snapshot: MonitorSnapshot): void => {
      this.lastStats.set(options.agent.id, stats)
      this.lastSnapshots.set(options.agent.id, snapshot)
      if (this.sessions.get(options.agent.id) === session) this.sessions.delete(options.agent.id)
    }
    let session: RealtimeSession
    if (options.config.architecture.mode === 'unified') {
      session = new UnifiedRealtimeSession({ ...options, onSessionEnded })
    } else {
      if (options.judge === undefined) throw new Error('Legacy realtime sessions require a Jev judge')
      session = new RealtimeV2Session({ ...options, judge: options.judge, onSessionEnded })
    }
    this.sessions.set(options.agent.id, session)
    try {
      await session.start()
    } catch (error: unknown) {
      if (this.sessions.get(options.agent.id) === session) this.sessions.delete(options.agent.id)
      try { await session.stop('start_failed') } catch { /* ignore */ }
      throw error
    }
    return session
  }

  /** Stop the active session for an Agent (returns the final monitor snapshot). */
  async stopSession(agentId: string, reason: string = 'user_requested_stop'): Promise<MonitorSnapshot | null> {
    const active = this.sessions.get(agentId)
    if (active === undefined) return this.lastSnapshots.get(agentId) ?? null
    this.sessions.delete(agentId)
    const snapshot = await active.stop(reason)
    this.lastSnapshots.set(agentId, snapshot)
    const stats = active.getStats()
    this.lastStats.set(agentId, stats)
    return snapshot
  }

  getSession(agentId: string): RealtimeSession | undefined {
    const session = this.sessions.get(agentId)
    return session !== undefined && session.isActive() ? session : undefined
  }

  getStatusReport(agentId: string): Record<string, unknown> | null {
    const active = this.sessions.get(agentId)
    if (active !== undefined) return active.getStatusReport()
    const snapshot = this.lastSnapshots.get(agentId)
    const stats = this.lastStats.get(agentId)
    if (snapshot === undefined && stats === undefined) return null
    return {
      active: false,
      state: 'stopped',
      goal: snapshot?.goal ?? stats?.goal ?? '',
      stats: stats ?? snapshot?.stats,
      lastSnapshot: snapshot !== undefined ? { streams: snapshot.streams.length, jevs: snapshot.jevs.length, turns: snapshot.executor.turns.length } : undefined,
    }
  }

  getStats(agentId: string): RealtimeV2Stats | null {
    const active = this.sessions.get(agentId)
    if (active !== undefined) return active.getStats()
    return this.lastStats.get(agentId) ?? null
  }

  getSnapshot(agentId: string): MonitorSnapshot | null {
    const active = this.sessions.get(agentId)
    if (active !== undefined) return active.getSnapshot()
    return this.lastSnapshots.get(agentId) ?? null
  }

  async look(agentId: string, streamId: string | undefined, options: RealtimeLookOptions = {}): Promise<RealtimeLookResult | null> {
    const active = this.sessions.get(agentId)
    if (active === undefined) return null
    return active.look(streamId, options)
  }
}
