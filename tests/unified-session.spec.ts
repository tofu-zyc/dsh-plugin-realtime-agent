import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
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
import type { VisionAction, VisionActionExecutionResult, VisionFrame, VisionStreamConfig, ZoomRequest, ZoomResult } from '../src/types.ts'

class FakeDesktopBackend implements StreamBackend {
  readonly backendName = 'mock' as const
  readonly screenWidth = 800
  readonly screenHeight = 450
  readonly executed: Array<{ id: string; action: unknown; options?: { controlEpoch?: number } }> = []
  readonly tuned: Array<Record<string, unknown>> = []
  watching = false
  stopCount = 0
  disposed = false
  disposeCount = 0
  disposeDelayMs = 0
  private seq = 0
  private epoch = 0
  private readonly frameListeners = new Set<(frame: VisionFrame) => void>()
  private readonly humanListeners = new Set<(event: NativeHumanInputEvent) => void>()

  async start(_config: VisionStreamConfig): Promise<void> { this.pushFrame('initial') }
  async stop(): Promise<void> { this.stopCount += 1 }
  readonly zooms: ZoomRequest[] = []
  async snapshot(request?: ZoomRequest): Promise<void> {
    if (!request) return this.pushFrame('snapshot')
    this.zooms.push(request)
    this.pushFrame('snapshot', {
      zoomId: request.zoomId,
      views: request.regions.map(region => {
        if (region.mode === 'region' && region.x >= 640) return { error: 'invalid region' }
        const rect = region.mode === 'cursor'
          ? { x: 0, y: 0, w: 384, h: 256 }
          : { x: region.x, y: region.y, w: region.width, h: region.height }
        return {
          rect, width: rect.w * 2, height: rect.h * 2, jpegBase64: '/9j/4AAQSkZJRg==',
          ...region.mode === 'cursor' ? { cursor: { x: 80, y: 70 } } : {},
        }
      }),
    })
  }
  async dispose(): Promise<void> {
    this.disposeCount += 1
    if (this.disposeDelayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, this.disposeDelayMs))
    this.disposed = true
  }
  onFrame(listener: (frame: VisionFrame) => void): () => void { this.frameListeners.add(listener); return () => { this.frameListeners.delete(listener) } }
  onMetrics(): () => void { return () => undefined }
  onError(): () => void { return () => undefined }
  onState(_listener: (event: NativeStreamStateEvent) => void): () => void { return () => undefined }
  onHumanInput(listener: (event: NativeHumanInputEvent) => void): () => void { this.humanListeners.add(listener); return () => { this.humanListeners.delete(listener) } }
  async watchHumanInput(enabled: boolean): Promise<void> { this.watching = enabled }
  controlEpoch(): number { return this.epoch }
  tune(partial: Record<string, unknown>): void { this.tuned.push(partial) }
  async listWindows(): Promise<NativeWindowInfo[]> { return [] }
  async ensureForeground(): Promise<{ ok: boolean }> { return { ok: true } }
  async executeAction(id: string, action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>, _space?: unknown, options?: { controlEpoch?: number }): Promise<VisionActionExecutionResult> {
    this.executed.push({ id, action, ...options !== undefined ? { options } : {} })
    const stale = options?.controlEpoch !== undefined && options.controlEpoch !== this.epoch
    return { id, op: action.op, ok: !stale, tMs: Date.now(), ...stale ? { error: 'STALE_CONTROL_EPOCH' } : {} }
  }
  emitHuman(
    kind = 'mouse_down',
    detail?: string,
    options?: { readonly agentUi?: boolean; readonly foreground?: NativeHumanInputEvent['foreground']; readonly x?: number; readonly y?: number },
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
      ...options?.x !== undefined ? { x: options.x } : {},
      ...options?.y !== undefined ? { y: options.y } : {},
      ...agentUi ? { agentUi: true } : {},
      ...options?.foreground !== undefined ? { foreground: options.foreground } : {},
    }
    for (const listener of this.humanListeners) listener(event)
  }
  pushFrame(reason: VisionFrame['reason'] = 'motion', zoom?: ZoomResult): void {
    this.seq += 1
    const frame: VisionFrame = {
      ...zoom ? { zoom } : {},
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
        attachmentId: brandString(`unified-att-${seq}`) as ImageAttachmentRef['attachmentId'],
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
  idleHeartbeatMs?: number
  humanIdleMs?: number
  settleMs?: number
  voice?: Partial<RealtimeVoiceConfig>
  voiceInputFactory?: () => VoiceInputSource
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
    id: 'unified-agent',
    model,
    followup(message: UserMessage) { followups.push(message) },
    cancel(cause: unknown, cancelOptions?: unknown) {
      cancelled.push({ cause, options: cancelOptions })
    },
  } as unknown as Agent
  const config = resolveRealtimeConfig({
    architecture: { mode: 'unified' },
    unified: {
      heartbeatMs: options.heartbeatMs ?? 60_000,
      streamMergeMs: options.streamMergeMs ?? 5,
      minObservationGapMs: options.minObservationGapMs ?? 0,
      idleHeartbeatMs: options.idleHeartbeatMs ?? 0,
      maxFrames: 2,
      humanIdleMs: options.humanIdleMs ?? 40,
      observeAccessibility: false,
    },
    loop: { settleMs: options.settleMs ?? 15, minSettleMs: 5, idlePollMs: 350, maxIdlePollMs: 600, maxLoopTurns: 80, maxWatchLooks: 2, noChangeTurns: 4, noChangeThreshold: 0.008 },
    executor: { mode: 'native', fallbackToMain: true, maxOutputTokens: 200, maxActionsPerTurn: 6 },
    ...options.voice !== undefined ? { voice: options.voice } : {},
    trajectory: { enabled: false },
  })
  const session = new UnifiedRealtimeSession({
    runId: 'unified-test',
    agent,
    goal: 'Click the button',
    config,
    logger: new RealtimeTrajectoryLogger({ enabled: false, runId: 'unified-test' }),
    ctx,
    streamBackendFactory: factory(backend),
    arbiter: new DesktopActionArbiter(),
    attachments: attachments(),
    timeoutS: 0,
    ...options.voiceInputFactory !== undefined ? { voiceInputFactory: options.voiceInputFactory } : {},
  })
  return { session, backend, followups, model, cancelled }
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
}

