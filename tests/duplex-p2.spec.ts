import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { DesktopActionArbiter } from '../src/action-router.ts'
import type { AppLauncher, AppLaunchTarget } from '../src/app-launcher.ts'
import { RealtimeTrajectoryLogger } from '../src/logger.ts'
import { resolveRealtimeConfig } from '../src/runtime.ts'
import type { StreamBackend, StreamBackendFactory } from '../src/stream-manager.ts'
import type { NativeHumanInputEvent, NativeStreamStateEvent, NativeWindowInfo } from '../src/vision-backend.ts'
import { UnifiedRealtimeSession } from '../src/unified-session.ts'
import { buildUnifiedProtocolPrompt, describeUnifiedCommand, parseUnifiedCommandLine } from '../src/unified-protocol.ts'
import type { VisionAction, VisionActionExecutionResult, VisionFrame, VisionStreamConfig } from '../src/types.ts'

class FakeDesktopBackend implements StreamBackend {
  readonly backendName = 'mock' as const
  readonly screenWidth = 800
  readonly screenHeight = 450
  readonly executed: Array<{ id: string; action: unknown; options?: { controlEpoch?: number } }> = []
  readonly windows: NativeWindowInfo[] = []
  readonly focusCalls: Array<{ readonly hwnd?: string; readonly title?: string }> = []
  readonly rejectErrors = new Map<string, string>()
  omitTargetInfo = false
  watching = false
  foregroundHwnd: string | undefined
  private seq = 0
  private epoch = 0
  private readonly frameListeners = new Set<(frame: VisionFrame) => void>()
  private readonly humanListeners = new Set<(event: NativeHumanInputEvent) => void>()

  async start(_config: VisionStreamConfig): Promise<void> { this.pushFrame({ reason: 'initial' }) }
  async stop(): Promise<void> {}
  async snapshot(): Promise<void> { this.pushFrame({ reason: 'snapshot' }) }
  async dispose(): Promise<void> {}
  onFrame(listener: (frame: VisionFrame) => void): () => void { this.frameListeners.add(listener); return () => { this.frameListeners.delete(listener) } }
  onMetrics(): () => void { return () => undefined }
  onError(): () => void { return () => undefined }
  onState(_listener: (event: NativeStreamStateEvent) => void): () => void { return () => undefined }
  onHumanInput(listener: (event: NativeHumanInputEvent) => void): () => void { this.humanListeners.add(listener); return () => { this.humanListeners.delete(listener) } }
  async watchHumanInput(enabled: boolean): Promise<void> { this.watching = enabled }
  controlEpoch(): number { return this.epoch }
  tune(): void {}
  async listWindows(): Promise<NativeWindowInfo[]> { return [...this.windows] }
  async ensureForeground(target?: { readonly hwnd?: string; readonly title?: string }): Promise<{ readonly ok: boolean; readonly targetHwnd?: string; readonly foregroundHwnd?: string }> {
    this.focusCalls.push(target ?? {})
    if (target?.hwnd !== undefined && this.windows.some(window => window.hwnd === target.hwnd)) {
      this.foregroundHwnd = target.hwnd
      return { ok: true, targetHwnd: target.hwnd, foregroundHwnd: target.hwnd }
    }
    return { ok: true, ...(this.foregroundHwnd !== undefined ? { foregroundHwnd: this.foregroundHwnd } : {}) }
  }
  async executeAction(id: string, action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>, _space?: unknown, options?: { controlEpoch?: number }): Promise<VisionActionExecutionResult> {
    this.executed.push({ id, action, ...options !== undefined ? { options } : {} })
    const rejected = this.rejectErrors.get(action.op)
    if (rejected !== undefined) return { id, op: action.op, ok: false, tMs: Date.now(), error: rejected }
    const stale = options?.controlEpoch !== undefined && options.controlEpoch !== this.epoch
    if (stale) return { id, op: action.op, ok: false, tMs: Date.now(), error: 'STALE_CONTROL_EPOCH' }
    const pointer = action.op === 'click' || action.op === 'double_click' || action.op === 'right_click'
    return {
      id, op: action.op, ok: true, tMs: Date.now(),
      ...(!this.omitTargetInfo ? (pointer ? { hitTitle: 'Chrome', hitProcess: 'chrome.exe' } : { fgTitle: 'Chrome', fgProcess: 'chrome.exe' }) : {}),
    }
  }
  pushFrame(options: { changedBlockRatio?: number; reason?: VisionFrame['reason'] } = {}): void {
    this.seq += 1
    const frame: VisionFrame = {
      seq: this.seq, tMs: this.seq * 60, width: 640, height: 360,
      srcX: 0, srcY: 0, srcW: 800, srcH: 450,
      dirtyRatio: 0.1, changedBlockRatio: options.changedBlockRatio ?? 0.2, meanAbsDiff: 0.05,
      changedBlocks: 30, totalBlocks: 576, motionRate: 0.1, adaptiveFps: 10,
      jpegBytes: 12, reason: options.reason ?? 'motion', jpegBase64: '/9j/4AAQSkZJRg==',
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
        attachmentId: brandString(`spec-att-${seq}`) as ImageAttachmentRef['attachmentId'],
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 640,
        height: 360,
      }
    },
  }
}

