import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { DesktopActionArbiter } from '../src/action-router.ts'
import { RealtimeTrajectoryLogger } from '../src/logger.ts'
import { resolveRealtimeConfig } from '../src/runtime.ts'
import type { StreamBackend, StreamBackendFactory } from '../src/stream-manager.ts'
import type { NativeHumanInputEvent, NativeStreamStateEvent, NativeWindowInfo } from '../src/vision-backend.ts'
import type { RealtimeVoiceConfig } from '../src/types.ts'
import { UnifiedRealtimeSession } from '../src/unified-session.ts'
import type { VoiceBridgeHandlers, VoiceInputSource } from '../src/voice-input.ts'
import type { VisionAction, VisionActionExecutionResult, VisionFrame, VisionStreamConfig } from '../src/types.ts'

class FakeDesktopBackend implements StreamBackend {
  readonly backendName = 'mock' as const
  readonly screenWidth = 800
  readonly screenHeight = 450
  readonly executed: Array<{ id: string; action: unknown; options?: { controlEpoch?: number } }> = []
  readonly windows: NativeWindowInfo[] = []
  readonly rejectErrors = new Map<string, string>()
  readonly tuned: Array<Record<string, unknown>> = []
  watching = false
  stopCount = 0
  disposed = false
  private seq = 0
  private epoch = 0
  private readonly frameListeners = new Set<(frame: VisionFrame) => void>()
  private readonly humanListeners = new Set<(event: NativeHumanInputEvent) => void>()

  async start(_config: VisionStreamConfig): Promise<void> { this.pushFrame('initial') }
  async stop(): Promise<void> { this.stopCount += 1 }
  async snapshot(): Promise<void> { this.pushFrame('snapshot') }
  async dispose(): Promise<void> { this.disposed = true }
  onFrame(listener: (frame: VisionFrame) => void): () => void { this.frameListeners.add(listener); return () => { this.frameListeners.delete(listener) } }
  onMetrics(): () => void { return () => undefined }
  onError(): () => void { return () => undefined }
  onState(_listener: (event: NativeStreamStateEvent) => void): () => void { return () => undefined }
  onHumanInput(listener: (event: NativeHumanInputEvent) => void): () => void { this.humanListeners.add(listener); return () => { this.humanListeners.delete(listener) } }
  async watchHumanInput(enabled: boolean): Promise<void> { this.watching = enabled }
  controlEpoch(): number { return this.epoch }
  tune(partial: Record<string, unknown>): void { this.tuned.push(partial) }
  async listWindows(): Promise<NativeWindowInfo[]> { return this.windows }
  async ensureForeground(): Promise<{ ok: boolean }> { return { ok: true } }
  async executeAction(
    id: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>,
    _space?: unknown,
    options?: { controlEpoch?: number },
  ): Promise<VisionActionExecutionResult> {
    this.executed.push({ id, action, ...options !== undefined ? { options } : {} })
    const rejected = this.rejectErrors.get(action.op)
    if (rejected !== undefined) return {
      id, op: action.op, ok: false, tMs: Date.now(), error: rejected,
      ...rejected === 'TARGET_IS_AGENT_UI' ? { inputBlockReason: 'focus_overlay' } : {},
    }
    const stale = options?.controlEpoch !== undefined && options.controlEpoch !== this.epoch
    return { id, op: action.op, ok: !stale, tMs: Date.now(), ...stale ? { error: 'STALE_CONTROL_EPOCH' } : {} }
  }
  emitHuman(
    kind = 'mouse_down',
    detail?: string,
    options?: { readonly agentUi?: boolean; readonly foreground?: NativeHumanInputEvent['foreground']; readonly key?: string },
  ): void {
    const agentUi = options?.agentUi === true
    if (kind !== 'mouse_move' && !agentUi) this.epoch += 1
    const event: NativeHumanInputEvent = {
      kind,
      tMs: Date.now(),
      epoch: this.epoch,
      scope: 'desktop',
      streamId: 'desktop',
      ...kind === 'mouse_down' ? { button: 'left' } : {},
      ...detail !== undefined ? { detail } : {},
      ...options?.key !== undefined ? { key: options.key } : {},
      ...agentUi ? { agentUi: true } : {},
      ...options?.foreground !== undefined ? { foreground: options.foreground } : {},
    }
    for (const listener of this.humanListeners) listener(event)
  }
  pushFrame(reason: VisionFrame['reason'] = 'motion'): void {
    this.seq += 1
    const frame: VisionFrame = {
      seq: this.seq,
      tMs: this.seq * 60,
      width: 640,
      height: 360,
      srcX: 0,
      srcY: 0,
      srcW: 800,
      srcH: 450,
      dirtyRatio: 0.1,
      changedBlockRatio: 0.1,
      meanAbsDiff: 0.05,
      changedBlocks: 30,
      totalBlocks: 576,
      motionRate: 0.1,
      adaptiveFps: 10,
      jpegBytes: 12,
      reason,
      jpegBase64: '/9j/4AAQSkZJRg==',
    }
    for (const listener of this.frameListeners) listener(frame)
  }
}