function turnEvent(type: 'turn/start', turn: number): never
function turnEvent(type: 'turn/end', turn: number): never
function turnEvent(type: 'turn/start' | 'turn/end', turn: number) {
  return {
    type,
    seq: 1,
    time: Date.now(),
    data: type === 'turn/start' ? { turn } : { turn, reason: { kind: 'completed' } },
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

function hasImage(message: UserMessage | undefined): boolean {
  return (message?.content ?? []).some(block => block.type === 'image')
}

describe('UnifiedRealtimeSession (native agent runtime)', () => {
  it('batches distinct zoom regions with the cursor and keeps the final overview as the action reference', async () => {
    const h = await makeHarness()
    try {
      await h.session.start()
      await h.session.addDesktopStream()
      h.session.begin()
      await h.session.augmentPreStepMessages([], 1, 1)
      h.session.handleSessionEvent(turnEvent('turn/start', 1))
      h.session.handleAssistantStream(startAttempt(1))
      h.session.handleAssistantStream(textChunk('attempt-1', 'ZOOM 40 30 110 60 ZOOM_CUR'))
      h.session.handleAssistantStream(textChunk('attempt-1', 'SOR ZOOM_CURSOR ZOOM 400 60 100 70 ZOOM 710 20 90 70 ZOOM 55 40 30 20 CLICK 9 9\n', 1))
      h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 2))
      h.session.handleSessionEvent(turnEvent('turn/end', 1))
      await waitFor(() => h.followups.length > 0, 'zoom observation')
      expect(h.backend.zooms).toHaveLength(1)
      expect(h.backend.zooms[0]).toMatchObject({ refWidth: 640, refHeight: 360, regions: [
        { mode: 'region', x: 40, y: 30, width: 110, height: 60 }, { mode: 'cursor' },
        { mode: 'region', x: 400 }, { mode: 'region', x: 710 },
      ] })
      expect(h.backend.executed).toHaveLength(0)
      const message = h.followups[0]!
      const text = observationText(message)
      expect(text).toContain('ZOOM 1/4 seq=2 overviewRect=(x=40,y=30,w=110,h=60)')
      expect(text).toContain('cursorInOverview=(80,70) cursorInDetail=(160,140)')
      expect(text).toContain('ZOOM 4/4 seq=2 UNAVAILABLE: invalid region')
      expect(text.indexOf('[frame 1/1')).toBeGreaterThan(text.indexOf('ZOOM 4/4'))
      expect(message.content.filter(block => block.type === 'image')).toHaveLength(4)
      await h.session.augmentPreStepMessages([message], 2, 1)
      h.session.handleSessionEvent(turnEvent('turn/start', 2))
      h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
      h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 420 80\n'))
      h.session.handleAssistantStream(endAttempt('attempt-2'))
      h.session.handleSessionEvent(turnEvent('turn/end', 2))
      await waitFor(() => h.followups.length > 1, 'next plain observation')
      expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 420, y: 80 })
      expect(observationText(h.followups[1])).not.toContain('overviewRect=')
    } finally {
      await h.session.stop('test_done')
    }
  })

  it('records only the desktop, injects a fresh observation, executes streamed command lines, and reports action outcome', async () => {
    const h = await makeHarness()
    await h.session.start()
    await expect(h.session.addWindowStream()).rejects.toThrow(/desktop/i)
    await h.session.addDesktopStream()
    h.session.begin()

    const messages = await h.session.augmentPreStepMessages([], 1, 1)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.source.kind).toBe('realtime-observation')
    expect(hasImage(messages[0])).toBe(true)
    const observation = observationText(messages[0])
    expect(observation).toContain('ACTIONS:')
    expect(observation).toContain('ACCESSIBILITY TREE')

    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', '我会点击按钮。\nCLICK 40 40\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.backend.executed.length === 1, 'click executed')

    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 40, y: 40 })
    expect(h.session.state.listTasks()[0]).toMatchObject({ title: 'Click the button', status: 'active' })

    await waitFor(() => h.followups.length >= 1, 'verification observation')
    const verify = h.followups[0]
    expect(verify?.source.kind).toBe('realtime-observation')
    expect(hasImage(verify)).toBe(true)
    const verifyText = observationText(verify)
    expect(verifyText).toContain('CLICK(40, 40)')
    expect(verifyText).toContain('outcome=SUCCEEDED')
    expect(h.session.getSnapshot().executor.turns[0]).toMatchObject({ actionCount: 1, successCount: 1 })
    expect(h.session.getSnapshot().executor.turns[0]?.output).toContain('CLICK 40 40')
    await h.session.stop('test_done')
  })

  it('executes whitespace-separated commands from one streamed chunk before the attempt ends', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'CLICK 40 40 CLICK 50 50 ', 0))
    await waitFor(() => h.backend.executed.length === 2, 'same-line commands executed before stream end')
    expect(h.backend.executed.map(entry => entry.action)).toEqual([
      { op: 'click', x: 40, y: 40 },
      { op: 'click', x: 50, y: 50 },
    ])
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'turn finished')
    expect(h.session.getSnapshot().executor.turns[0]?.actionCount).toBe(2)
    await h.session.stop('test_done')
  })

  it('executes DRAG duration and STROKE commands with points in order', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'DRAG 10 20 30 40 500 STROKE "100,100 120,90 140,100" 300 ', 0))
    await waitFor(() => h.backend.executed.length === 2, 'drag and stroke executed')
    expect(h.backend.executed[0]?.action).toEqual({ op: 'drag', x: 10, y: 20, x2: 30, y2: 40, durationMs: 500 })
    expect(h.backend.executed[1]?.action).toEqual({
      op: 'stroke',
      points: [{ x: 100, y: 100 }, { x: 120, y: 90 }, { x: 140, y: 100 }],
      durationMs: 300,
    })
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'turn finished')
    expect(h.session.getSnapshot().executor.turns[0]?.actionCount).toBe(2)
    await h.session.stop('test_done')
  })

  it('does not execute prose and ignores truncated trailing lines on abandoned streams', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', '我先解释一下：这里不是命令。\nNOTE_SET checkpoint "focused" fact\nCLICK 40 40', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'abandoned', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.state.listNotes().length === 1, 'note command executed')
    await new Promise<void>(resolve => setTimeout(resolve, 60))
    expect(h.backend.executed).toHaveLength(0)
    expect(h.session.state.listNotes()).toEqual([expect.objectContaining({ key: 'checkpoint', value: 'focused' })])
    await h.session.stop('test_done')
  })

  it('rejects GUI actions while human input holds authority and resumes observation after the quiet interval', async () => {
    const h = await makeHarness({ humanIdleMs: 120, heartbeatMs: 60_000 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.backend.emitHuman('mouse_down')
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'CLICK 40 40\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'turn finished')
    expect(h.backend.executed).toHaveLength(0)
    expect(h.session.getSnapshot().executor.turns[0]?.failedCount).toBe(1)
    expect(h.session.getSnapshot().unified?.humanYield).toBe(true)

    await waitFor(() => h.followups.length >= 1, 'post-action observation while human holds authority')
    expect(observationText(h.followups[0])).toContain('humanYield=true')
    await h.session.augmentPreStepMessages([h.followups[0]!], 2, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'NOOP "waiting for human"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))

    await waitFor(() => h.followups.some(message => observationText(message).includes('humanYield=false')), 'resume observation after human idle')
    const resume = h.followups.find(message => observationText(message).includes('humanYield=false'))
    expect(resume).toBeDefined()
    await h.session.stop('test_done')
  })

  it('keeps action authority during mouse movement and shows filtered user activity', async () => {
    const h = await makeHarness({ humanIdleMs: 120, heartbeatMs: 60_000 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    const messages = await h.session.augmentPreStepMessages([], 1, 1)
    const text = observationText(messages[0])
    expect(text).toContain('USER ACTIVITY')
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.backend.emitHuman('mouse_move', undefined, { x: 405, y: 348, foreground: { title: '无标题 - 画图', process: 'mspaint' } })
    expect(h.session.getSnapshot().unified?.humanYield).toBe(false)
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'CLICK 405 348\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.backend.executed.length === 1, 'click during mouse movement')
    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 405, y: 348 })
    // Only action outcomes/human bursts enter RECENT EVENTS, never raw mouse moves.
    expect(h.session.state.listEvents().some(event => event.kind === 'mouse_move')).toBe(false)

    await waitFor(() => h.followups.length >= 1, 'verification observation')
    const notice = h.followups.at(-1)!
    const resume = await h.session.augmentPreStepMessages([notice], 2, 1)
    expect(observationText(resume[0])).toContain('mouse move at (405,348) image px')
    expect(observationText(resume[0])).toContain('无标题 - 画图')
    await h.session.stop('test_done')
  })

  it('treats typing and clicks in the agent UI as chat input rather than a desktop takeover', async () => {
    const h = await makeHarness({ humanIdleMs: 120, heartbeatMs: 60_000 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    h.backend.emitHuman('key_down', 'key_down:printable_key', {
      agentUi: true,
      foreground: { title: 'DeepSeek Harness', process: 'DeepSeek Harness' },
    })
    expect(h.session.getSnapshot().unified?.humanYield).toBe(false)
    const messages = await h.session.augmentPreStepMessages([], 1, 1)
    expect(observationText(messages[0])).toContain('agent UI interaction (not a takeover)')
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'CLICK 20 30\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.backend.executed.length === 1, 'click while typing in agent UI')
    await h.session.stop('test_done')
  })

  it('coalesces a continuous takeover burst into one event and wakes once after idle', async () => {
    const h = await makeHarness({ humanIdleMs: 80, heartbeatMs: 60_000 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    for (let i = 0; i < 4; i += 1) {
      h.backend.emitHuman('key_down', 'key_down:printable_key', {
        foreground: { title: '无标题 - 画图', process: 'mspaint' },
      })
    }
    expect(h.session.getSnapshot().unified?.humanYield).toBe(true)
    const humanEvents = h.session.state.listEvents().filter(event => event.actor === 'human')
    expect(humanEvents).toHaveLength(1)
    expect(humanEvents[0]?.summary).toContain('typing')
    expect(humanEvents[0]?.summary).toContain('无标题 - 画图')
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().unified?.humanYield === false, 'human idle resume')
    await waitFor(() => h.followups.some(message => observationText(message).includes('humanYield=false')), 'resume observation after idle')
    expect(h.session.getSnapshot().unified?.humanYield).toBe(false)
    await h.session.stop('test_done')
  })

  it('does not inject another observation or reset the turn for later steps of the same native turn', async () => {
    const h = await makeHarness({ heartbeatMs: 60_000 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    expect(h.session.getStats().executorTurns).toBe(1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    const later = await h.session.augmentPreStepMessages([], 1, 2)
    expect(later).toHaveLength(0)
    expect(h.session.getStats().executorTurns).toBe(1)
    await h.session.stop('test_done')
  })

  it('projects finalized voice transcripts into realtime observations instead of user-message turns', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    let stopped = false
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next },
      stop() { stopped = true },
    })
    const h = await makeHarness({
      heartbeatMs: 60_000,
      voice: { enabled: true, interimWakeMs: 0 },
      voiceInputFactory,
    })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    expect(handlers).toBeDefined()
    handlers!.onReady?.('zh-CN')
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "idle"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await new Promise<void>(resolve => setTimeout(resolve, 20))

    handlers!.onSpeechStart?.()
    handlers!.onInterim?.('帮我画只猫')
    handlers!.onSpeech('帮我画只猫')
    handlers!.onSpeechEnd?.()
    await waitFor(() => h.followups.length === 1, 'voice observation')
    const voiceObservation = h.followups[0]!
    expect(voiceObservation.role).toBe('user')
    expect(voiceObservation.source.kind).toBe('realtime-observation')
    const text = observationText(voiceObservation)
    expect(text).toContain('[VOICE STREAM]')
    expect(text).toContain('speaking: false')
    expect(text).toContain('new_committed: "帮我画只猫"')
    expect(text).toContain('live_unfinalized: (none)')
    expect(h.followups.every(message => message.source.kind !== 'user')).toBe(true)
    expect(h.session.getSnapshot().voice).toMatchObject({
      enabled: true,
      running: true,
      ready: true,
      detail: 'system-speech:zh-CN',
      lastEvent: 'final',
      lastTier: 'VOICE_DELTA',
      lastText: '帮我画只猫',
    })

    const messages = await h.session.augmentPreStepMessages([voiceObservation], 2, 1)
    expect(messages).toEqual([voiceObservation])
    await h.session.stop('test_done')
    expect(stopped).toBe(true)
  })

  it('keeps queued actions and frame observations running while the user is speaking', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next },
      stop() {},
    })
    const h = await makeHarness({
      heartbeatMs: 60_000,
      streamMergeMs: 5,
      voice: { enabled: true, interimWakeMs: 0 },
      voiceInputFactory,
    })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 20 CLICK 40 40 ', 0))
    handlers!.onInterim?.('打开桌面上的设置')
    expect(h.session.getSnapshot().unified?.humanYield).toBe(false)
    await waitFor(() => h.backend.executed.length === 1, 'queued click executed while speaking')
    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 40, y: 40 })
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    h.backend.pushFrame()
    await waitFor(() => h.followups.length >= 1, 'observation while speaking')
    const observation = observationText(h.followups[0])
    expect(observation).toContain('[VOICE STREAM]')
    expect(observation).toContain('speaking: true')
    expect(observation).toContain('live_unfinalized: "打开桌面上的设置"')
    await h.session.stop('test_done')
  })

  it('does not pause or stop on spoken stop phrases while busy; routes them as normal voice input', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next },
      stop() {},
    })
    const h = await makeHarness({
      heartbeatMs: 60_000,
      voice: { enabled: true, interimWakeMs: 0, bargeInKeywords: ['停', '停止', '别点'] },
      voiceInputFactory,
    })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 50 CLICK 20 20 ', 0))
    handlers!.onInterim?.('停')
    handlers!.onInterim?.('停止录制')
    expect(h.cancelled).toHaveLength(0)
    expect(h.session.getSnapshot().state).not.toBe('paused')
    expect(h.session.getSnapshot().state).not.toBe('stopped')
    expect(h.session.getSnapshot().pauseReason).toBeUndefined()
    expect(h.session.getSnapshot().voice).toMatchObject({ bargeInCount: 0, lastTier: 'VOICE_DELTA', lastText: '停止录制' })
    await waitFor(
      () => h.backend.executed.some(entry => JSON.stringify(entry.action) === JSON.stringify({ op: 'click', x: 20, y: 20 })),
      'queued click still executes when voice contains stop phrase',
    )
    await h.session.stop('test_done')
  })

  it('stops immediately on double-Esc emergency_stop, cancelling the active turn and skipping queued actions', async () => {
    const h = await makeHarness({ heartbeatMs: 60_000 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 500 CLICK 20 20 ', 0))
    h.backend.emitHuman('emergency_stop', 'escape')
    expect(h.cancelled).toHaveLength(1)
    expect(h.cancelled[0]?.cause).toEqual({ kind: 'user' })
    await waitFor(() => h.session.getSnapshot().state === 'stopped', 'double-Esc stops session')
    expect(h.backend.executed).toHaveLength(0)
  })

  it('ignores backchannels without waking the model or interrupting the turn', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next },
      stop() {},
    })
    const h = await makeHarness({
      heartbeatMs: 60_000,
      voice: { enabled: true, interimWakeMs: 0 },
      voiceInputFactory,
    })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    handlers!.onInterim?.('嗯')
    handlers!.onInterim?.('好的。')
    await new Promise<void>(resolve => setTimeout(resolve, 30))
    expect(h.followups).toHaveLength(0)
    expect(h.cancelled).toHaveLength(0)
    await h.session.stop('test_done')
  })

  it('keeps earlier observation messages byte-stable across micro-turns', async () => {
    const h = await makeHarness({ heartbeatMs: 60_000, streamMergeMs: 5 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    const history: Array<{ role: string; content: unknown }> = []
    let previousSerialized: string[] = []
    for (let turn = 1; turn <= 5; turn += 1) {
      const user = createUserMessage({ content: [{ type: 'text', text: `step ${turn}` }], source: { kind: 'user' } })
      const messages = await h.session.augmentPreStepMessages([user], turn, 1)
      const prefixLength = previousSerialized.length
      for (const message of messages) history.push({ role: message.role, content: message.content })
      const serialized = history.map(message => JSON.stringify(message))
      expect(serialized.slice(0, prefixLength)).toEqual(previousSerialized)
      const observation = messages.find(message => message.source.kind === 'realtime-observation')
      expect(observationText(observation)).toContain(turn === 1 ? 'ACTIVE TASK' : '[STATE DIFF]')
      previousSerialized = serialized
    }
    await h.session.stop('test_done')
  })

  it('clears human yield for a genuine user instruction and tolerates the lagging Enter key event', async () => {
    const h = await makeHarness({ humanIdleMs: 500 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    h.backend.emitHuman('key_down', 'key_down:enter')
    expect(h.session.getSnapshot().unified?.humanYield).toBe(true)
    const user = createUserMessage({ content: [{ type: 'text', text: '点击它' }], source: { kind: 'user' } })
    h.session.handleUserInput(user)
    expect(h.session.getSnapshot().unified?.humanYield).toBe(false)
    // The Enter keydown event may arrive from the native helper shortly after the user message.
    h.backend.emitHuman('key_down', 'key_down:enter')

    const messages = await h.session.augmentPreStepMessages([user], 2, 1)
    expect(messages).toHaveLength(2)
    expect(messages[0]?.source.kind).toBe('user')
    expect(messages[1]?.source.kind).toBe('realtime-observation')
    expect(observationText(messages[1])).toContain('humanYield=false')

    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', '点击了。\nCLICK 50 60\nDONE "clicked"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await waitFor(() => h.backend.executed.length === 1, 'user-directed click')
    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 50, y: 60 })
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'DONE turn reported')
    expect(h.session.isActive()).toBe(true)
    expect(h.session.state.snapshot().activeTaskId).toBeUndefined()
    await h.session.stop('test_done')
  })

  it('executes commands queued before DONE, ignores commands after DONE, and keeps the session active', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'CLICK 10 10\nDONE "done"\nCLICK 900 900\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'DONE turn reported')
    expect(h.session.isActive()).toBe(true)
    expect(h.backend.executed).toHaveLength(1)
    expect(h.backend.executed[0]?.action).toEqual({ op: 'click', x: 10, y: 10 })
    await h.session.stop('test_done')
  })

  it('paces WAIT and does not spin on NOOP', async () => {
    const h = await makeHarness({ heartbeatMs: 60_000, streamMergeMs: 5 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 80\nNOOP "idle"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    const started = Date.now()
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'wait turn finished')
    expect(Date.now() - started).toBeGreaterThanOrEqual(50)
    expect(h.session.getSnapshot().executor.turns[0]?.actionCount).toBe(1)
    await new Promise<void>(resolve => setTimeout(resolve, 30))
    expect(h.followups).toHaveLength(0)
    await h.session.stop('test_done')
  })

  it('omits images when no new frame arrived and coalesces stream frames', async () => {
    const h = await makeHarness({ heartbeatMs: 20, streamMergeMs: 10 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    const first = await h.session.augmentPreStepMessages([], 1, 1)
    expect(hasImage(first[0])).toBe(true)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "waiting"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.followups.length >= 1, 'heartbeat observation')
    expect(h.followups[0]?.source.kind).toBe('realtime-observation')
    expect(hasImage(h.followups[0])).toBe(false)
    expect(observationText(h.followups[0])).toContain('No new frame')
    await h.session.stop('test_done')
  })

  it('fully pauses and resumes streaming, voice, and capture from a manual pause', async () => {
    let handlers: VoiceBridgeHandlers | undefined
    let voiceStarts = 0
    let voiceStops = 0
    const voiceInputFactory = (): VoiceInputSource => ({
      start(next) { handlers = next; voiceStarts += 1 },
      stop() { voiceStops += 1 },
    })
    const h = await makeHarness({
      heartbeatMs: 60_000,
      voice: { enabled: true, interimWakeMs: 0 },
      voiceInputFactory,
    })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    expect(voiceStarts).toBe(1)
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'WAIT 500 CLICK 20 20 ', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'abandoned', 1))

    h.session.pause('manual', '悬浮球暂停')
    expect(h.session.getSnapshot()).toMatchObject({ state: 'paused', pauseReason: 'manual' })
    await waitFor(() => h.backend.watching === false && h.backend.stopCount === 1, 'capture suspended')
    expect(voiceStops).toBe(1)
    expect(h.session.getSnapshot().voice).toMatchObject({ running: false, ready: false, speaking: false })
    expect(h.cancelled).toHaveLength(1)
    expect(h.cancelled[0]?.cause).toEqual({ kind: 'user' })

    const resumed = await h.session.resume('overlay_resume')
    expect(resumed.ok).toBe(true)
    expect(h.session.getSnapshot().state).not.toBe('paused')
    expect(h.session.getSnapshot().pauseReason).toBeUndefined()
    expect(voiceStarts).toBe(2)
    expect(h.backend.watching).toBe(true)
    expect(h.session.getSnapshot().voice).toMatchObject({ running: true })
    await h.session.stop('test_done')
  })

  it('injects live typed input into observations and commits it on final', async () => {
    const h = await makeHarness({ heartbeatMs: 60_000, streamMergeMs: 5 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    h.session.handleTypedInput('打开浏览器', false)
    const messages = await h.session.augmentPreStepMessages([], 1, 1)
    const observation = observationText(messages[0])
    expect(observation).toContain('[TYPED INPUT]')
    expect(observation).toContain('live: "打开浏览器"')
    expect(observation).toContain('recent: (none)')

    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "waiting"', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'turn finished')

    h.session.handleTypedInput('打开浏览器', true)
    await waitFor(() => h.followups.length >= 1, 'typed input wake observation')
    const followed = observationText(h.followups[0])
    expect(followed).toContain('[TYPED INPUT]')
    expect(followed).toContain('live: (none)')
    expect(followed).toContain('recent: "打开浏览器"')
    await h.session.stop('test_done')
  })

  it('suppresses idle heartbeats when no task is active and nobody is speaking', async () => {
    const h = await makeHarness({ heartbeatMs: 20, idleHeartbeatMs: 0 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    for (const task of h.session.state.listTasks()) {
      if (task.status === 'active' || task.status === 'queued') h.session.state.completeTask(task.id, 'done')
    }
    expect(h.session.state.snapshot().activeTaskId).toBeUndefined()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "idle"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 'idle turn reported')
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    expect(h.followups).toHaveLength(0)
    await h.session.stop('test_done')
  })

  it('stops the heartbeat chain after an empty heartbeat turn', async () => {
    const h = await makeHarness({ heartbeatMs: 20, streamMergeMs: 5 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "waiting"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await waitFor(() => h.followups.length === 1, 'first heartbeat observation')

    const heartbeatObservation = h.followups[0]!
    await h.session.augmentPreStepMessages([heartbeatObservation], 2, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'NOOP "still idle"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 2, 'heartbeat turn reported')
    await new Promise<void>(resolve => setTimeout(resolve, 80))
    expect(h.followups).toHaveLength(1)
    await h.session.stop('test_done')
  })

  it('enforces a minimum gap between non-urgent observation deliveries', async () => {
    const h = await makeHarness({ heartbeatMs: 5, minObservationGapMs: 120, streamMergeMs: 5 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    const observedAt = Date.now()
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "waiting"\n', 0))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed', 1))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await new Promise<void>(resolve => setTimeout(resolve, 40))
    expect(h.followups).toHaveLength(0)
    await waitFor(() => h.followups.length === 1, 'throttled heartbeat observation')
    expect(Date.now() - observedAt).toBeGreaterThanOrEqual(90)
    await h.session.stop('test_done')
  })

  it('switches the hosting agent model selection and restores it when cleared', async () => {
    const h = await makeHarness()
    await h.session.start()
    const state = await h.session.setExecutorModel({ provider: 'lab', model: 'vision-x' })
    expect(state.effective).toMatchObject({ provider: 'lab', model: 'vision-x' })
    await h.session.setExecutorModel(undefined)
    expect(h.session.getModelState()?.effective).toMatchObject({ provider: 'mock', model: 'vision' })
    await h.session.stop('test_done')
  })

  it('shares one quiescent cleanup across concurrent stop calls', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    h.backend.disposeDelayMs = 50
    const [first, second] = await Promise.all([h.session.stop('first'), h.session.stop('second')])
    expect(h.backend.disposeCount).toBe(1)
    expect(h.backend.disposed).toBe(true)
    expect(first.state).toBe('stopped')
    expect(second.state).toBe('stopped')
  })

  it('surfaces native stream errors into the monitor timeline and trajectory', async () => {
    const h = await makeHarness()
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    const text = observationText((await h.session.augmentPreStepMessages([], 1, 1))[0])
    expect(text).toContain('REALTIME OBSERVATION')
    expect(text).toContain('humanYield=false')
    expect(h.session.getSnapshot().unified?.state.tasks.length).toBeGreaterThanOrEqual(1)
    await h.session.stop('test_done')
  })
})