function factory(backend: FakeDesktopBackend): StreamBackendFactory {
  return { createWindowBackend: () => backend, createDesktopBackend: () => backend, createCatalogBackend: () => backend }
}

function makeFakeLauncher(backend: FakeDesktopBackend, options: { launchAddsWindow?: boolean; addWindowFor?: (target: AppLaunchTarget) => boolean; resolveMap?: Record<string, string> } = {}) {
  const resolves: string[] = []
  const launches: AppLaunchTarget[] = []
  const launcher: AppLauncher = {
    async resolve(name: string) {
      resolves.push(name)
      const exePath = options.resolveMap?.[name.toLowerCase()]
      return exePath === undefined ? undefined : { name, exePath, args: [] }
    },
    async launch(target: AppLaunchTarget) {
      launches.push(target)
      if (options.launchAddsWindow !== false && (options.addWindowFor === undefined || options.addWindowFor(target))) {
        backend.windows.push({
          hwnd: `w-${target.name.toLowerCase()}`,
          title: `${target.name} - Window`,
          process: `${target.name.toLowerCase()}.exe`,
          x: 0, y: 0, width: 800, height: 450, minimized: false,
        })
      }
      return { ok: true }
    },
  }
  return { launcher, resolves, launches }
}

async function makeHarness(options: {
  typedStableMs?: number
  typedMaxWaitMs?: number
  typedMinNewChars?: number
  waitChangeThreshold?: number
  openAppTimeoutMs?: number
  settleMs?: number
  appLauncher?: AppLauncher
  backend?: FakeDesktopBackend
} = {}) {
  const backend = options.backend ?? new FakeDesktopBackend()
  const followups: UserMessage[] = []
  const cancelled: Array<{ readonly cause: unknown }> = []
  let selection = { provider: 'mock', model: 'vision' }
  const model = { current: () => selection, select: (next: { provider: string; model: string }) => { selection = next } }
  const ctx = {
    llm: { listProviders: () => [], listModels: async () => [] },
    get: (name: string) => name === 'attachments' ? attachments() : undefined,
    tools: { get: () => undefined },
  } as unknown as Context
  const agent = {
    id: 'spec-agent', status: 'idle', model,
    followup(message: UserMessage) { followups.push(message) },
    cancel(cause: unknown) { cancelled.push({ cause }) },
  } as unknown as Agent
  const config = resolveRealtimeConfig({
    architecture: { mode: 'unified' },
    unified: { heartbeatMs: 60_000, streamMergeMs: 5, minObservationGapMs: 0, idleHeartbeatMs: 0, maxFrames: 2, humanIdleMs: 40, observeAccessibility: false },
    loop: { settleMs: options.settleMs ?? 500, minSettleMs: 5, idlePollMs: 350, maxIdlePollMs: 600, maxLoopTurns: 80, maxWatchLooks: 2, noChangeTurns: 4, noChangeThreshold: 0.008 },
    executor: { mode: 'native', fallbackToMain: true, maxOutputTokens: 200, maxActionsPerTurn: 6 },
    trajectory: { enabled: false },
  })
  const logger = new RealtimeTrajectoryLogger({ enabled: false, runId: 'spec-test' })
  const session = new UnifiedRealtimeSession({
    runId: 'spec-test', agent, goal: 'Speculative regression', config, logger, ctx,
    streamBackendFactory: factory(backend),
    arbiter: new DesktopActionArbiter(),
    attachments: attachments(),
    timeoutS: 0,
    clock: () => Date.now(),
    ...options.typedStableMs !== undefined ? { typedStableMs: options.typedStableMs } : {},
    ...options.typedMaxWaitMs !== undefined ? { typedMaxWaitMs: options.typedMaxWaitMs } : {},
    ...options.typedMinNewChars !== undefined ? { typedMinNewChars: options.typedMinNewChars } : {},
    ...options.waitChangeThreshold !== undefined ? { waitChangeThreshold: options.waitChangeThreshold } : {},
    ...options.openAppTimeoutMs !== undefined ? { openAppTimeoutMs: options.openAppTimeoutMs } : {},
    ...options.appLauncher !== undefined ? { appLauncher: options.appLauncher } : {},
  })
  return { session, backend, followups, cancelled, logger }
}