function attachments(): { saveImage(input: { data: Uint8Array; mediaType: 'image/jpeg' }): Promise<ImageAttachmentRef> } {
  let seq = 0
  return {
    async saveImage(input) {
      seq += 1
      return {
        attachmentId: brandString(`duplex-att-${seq}`) as ImageAttachmentRef['attachmentId'],
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 640,
        height: 360,
      }
    },
  }
}

function factory(backend: FakeDesktopBackend): StreamBackendFactory {
  return {
    createWindowBackend: () => backend,
    createDesktopBackend: () => backend,
    createCatalogBackend: () => backend,
  }
}

async function makeHarness(options: {
  heartbeatMs?: number
  streamMergeMs?: number
  minObservationGapMs?: number
  humanIdleMs?: number
  settleMs?: number
  effectDedupeMs?: number
  typedThrottleMs?: number
  typedMaxWaitMs?: number
  voice?: Partial<RealtimeVoiceConfig>
  voiceInputFactory?: () => VoiceInputSource
  probeBrowserLaunch?: (kind: 'chrome' | 'edge' | 'firefox' | 'browser') => Promise<{ command: string; available: boolean } | undefined>
} = {}) {
  const backend = new FakeDesktopBackend()
  const followups: UserMessage[] = []
  const cancelled: Array<{ readonly cause: unknown; readonly options: unknown }> = []
  let selection = { provider: 'mock', model: 'vision' }
  const model = {
    current: () => selection,
    select: (next: { provider: string; model: string }) => { selection = { provider: next.provider, model: next.model } },
  }
  const ctx = {
    llm: { listProviders: () => [], listModels: async () => [] },
    get: (name: string) => name === 'attachments' ? attachments() : undefined,
    tools: { get: () => undefined },
  } as unknown as Context
  const agent = {
    id: 'duplex-agent',
    status: 'idle',
    model,
    followup(message: UserMessage) { followups.push(message) },
    cancel(cause: unknown, cancelOptions?: unknown) { cancelled.push({ cause, options: cancelOptions }) },
  } as unknown as Agent
  const config = resolveRealtimeConfig({
    architecture: { mode: 'unified' },
    unified: {
      heartbeatMs: options.heartbeatMs ?? 60_000,
      streamMergeMs: options.streamMergeMs ?? 5,
      minObservationGapMs: options.minObservationGapMs ?? 0,
      idleHeartbeatMs: 0,
      maxFrames: 2,
      humanIdleMs: options.humanIdleMs ?? 40,
      observeAccessibility: false,
    },
    loop: { settleMs: options.settleMs ?? 15, minSettleMs: 5, idlePollMs: 350, maxIdlePollMs: 600, maxLoopTurns: 80, maxWatchLooks: 2, noChangeTurns: 4, noChangeThreshold: 0.008 },
    executor: { mode: 'native', fallbackToMain: true, maxOutputTokens: 200, maxActionsPerTurn: 6 },
    ...options.voice !== undefined ? { voice: options.voice } : {},
    trajectory: { enabled: false },
  })
  const logger = new RealtimeTrajectoryLogger({ enabled: false, runId: 'duplex-test' })
  const session = new UnifiedRealtimeSession({
    runId: 'duplex-test',
    agent,
    goal: 'Duplex regression',
    config,
    logger,
    ctx,
    streamBackendFactory: factory(backend),
    arbiter: new DesktopActionArbiter(),
    attachments: attachments(),
    timeoutS: 0,
    ...options.effectDedupeMs !== undefined ? { effectDedupeMs: options.effectDedupeMs } : {},
    ...options.typedThrottleMs !== undefined ? { typedThrottleMs: options.typedThrottleMs } : {},
    ...options.typedMaxWaitMs !== undefined ? { typedMaxWaitMs: options.typedMaxWaitMs } : {},
    ...options.probeBrowserLaunch !== undefined ? { probeBrowserLaunch: options.probeBrowserLaunch } : {},
    ...options.voiceInputFactory !== undefined ? { voiceInputFactory: options.voiceInputFactory } : {},
  })
  return { session, backend, followups, model, cancelled, logger }
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise<void>(resolve => setTimeout(resolve, 5))
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, ms))
}

