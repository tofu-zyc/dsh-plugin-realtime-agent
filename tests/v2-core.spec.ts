import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ActionRouter, DesktopActionArbiter } from '../src/action-router.ts'
import { buildExecutorSystemPrompt, RealtimeExecutor } from '../src/executor.ts'
import { createVisualJevJudge, JevRunner, matchLabel, type JevJudge } from '../src/jev-runner.ts'
import { RealtimeTrajectoryLogger } from '../src/logger.ts'
import { getMonitorSnapshot } from '../src/monitor-registry.ts'
import { resolveRealtimeConfig } from '../src/runtime.ts'
import { StreamManager, type StreamBackend, type StreamBackendFactory } from '../src/stream-manager.ts'
import { TriggerIngress, type TriggerIngressOptions } from '../src/trigger-ingress.ts'
import { RealtimeV2Session } from '../src/v2-session.ts'
import { RealtimeV2Coordinator } from '../src/v2-coordinator.ts'
import { createAllowlistRoot, installPlannerToolAllowlist } from '../src/planner-tools.ts'
import type {
  Directive,
  FrameEmitReason,
  RealtimeAgentConfig,
  StreamDesc,
  StreamFrame,
  TriggerEvent,
  VisionBackend,
  VisionFrame,
  VisionMetrics,
  VisionStreamConfig,
  WakeRequest,
} from '../src/types.ts'

function makeFrame(streamId: string, seq: number, frameTMs: number, patch: Partial<StreamFrame> = {}): StreamFrame {
  return {
    streamId,
    seq,
    frameTMs,
    width: 640,
    height: 360,
    srcRect: { x: 100, y: 100, w: 800, h: 450 },
    changedBlockRatio: 0.2,
    reason: 'motion',
    jpegBase64: '/9j/4AAQSkZJRg==',
    ...patch,
  }
}

function visionFrame(seq: number, patch: Partial<VisionFrame> = {}): VisionFrame {
  return {
    seq,
    tMs: 1_000_000 + seq * 50,
    width: 640,
    height: 360,
    srcX: 100,
    srcY: 100,
    srcW: 800,
    srcH: 450,
    dirtyRatio: 0.1,
    changedBlockRatio: 0.1,
    meanAbsDiff: 0.05,
    changedBlocks: 30,
    totalBlocks: 576,
    motionRate: 0.05,
    adaptiveFps: 10,
    jpegBytes: 12,
    reason: 'motion' as FrameEmitReason,
    jpegBase64: '/9j/4AAQSkZJRg==',
    ...patch,
  }
}

class FakeNativeLikeBackend implements StreamBackend {
  readonly backendName = 'mock' as const
  screenWidth = 800
  screenHeight = 450
  running = false
  lastConfig: VisionStreamConfig | null = null
  stopped = false
  disposed = false
  seq = 0
  readonly tuned: Array<Record<string, unknown>> = []
  readonly executed: Array<{ id: string; action: unknown; options?: unknown }> = []
  foregroundOk = true
  initialFrame = true
  private readonly frameListeners = new Set<(frame: VisionFrame) => void>()
  private readonly metricsListeners = new Set<(metrics: VisionMetrics) => void>()
  private readonly errorListeners = new Set<(message: string) => void>()
  private readonly stateListeners = new Set<(event: { streamId: string; state: 'streaming' | 'minimized' | 'closed'; hwnd?: string; title?: string; process?: string; bounds?: { x: number; y: number; width: number; height: number } }) => void>()

  constructor(private readonly opts: { initial?: boolean; stateOnStart?: 'streaming' | 'closed'; srcRect?: { x: number; y: number; w: number; h: number } } = {}) {
    if (opts.initial === false) this.initialFrame = false
  }

  async start(config: VisionStreamConfig): Promise<void> {
    this.running = true
    this.lastConfig = config
    if (this.opts.stateOnStart === 'closed') {
      this.emitState({ streamId: config.streamId ?? 'stream', state: 'closed', title: 'Missing', message: 'window not found' })
      return
    }
    this.emitState({
      streamId: config.streamId ?? 'stream',
      state: 'streaming',
      hwnd: '1234',
      title: config.windowTitle ?? 'Desktop',
      ...config.streamMode === 'wgc-window' ? { process: 'demo' } : {},
      ...this.opts.srcRect !== undefined ? { bounds: { x: this.opts.srcRect.x, y: this.opts.srcRect.y, width: this.opts.srcRect.w, height: this.opts.srcRect.h } } : {},
    })
    if (this.initialFrame) this.pushFrame({ reason: 'initial' })
  }

  async stop(): Promise<void> { this.stopped = true; this.running = false }
  async snapshot(): Promise<void> { this.pushFrame({ reason: 'snapshot' }) }
  async executeAction(id: string, action: unknown, _space?: unknown, options?: unknown) {
    this.executed.push({ id, action, options })
    return { id, op: (action as { op: string }).op as never, ok: true, tMs: Date.now(), pxX: 10, pxY: 20 }
  }
  onFrame(listener: (frame: VisionFrame) => void) { this.frameListeners.add(listener); return () => { this.frameListeners.delete(listener) } }
  onMetrics(listener: (metrics: VisionMetrics) => void) { this.metricsListeners.add(listener); return () => { this.metricsListeners.delete(listener) } }
  onError(listener: (message: string) => void) { this.errorListeners.add(listener); return () => { this.errorListeners.delete(listener) } }
  onState(listener: (event: { streamId: string; state: 'streaming' | 'minimized' | 'closed'; hwnd?: string; title?: string; process?: string; bounds?: { x: number; y: number; width: number; height: number } }) => void) { this.stateListeners.add(listener); return () => { this.stateListeners.delete(listener) } }
  tune(partial: Record<string, unknown>) { this.tuned.push(partial) }
  async listWindows() { return [{ hwnd: '1234', title: 'Demo Window', process: 'demo', x: 100, y: 100, width: 800, height: 450, minimized: false }] }
  async ensureForeground() { return { ok: this.foregroundOk } }
  async dispose(): Promise<void> { this.disposed = true }
  emitState(event: { streamId: string; state: 'streaming' | 'minimized' | 'closed'; hwnd?: string; title?: string; process?: string; bounds?: { x: number; y: number; width: number; height: number }; message?: string }): void {
    for (const listener of this.stateListeners) listener(event)
  }
  pushFrame(patch: Partial<VisionFrame> & { reason?: FrameEmitReason } = {}): void {
    this.seq += 1
    const rect = this.opts.srcRect ?? { x: 100, y: 100, w: 800, h: 450 }
    const frame = visionFrame(this.seq, {
      width: 640,
      height: 360,
      srcX: rect.x,
      srcY: rect.y,
      srcW: rect.w,
      srcH: rect.h,
      ...patch,
      ...patch.thumbBase64 !== undefined ? { thumbBase64: patch.thumbBase64 } : {},
    })
    for (const listener of this.frameListeners) listener(frame)
  }
}