function turnEvent(type: 'turn/start' | 'turn/end', turn: number, reasonKind: 'completed' | 'aborted' = 'completed') {
  return { type, seq: 1, time: Date.now(), data: type === 'turn/start' ? { turn } : { turn, reason: reasonKind === 'aborted' ? { kind: 'aborted' } : { kind: 'completed' } } } as never
}
function startAttempt(turn: number, attemptId = 'attempt-1') {
  return { type: 'start', attemptId, revision: 1, turn, step: 1 } as unknown as AssistantStreamFrame
}
function textChunk(attemptId: string, text: string) {
  return { type: 'chunk', attemptId, revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text } } as unknown as AssistantStreamFrame
}
function endAttempt(attemptId: string, outcome: 'committed' | 'abandoned' = 'committed') {
  return { type: 'end', attemptId, revision: 3, index: 1, outcome: outcome === 'committed' ? { kind: 'committed', eventType: 'assistant/message', seq: 1 } : { kind: 'abandoned' } } as unknown as AssistantStreamFrame
}
function observationText(message: UserMessage | undefined): string {
  return (message?.content ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}
async function sleep(ms: number): Promise<void> { await new Promise<void>(resolve => setTimeout(resolve, ms)) }
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(10)
  }
}
function loggerEvents(h: Awaited<ReturnType<typeof makeHarness>>, event: string) {
  return h.logger.snapshot().filter(entry => entry.event === event)
}

async function boot(h: Awaited<ReturnType<typeof makeHarness>>) {
  await h.session.start()
  await h.session.addDesktopStream()
  h.session.begin()
  await h.session.augmentPreStepMessages([], 1, 1)
  h.session.handleSessionEvent(turnEvent('turn/start', 1))
  h.session.handleAssistantStream(startAttempt(1))
  h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "idle" '))
  h.session.handleAssistantStream(endAttempt('attempt-1', 'committed'))
  h.session.handleSessionEvent(turnEvent('turn/end', 1))
  await waitFor(() => h.session.getSnapshot().executor.turns.length >= 1, 'initial turn complete')
}

async function runTurn(h: Awaited<ReturnType<typeof makeHarness>>, turn: number, output: string, options: { observation?: UserMessage; expectedTurns?: number } = {}) {
  const messages = options.observation !== undefined
    ? await h.session.augmentPreStepMessages([options.observation], turn, 1)
    : await h.session.augmentPreStepMessages([], turn, 1)
  void messages
  h.session.handleSessionEvent(turnEvent('turn/start', turn))
  const attemptId = `attempt-${turn}`
  h.session.handleAssistantStream(startAttempt(turn, attemptId))
  if (output.length > 0) h.session.handleAssistantStream(textChunk(attemptId, output))
  h.session.handleAssistantStream(endAttempt(attemptId, 'committed'))
  h.session.handleSessionEvent(turnEvent('turn/end', turn))
  const expected = options.expectedTurns ?? turn
  await waitFor(() => h.session.getSnapshot().executor.turns.length >= expected, `turn ${turn} complete`)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('WAIT_UNTIL timing and reference frames', () => {
  it('returns immediately when a meaningful change already happened during model reasoning', async () => {
    const h = await makeHarness()
    await boot(h)
    // New observation turn sees frame N; the frame changes while the model is still thinking.
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    await sleep(20)
    h.backend.pushFrame({ changedBlockRatio: 0.25 })
    h.session.handleAssistantStream(textChunk('attempt-2', 'WAIT_UNTIL "frame_change" 5000 '))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'wait_until'), 'wait action recorded')
    const wait = h.session.getSnapshot().executor.recentActions.find(record => record.op === 'wait_until')
    expect(wait).toMatchObject({ ok: true })
    expect(wait?.latencyMs).toBeLessThan(500)
    expect(loggerEvents(h, 'wait_completed').length).toBe(1)
    await h.session.stop('test_done')
  })

  it('waits relative to the dispatched action, ignores tiny animation noise, and completes on a meaningful frame', async () => {
    const h = await makeHarness({ waitChangeThreshold: 0.008 })
    await boot(h)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 100 100 WAIT_UNTIL "frame_change" 3000 '))
    await waitFor(() => h.backend.executed.length === 1, 'click dispatched')
    h.backend.pushFrame({ changedBlockRatio: 0.001 }) // unrelated animation noise
    await sleep(120)
    expect(h.session.getSnapshot().executor.recentActions.some(record => record.op === 'wait_until')).toBe(false)
    h.backend.pushFrame({ changedBlockRatio: 0.3 })
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'wait_until'), 'wait completed after meaningful change')
    const wait = h.session.getSnapshot().executor.recentActions.find(record => record.op === 'wait_until')
    expect(wait).toMatchObject({ ok: true })
    expect(wait?.latencyMs).toBeLessThan(2500)
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await h.session.stop('test_done')
  })

  it('reports WAIT_TIMEOUT when the page never changes, and rejects repeated waits without a new action', async () => {
    const h = await makeHarness()
    await boot(h)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 100 100 WAIT_UNTIL "frame_change" 250 WAIT_UNTIL "frame_change" 3000 '))
    await waitFor(() => h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'wait_until').length >= 2, 'both waits recorded')
    const waits = h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'wait_until')
    expect(waits[0]).toMatchObject({ ok: false, error: 'WAIT_TIMEOUT' })
    expect(waits[1]).toMatchObject({ ok: false, error: 'WAIT_DUPLICATE' })
    expect(waits[1]?.latencyMs).toBeLessThan(500)
    expect(loggerEvents(h, 'wait_timeout').some(entry => entry.reason === 'WAIT_TIMEOUT')).toBe(true)
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))

    // A new turn whose observation already shows the settled page cannot wait on an action it never triggered.
    const observation = h.followups.at(-1)
    await runTurn(h, 3, 'WAIT_UNTIL "frame_change" 3000 ', { ...(observation !== undefined ? { observation } : {}) })
    await waitFor(() => h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'wait_until').length >= 3, 'third wait recorded')
    const third = h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'wait_until')[2]
    expect(third).toMatchObject({ ok: false, error: 'WAIT_NO_TRIGGER' })
    expect((third?.latencyMs ?? 9999)).toBeLessThan(500)
    await h.session.stop('test_done')
  })

  it('returns immediately when the change already happened before the wait command executes', async () => {
    const h = await makeHarness()
    await boot(h)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 100 100 WAIT 120 WAIT_UNTIL "frame_change" 3000 '))
    await waitFor(() => h.backend.executed.length === 1, 'click dispatched')
    h.backend.pushFrame({ changedBlockRatio: 0.3 })
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'wait_until'), 'wait recorded')
    const wait = h.session.getSnapshot().executor.recentActions.find(record => record.op === 'wait_until')
    expect(wait).toMatchObject({ ok: true })
    expect(wait?.latencyMs).toBeLessThan(500)
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await h.session.stop('test_done')
  })

  it('cancels an in-flight wait when the user corrects the instruction', async () => {
    const h = await makeHarness({ settleMs: 500 })
    await boot(h)
    h.session.handleTypedInput('打开浏览器', false)
    await sleep(200)
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'CLICK 100 100 WAIT_UNTIL "frame_change" 5000 '))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await waitFor(() => h.backend.executed.length === 1, 'click dispatched')
    h.session.handleTypedInput('不对，改成搜索', false)
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'wait_until'), 'wait cancelled')
    const wait = h.session.getSnapshot().executor.recentActions.find(record => record.op === 'wait_until')
    expect(wait).toMatchObject({ ok: false })
    expect(wait?.latencyMs).toBeLessThan(1000)
    await h.session.stop('test_done')
  })
})