function turnEvent(type: 'turn/start' | 'turn/end', turn: number, reasonKind: 'completed' | 'aborted' = 'completed') {
  return {
    type,
    seq: 1,
    time: Date.now(),
    data: type === 'turn/start' ? { turn } : { turn, reason: reasonKind === 'aborted' ? { kind: 'aborted' } : { kind: 'completed' } },
  } as never
}
function startAttempt(turn: number, attemptId = 'attempt-1') {
  return { type: 'start', attemptId, revision: 1, turn, step: 1 } as unknown as AssistantStreamFrame
}
function textChunk(attemptId: string, text: string, index = 0) {
  return {
    type: 'chunk',
    attemptId,
    revision: index + 2,
    index,
    time: Date.now(),
    chunk: { type: 'text-delta', index: 0, text },
  } as unknown as AssistantStreamFrame
}
function endAttempt(attemptId: string, outcome: 'committed' | 'abandoned' = 'committed', index = 1) {
  return {
    type: 'end',
    attemptId,
    revision: index + 2,
    index,
    outcome: outcome === 'committed'
      ? { kind: 'committed', eventType: 'assistant/message', seq: 1 }
      : { kind: 'abandoned' },
  } as unknown as AssistantStreamFrame
}
function observationText(message: UserMessage | undefined): string {
  return (message?.content ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

async function bootRun(h: Awaited<ReturnType<typeof makeHarness>>) {
  await h.session.start()
  await h.session.addDesktopStream()
  h.session.begin()
  await h.session.augmentPreStepMessages([], 1, 1)
  h.session.handleSessionEvent(turnEvent('turn/start', 1))
}

describe('Duplex v2 P0 — input ownership and action commit', () => {
  it('rejects agent TYPE aimed at the floating overlay and skips the dependent Enter, then re-observes', async () => {
    const h = await makeHarness({ settleMs: 20 })
    await bootRun(h)
    h.backend.rejectErrors.set('type', 'TARGET_IS_AGENT_UI')
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'TYPE "https://example.com" KEY enter ', 0))
    await waitFor(() => h.session.getSnapshot().executor.recentActions.length >= 2, 'type and skipped enter recorded')
    expect(h.backend.executed).toHaveLength(1)
    expect(h.backend.executed[0]?.action).toEqual({ op: 'type', text: 'https://example.com' })
    const actions = h.session.getSnapshot().executor.recentActions
    expect(actions[0]).toMatchObject({ op: 'type', error: 'TARGET_IS_AGENT_UI' })
    expect(actions[1]).toMatchObject({ op: 'key', error: 'TARGET_IS_AGENT_UI' })
    expect(h.logger.snapshot()).toContainEqual(expect.objectContaining({
      event: 'action_recorded', error: 'TARGET_IS_AGENT_UI', inputBlockReason: 'focus_overlay',
    }))
    expect(h.logger.snapshot().some(event => event.event === 'action_validation' && event.ok === false && event.targetMatched === false)).toBe(true)

    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.followups.length >= 1, 're-observation after target mismatch')
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    await h.session.stop('test_done')
  })

  it('treats typing in the floating overlay as instruction editing, not a desktop takeover, and commits a manual URL once', async () => {
    const h = await makeHarness()
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "wait" ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 1, 'first turn done')

    h.backend.emitHuman('key_down', 'key_down:printable_key', { key: 'printable_key', foreground: { title: '指令', process: 'realtime-overlay.exe' } })
    expect(h.session.getSnapshot().unified?.humanYield).toBe(false)
    expect(h.session.getSnapshot().state).not.toBe('paused')

    h.session.handleTypedInput('https://example.com', true)
    h.session.handleTypedInput('https://example.com', true)
    await waitFor(() => h.followups.length >= 1, 'manual typed submission wake')
    await sleep(20)
    const typedLogs = h.logger.snapshot().filter(event => event.event === 'typed_input')
    expect(typedLogs).toHaveLength(1)
    expect(h.followups).toHaveLength(1)
    const observation = observationText(h.followups[0])
    expect(observation).toContain('recent: "https://example.com"')
    await h.session.stop('test_done')
  })

  it('ignores a replayed overlay write and accepts a restarted overlay sequence counter', async () => {
    const h = await makeHarness()
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "wait" ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 1, 'turn done')

    h.session.handleTypedInput('打开设置', false, { seq: 7 })
    h.session.handleTypedInput('打开设置', false, { seq: 7 })
    // The overlay process restarted and reset its sequence counter to 1; newer text must still be accepted.
    h.session.handleTypedInput('打开设置面板', false, { seq: 2 })
    h.session.handleTypedInput('打开设置面板', true, { seq: 3 })
    await waitFor(() => h.followups.length >= 1, 'typed wake after sequence restart')
    expect(observationText(h.followups.at(-1))).toContain('recent: "打开设置面板"')
    await h.session.stop('test_done')
  })

  it('lets a real desktop click revoke a queued action before it is dispatched', async () => {
    const h = await makeHarness({ settleMs: 500 })
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 60 CLICK 120 130 ', 0))
    await sleep(15)
    h.backend.emitHuman('mouse_down', 'mouse_down:left')
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'click'), 'queued click rejected')
    const click = h.session.getSnapshot().executor.recentActions.find(record => record.op === 'click')
    expect(click).toMatchObject({ ok: false })
    expect(['HUMAN_YIELD', 'STALE_CONTROL_EPOCH']).toContain(click?.error)
    expect(h.backend.executed).toHaveLength(0)
    await h.session.stop('test_done')
  })

  it('executes a cross-turn duplicate click at most once and keeps repeated paging distinct', async () => {
    const h = await makeHarness({ settleMs: 500, effectDedupeMs: 1500 })
    await bootRun(h)
    // Turn 1 issues a WAIT then CLICK; the WAIT is still pending when native turn 2 starts.
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 80 CLICK 80 90 ', 0))
    await sleep(10)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 80 90 ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed', 2))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await waitFor(() => h.backend.executed.length === 1, 'new turn click dispatched')
    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 80, y: 90 })
    // Old turn's queued WAIT+CLICK must be revoked, never dispatched after the new turn.
    await sleep(100)
    expect(h.backend.executed).toHaveLength(1)
    expect(h.logger.snapshot().some(event => event.event === 'action_validation' && event.action === 'CLICK(80, 90)' && event.ok === false)).toBe(true)

    // Turn 3 (different turn, same effect, no new user input, inside the dedupe window) is suppressed.
    h.session.handleSessionEvent(turnEvent('turn/start', 3))
    await h.session.augmentPreStepMessages([], 3, 1)
    h.session.handleAssistantStream(startAttempt(3, 'attempt-3'))
    h.session.handleAssistantStream(textChunk('attempt-3', 'CLICK 80 90 ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-3', 'committed', 3))
    h.session.handleSessionEvent(turnEvent('turn/end', 3))
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.error === 'DUPLICATE_EFFECT'), 'duplicate effect recorded')
    expect(h.backend.executed).toHaveLength(1)

    // Repeated SCROLL and PageDown across turns are legitimate and must both dispatch.
    h.session.handleSessionEvent(turnEvent('turn/start', 4))
    await h.session.augmentPreStepMessages([], 4, 1)
    h.session.handleAssistantStream(startAttempt(4, 'attempt-4'))
    h.session.handleAssistantStream(textChunk('attempt-4', 'SCROLL 300 300 -5 KEY pagedown ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-4', 'committed', 4))
    h.session.handleSessionEvent(turnEvent('turn/end', 4))
    await waitFor(() => h.backend.executed.filter(entry => (entry.action as { op: string }).op === 'scroll').length === 1, 'first scroll')
    h.session.handleSessionEvent(turnEvent('turn/start', 5))
    await h.session.augmentPreStepMessages([], 5, 1)
    h.session.handleAssistantStream(startAttempt(5, 'attempt-5'))
    h.session.handleAssistantStream(textChunk('attempt-5', 'SCROLL 300 300 -5 KEY pagedown ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-5', 'committed', 5))
    h.session.handleSessionEvent(turnEvent('turn/end', 5))
    await waitFor(() => h.backend.executed.filter(entry => (entry.action as { op: string }).op === 'scroll').length === 2, 'second scroll')
    expect(h.backend.executed.filter(entry => (entry.action as { op: string }).op === 'key')).toHaveLength(2)
    await h.session.stop('test_done')
  })

  it('cleans up pending WAIT on stop and never leaves a stale click or busy action lock', async () => {
    const h = await makeHarness({ settleMs: 500 })
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 200 CLICK 40 40 ', 0))
    await sleep(15)
    await h.session.stop('emergency_escape')
    await sleep(230)
    expect(h.backend.executed).toHaveLength(0)
    // A new session using the same arbiter contract can dispatch immediately afterwards.
    const h2 = await makeHarness({ settleMs: 500 })
    await bootRun(h2)
    h2.session.handleAssistantStream(startAttempt(1))
    h2.session.handleAssistantStream(textChunk('attempt-1', 'CLICK 12 14 ', 0))
    await waitFor(() => h2.backend.executed.length === 1, 'fresh session dispatch')
    await h2.session.stop('test_done')
  })
})