function fakeFactory(windowBackend: FakeNativeLikeBackend, desktopBackend = new FakeNativeLikeBackend()): StreamBackendFactory {
  return {
    createWindowBackend: () => windowBackend,
    createDesktopBackend: () => desktopBackend,
    createCatalogBackend: () => windowBackend,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeLogger(): RealtimeTrajectoryLogger {
  return new RealtimeTrajectoryLogger({ enabled: false, runId: 'test-run' })
}

// ---------------------------------------------------------------------------
// TriggerIngress
// ---------------------------------------------------------------------------

describe('TriggerIngress (lightweight wake requests)', () => {
  function makeIngress(overrides: Partial<TriggerIngressOptions> = {}) {
    const wakes: WakeRequest[] = []
    const ingress = new TriggerIngress({
      mergeWindowMs: 30,
      nowMs: () => 5000,
      getDirectiveVersion: () => 3,
      onWake: wake => wakes.push(wake),
      ...overrides,
    })
    return { ingress, wakes }
  }

  it('groups triggers by stream, sorts them chronologically and emits frame-free wakes ordered by earliest trigger', () => {
    const { ingress, wakes } = makeIngress()
    const triggers: TriggerEvent[] = [
      { jevId: 'j1', streamId: 'win-1', frameSeq: 3, frameTMs: 1100, label: 'ACT', reason: 'a', triggerAtMs: 1010, deliver: 'executor' },
      { jevId: 'j2', streamId: 'win-1', frameSeq: 2, frameTMs: 1000, label: 'READY', reason: 'b', triggerAtMs: 1020, deliver: 'executor' },
      { jevId: 'j3', streamId: 'win-2', frameSeq: 1, frameTMs: 950, label: 'ACT', reason: 'c', triggerAtMs: 1005, deliver: 'executor' },
    ]
    for (const trigger of triggers) expect(ingress.enqueue(trigger)).toBe(true)
    ingress.flushNow()
    expect(wakes).toHaveLength(2)
    // Earlier earliest trigger (win-2 at 1005) is delivered first.
    expect(wakes[0]!.streamId).toBe('win-2')
    expect(wakes[1]!.streamId).toBe('win-1')
    const wakeA = wakes[1]!
    expect(wakeA.source).toBe('jev')
    expect(wakeA.directiveVersion).toBe(3)
    expect(wakeA.createdAtMs).toBe(5000)
    expect(wakeA.triggers.map(trigger => trigger.jevId)).toEqual(['j2', 'j1'])
    expect('frames' in wakeA).toBe(false)
    expect(ingress.totalWakeCount()).toBe(2)
  })

  it('drops triggers while not accepting and builds lightweight synthetic wakes', () => {
    const built: Array<{ mergeMs: number }> = []
    const { ingress, wakes } = makeIngress({
      nowMs: () => 400,
      onWakeBuilt: (_wake, mergeMs) => built.push({ mergeMs }),
    })
    ingress.setAccepting(false)
    expect(ingress.enqueue({ jevId: 'j', streamId: 'win-1', frameSeq: 3, frameTMs: 300, label: 'ACT', reason: 'r', triggerAtMs: 310, deliver: 'executor' })).toBe(false)
    ingress.flushNow()
    expect(wakes).toHaveLength(0)
    ingress.setAccepting(true)
    const synthetic = ingress.buildWake('win-1', 'directive', { count: 2 })
    expect(synthetic.source).toBe('directive')
    expect(synthetic.streamId).toBe('win-1')
    expect(synthetic.createdAtMs).toBe(400)
    expect(synthetic.count).toBe(2)
    expect(synthetic.triggers).toEqual([])
    ingress.enqueue({ jevId: 'j', streamId: 'win-1', frameSeq: 3, frameTMs: 300, label: 'ACT', reason: 'r', triggerAtMs: 310, deliver: 'executor' })
    ingress.flushNow()
    expect(wakes).toHaveLength(1)
    expect(built).toHaveLength(1)
    expect(built[0]!.mergeMs).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// JevRunner
// ---------------------------------------------------------------------------

describe('JevRunner (multi-Jev watchdogs)', () => {
  it('matches labels and applies concurrency, cooldown and maxTriggers', async () => {
    let now = 1000
    const triggers: TriggerEvent[] = []
    const decisions: string[] = []
    let calls = 0
    let active = 0
    let maxActive = 0
    const judge: JevJudge = {
      name: 'fake',
      async judge(input) {
        calls += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        active -= 1
        const label = input.task.criterion.includes('ready') ? 'READY' : 'IGNORE'
        return { label, reason: 'fake ' + label, durationMs: 15 }
      },
    }
    const runner = new JevRunner({
      judge,
      nowMs: () => now,
      timeoutMs: 500,
      concurrency: 2,
      onTrigger: event => triggers.push(event),
      onDecision: (task, decision) => decisions.push(task.id + ':' + decision.label),
    })
    const taskA = runner.upsertTask({ name: 'Ready button', streamId: 'win-1', criterion: 'the ready button is visible', labels: ['IGNORE', 'READY'], cooldownMs: 100, maxTriggers: 2 })
    const taskB = runner.upsertTask({ name: 'Quiet', streamId: 'win-1', criterion: 'something else', cooldownMs: 0 })
    runner.upsertTask({ name: 'Other stream', streamId: 'win-2', criterion: 'ready?', cooldownMs: 0 })
    runner.handleFrame(makeFrame('win-1', 1, 10))
    await waitFor(() => triggers.filter(trigger => trigger.jevId === taskA.id).length === 1, 1500, 'first trigger')
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(triggers[0]!.label).toBe('READY')
    expect(triggers[0]!.deliver).toBe('executor')
    expect(decisions.some(entry => entry.startsWith(taskB.id + ':IGNORE'))).toBe(true)
    const callsAfterFirst = calls
    // Within cooldown taskA is not judged again, while taskB still evaluates.
    runner.handleFrame(makeFrame('win-1', 2, 20))
    await waitFor(() => calls >= callsAfterFirst + 1, 1500, 'taskB second judgement')
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(triggers.filter(trigger => trigger.jevId === taskA.id)).toHaveLength(1)
    expect(calls).toBe(callsAfterFirst + 1)
    // After cooldown another frame triggers again, reaching maxTriggers=2 and auto-disabling.
    now = 2000
    runner.handleFrame(makeFrame('win-1', 3, 30))
    await waitFor(() => triggers.filter(trigger => trigger.jevId === taskA.id).length === 2, 1500, 'second trigger')
    await waitFor(() => calls >= callsAfterFirst + 3, 1500, 'post-cooldown judgements')
    const reloaded = runner.getTask(taskA.id)!
    expect(reloaded.triggerCount).toBe(2)
    expect(reloaded.enabled).toBe(false)
    expect(reloaded.disabledReason).toBe('max_triggers')
    // The disabled task no longer evaluates later frames.
    const callsWhileDisabled = calls
    now = 3000
    runner.handleFrame(makeFrame('win-1', 4, 40))
    await waitFor(() => calls >= callsWhileDisabled + 1, 1500, 'taskB only')
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(calls).toBe(callsWhileDisabled + 1)
    await runner.dispose()
  })

  it('records judge failures visibly instead of swallowing them', async () => {
    const decisions: Array<{ label: string; error?: string }> = []
    const judge: JevJudge = {
      name: 'broken',
      async judge() { throw new Error('judge exploded') },
    }
    const runner = new JevRunner({
      judge,
      nowMs: () => 100,
      timeoutMs: 500,
      onTrigger: () => { throw new Error('should not trigger') },
      onDecision: (_task, decision) => decisions.push({ label: decision.label, ...(decision.error !== undefined ? { error: decision.error } : {}) }),
    })
    const task = runner.upsertTask({ streamId: 'win-1', criterion: 'anything', cooldownMs: 0 })
    runner.handleFrame(makeFrame('win-1', 1, 10))
    await waitFor(() => decisions.length === 1, 1000, 'error decision')
    expect(decisions[0]!.label).toBe('ERROR')
    expect(decisions[0]!.error).toContain('judge exploded')
    const updated = runner.getTask(task.id)!
    expect(updated.errors).toBe(1)
    expect(updated.lastDecision?.label).toBe('ERROR')
    await runner.dispose()
  })

  it('collapses in-flight frames per stream and judges only the newest frame afterwards', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const batches: Array<{ frameSeq: number; taskCount: number }> = []
    let call = 0
    const judge: JevJudge = {
      name: 'batch-fake',
      async judge() { throw new Error('single judge should not be called') },
      async judgeBatch(input) {
        batches.push({ frameSeq: input.frame.seq, taskCount: input.tasks.length })
        if (call === 0) {
          call += 1
          await gate
        }
        return new Map(input.tasks.map(task => [task.id, { label: 'IGNORE', reason: 'quiet', durationMs: 1 }]))
      },
    }
    const runner = new JevRunner({ judge, nowMs: () => 1000, timeoutMs: 2000, onTrigger: () => undefined })
    for (let i = 0; i < 5; i += 1) runner.upsertTask({ streamId: 'win-1', criterion: 'c' + i, cooldownMs: 0 })
    runner.handleFrame(makeFrame('win-1', 1, 10))
    await waitFor(() => batches.length === 1, 1000, 'first batch')
    for (let seq = 2; seq <= 11; seq += 1) runner.handleFrame(makeFrame('win-1', seq, 10 + seq))
    expect(runner.getStreamStatus()[0]!.inFlight).toBe(true)
    expect(runner.getStreamStatus()[0]!.pendingFrameSeq).toBe(11)
    release()
    await waitFor(() => batches.length === 2, 1000, 'latest frame batch')
    expect(batches[1]).toEqual({ frameSeq: 11, taskCount: 5 })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(batches).toHaveLength(2)
    await runner.dispose()
  })

  it('backs off after consecutive timeouts and resets after a successful batch', async () => {
    let now = 1000
    let calls = 0
    let hang = true
    const decisions: Array<{ label: string; error?: string }> = []
    const judge: JevJudge = {
      name: 'flaky-batch',
      async judge() { throw new Error('unused') },
      async judgeBatch(input, signal) {
        calls += 1
        if (hang) {
          await new Promise<void>((_resolve, reject) => {
            if (signal.aborted) { reject(new Error('aborted')); return }
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return new Map(input.tasks.map(task => [task.id, { label: 'IGNORE', reason: 'ok', durationMs: 1 }]))
      },
    }
    const runner = new JevRunner({
      judge,
      nowMs: () => now,
      timeoutMs: 100,
      concurrency: 1,
      onTrigger: () => undefined,
      onDecision: (_task, decision) => { decisions.push({ label: decision.label, ...decision.error !== undefined ? { error: decision.error } : {} }) },
    })
    runner.upsertTask({ streamId: 'win-1', criterion: 'c', cooldownMs: 0 })
    runner.handleFrame(makeFrame('win-1', 1, 10))
    await waitFor(() => decisions.length === 1, 1500, 'first timeout decision')
    expect(decisions[0]!.label).toBe('ERROR')
    expect(decisions[0]!.error).toContain('timed out')
    runner.handleFrame(makeFrame('win-1', 2, 20))
    await waitFor(() => runner.getStreamStatus()[0]!.backoffMultiplier >= 2, 1500, 'second timeout backoff')
    expect(decisions).toHaveLength(2)
    const afterSecond = runner.getStreamStatus()[0]!
    expect(afterSecond.backoffMultiplier).toBe(2)
    expect(afterSecond.backoffUntilMs).toBe(now + 2000)
    expect(afterSecond.degradedNetwork).toBe(true)
    // While backed off, newer frames overwrite the pending slot without launching a request.
    runner.handleFrame(makeFrame('win-1', 3, 30))
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(calls).toBe(2)
    expect(runner.getStreamStatus()[0]!.pendingFrameSeq).toBe(3)
    // Once the backoff expires, a successful batch resets the state.
    hang = false
    now = 4000
    runner.handleFrame(makeFrame('win-1', 4, 40))
    await waitFor(() => calls === 3, 1500, 'recovered batch')
    await waitFor(() => runner.getStreamStatus()[0]!.failureStreak === 0, 1500, 'backoff reset')
    const recovered = runner.getStreamStatus()[0]!
    expect(recovered.backoffMultiplier).toBe(1)
    expect(recovered.backoffUntilMs).toBe(0)
    await runner.dispose()
  })

  it('parses labels case-insensitively and validates labels on upsert', () => {
    expect(matchLabel(['IGNORE', 'ACT'], ' act.')).toBe('ACT')
    expect(matchLabel(['NOT_YET', 'READY'], '{"label":"ready"}')).toBe('READY')
    const runner = new JevRunner({ judge: createVisualJevJudge({ mode: 'direct', endpoint: '', model: '' }), nowMs: () => 0, onTrigger: () => undefined })
    expect(() => runner.upsertTask({ streamId: 's', criterion: 'c', labels: ['IGNORE', 'WAIT'] })).toThrow(/triggering label/)
    expect(() => runner.upsertTask({ streamId: 's', criterion: '  ' })).toThrow(/criterion/)
  })
})

// ---------------------------------------------------------------------------
// ActionRouter / DesktopActionArbiter
// ---------------------------------------------------------------------------

describe('ActionRouter and DesktopActionArbiter', () => {
  function rawCuaHarness(overrides: { failListApps?: boolean; clickFails?: boolean } = {}) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const rawTool = {
      name: 'cua',
      execute: async (args: { method: string; params: Record<string, unknown> }) => {
        calls.push({ method: args.method, params: args.params })
        if (overrides.failListApps === true && args.method === 'listApps') throw new Error('CUA listApps failed')
        if (args.method === 'listApps') return [
          { id: 'notes', name: 'Notepad', isRunning: true, pid: 100 },
          { id: 'E:\\Games\\pvz_perf\\pvz_perf.exe', name: 'pvz_perf', isRunning: true, pid: 200 },
        ]
        if (args.method === 'getApp') return { appHandle: 'app-1', name: 'Notepad', running: true }
        if (args.method === 'listWindows') return [
          { windowId: 'w1', appName: 'Notepad', title: 'Notes - Notepad', bounds: { x: 100, y: 100, width: 800, height: 450 }, isOnScreen: true, onCurrentSpace: true },
          { windowId: 'w2', appName: 'pvz_perf', title: 'pvz_perf', bounds: { x: 200, y: 200, width: 960, height: 630 }, isOnScreen: true, onCurrentSpace: true },
        ]
        if (args.method === 'screenshot') return { mimeType: 'image/png', data: '', pixelWidth: 800, pixelHeight: 450, windowId: 'w1', bounds: { x: 100, y: 100, width: 800, height: 450 }, coordinateSpace: 'window-pixels' }
        if (args.method === 'click' && overrides.clickFails === true) throw new Error('click rejected')
        return { dispatched: true }
      },
    }
    const ctx = {
      tools: { get: (name: string) => (name === 'cua' ? rawTool : undefined) },
      get: (name: string) => (name === 'agents' ? { turnBoundaryOf: () => ({ openTurnStartSeq: null }) } : undefined),
    } as unknown as Context
    return { ctx, calls }
  }

  const agent = { id: 'agent-1', session: {} } as unknown as Agent
  const windowStream: StreamDesc = {
    streamId: 'win-1',
    scope: 'window',
    title: 'Notes - Notepad',
    process: 'notepad',
    hwnd: '1234',
    bounds: { x: 100, y: 100, width: 800, height: 450 },
    state: 'streaming',
    fps: 10,
    lastSeq: 3,
  }
  const desktopStream: StreamDesc = {
    streamId: 'desktop',
    scope: 'desktop',
    title: 'Desktop',
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    state: 'streaming',
    fps: 10,
    lastSeq: 3,
  }
  const space = { refWidth: 640, refHeight: 360 }
  const frameSrc = { x: 100, y: 100, w: 800, h: 450 }

  it('hides cua from the planner allowlist root but resolves it internally for the ActionRouter', async () => {
    const rawTool = {
      name: 'cua',
      description: 'Raw CUA test tool',
      parameters: {},
      output: { schema: { type: 'object' as const }, render: () => [] },
      execute: async (args: { method: string }) => {
        if (args.method === 'listApps') return [{ id: 'notes', name: 'Notepad', isRunning: true, pid: 100 }]
        if (args.method === 'getApp') return { appHandle: 'app-1', name: 'Notepad', running: true }
        if (args.method === 'listWindows') return [{ windowId: 'w1', appName: 'Notepad', title: 'Notes - Notepad', bounds: { x: 100, y: 100, width: 800, height: 450 } }]
        if (args.method === 'screenshot') return { bounds: { x: 100, y: 100, width: 800, height: 450 } }
        return { dispatched: true }
      },
    }
    const root = createAllowlistRoot(['realtime_start'])
    root.include({ get: (name: string) => (name === 'cua' ? rawTool : undefined), getAll: () => [] })
    expect(root.get('cua')).toBeUndefined()
    expect(root.getAll()).toEqual([])
    expect(root.resolveInternal('cua')).toBe(rawTool)

    let installedRoot: ReturnType<typeof createAllowlistRoot> | undefined
    const allowlistCtx = {
      tools: {
        setRoot: (registry: ReturnType<typeof createAllowlistRoot>) => { installedRoot = registry; return () => undefined },
        get: () => undefined,
      },
    }
    const handle = installPlannerToolAllowlist(allowlistCtx as never)
    installedRoot!.include({ get: (name: string) => (name === 'cua' ? rawTool : undefined), getAll: () => [] })
    expect(installedRoot!.get('cua')).toBeUndefined()
    expect(handle.resolveInternalTool('cua')).toBe(rawTool)
    handle.dispose()

    const ctx = {
      tools: { get: () => undefined },
      get: () => undefined,
    } as unknown as Context
    const router = new ActionRouter({
      ctx,
      mode: 'auto',
      arbiter: new DesktopActionArbiter(),
      resolveInternalTool: (name: string) => (name === 'cua' ? rawTool : undefined),
    })
    const backend = new FakeNativeLikeBackend()
    const routed = await router.execute({
      sessionId: 'agent-1', agent, stream: windowStream, backend,
      action: { op: 'click', x: 320, y: 180 }, actionId: 'a1', space, frameSrc,
      ensureForeground: async () => ({ ok: false }),
    })
    expect(routed.executor).toBe('cua')
    expect(routed.result.ok).toBe(true)
    expect(backend.executed).toHaveLength(0)
  })

  it('routes window actions through the raw cua tool without open DSH turn or PTC events', async () => {
    const { ctx, calls } = rawCuaHarness()
    const backend = new FakeNativeLikeBackend()
    const router = new ActionRouter({ ctx, mode: 'auto', arbiter: new DesktopActionArbiter() })
    const routed = await router.execute({
      sessionId: 'agent-1',
      agent,
      stream: windowStream,
      backend,
      action: { op: 'click', x: 320, y: 180 },
      actionId: 'a1',
      space,
      frameSrc,
      ensureForeground: async () => ({ ok: false }),
    })
    expect(routed.executor).toBe('cua')
    expect(routed.result.ok).toBe(true)
    const click = calls.find(call => call.method === 'click')
    expect(click?.params).toMatchObject({ appHandle: 'app-1', windowId: 'w1', relative: true, mouseButton: 'left', clickCount: 1 })
    expect(click?.params.x).toBe(500)
    expect(click?.params.y).toBe(500)
    expect(backend.executed).toHaveLength(0)
    // Screenshot establishes the observation before any click.
    expect(calls.findIndex(call => call.method === 'screenshot')).toBeLessThan(calls.findIndex(call => call.method === 'click'))
  })

  it('falls back to guarded native input; foreground denial never sends SendInput', async () => {
    const { ctx } = rawCuaHarness({ failListApps: true })
    const backend = new FakeNativeLikeBackend()
    const router = new ActionRouter({ ctx, mode: 'auto', arbiter: new DesktopActionArbiter() })
    const denied = await router.execute({
      sessionId: 'agent-1', agent, stream: windowStream, backend,
      action: { op: 'click', x: 10, y: 10 }, actionId: 'a1', space, frameSrc,
      ensureForeground: async () => ({ ok: false }),
    })
    expect(denied.executor).toBe('native')
    expect(denied.result.ok).toBe(false)
    expect(denied.result.error).toBe('TARGET_NOT_FOREGROUND')
    expect(denied.foregroundDenied).toBe(true)
    expect(denied.fallbackDetail).toContain('CUA window session failed')
    expect(backend.executed).toHaveLength(0)
    expect(router.degradedReason('win-1')).toContain('CUA_')
    // Once the window is foregrounded, the same degraded stream goes straight to native with requireForeground.
    const allowed = await router.execute({
      sessionId: 'agent-1', agent, stream: windowStream, backend,
      action: { op: 'click', x: 10, y: 10 }, actionId: 'a2', space, frameSrc,
      ensureForeground: async () => ({ ok: true }),
    })
    expect(allowed.executor).toBe('native')
    expect(allowed.result.ok).toBe(true)
    expect(allowed.fallbackReason).toMatch(/^cua_degraded:/)
    expect(allowed.fallbackDetail).toBeUndefined()
    expect(backend.executed).toHaveLength(1)
    expect(backend.executed[0]!.options).toEqual({ requireForeground: true })
  })

  it('routes desktop streams straight to native SendInput and window streams (even games) through CUA', async () => {
    const { ctx, calls } = rawCuaHarness()
    const backend = new FakeNativeLikeBackend()
    const router = new ActionRouter({ ctx, mode: 'auto', arbiter: new DesktopActionArbiter() })
    const desktop = await router.execute({
      sessionId: 'agent-1', agent, stream: desktopStream, backend,
      action: { op: 'click', x: 100, y: 200 }, actionId: 'd1', space: { refWidth: 1920, refHeight: 1080 }, frameSrc: { x: 0, y: 0, w: 1920, h: 1080 },
      ensureForeground: async () => ({ ok: false }),
    })
    expect(desktop.executor).toBe('native')
    expect(desktop.result.ok).toBe(true)
    expect(desktop.fallbackReason).toBe('desktop_stream_native_sendinput')
    expect(calls).toHaveLength(0)
    const gameStream: StreamDesc = { ...windowStream, streamId: 'win-2', title: 'pvz_perf', process: 'pvz_perf' }
    const game = await router.execute({
      sessionId: 'agent-1', agent, stream: gameStream, backend,
      action: { op: 'click', x: 100, y: 200 }, actionId: 'g1', space, frameSrc,
      ensureForeground: async () => ({ ok: true }),
    })
    expect(game.executor).toBe('cua')
    expect(game.result.ok).toBe(true)
    expect(calls.some(call => call.method === 'click')).toBe(true)
    expect(backend.executed).toHaveLength(1)
  })

  it('serializes cross-session dispatch and reports busy on timeout', async () => {
    const arbiter = new DesktopActionArbiter()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const first = arbiter.withLock('s1', async () => {
      await gate
      return 'done'
    }, 2000)
    await waitFor(() => arbiter.isBusy(), 200, 'arbiter busy')
    const busy = await arbiter.withLock('s2', async () => 'never', 20)
    expect(busy).toEqual({ ok: false, busy: true })
    release()
    expect(await first).toEqual({ ok: true, value: 'done' })
    expect(arbiter.isBusy()).toBe(false)
  })

  it('bounds only the wait for the lock: a task that outlives timeoutMs still reports its real result', async () => {
    const arbiter = new DesktopActionArbiter()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const first = arbiter.withLock('s1', async () => {
      await gate
      return 'slow-done'
    }, 20)
    await waitFor(() => arbiter.isBusy(), 200, 'arbiter busy')
    await new Promise(resolve => setTimeout(resolve, 60))
    const busy = await arbiter.withLock('s2', async () => 'never', 20)
    expect(busy).toEqual({ ok: false, busy: true })
    release()
    expect(await first).toEqual({ ok: true, value: 'slow-done' })
    expect(arbiter.isBusy()).toBe(false)
    expect(await arbiter.withLock('s3', async () => 'after', 100)).toEqual({ ok: true, value: 'after' })
  })
})

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

function fakeAttachments() {
  let count = 0
  return {
    saved: () => count,
    service: {
      async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
        count += 1
        return { id: 'att-' + count, mediaType: input.mediaType, byteLength: input.data.byteLength, dimensions: { width: 64, height: 64 }, name: input.name }
      },
    },
  }
}

interface ExecutorHarnessOptions {
  readonly script?: Array<(options: GenerateOptions) => AsyncIterable<StreamChunk>>
  readonly config?: Partial<RealtimeAgentConfig['executor']>
  readonly mainModel?: { provider: string; model: string }
  readonly frames?: StreamFrame[]
  readonly directive?: Partial<import('../src/types.ts').Directive>
}

function makeExecutorHarness(options: ExecutorHarnessOptions = {}) {
  const requests: GenerateOptions[] = []
  const defaultScript = async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 320 180\n' }
    yield { type: 'text-delta', index: 0, text: '<action:act> - end\n' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const script = options.script ?? [defaultScript]
  let streamCall = 0
  const llm = {
    stream(options: GenerateOptions) {
      requests.push(options)
      const runner = script[Math.min(streamCall, script.length - 1)]
      streamCall += 1
      return runner!(options)
    },
    async resolveModelInfo(provider: string, model: string) {
      if (provider === 'textonly') return { provider, id: model, name: model, inputModalities: ['text'] }
      if (provider === 'bad') throw new Error('unknown provider')
      return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
    },
    listProviders: () => [{ id: 'mock' }, { id: 'mock2' }, { id: 'textonly' }, { id: 'bad' }],
    async listModels(provider: string) {
      if (provider === 'mock') return [{ provider, id: 'vision', name: 'Mock Vision', inputModalities: ['text', 'image'] }]
      if (provider === 'mock2') return [{ provider, id: 'v2', name: 'Mock V2', inputModalities: ['text', 'image'] }]
      if (provider === 'textonly') return [{ provider, id: 'text', name: 'Text Only', inputModalities: ['text'] }]
      return []
    },
  }
  const attachments = fakeAttachments()
  const ctx = {
    llm,
    get: (name: string) => (name === 'attachments' ? attachments.service : name === 'agents' ? { turnBoundaryOf: () => ({ openTurnStartSeq: null }) } : undefined),
    tools: { get: () => undefined },
  } as unknown as Context
  const mainModel = options.mainModel ?? { provider: 'mock', model: 'vision' }
  const agent = { id: 'agent-x', model: { current: () => mainModel }, session: {}, followup: () => undefined } as unknown as Agent
  const routerCalls: Array<{ action: unknown; streamId: string }> = []
  let routerResult: (request: { action: { op: string }; streamId: string }) => { ok: boolean; executor?: 'cua' | 'native'; fallbackReason?: string; error?: string } = () => ({ ok: true, executor: 'cua' })
  const router = {
    execute: async (request: { action: { op: string }; streamId: string }) => {
      routerCalls.push({ action: request.action, streamId: request.streamId })
      const r = routerResult(request)
      return {
        result: { id: 'x', op: request.action.op as never, ok: r.ok, tMs: 1, ...r.error !== undefined ? { error: r.error } : {} },
        executor: r.executor ?? 'cua',
        ...r.fallbackReason !== undefined ? { fallbackReason: r.fallbackReason } : {},
      }
    },
  }
  const streamDesc: StreamDesc = {
    streamId: 'win-1', scope: 'window', title: 'Notes - Notepad', process: 'notepad',
    bounds: { x: 100, y: 100, width: 800, height: 450 }, state: 'streaming', fps: 10, lastSeq: 3,
  }
  const ring: StreamFrame[] = options.frames ?? [
    makeFrame('win-1', 1, 1000, { changedBlockRatio: 0.05 }),
    makeFrame('win-1', 2, 1100, { changedBlockRatio: 0.06 }),
    makeFrame('win-1', 3, 1200, { changedBlockRatio: 0.07 }),
  ]
  const streams = {
    getStream: (id: string) => (id === 'win-1' ? streamDesc : undefined),
    getBackend: (id: string) => (id === 'win-1' ? ({} as VisionBackend) : undefined),
    getFrames: (id: string) => (id === 'win-1' ? ring : []),
    requestSnapshot: async () => null,
    ensureForeground: async () => ({ ok: true }),
  }
  const reports: import('../src/types.ts').ExecutorTurnReport[] = []
  const actions: import('../src/types.ts').ActionRecord[] = []
  const logger = makeLogger()
  const config = resolveRealtimeConfig({
    stream: { minIntervalMs: 50, maxIntervalMs: 200, minEmitGapMs: 50 },
    bundle: { maxFrames: 6, windowMs: 1000, includeLatestIfOld: true },
    jev: { mode: 'direct', endpoint: 'http://localhost', model: 'm', apiKeyEnv: 'X', timeoutMs: 300, disableThinking: true },
    trajectory: { enabled: false },
    executor: { mode: 'auto', fallbackToMain: true, maxOutputTokens: 200, maxActionsPerTurn: 6, ...options.config },
  })
  let directive: Directive = {
    version: 2,
    targetStreamId: 'win-1',
    text: 'Click the center button.',
    mode: 'watch',
    settleMs: 120,
    maxLoopTurns: 80,
    maxFrames: 2,
    updatedAt: Date.now(),
    updatedBy: 'planner' as const,
    ...options.directive,
  }
  const executor = new RealtimeExecutor({
    ctx,
    agent,
    executorConfig: config.executor,
    router: router as never,
    streams: streams as never,
    logger,
    nowMs: () => 100,
    onTurnReport: report => reports.push(report),
    onAction: record => actions.push(record),
    directiveProvider: () => directive,
  })
  return {
    executor, requests, routerCalls, reports, actions, attachments, ring,
    setRouterResult(fn: typeof routerResult) { routerResult = fn },
    setDirective(patch: Partial<Directive>) { directive = { ...directive, ...patch } },
    streamDesc,
  }
}

function makeWake(patch: Partial<WakeRequest> = {}): WakeRequest {
  return {
    streamId: 'win-1',
    source: 'jev',
    directiveVersion: 2,
    createdAtMs: 100,
    triggers: [{ jevId: 'jev-1', jevName: 'Ready', streamId: 'win-1', frameSeq: 3, frameTMs: 1200, label: 'ACT', reason: 'ready', triggerAtMs: 1, deliver: 'executor' }],
    ...patch,
  }
}

describe('RealtimeExecutor (single-flight tool-less ctx.llm.stream)', () => {
  it('streams actions immediately, calls ctx.llm.stream with no tools/sessionId, and reports the turn', async () => {
    const h = makeExecutorHarness()
    h.attachments.service.saveImage = h.attachments.service.saveImage.bind(h.attachments.service)
    h.executor.enqueue(makeWake())
    await waitFor(() => h.reports.length === 1, 2000, 'turn report')
    expect(h.requests).toHaveLength(1)
    const request = h.requests[0]!
    expect(request.tools).toBeUndefined()
    expect(request.sessionId).toBeUndefined()
    expect(request.system).toContain('DIRECTIVE v2')
    expect(request.system).toContain('Click the center button.')
    expect(request.system).toContain('MODE watch')
    // Dynamic per-turn state belongs in the user message so the system prefix stays byte-stable.
    expect(request.system).not.toContain('TRIGGERS')
    expect(request.system).not.toContain('pkt-1')
    expect(request.messages[0]!.role).toBe('user')
    const content = request.messages[0]!.content
    expect(content.filter(block => block.type === 'image')).toHaveLength(2)
    const userText = content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(userText).toContain('TRIGGERS')
    expect(userText).toContain('TRIGGER')
    expect(userText).toContain('pkt-1')
    expect(h.routerCalls).toHaveLength(1)
    expect(h.routerCalls[0]!.action).toEqual({ op: 'click', x: 320, y: 180 })
    const report = h.reports[0]!
    expect(report.endReason).toBe('completed')
    expect(report.successCount).toBe(1)
    expect(report.actions[0]!.executor).toBe('cua')
    expect(report.frameAgeMs).toBe(0)
    expect(report.queueWaitMs).toBe(0)
    expect(h.actions).toHaveLength(1)
  })

  it('stops dispatching at DONE/SKIP and aborts remaining generation', async () => {
    const makeScript = (text: string) => async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const done = makeExecutorHarness({ script: [makeScript('<action:act> - begin\nCLICK 1 1\nDONE finished\nCLICK 2 2\n<action:act> - end\n')] })
    done.executor.enqueue(makeWake())
    await waitFor(() => done.reports.length === 1, 2000, 'done turn report')
    expect(done.routerCalls).toHaveLength(1)
    expect(done.routerCalls[0]!.action).toEqual({ op: 'click', x: 1, y: 1 })
    expect(done.reports[0]!.endReason).toBe('done')
    expect(done.reports[0]!.doneReason).toBe('finished')

    const skip = makeExecutorHarness({ script: [makeScript('<action:act> - begin\nCLICK 3 3\nSKIP nothing to do\nCLICK 4 4\n<action:act> - end\n')] })
    skip.executor.enqueue(makeWake())
    await waitFor(() => skip.reports.length === 1, 2000, 'skip turn report')
    expect(skip.routerCalls).toHaveLength(1)
    expect(skip.routerCalls[0]!.action).toEqual({ op: 'click', x: 3, y: 3 })
    expect(skip.reports[0]!.endReason).toBe('completed')
    expect(skip.reports[0]!.skipped).toBe(true)
  })

  it('aborts gracefully at maxActionsPerTurn without recording fake failures', async () => {
    const h = makeExecutorHarness({
      config: { maxActionsPerTurn: 2 },
      script: [async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 1 1\nCLICK 2 2\nCLICK 3 3\nCLICK 4 4\n<action:act> - end\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }],
    })
    h.executor.enqueue(makeWake())
    await waitFor(() => h.reports.length === 1, 2000, 'truncated turn report')
    expect(h.routerCalls).toHaveLength(2)
    expect(h.reports[0]!.truncated).toBe(true)
    expect(h.reports[0]!.failedCount).toBe(0)
    expect(h.reports[0]!.actionCount).toBe(2)
    expect(h.actions.every(record => record.ok)).toBe(true)
    expect(h.actions.some(record => record.fallbackReason === 'max_actions_per_turn')).toBe(false)
  })

  it('documents named atomic compound actions, intermediate-state priority and moving targets in the system prompt', () => {
    const directive: Directive = {
      version: 2,
      targetStreamId: 'win-1',
      text: 'Play the level.',
      mode: 'loop',
      settleMs: 120,
      maxFrames: 2,
      updatedAt: 1,
      updatedBy: 'planner',
    }
    const prompt = buildExecutorSystemPrompt({
      directive,
      primaryStreamId: 'win-1',
      primaryStreamLabel: '(window, pvz_perf; window "pvz_perf")',
    })
    expect(prompt).toContain('<action:short_snake_case_name> - begin')
    expect(prompt).toContain('ATOMIC COMPOUND ACTIONS')
    expect(prompt).toContain('<action:plant_seed> - begin')
    expect(prompt).toContain('<action:collect_sun> - begin')
    expect(prompt).toContain('WAIT 40..250')
    expect(prompt).toContain('UNFINISHED INTERMEDIATE STATE')
    expect(prompt).toContain('MOVING TARGETS')
    expect(prompt).toContain('MODE loop')
    expect(prompt).not.toContain('no WAIT/sleep commands')
  })

  it('executes named compound action blocks in order and records actionName in report and history', async () => {
    const h = makeExecutorHarness({
      script: [async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: '<action:plant_peashooter> - begin\nCLICK 120 70\nWAIT 80\nCLICK 450 352\n<action:plant_peashooter> - end\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }],
    })
    h.executor.enqueue(makeWake())
    await waitFor(() => h.reports.length === 1, 2000, 'compound turn report')
    expect(h.reports[0]!.actionName).toBe('plant_peashooter')
    expect(h.reports[0]!.actionCount).toBe(3)
    expect(h.reports[0]!.successCount).toBe(3)
    expect(h.routerCalls.map(call => call.action)).toEqual([
      { op: 'click', x: 120, y: 70 },
      { op: 'wait', ms: 80 },
      { op: 'click', x: 450, y: 352 },
    ])
    h.executor.enqueue(makeWake({ createdAtMs: 200 }))
    await waitFor(() => h.reports.length === 2, 2000, 'second turn report')
    const secondMessages = h.requests[1]!.messages
    const currentText = secondMessages[secondMessages.length - 1]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(currentText).toContain('[prev turn-1 action=plant_peashooter:')
    expect(currentText).toContain('WAIT 80')
    const historyText = secondMessages[0]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(historyText).toContain('action=plant_peashooter')
  })

  it('clamps block-internal WAIT to 250ms per wait and 500ms total per turn', async () => {
    const h = makeExecutorHarness({
      script: [async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: '<action:long_chain> - begin\nWAIT 900\nWAIT 900\nWAIT 900\n<action:long_chain> - end\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }],
    })
    h.executor.enqueue(makeWake())
    await waitFor(() => h.reports.length === 1, 2000, 'wait clamp report')
    const waits = h.routerCalls
      .map(call => call.action as { op: string; ms?: number })
      .filter(action => action.op === 'wait')
      .map(action => action.ms ?? -1)
    expect(waits).toEqual([250, 250, 0])
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(500)
    expect(h.reports[0]!.actionName).toBe('long_chain')
  })

  it('disables ui-cua pointer animations in the realtime preset patch', () => {
    const text = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(text).toMatch(/- id: ui-cua\n\s+config:\n\s+blockAnimations: true/)
  })

  it('keeps the executor system prompt byte-identical across turns in one directive version', async () => {
    const h = makeExecutorHarness()
    h.executor.enqueue(makeWake())
    await waitFor(() => h.reports.length === 1, 2000, 'first turn report')
    h.executor.enqueue(makeWake({ createdAtMs: 120 }))
    await waitFor(() => h.reports.length === 2, 2000, 'second turn report')
    expect(h.requests).toHaveLength(2)
    expect(h.requests[0]!.system).toBe(h.requests[1]!.system)
    expect(h.requests[0]!.system).not.toContain('pkt-1')
  })

  it('keeps at most one pending wake per stream, merges triggers and binds the latest frame at turn start', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    const started: string[] = []
    const h = makeExecutorHarness({
      script: [
        async function* (): AsyncIterable<StreamChunk> {
          started.push('first')
          await firstGate
          yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 1 1\n<action:act> - end\n' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        async function* (): AsyncIterable<StreamChunk> {
          started.push('second')
          yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 2 2\n<action:act> - end\n' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      ],
    })
    h.executor.enqueue(makeWake())
    await waitFor(() => started.length === 1, 1000, 'first stream started')
    // 12 newer frames arrive while the executor is busy with turn 1.
    for (let seq = 4; seq <= 15; seq += 1) {
      h.ring.push(makeFrame('win-1', seq, 1000 + seq * 100))
    }
    for (let i = 1; i <= 10; i += 1) {
      h.executor.enqueue(makeWake({
        source: i === 10 ? 'directive' : 'jev',
        createdAtMs: 100 + i,
        triggers: [{ jevId: 'j' + i, streamId: 'win-1', frameSeq: 15, frameTMs: 2500, label: 'ACT', reason: 'r' + i, triggerAtMs: i, deliver: 'executor' }],
      }))
    }
    expect(h.executor.getState().queuedPackets).toBe(1)
    releaseFirst()
    await waitFor(() => h.reports.length === 2, 2000, 'second turn report')
    expect(h.reports[1]!.triggerSource).toBe('directive')
    const secondMessages = h.requests[1]!.messages
    const currentUser = secondMessages[secondMessages.length - 1]!
    const text = currentUser.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(text).toContain('seq=15')
    expect(text).toContain('frames=2')
    // Merged triggers stay capped at the most recent four.
    expect((text.match(/- jev "/g) ?? []).length).toBeLessThanOrEqual(4)
    expect(text).toContain('j10')
  })

  it('keeps short-term sliding history without old images and clears it on directiveVersion change', async () => {
    const h = makeExecutorHarness()
    h.executor.enqueue(makeWake())
    await waitFor(() => h.reports.length === 1, 2000, 'first turn')
    h.executor.enqueue(makeWake({ createdAtMs: 200 }))
    await waitFor(() => h.reports.length === 2, 2000, 'second turn')
    const second = h.requests[1]!.messages
    expect(second).toHaveLength(3)
    expect(second[0]!.role).toBe('user')
    expect(second[1]!.role).toBe('assistant')
    expect(second[0]!.content.filter(block => block.type === 'image')).toHaveLength(0)
    const historyText = second[0]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(historyText).toContain('[turn-1 t=')
    expect(second[1]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')).toContain('CLICK 320 180')
    const currentText = second[2]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(currentText).toContain('[prev turn-1 action=act:')
    expect(second[2]!.content.some(block => block.type === 'image')).toBe(true)
    h.setDirective({ version: 3 })
    h.executor.enqueue(makeWake({ directiveVersion: 3, createdAtMs: 300 }))
    await waitFor(() => h.reports.length === 3, 2000, 'third turn')
    expect(h.requests[2]!.messages).toHaveLength(1)
  })

  it('retries with fewer frames after IMAGE_OFFLOAD_REQUIRED before any text was emitted', async () => {
    const calls: GenerateOptions[] = []
    const harness = makeExecutorHarness({
      script: [
        async function* (options) {
          calls.push(options)
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'IMAGE_OFFLOAD_REQUIRED', message: 'too many images' } } }
        },
        async function* (options) {
          calls.push(options)
          yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 10 20\n<action:act> - end\n' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      ],
    })
    harness.executor.enqueue(makeWake())
    await waitFor(() => harness.reports.length === 1, 2000, 'retry report')
    expect(calls).toHaveLength(2)
    const imagesFirst = calls[0]!.messages[0]!.content.filter(block => block.type === 'image').length
    const imagesSecond = calls[1]!.messages[0]!.content.filter(block => block.type === 'image').length
    expect(imagesFirst).toBe(2)
    expect(imagesSecond).toBeLessThan(imagesFirst)
    expect(harness.reports[0]!.endReason).toBe('completed')
    // Trigger frame is preserved across the retry.
    const retryText = calls[1]!.messages[0]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(retryText).toContain('TRIGGER')
  })

  it('validates executor model config, falls back to main when allowed, and rejects non-vision models', async () => {
    const h = makeExecutorHarness({ config: { model: { provider: 'textonly', model: 'text' } } })
    const fallback = await h.executor.resolveModelSelection()
    expect(fallback.effective).toMatchObject({ provider: 'mock', model: 'vision', source: 'main' })
    expect(fallback.warning).toContain('does not declare image input')
    expect(fallback.fallbackFrom).toBe('textonly/text')

    const strict = makeExecutorHarness({ config: { model: { provider: 'textonly', model: 'text' }, fallbackToMain: false } })
    await expect(strict.executor.resolveModelSelection()).rejects.toThrow(/image input|unusable/)

    const session = makeExecutorHarness()
    await expect(session.executor.setSessionModel({ provider: 'textonly', model: 'text' })).rejects.toThrow(/image input/)
    const changed = await session.executor.setSessionModel({ provider: 'mock2', model: 'v2' })
    expect(changed.effective).toMatchObject({ provider: 'mock2', model: 'v2', source: 'session' })
    const models = await session.executor.listAvailableModels()
    expect(models.map(item => item.provider + '/' + item.model)).toEqual(['mock/vision', 'mock2/v2'])
    const reset = await session.executor.setSessionModel(undefined)
    expect(reset.effective.source).toBe('main')
  })

  it('keeps one turn in flight, drops/merges overflow and interrupts cleanly', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    const started: string[] = []
    const harness = makeExecutorHarness({
      script: [
        async function* (): AsyncIterable<StreamChunk> {
          started.push('first')
          await firstGate
          yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 1 1\n<action:act> - end\n' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        async function* (): AsyncIterable<StreamChunk> {
          started.push('second')
          yield { type: 'text-delta', index: 0, text: '<action:act> - begin\nCLICK 2 2\n<action:act> - end\n' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      ],
    })
    harness.executor.enqueue(makeWake())
    harness.executor.enqueue(makeWake({ createdAtMs: 110 }))
    harness.executor.enqueue(makeWake({ createdAtMs: 120 }))
    await waitFor(() => started.length === 1, 1000, 'first stream started')
    // Single-flight + per-stream single slot: wakes for the same stream collapse into one pending slot.
    expect(started).toEqual(['first'])
    expect(harness.executor.getState().queuedPackets).toBe(1)
    harness.executor.interrupt('paused', true)
    releaseFirst()
    await waitFor(() => harness.reports.length === 1, 1000, 'interrupted report')
    expect(harness.reports[0]!.endReason).toBe('paused')
    expect(started).toEqual(['first'])
    expect(harness.executor.getState().queuedPackets).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// StreamManager
// ---------------------------------------------------------------------------

describe('StreamManager', () => {
  it('adds WGC window/desktop streams, re-stamps monotonic frameTMs, stores thumbnails and supports pause/look', async () => {
    let fakeNow = 100
    const win = new FakeNativeLikeBackend({ srcRect: { x: 100, y: 100, w: 800, h: 450 } })
    const desk = new FakeNativeLikeBackend({ srcRect: { x: 0, y: 0, w: 800, h: 450 } })
    const manager = new StreamManager({
      baseConfig: {
        target: 'screen', minIntervalMs: 50, maxIntervalMs: 200, minEmitGapMs: 50, diffThreshold: 0.01, blockDiffThreshold: 14,
        jpegQuality: 70, maxWidth: 640, keepaliveMs: 0, forceInitial: true, thumbWidth: 320, thumbQuality: 45, thumbIntervalMs: 250,
      },
      createBackend: fakeFactory(win, desk),
      nowMs: () => fakeNow,
      ringCapacity: 4,
    })
    const desc = await manager.addWindowStream({ title: 'Demo Window' })
    expect(desc.streamId).toBe('win-1')
    expect(desc.state).toBe('streaming')
    expect(desc.title).toBe('Demo Window')
    expect(desc.process).toBe('demo')
    expect(desc.bounds).toEqual({ x: 100, y: 100, width: 800, height: 450 })
    expect(win.lastConfig).toMatchObject({ streamMode: 'wgc-window', streamId: 'win-1', windowTitle: 'Demo Window', target: 'window' })

    win.pushFrame({ reason: 'motion', thumbBase64: 'THUMB-A' })
    expect(manager.getLatestThumb('win-1')).toBe('THUMB-A')
    const frames = manager.getFrames('win-1')
    expect(frames.length).toBe(2)
    expect(frames[0]!.frameTMs).toBe(100)
    expect(frames[1]!.frameTMs).toBeGreaterThanOrEqual(frames[0]!.frameTMs)

    // Snapshot + look returns chronological frames with tOffsetMs <= 0 relative to latest.
    const look = await manager.look('win-1', { count: 2, spanMs: 1000, fresh: true })
    expect(look.clip.entries.length).toBeGreaterThanOrEqual(2)
    expect(look.clip.entries[look.clip.entries.length - 1]!.tOffsetMs).toBe(0)
    expect(look.latest?.reason).toBe('snapshot')

    manager.setPaused(true)
    expect(win.tuned[0]).toMatchObject({ minIntervalMs: 450, maxIntervalMs: 1500 })
    manager.setPaused(false)
    expect(win.tuned[1]).toMatchObject({ minIntervalMs: 50, maxIntervalMs: 200 })

    const desktop = await manager.addDesktopStream()
    expect(desktop.streamId).toBe('desktop')
    expect(desktop.scope).toBe('desktop')
    expect(manager.getDesktopStream()?.streamId).toBe('desktop')

    const ok = await manager.removeStream('win-1', 'test')
    expect(ok).toBe(true)
    expect(win.stopped).toBe(true)
    expect(win.disposed).toBe(true)
    expect(manager.getStream('win-1')).toBeUndefined()
    await manager.dispose()
    expect(desk.disposed).toBe(true)
  })

  it('rejects a window stream when the native helper reports the window closed', async () => {
    const win = new FakeNativeLikeBackend({ stateOnStart: 'closed' })
    const manager = new StreamManager({
      baseConfig: {
        target: 'screen', minIntervalMs: 50, maxIntervalMs: 200, minEmitGapMs: 50, diffThreshold: 0.01, blockDiffThreshold: 14,
        jpegQuality: 70, maxWidth: 640, keepaliveMs: 0, forceInitial: true,
      },
      createBackend: fakeFactory(win),
      nowMs: () => 100,
    })
    await expect(manager.addWindowStream({ title: 'Missing Window' })).rejects.toThrow(/Unable to capture window|available windows/)
    expect(manager.listStreams()).toHaveLength(0)
    await manager.dispose()
  })
})

// ---------------------------------------------------------------------------
// V2 session integration (fake streams, judge, LLM stream, attachments)
// ---------------------------------------------------------------------------

function fakeUserMessage(text: string) {
  return { id: 'm1', role: 'user' as const, content: [{ type: 'text' as const, text }], source: { kind: 'user', form: 'input' as const, summary: text } }
}

describe('RealtimeV2Session (start → directive → executor → pause/resume → monitor)', () => {
  function makeSession(options: { llmScript?: string[]; judgeLabel?: string; config?: Parameters<typeof resolveRealtimeConfig>[0] } = {}) {
    const llmScript = [...(options.llmScript ?? ['<action:act> - begin\nCLICK 50 50\n<action:act> - end\n'])]
    const executorRequests: GenerateOptions[] = []
    const llm = {
      stream(options: GenerateOptions) {
        executorRequests.push(options)
        const text = llmScript.length > 1 ? llmScript.shift()! : llmScript[0]!
        return (async function* (): AsyncIterable<StreamChunk> {
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
      async resolveModelInfo(provider: string, model: string) {
        if (provider === 'textonly') return { provider, id: model, name: model, inputModalities: ['text'] }
        return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
      },
      listProviders: () => [{ id: 'mock' }, { id: 'mock2' }, { id: 'textonly' }],
      async listModels(provider: string) {
        if (provider === 'textonly') return [{ provider, id: 'text', name: 'Text', inputModalities: ['text'] }]
        return [{ provider, id: provider === 'mock' ? 'vision' : 'v2', name: provider, inputModalities: ['text', 'image'] }]
      },
    }
    const attachments = fakeAttachments()
    const ctx = {
      llm,
      tools: { get: () => undefined },
      get: (name: string) => (name === 'attachments' ? attachments.service : name === 'agents' ? { turnBoundaryOf: () => ({ openTurnStartSeq: null }) } : undefined),
    } as unknown as Context
    const wakes: Array<{ id?: string; source?: { kind?: string; summary?: string }; content: unknown[] }> = []
    const inbox = {
      nextTurn: [] as Array<Record<string, unknown>>,
      nextStep: [] as Array<Record<string, unknown>>,
      remove(id: string) {
        for (const list of [this.nextTurn, this.nextStep]) {
          const index = list.findIndex(message => message.id === id)
          if (index >= 0) { list.splice(index, 1); return true }
        }
        return false
      },
      replace(id: string, message: Record<string, unknown>) {
        for (const list of [this.nextTurn, this.nextStep]) {
          const index = list.findIndex(item => item.id === id)
          if (index >= 0) { list.splice(index, 1, message); return true }
        }
        return false
      },
    }
    const agent = {
      id: 'sess-v2-test',
      session: {},
      status: 'idle',
      inbox,
      model: { current: () => ({ provider: 'mock', model: 'vision' }) },
      followup: (message: { id?: string; source?: { kind?: string; summary?: string }; content: unknown[] }) => {
        wakes.push(message)
        inbox.nextTurn.push(message as unknown as Record<string, unknown>)
      },
    } as unknown as Agent
    const winBackend = new FakeNativeLikeBackend({ srcRect: { x: 100, y: 100, w: 800, h: 450 } })
    const deskBackend = new FakeNativeLikeBackend({ srcRect: { x: 0, y: 0, w: 800, h: 450 } })
    let judgeCalls = 0
    const fakeJudge: JevJudge = {
      name: 'fake-judge',
      async judge(input) {
        judgeCalls += 1
        return { label: input.task.criterion.toUpperCase().includes('READY') ? (options.judgeLabel ?? 'ACT') : 'IGNORE', reason: 'fake judgement', durationMs: 1 }
      },
    }
    const config = resolveRealtimeConfig({
      stream: { minIntervalMs: 50, maxIntervalMs: 200, minEmitGapMs: 50, thumbWidth: 320, thumbQuality: 45, thumbIntervalMs: 250 },
      bundle: { maxFrames: 4, windowMs: 1000, includeLatestIfOld: true },
      jev: { mode: 'direct', endpoint: 'http://localhost', model: 'm', apiKeyEnv: 'X', timeoutMs: 500, disableThinking: true },
      trajectory: { enabled: false },
      executor: { mode: 'native', fallbackToMain: true, maxOutputTokens: 200, maxActionsPerTurn: 6 },
      trigger: { mergeWindowMs: 20, frameWindowMs: 1000, maxPacketFrames: 4, maxQueuedPackets: 4, jevConcurrency: 2, maxStreams: 4, plannerHeartbeatMs: 0 },
      ...options.config,
    })
    const session = new RealtimeV2Session({
      runId: 'run-v2-test',
      agent,
      goal: 'Click the button',
      config,
      logger: makeLogger(),
      ctx,
      judge: fakeJudge,
      streamBackendFactory: fakeFactory(winBackend, deskBackend),
      arbiter: new DesktopActionArbiter(),
      attachments: attachments.service as never,
      timeoutS: 0,
    })
    return { session, agent, wakes, inbox, winBackend, deskBackend, executorRequests, attachments, llm, getJudgeCalls: () => judgeCalls }
  }

  it('runs a directive-driven executor turn with native routing and exposes it on the monitor snapshot', async () => {
    const h = makeSession()
    await h.session.start()
    const stream = await h.session.addWindowStream({ title: 'Demo Window' })
    expect(stream.streamId).toBe('win-1')
    const directive = await h.session.setDirective({ targetStreamId: 'win-1', text: 'Click the center button once.', allowedOps: ['click'], stopWhen: 'done' })
    expect(directive.version).toBe(1)
    await waitFor(() => h.session.getSnapshot().executor.turns.length === 1, 2500, 'executor turn')
    const snapshot = h.session.getSnapshot()
    expect(snapshot.active).toBe(true)
    expect(snapshot.directive?.version).toBe(1)
    expect(snapshot.executor.turns[0]!.triggerSource).toBe('directive')
    expect(snapshot.executor.turns[0]!.endReason).toBe('completed')
    expect(snapshot.executor.turns[0]!.actions[0]).toMatchObject({ action: 'CLICK 50 50', executor: 'native', ok: true })
    expect(h.winBackend.executed).toHaveLength(1)
    expect(h.winBackend.executed[0]!.options).toEqual({ requireForeground: true })
    expect(snapshot.streams[0]).toMatchObject({ streamId: 'win-1', primary: true, pointerOwning: true, state: 'streaming', cuaChannel: 'native_forced' })
    expect(snapshot.executionMode).toBe('watch')
    expect(Array.isArray(snapshot.jevBatchStatus)).toBe(true)
    expect(h.executorRequests[0]!.system).toContain('Click the center button once.')
    expect(h.session.getStatusReport()).toMatchObject({ active: true, primaryStreamId: 'win-1' })
    // Monitor registry exposes the live snapshot under the session id.
    expect(getMonitorSnapshot('sess-v2-test').active).toBe(true)
    expect(getMonitorSnapshot('sess-v2-test').streams[0]!.streamId).toBe('win-1')
  })

  it('turns multi-Jev hits into ordered packets and wakes the planner only for planner-directed Jevs', async () => {
    const h = makeSession()
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    const execJev = h.session.upsertJev({ name: 'Ready watchdog', streamId: 'win-1', criterion: 'the READY button is visible', deliver: 'executor', cooldownMs: 0 })
    const plannerJev = h.session.upsertJev({ name: 'Done watchdog', streamId: 'win-1', criterion: 'the READY dialog is done', deliver: 'planner', cooldownMs: 0 })
    // Manual pause would block ingress; keep watching and emit frames.
    h.winBackend.pushFrame({ reason: 'motion' })
    h.winBackend.pushFrame({ reason: 'motion' })
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 1, 2500, 'jev-driven turn')
    await waitFor(() => h.wakes.length >= 1, 2000, 'planner wake')
    const snapshot = h.session.getSnapshot()
    const turn = snapshot.executor.turns[0]!
    expect(turn.triggerSource).toBe('jev')
    expect(turn.primaryStreamId).toBe('win-1')
    expect(h.session.listJevs().find(task => task.id === execJev.id)).toBeDefined()
    expect(snapshot.jevs.find(task => task.id === execJev.id)!.triggerCount).toBeGreaterThanOrEqual(1)
    expect(snapshot.jevs.find(task => task.id === plannerJev.id)!.triggerCount).toBeGreaterThanOrEqual(1)
    const wake = h.wakes[0]!
    expect(wake.source?.kind).toBe('realtime-vision')
    expect(wake.content.some(block => (block as { type?: string }).type === 'image')).toBe(true)
    expect(snapshot.stats.jevHits).toBeGreaterThanOrEqual(2)
    expect(snapshot.stats.packetsBuilt).toBeGreaterThanOrEqual(1)
  })

  it('pauses on user input, blocks judging/actions, auto-resumes on a new directive, and supports manual pause/resume', async () => {
    const h = makeSession()
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    h.session.upsertJev({ name: 'Ready watchdog', streamId: 'win-1', criterion: 'the READY button is visible', deliver: 'executor', cooldownMs: 0 })
    // User message yields immediately.
    h.session.handleUserInput(fakeUserMessage('等一下，先别点') as never)
    expect(h.session.stateLabel()).toBe('paused')
    expect(h.session.getSnapshot().pauseReason).toBe('user_input')
    const judgeBefore = h.getJudgeCalls()
    h.winBackend.pushFrame({ reason: 'motion' })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(h.getJudgeCalls()).toBe(judgeBefore)
    expect(h.session.getSnapshot().executor.turns).toHaveLength(0)

    // Pre-step utterance context carries the paused state and frame(s).
    const userMessages = [fakeUserMessage('继续，点中间按钮') as never] as never[]
    const augmented = await h.session.augmentPreStepMessages(userMessages as never, 1)
    expect(augmented.length).toBe(2)
    const ctxText = augmented[1]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    expect(ctxText).toContain('trigger=user_utterance')
    expect(ctxText).toContain('Realtime state: paused (user_input)')

    // A new directive auto-resumes a user-input pause and dispatches a fresh packet.
    const directive = await h.session.setDirective({ targetStreamId: 'win-1', text: 'Now click the center button.' })
    expect(directive.version).toBe(1)
    expect(h.session.stateLabel()).not.toBe('paused')
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 1, 2500, 'auto-resumed turn')
    expect(h.session.getSnapshot().executor.turns[0]!.triggerSource).toBe('directive')

    // Manual pause stores a directive without dispatching; resume dispatches a resume packet.
    h.session.pause('manual', 'user typing')
    expect(h.session.stateLabel()).toBe('paused')
    expect(h.session.getSnapshot().pauseReason).toBe('manual')
    const turnsBefore = h.session.getSnapshot().executor.turns.length
    const stored = await h.session.setDirective({ targetStreamId: 'win-1', text: 'Click again after resume.' })
    expect(stored.version).toBe(2)
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(h.session.getSnapshot().executor.turns.length).toBe(turnsBefore)
    const resumed = await h.session.resume('test')
    expect(resumed.ok).toBe(true)
    await waitFor(() => h.session.getSnapshot().executor.turns.length > turnsBefore, 2500, 'resume turn')
    expect(h.session.getSnapshot().executor.turns.at(-1)!.triggerSource).toBe('resume')
  })

  it('switches the executor model per session, validates image capability, and stops cleanly', async () => {
    const h = makeSession()
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    await expect(h.session.setExecutorModel({ provider: 'textonly', model: 'text' })).rejects.toThrow(/image input/)
    const state = await h.session.setExecutorModel({ provider: 'mock2', model: 'v2' })
    expect(state.effective).toMatchObject({ provider: 'mock2', model: 'v2', source: 'session' })
    expect(h.session.getSnapshot().executorModelOverride).toEqual({ provider: 'mock2', model: 'v2' })
    const models = await h.session.listAvailableModels()
    expect(models.map(item => item.provider + '/' + item.model)).toEqual(['mock/vision', 'mock2/v2'])
    const followMain = await h.session.setExecutorModel(undefined)
    expect(followMain.effective).toMatchObject({ provider: 'mock', model: 'vision', source: 'main' })
    const finalSnapshot = await h.session.stop('test_done')
    expect(finalSnapshot.active).toBe(false)
    expect(finalSnapshot.state).toBe('stopped')
    expect(h.winBackend.disposed).toBe(true)
    expect(getMonitorSnapshot('sess-v2-test').active).toBe(false)
    expect(h.session.isActive()).toBe(false)
  })

  it('coalesces planner wakeups while the planner turn is busy and flushes one merged notice afterwards', async () => {
    const h = makeSession()
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    ;(h.agent as unknown as { status: string }).status = 'running'
    h.session.upsertJev({ name: 'Done watchdog', streamId: 'win-1', criterion: 'the READY dialog is done', deliver: 'planner', cooldownMs: 0 })
    h.winBackend.pushFrame({ reason: 'motion' })
    await waitFor(() => h.session.getSnapshot().stats.triggers >= 1, 2500, 'first planner trigger')
    await new Promise(resolve => setTimeout(resolve, 80))
    h.winBackend.pushFrame({ reason: 'motion' })
    await waitFor(() => h.session.getSnapshot().stats.triggers >= 2, 2500, 'second planner trigger')
    await new Promise(resolve => setTimeout(resolve, 140))
    // Busy planner: no followups queued per hit; the stale notices are coalesced.
    expect(h.wakes).toHaveLength(0)
    ;(h.agent as unknown as { status: string }).status = 'idle'
    h.session.handlePlannerTurnEnd()
    expect(h.wakes).toHaveLength(1)
    const wake = h.wakes[0]!
    expect(wake.source?.kind).toBe('realtime-vision')
    const text = (wake.content as Array<{ type?: string; text?: string }>).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
    expect(text).toContain('Merged realtime notices')
    expect(text).toContain('Done watchdog')
    await h.session.stop('test_done')
  })

  it('wakes the planner at most once per stream after cua degradation across five turns', async () => {
    const h = makeSession({ config: { executor: { mode: 'auto', fallbackToMain: true, maxOutputTokens: 200, maxActionsPerTurn: 6 } } })
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    for (let i = 1; i <= 5; i += 1) {
      await h.session.setDirective({ targetStreamId: 'win-1', text: 'Click the center button ' + i })
      await waitFor(() => h.session.getSnapshot().executor.turns.length >= i, 2500, 'turn ' + i)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const degradedWakes = h.wakes.filter(wake => {
      const text = (wake.content as Array<{ type?: string; text?: string }>).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
      return text.includes('degraded from CUA') || (wake.source?.summary ?? '').includes('cua_degraded')
    })
    expect(degradedWakes).toHaveLength(1)
    expect(h.session.getSnapshot().executor.turns.every(turn => turn.degradedCount >= 1)).toBe(true)
  })

  it('delivers deferred planner wakes asynchronously after turn/end and retries reentrant append failures', async () => {
    const h = makeSession()
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    const coordinator = new RealtimeV2Coordinator()
    const handlers = new Map<string, (session: { id: string }, event: unknown) => void>()
    coordinator.attach({
      on: (event: string, listener: (session: { id: string }, event: unknown) => void) => {
        handlers.set(event, listener)
        return () => undefined
      },
    } as unknown as Context)
    ;(coordinator as unknown as { sessions: Map<string, RealtimeV2Session> }).sessions.set('sess-v2-test', h.session)
    ;(h.agent as unknown as { status: string }).status = 'running'
    h.session.upsertJev({ name: 'Done watchdog', streamId: 'win-1', criterion: 'the READY dialog is done', deliver: 'planner', cooldownMs: 0 })
    h.winBackend.pushFrame({ reason: 'motion' })
    await waitFor(() => h.session.getSnapshot().stats.triggers >= 1, 2500, 'planner trigger')
    await new Promise(resolve => setTimeout(resolve, 160))
    expect(h.wakes).toHaveLength(0)
    ;(h.agent as unknown as { status: string }).status = 'idle'
    const originalFollowup = h.agent.followup as (message: unknown) => void
    let publishing = true
    ;(h.agent as unknown as { followup: (message: unknown) => void }).followup = (message: unknown) => {
      if (publishing) throw new Error('session append cannot reenter while another append is being published')
      originalFollowup(message)
    }
    const handler = handlers.get('session/event')!
    publishing = true
    try {
      handler({ id: 'sess-v2-test' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    } finally {
      publishing = false
    }
    // Not delivered synchronously inside the turn/end callback; delivered after setImmediate fire.
    expect(h.wakes).toHaveLength(0)
    await waitFor(() => h.wakes.length === 1, 1000, 'deferred wake after turn end')
    expect(h.wakes[0]!.source?.kind).toBe('realtime-vision')

    // A reentrant append failure keeps the pending notice and retries 50ms later.
    const second = makeSession()
    await second.session.start()
    await second.session.addWindowStream({ title: 'Demo Window' })
    ;(second.agent as unknown as { status: string }).status = 'running'
    second.session.upsertJev({ name: 'Done watchdog', streamId: 'win-1', criterion: 'the READY dialog is done', deliver: 'planner', cooldownMs: 0 })
    second.winBackend.pushFrame({ reason: 'motion' })
    await waitFor(() => second.session.getSnapshot().stats.triggers >= 1, 2500, 'second planner trigger')
    await new Promise(resolve => setTimeout(resolve, 160))
    ;(second.agent as unknown as { status: string }).status = 'idle'
    let attempts = 0
    const originalSecond = second.agent.followup as (message: unknown) => void
    ;(second.agent as unknown as { followup: (message: unknown) => void }).followup = (message: unknown) => {
      attempts += 1
      if (attempts === 1) throw new Error('session append cannot reenter while another append is being published')
      originalSecond(message)
    }
    second.session.handlePlannerTurnEnd()
    expect(attempts).toBe(1)
    expect(second.wakes).toHaveLength(0)
    await waitFor(() => second.wakes.length === 1, 1000, 'retried deferred wake')
    expect(attempts).toBe(2)
    await second.session.stop('test_done')
    await h.session.stop('test_done')
  })

  it('runs a continuous loop without LOOK, stops on DONE and clears history on directive change', async () => {
    const h = makeSession({
      llmScript: [
        '<action:act> - begin\nCLICK 50 50\n<action:act> - end\n',
        '<action:act> - begin\nCLICK 51 51\n<action:act> - end\n',
        '<action:act> - begin\nDONE finished\n<action:act> - end\n',
      ],
      config: { loop: { settleMs: 30, minSettleMs: 5, idlePollMs: 40, maxIdlePollMs: 80, maxLoopTurns: 80, maxWatchLooks: 2, noChangeTurns: 10, noChangeThreshold: 0.008 } },
    })
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    const directive = await h.session.setDirective({ targetStreamId: 'win-1', text: 'Keep clicking in a loop.', mode: 'loop', settleMs: 30, maxFrames: 1 })
    expect(directive.mode).toBe('loop')
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 3, 3000, 'loop turns')
    await new Promise(resolve => setTimeout(resolve, 150))
    const snapshot = h.session.getSnapshot()
    expect(snapshot.executor.turns).toHaveLength(3)
    expect(snapshot.executionMode).toBe('loop')
    expect(snapshot.executor.turns[0]!.triggerSource).toBe('directive')
    expect(snapshot.executor.turns[1]!.triggerSource).toBe('loop')
    expect(snapshot.executor.turns[2]!.endReason).toBe('done')
    expect(h.executorRequests[0]!.system).toContain('MODE loop')
    expect(h.executorRequests[0]!.messages[0]!.content.filter(block => block.type === 'image')).toHaveLength(1)
    await waitFor(() => h.wakes.some(wake => (wake.source?.summary ?? '').includes('executor_done')), 1000, 'done wake')
    const before = h.executorRequests.length
    await h.session.setDirective({ targetStreamId: 'win-1', text: 'Second phase.', mode: 'watch' })
    await waitFor(() => h.executorRequests.length > before, 2000, 'new directive request')
    expect(h.executorRequests[before]!.messages).toHaveLength(1)
    await h.session.stop('test_done')
  })

  it('stops loop continuation immediately on pause', async () => {
    const h = makeSession({
      config: { loop: { settleMs: 30, minSettleMs: 5, idlePollMs: 40, maxIdlePollMs: 80, maxLoopTurns: 80, maxWatchLooks: 2, noChangeTurns: 10, noChangeThreshold: 0.008 } },
    })
    await h.session.start()
    await h.session.addWindowStream({ title: 'Demo Window' })
    await h.session.setDirective({ targetStreamId: 'win-1', text: 'Loop until paused.', mode: 'loop', settleMs: 200, maxFrames: 1 })
    await waitFor(() => h.session.getSnapshot().executor.turns.length >= 1, 2500, 'first loop turn')
    h.session.pause('manual', 'test')
    const turnsAtPause = h.session.getSnapshot().executor.turns.length
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(h.session.getSnapshot().executor.turns).toHaveLength(turnsAtPause)
    await h.session.stop('test_done')
  })

  it('purges queued realtime notices on user input and stop without touching user messages', async () => {
    const h = makeSession()
    await h.session.start()
    h.inbox.nextTurn.push(
      { id: 'old-notice', role: 'user', content: [{ type: 'text', text: 'old' }], source: { kind: 'realtime-vision', form: 'notice', summary: 'old jev' } },
      { id: 'real-user', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user', form: 'input', summary: 'hi' } },
    )
    h.session.handleUserInput(fakeUserMessage('hi') as never)
    expect(h.inbox.nextTurn.map(message => message.id)).toEqual(['real-user'])
    h.inbox.nextTurn.push({ id: 'old-report', role: 'user', content: [{ type: 'text', text: 'old' }], source: { kind: 'realtime-report', form: 'notice', summary: 'old report' } })
    await h.session.stop('test_done')
    expect(h.inbox.nextTurn.map(message => message.id)).toEqual(['real-user'])
  })
})