describe('scroll direction semantics', () => {
  it('parses SCROLL_DOWN / SCROLL_UP and documents the legacy raw wheel sign', () => {
    expect(parseUnifiedCommandLine('SCROLL_DOWN 100 200 5', 1)).toMatchObject({ kind: 'scroll_down', x: 100, y: 200, amount: 5 })
    expect(parseUnifiedCommandLine('SCROLL_UP 100 200 3', 1)).toMatchObject({ kind: 'scroll_up', amount: 3 })
    expect(parseUnifiedCommandLine('SCROLL 100 200 10', 1)).toMatchObject({ kind: 'scroll', dy: 10 })
    expect(describeUnifiedCommand(parseUnifiedCommandLine('SCROLL_DOWN 1 2 4', 1))).toBe('SCROLL_DOWN(1, 2, 4)')
    const prompt = buildUnifiedProtocolPrompt()
    expect(prompt).toContain('SCROLL_DOWN x y amount')
    expect(prompt).toContain('SCROLL_UP x y amount')
    expect(prompt).toContain('positive dy scrolls UP')
  })

  it('maps semantic scroll commands onto the correct native wheel sign', async () => {
    const h = await makeHarness()
    await boot(h)
    await runTurn(h, 2, 'SCROLL_DOWN 300 300 5 SCROLL_UP 300 300 2 SCROLL 300 300 10 ')
    const scrolls = h.backend.executed.map(entry => entry.action).filter(action => (action as { op: string }).op === 'scroll')
    expect(scrolls).toEqual([
      { op: 'scroll', x: 300, y: 300, dy: -5 },
      { op: 'scroll', x: 300, y: 300, dy: 2 },
      { op: 'scroll', x: 300, y: 300, dy: 10 },
    ])
    await h.session.stop('test_done')
  })
})