describe('Duplex v2 P1 — preemption and compatible update', () => {
  it('revokes a delayed model turn on correction without waiting for its reply; late output cannot act or mutate notes', async () => {
    const h = await makeHarness({ settleMs: 500 })
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))

    h.session.handleTypedInput('搜索 ACL', true)
    await sleep(10)
    expect(h.cancelled).toHaveLength(0)

    h.session.handleTypedInput('不对，搜索 EMNLP', false)
    expect(h.cancelled).toHaveLength(1)
    expect(h.cancelled[0]?.cause).toEqual({ kind: 'user' })
    expect(h.logger.snapshot().some(event => event.event === 'input_invalidated' && event.reason === 'replace_marker')).toBe(true)

    // The old model finally streams its stale commands and finishes.
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOTE_SET leaked "x" fact CLICK 10 10 ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1, 'aborted'))
    await waitFor(() => h.followups.length >= 1, 'fresh observation after correction')
    expect(h.backend.executed).toHaveLength(0)
    expect(JSON.stringify(h.session.getSnapshot().unified?.state)).not.toContain('leaked')
    expect(observationText(h.followups.at(-1))).toContain('live: "不对，搜索 EMNLP"')

    // The next model turn acts on the new target only.
    const observation = h.followups.at(-1)!
    const messages = await h.session.augmentPreStepMessages([observation], 2, 1)
    expect(messages).toEqual([observation])
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 20 20 ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed', 2))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await waitFor(() => h.backend.executed.length === 1, 'new target action')
    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 20, y: 20 })
    await h.session.stop('test_done')
  })

  it('ignores a repeated final and does not wake or execute twice', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    h.session.handleTypedInput('搜索 ACL', true)
    await waitFor(() => h.followups.length >= 1, 'first submission wake')
    const wakes = h.followups.length
    h.session.handleTypedInput('搜索 ACL', true)
    await sleep(30)
    expect(h.followups).toHaveLength(wakes)
    expect(h.logger.snapshot().filter(event => event.event === 'typed_input')).toHaveLength(1)
    await h.session.stop('test_done')
  })

  it('revokes queued actions on a voice correction while keeping stop/resume regressions intact', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next },
      stop() {},
    })
    const h = await makeHarness({
      settleMs: 500,
      voice: { enabled: true, interimWakeMs: 0 },
      voiceInputFactory,
    })
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 120 CLICK 60 70 ', 0))
    await sleep(10)
    handlers!.onInterim?.('不对，搜 EMNLP')
    await waitFor(() => h.cancelled.length === 1, 'voice correction cancels model turn')
    h.session.handleAssistantStream(endAttempt('attempt-1', 'abandoned', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1, 'aborted'))
    await sleep(150)
    expect(h.backend.executed).toHaveLength(0)
    expect(h.session.getSnapshot().unified?.controlEpoch).toBe(0)
    await h.session.stop('test_done')
  })

  it('does not treat a negated stop phrase as barge-in or cancellation', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next },
      stop() {},
    })
    const h = await makeHarness({
      settleMs: 500,
      voice: { enabled: true, interimWakeMs: 0 },
      voiceInputFactory,
    })
    await bootRun(h)
    h.session.handleAssistantStream(startAttempt(1))
    handlers!.onInterim?.('不要停止录制')
    expect(h.session.getSnapshot().state).not.toBe('paused')
    expect(h.session.getSnapshot().pauseReason).toBeUndefined()
    expect(h.cancelled).toHaveLength(0)
    const voice = h.session.getSnapshot().voice
    expect(voice?.lastTier).toBe('VOICE_DELTA')
    await h.session.stop('test_done')
  })
})