describe('generic speculative planning and incremental wake scheduling', () => {
  it('A: slow typing of "打开浏览器" wakes early, prepares reusable state, and stays quiet under AWAIT state', async () => {
    const h = await makeHarness({ typedStableMs: 150, typedMinNewChars: 3 })
    await boot(h)
    h.session.handleTypedInput('打', false)
    await sleep(220)
    expect(h.followups).toHaveLength(0)
    h.session.handleTypedInput('打开', false)
    await sleep(220)
    expect(h.followups).toHaveLength(0)
    h.session.handleTypedInput('打开浏览器', false)
    await waitFor(() => h.followups.length === 1, 'stable prefix wakes model before Enter')
    expect(observationText(h.followups[0])).toContain('live: "打开浏览器"')
    expect(loggerEvents(h, 'stable_prefix_detected').length).toBe(1)
    expect(loggerEvents(h, 'wake_suppressed').some(entry => entry.reason === 'insufficient_delta')).toBe(true)

    await runTurn(h, 2, 'PLAN "打开浏览器" PREPARE app_target "Chrome" AWAIT_MORE_CONTEXT "waiting for keyword" ', { observation: h.followups[0], expectedTurns: 2 })
    expect(h.session.getSpeculativePlan()).toMatchObject({ goal: '打开浏览器', status: 'prepared' })
    expect(h.session.getSpeculativePlan()?.preparedSteps[0]).toMatchObject({ goal: 'app_target', artifact: 'Chrome' })
    expect(h.session.getAwaitingState().mode).toBe('more_context')
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'created')).toBe(true)
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'prepared')).toBe(true)
    expect(loggerEvents(h, 'preparation_completed').length).toBe(1)
    expect(loggerEvents(h, 'first_complete_command').length).toBeGreaterThanOrEqual(2)

    // Same draft causes no new request.
    h.session.handleTypedInput('打开浏览器', false)
    await sleep(220)
    expect(h.followups).toHaveLength(1)
    // Meaningful new delta wakes once under AWAIT_MORE_CONTEXT.
    h.session.handleTypedInput('打开浏览器 搜索', false)
    await waitFor(() => h.followups.length === 2, 'meaningful delta wakes after await_more_context')
    await runTurn(h, 3, 'AWAIT_USER_CONFIRMATION "press enter to submit" ', { observation: h.followups[1], expectedTurns: 3 })
    expect(h.session.getAwaitingState().mode).toBe('user_confirmation')
    // Draft changes while awaiting explicit confirmation stay local.
    h.session.handleTypedInput('打开浏览器 搜索 ACL', false)
    await sleep(260)
    expect(h.followups).toHaveLength(2)
    expect(loggerEvents(h, 'wake_suppressed').some(entry => entry.reason === 'await_user_confirmation')).toBe(true)
    // Final confirmation wakes immediately and is recorded as submitted, not as a new parameter revision.
    const revisionBefore = h.session.getSpeculativePlan()?.revision
    h.session.handleTypedInput('打开浏览器 搜索 ACL', true)
    await waitFor(() => h.followups.length === 3, 'final confirmation wakes model')
    expect(loggerEvents(h, 'input_arrival').some(entry => entry.changeKind === 'confirm')).toBe(true)
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'submitted')).toBe(true)
    expect(h.session.getSpeculativePlan()?.revision).toBe(revisionBefore)
    await h.session.stop('test_done')
  })

  it('B: a 15-second generic research input produces bounded model calls and reusable preparation instead of repeated NOOPs', async () => {
    vi.useFakeTimers()
    const h = await makeHarness({ typedStableMs: 150, typedMaxWaitMs: 900, typedMinNewChars: 3 })
    await h.session.start()
    await h.session.addDesktopStream()
    h.session.begin()
    await h.session.augmentPreStepMessages([], 1, 1)
    h.session.handleSessionEvent(turnEvent('turn/start', 1))
    h.session.handleAssistantStream(startAttempt(1))
    h.session.handleAssistantStream(textChunk('attempt-1', 'NOOP "idle" '))
    h.session.handleAssistantStream(endAttempt('attempt-1', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 1))
    await vi.advanceTimersByTimeAsync(0)

    const fullText = '帮我调研抑郁症相关的计算机领域的论文'
    let handled = 0
    let turn = 1
    const respondToFollowups = async () => {
      while (handled < h.followups.length) {
        const observation = h.followups[handled]!
        handled += 1
        turn += 1
        const output = turn === 2
          ? 'PLAN "调研抑郁症相关的计算机领域论文" ASSUME "用户可能关注抑郁症自动检测" MISSING "年份限制" PREPARE search_query "depression detection survey" NEXT "检索学术文献" '
          : 'AWAIT_MORE_CONTEXT "user is still typing" '
        await h.session.augmentPreStepMessages([observation], turn, 1)
        h.session.handleSessionEvent(turnEvent('turn/start', turn))
        const attemptId = `attempt-${turn}`
        h.session.handleAssistantStream(startAttempt(turn, attemptId))
        h.session.handleAssistantStream(textChunk(attemptId, output))
        h.session.handleAssistantStream(endAttempt(attemptId, 'committed'))
        h.session.handleSessionEvent(turnEvent('turn/end', turn))
        await vi.advanceTimersByTimeAsync(0)
      }
    }
    // 15 seconds of slow typing: 2 characters per second.
    for (let second = 0; second * 2 < fullText.length; second += 1) {
      h.session.handleTypedInput(fullText.slice(0, (second + 1) * 2), false)
      await vi.advanceTimersByTimeAsync(1000)
      await respondToFollowups()
    }
    expect(h.followups.length).toBeGreaterThanOrEqual(2)
    expect(h.followups.length).toBeLessThanOrEqual(10)
    const plan = h.session.getSpeculativePlan()
    expect(plan).toMatchObject({ goal: '调研抑郁症相关的计算机领域论文' })
    expect(plan?.assumptions).toContain('用户可能关注抑郁症自动检测')
    expect(plan?.missingInformation).toContain('年份限制')
    expect(loggerEvents(h, 'preparation_completed').some(entry => entry.key === 'search_query' && entry.valueLength > 0)).toBe(true)
    expect(loggerEvents(h, 'wake_suppressed').some(entry => entry.reason === 'insufficient_delta')).toBe(true)

    // Final confirmation is delivered immediately (no waiting for another second tick).
    h.session.handleTypedInput(fullText, true)
    await vi.advanceTimersByTimeAsync(60)
    expect(h.followups.length).toBeGreaterThanOrEqual(3)
    await h.session.stop('test_done')
  })

  it('G: expresses and updates plans for tasks without any built-in rules; a new intent cancels the stale plan', async () => {
    const h = await makeHarness({ typedStableMs: 100, typedMinNewChars: 3 })
    await boot(h)
    h.session.handleTypedInput('整理下载目录文件', false)
    await waitFor(() => h.followups.length === 1, 'draft wake')
    await runTurn(h, 2, 'PLAN "整理下载目录文件" ASSUME "按文件类型分组" PREPARE file_plan "按扩展名创建文件夹" NEXT "读取目录列表" ', { observation: h.followups[0], expectedTurns: 2 })
    expect(h.session.getSpeculativePlan()).toMatchObject({ goal: '整理下载目录文件', status: 'prepared' })
    const oldPlanId = h.session.getSpeculativePlan()?.planId

    h.session.handleTypedInput('改成画一只猫', false)
    expect(h.session.getSpeculativePlan()).toBeUndefined()
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'invalidated' && entry.planId === oldPlanId)).toBe(true)
    expect(h.session.getAwaitingState().mode).toBeUndefined()
    await waitFor(() => h.followups.length === 2, 'new target wake')
    await runTurn(h, 3, 'PLAN "画一只猫" PREPARE drawing_plan "先画头部轮廓" ', { observation: h.followups[1], expectedTurns: 3 })
    expect(h.session.getSpeculativePlan()).toMatchObject({ goal: '画一只猫', status: 'prepared' })
    expect(h.session.getSpeculativePlan()?.preparedSteps[0]).toMatchObject({ goal: 'drawing_plan', artifact: '先画头部轮廓' })
    await h.session.stop('test_done')
  })

  it('D/I: cancelling during input invalidates the plan and queued actions; late old output cannot act or replace the plan', async () => {
    const h = await makeHarness({ typedStableMs: 100, typedMinNewChars: 2, settleMs: 500 })
    await boot(h)
    h.session.handleTypedInput('打开设置', false)
    await waitFor(() => h.followups.length === 1, 'draft wake')
    h.session.handleSessionEvent(turnEvent('turn/start', 2))
    await h.session.augmentPreStepMessages([h.followups[0]], 2, 1)
    h.session.handleAssistantStream(startAttempt(2, 'attempt-2'))
    h.session.handleAssistantStream(textChunk('attempt-2', 'PLAN "打开设置" PREPARE app_target "Settings" WAIT 120 CLICK 30 30 '))
    await sleep(25)
    expect(h.session.getSpeculativePlan()).toMatchObject({ goal: '打开设置' })
    h.session.handleTypedInput('算了', false)
    expect(h.session.getSpeculativePlan()).toBeUndefined()
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'invalidated')).toBe(true)
    // The cancelled model still streams stale commands and finishes; none of them may act or create a plan.
    h.session.handleAssistantStream(textChunk('attempt-2', 'PLAN "stale" CLICK 90 90 '))
    h.session.handleAssistantStream(endAttempt('attempt-2', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 2))
    await sleep(200)
    expect(h.backend.executed).toHaveLength(0)
    expect(h.session.getSpeculativePlan()).toBeUndefined()
    expect(loggerEvents(h, 'plan_update').filter(entry => entry.action === 'created')).toHaveLength(1)
    await h.session.stop('test_done')
  })

  it('J: malformed or unknown protocol commands degrade safely without executing actions', async () => {
    const h = await makeHarness()
    await boot(h)
    await runTurn(h, 2, 'SCROLL_DOWN 10 20 PLAN "x" ')
    expect(h.backend.executed).toHaveLength(0)
    expect(h.session.isActive()).toBe(true)
    expect(h.session.getSpeculativePlan()).toBeUndefined()
    expect(h.session.getSnapshot().executor.recentActions).toHaveLength(0)
    // A later well-formed turn still works.
    await runTurn(h, 3, 'CLICK 20 30 ')
    await waitFor(() => h.backend.executed.length === 1, 'session recovers after protocol error')
    await h.session.stop('test_done')
  })
})

describe('P1 revision validity and final confirmation states', () => {
  it('C: parameter revision invalidates parameter-bound artifacts and queued TYPE/Enter while compatible actions survive', async () => {
    const h = await makeHarness({ typedStableMs: 400, typedMinNewChars: 2 })
    await boot(h)
    h.session.handleTypedInput('搜索 ACL 2027', false)
    await waitFor(() => h.followups.length === 1, 'first draft wake')
    await runTurn(h, 2, `PLAN "搜索 ACL 2027" PREPARE search_query "ACL 2027" PREPARE app_path ${JSON.stringify(process.execPath)} AWAIT_MORE_CONTEXT "waiting" `, { observation: h.followups[0], expectedTurns: 2 })
    expect(h.session.getSpeculativePlan()?.preparedSteps.map(step => step.goal).sort()).toEqual(['app_path', 'search_query'])

    // Start an action turn whose TYPE/Enter depend on the current parameter revision.
    h.session.handleSessionEvent(turnEvent('turn/start', 3))
    await h.session.augmentPreStepMessages([], 3, 1)
    h.session.handleAssistantStream(startAttempt(3, 'attempt-3'))
    h.session.handleAssistantStream(textChunk('attempt-3', 'WAIT 80 CLICK 50 60 TYPE "ACL 2027" KEY enter '))
    await sleep(20)
    h.session.handleTypedInput('搜索 EMNLP 2027', false)
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'type'), 'type invalidated')
    h.session.handleAssistantStream(endAttempt('attempt-3', 'committed'))
    h.session.handleSessionEvent(turnEvent('turn/end', 3))
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 3, 'turn 3 complete')

    const actions = h.session.getSnapshot().executor.recentActions
    expect(actions.find(record => record.op === 'click')).toMatchObject({ ok: true })
    expect(actions.find(record => record.op === 'type')).toMatchObject({ ok: false, error: 'STALE_REVISION' })
    expect(actions.find(record => record.op === 'key')).toMatchObject({ ok: false, error: 'STALE_REVISION' })
    expect(h.backend.executed.map(entry => (entry.action as { op: string }).op)).toEqual(['click'])
    const plan = h.session.getSpeculativePlan()
    expect(plan?.preparedSteps.map(step => step.goal)).toEqual(['app_path'])
    expect(plan?.revision).toBe(2)

    // The next turn can use the new parameter value.
    await waitFor(() => h.followups.length >= 2, 'revised draft wake')
    await runTurn(h, 4, 'TYPE "EMNLP 2027" KEY enter ', { observation: h.followups.at(-1), expectedTurns: 4 })
    await waitFor(() => h.backend.executed.some(entry => (entry.action as { op: string }).op === 'type'), 'new parameter dispatched')
    const typed = h.backend.executed.filter(entry => (entry.action as { op: string }).op === 'type')
    expect(typed.at(-1)?.action).toEqual({ op: 'type', text: 'EMNLP 2027' })
    await h.session.stop('test_done')
  })

  it('distinguishes unchanged content, explicit confirmation and duplicate submission', async () => {
    const h = await makeHarness({ typedStableMs: 400 })
    await boot(h)
    h.session.handleTypedInput('搜索 ACL', false)
    h.session.handleTypedInput('搜索 ACL', true)
    await waitFor(() => h.followups.length === 1, 'confirmation wakes immediately')
    expect(loggerEvents(h, 'input_arrival').some(entry => entry.changeKind === 'confirm')).toBe(true)
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'submitted')).toBe(true)
    h.session.handleTypedInput('搜索 ACL', true)
    await sleep(60)
    expect(h.followups).toHaveLength(1)
    expect(loggerEvents(h, 'input_arrival').some(entry => entry.changeKind === 'duplicate_final')).toBe(true)
    await h.session.stop('test_done')
  })
})

describe('OPEN_APP / FOCUS_WINDOW and result verification', () => {
  it('focuses an existing window and verifies it through the observed foreground handle', async () => {
    const h = await makeHarness()
    await boot(h)
    h.backend.windows.push({ hwnd: 'w-chrome', title: 'Chrome - New Tab', process: 'chrome.exe', x: 0, y: 0, width: 900, height: 600, minimized: false })
    await runTurn(h, 2, 'FOCUS_WINDOW "Chrome" ')
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'focus_window'), 'focus recorded')
    const focus = h.session.getSnapshot().executor.recentActions.find(record => record.op === 'focus_window')
    expect(h.backend.focusCalls).toContainEqual({ hwnd: 'w-chrome', title: 'Chrome - New Tab' })
    expect(focus).toMatchObject({ ok: true, targetMatched: true, effectVerified: true })
    expect(loggerEvents(h, 'effect_verified').some(entry => entry.op === 'focus_window' && entry.verified === true)).toBe(true)
    await h.session.stop('test_done')
  })

  it('OPEN_APP reuses an existing window without launching, and launches + verifies a missing app', async () => {
    const backend = new FakeDesktopBackend()
    const fake = makeFakeLauncher(backend, { resolveMap: { notepad: 'C:/fake/notepad.exe' } })
    const h = await makeHarness({ backend, appLauncher: fake.launcher, openAppTimeoutMs: 500 })
    await boot(h)
    h.backend.windows.push({ hwnd: 'w-chrome', title: 'Chrome - New Tab', process: 'chrome.exe', x: 0, y: 0, width: 900, height: 600, minimized: false })
    await runTurn(h, 2, 'OPEN_APP "Chrome" ')
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'open_app'), 'existing app open recorded')
    expect(fake.launches).toHaveLength(0)
    expect(h.session.getSnapshot().executor.recentActions.find(record => record.op === 'open_app')).toMatchObject({ ok: true, effectVerified: true })

    await runTurn(h, 3, 'OPEN_APP "Notepad" ')
    await waitFor(() => h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app').length >= 2, 'notepad opened')
    expect(fake.launches).toHaveLength(1)
    expect(fake.launches[0]?.exePath).toBe('C:/fake/notepad.exe')
    const opened = h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app')[1]
    expect(opened).toMatchObject({ ok: true, effectVerified: true })
    expect(loggerEvents(h, 'effect_verified').filter(entry => entry.op === 'open_app' && entry.verified === true).length).toBeGreaterThanOrEqual(2)
    await h.session.stop('test_done')
  })

  it('OPEN_APP reuses a prepared app_path artifact and reports failures explicitly', async () => {
    const backend = new FakeDesktopBackend()
    const fake = makeFakeLauncher(backend, {
      addWindowFor: target => target.name !== 'SilentApp',
      resolveMap: { silentapp: 'C:/fake/silent.exe' },
    })
    const h = await makeHarness({ backend, appLauncher: fake.launcher, openAppTimeoutMs: 180 })
    await boot(h)
    await runTurn(h, 2, `PREPARE app_path:preparedtool ${JSON.stringify(process.execPath)} `)
    expect(h.session.getSpeculativePlan()?.preparedSteps[0]).toMatchObject({ goal: 'app_path:preparedtool', artifact: process.execPath })
    await runTurn(h, 3, 'OPEN_APP "PreparedTool" ')
    await waitFor(() => h.session.getSnapshot().executor.recentActions.some(record => record.op === 'open_app'), 'prepared open recorded')
    expect(fake.resolves).toHaveLength(0) // prepared artifact avoided resolve
    expect(fake.launches[0]?.exePath).toBe(process.execPath)
    expect(h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app')[0]).toMatchObject({ ok: true, effectVerified: true })
    expect(loggerEvents(h, 'plan_update').some(entry => entry.action === 'dispatched' && entry.reused === true)).toBe(true)

    await runTurn(h, 4, 'OPEN_APP "UnknownProgram" ')
    await waitFor(() => h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app').length >= 2, 'unknown app recorded')
    expect(h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app')[1]).toMatchObject({ ok: false, error: 'APP_NOT_FOUND' })

    await runTurn(h, 5, 'OPEN_APP "SilentApp" ')
    await waitFor(() => h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app').length >= 3, 'silent app timeout recorded')
    const failed = h.session.getSnapshot().executor.recentActions.filter(record => record.op === 'open_app')[2]
    expect(failed).toMatchObject({ ok: false, error: 'APP_WINDOW_NOT_FOUND', effectVerified: false })
    expect(loggerEvents(h, 'effect_verified').some(entry => entry.op === 'open_app' && entry.verified === false)).toBe(true)
    await h.session.stop('test_done')
  })

  it('keeps targetMatched / effectVerified honest instead of deriving them from result.ok', async () => {
    const h = await makeHarness()
    await boot(h)
    h.backend.omitTargetInfo = true
    await runTurn(h, 2, 'CLICK 10 10 ')
    await waitFor(() => h.backend.executed.length === 1, 'click executed')
    const unknownValidation = loggerEvents(h, 'action_validation').filter(entry => entry.action === 'CLICK(10, 10)').at(-1)
    expect(unknownValidation).toMatchObject({ ok: true, targetMatched: null, effectVerified: null })
    expect(loggerEvents(h, 'effect_verified').length).toBe(0)

    h.backend.omitTargetInfo = false
    await runTurn(h, 3, 'CLICK 20 20 ')
    await waitFor(() => h.backend.executed.length === 2, 'second click executed')
    const matchedValidation = loggerEvents(h, 'action_validation').filter(entry => entry.action === 'CLICK(20, 20)').at(-1)
    expect(matchedValidation).toMatchObject({ ok: true, targetMatched: true, effectVerified: null })
    await h.session.stop('test_done')
  })
})
