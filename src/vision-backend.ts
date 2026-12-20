/**
 * Native Windows DXGI streaming vision backend (`realtime-vision.exe`) plus
 * pure-TypeScript classic motion filter & mock backend for deterministic tests.
 *
 * @module @deepseek-ai/dsh-realtime-agent/vision-backend
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  RealtimeError,
  type ActionCoordinateSpace,
  type FrameEmitReason,
  type VisionAction,
  type VisionActionExecutionResult,
  type VisionBackend,
  type VisionFrame,
  type VisionMetrics,
  type VisionStreamConfig,
  type ZoomRequest,
  type ZoomResult,
} from './types.ts'

/** Default adaptive stream configuration (DXGI event-driven + 32x18 classic block filter). */
export const DEFAULT_STREAM_CONFIG: VisionStreamConfig = {
  target: 'screen',
  minIntervalMs: 66,
  maxIntervalMs: 500,
  minEmitGapMs: 100,
  diffThreshold: 0.012,
  blockDiffThreshold: 14,
  jpegQuality: 80,
  maxWidth: 1600,
  keepaliveMs: 0,
  forceInitial: true,
}

/** Locate the compiled `realtime-vision.exe` binary across bundled and source layouts. */
export function resolveNativeVisionBinary(explicitPath?: string): string {
  const candidates: string[] = []
  if (explicitPath !== undefined && explicitPath.length > 0) {
    candidates.push(explicitPath)
  }
  const here = dirname(fileURLToPath(import.meta.url))
  candidates.push(
    join(here, 'bin', 'realtime-vision.exe'),
    join(here, 'bin', 'win32-x64', 'realtime-vision.exe'),
    resolve(here, '..', 'bin', 'realtime-vision.exe'),
    resolve(here, '..', 'bin', 'win32-x64', 'realtime-vision.exe'),
    resolve(here, '..', 'native', 'bin', 'win32-x64', 'realtime-vision.exe'),
    resolve(here, '..', '..', 'native', 'bin', 'win32-x64', 'realtime-vision.exe'),
  )
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new RealtimeError(
    `Native DXGI vision binary realtime-vision.exe not found (checked: ${candidates.join(', ')})`,
    'NATIVE_ENGINE_MISSING',
  )
}

interface PendingActionWaiter {
  readonly resolve: (result: VisionActionExecutionResult) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface NativeEventPayload {
  readonly inputBlockReason?: string
  readonly zoom?: ZoomResult
  readonly event?: string
  readonly backend?: 'dxgi' | 'gdi'
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly message?: string
  readonly id?: string
  readonly op?: VisionAction['op']
  readonly ok?: boolean
  readonly tMs?: number
  readonly pxX?: number
  readonly pxY?: number
  readonly actualX?: number
  readonly actualY?: number
  readonly error?: string
  readonly seq?: number
  readonly width?: number
  readonly height?: number
  readonly srcX?: number
  readonly srcY?: number
  readonly srcW?: number
  readonly srcH?: number
  readonly dirtyRatio?: number
  readonly changedBlockRatio?: number
  readonly meanAbsDiff?: number
  readonly changedBlocks?: number
  readonly totalBlocks?: number
  readonly motionRate?: number
  readonly adaptiveFps?: number
  readonly jpegBytes?: number
  readonly reason?: FrameEmitReason
  readonly jpegBase64?: string
  readonly thumbBase64?: string
  readonly streamId?: string
  readonly state?: 'streaming' | 'minimized' | 'closed'
  readonly title?: string
  readonly process?: string
  readonly hwnd?: string
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly minimized?: boolean
  readonly windows?: readonly NativeWindowInfo[]
  readonly requestId?: string
  readonly targetHwnd?: string
  readonly foregroundHwnd?: string
  readonly captured?: number
  readonly droppedStatic?: number
  readonly emitted?: number
  readonly epoch?: number
  readonly enabled?: boolean
  readonly scope?: 'window' | 'desktop'
  readonly kind?: string
  readonly button?: string
  readonly key?: string
  readonly detail?: string
  readonly x?: number
  readonly y?: number
  readonly agentUi?: boolean
  readonly fgHwnd?: string
  readonly fgPid?: number
  readonly fgProcess?: string
  readonly fgTitle?: string
  readonly hitProcess?: string
  readonly hitTitle?: string
}

/** Foreground window observed when a human input event occurred. */
export interface NativeHumanForeground {
  readonly hwnd?: string
  readonly pid?: number
  readonly process?: string
  readonly title?: string
}

/** One non-injected mouse or keyboard observation reported by the native helper. */
export interface NativeHumanInputEvent {
  readonly kind: 'mouse_move' | 'mouse_down' | 'mouse_wheel' | 'key_down' | 'emergency_stop' | string
  readonly tMs: number
  readonly epoch: number
  readonly scope: 'window' | 'desktop'
  readonly streamId?: string
  readonly button?: string
  readonly key?: string
  readonly detail?: string
  readonly x?: number
  readonly y?: number
  /** True when the foreground window belongs to the agent host UI (chat panel), not a target app. */
  readonly agentUi?: boolean
  /** Foreground window that received this input. */
  readonly foreground?: NativeHumanForeground
}

/** One top-level window reported by the native helper. */
export interface NativeWindowInfo {
  readonly hwnd: string
  readonly title: string
  readonly process: string
  readonly pid?: number
  readonly exePath?: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minimized: boolean
}

/** One stream lifecycle state event emitted by the WGC native helper. */
export interface NativeStreamStateEvent {
  readonly streamId: string
  readonly state: 'streaming' | 'minimized' | 'closed'
  readonly hwnd?: string
  readonly title?: string
  readonly process?: string
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly message?: string
}

/** Result of one foreground activation attempt. */
export interface NativeForegroundResult {
  readonly ok: boolean
  readonly targetHwnd?: string
  readonly foregroundHwnd?: string
}

interface PendingRequestWaiter {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * Spawns and manages the persistent native Windows DXGI/WGC streaming capture & SendInput executable.
 */
export class NativeVisionBackend implements VisionBackend {
  backendName: 'dxgi' | 'gdi' | 'mock' = 'dxgi'
  screenWidth = 1920
  screenHeight = 1080

  private readonly binaryPath: string
  private readonly spawnArgs: readonly string[]
  private child: ChildProcessWithoutNullStreams | null = null
  private rl: Interface | null = null
  private readyPromise: Promise<void> | null = null
  private disposed = false

  private readonly frameListeners = new Set<(frame: VisionFrame) => void>()
  private readonly metricsListeners = new Set<(metrics: VisionMetrics) => void>()
  private readonly errorListeners = new Set<(message: string) => void>()
  private readonly stateListeners = new Set<(event: NativeStreamStateEvent) => void>()
  private readonly humanInputListeners = new Set<(event: NativeHumanInputEvent) => void>()
  private readonly pendingActions = new Map<string, PendingActionWaiter>()
  private readonly pendingRequests = new Map<string, PendingRequestWaiter>()
  private requestSeq = 0
  private currentControlEpoch = 0

  constructor(explicitBinaryPath?: string, options: { readonly mode?: 'dxgi' | 'wgc-window' } = {}) {
    this.binaryPath = resolveNativeVisionBinary(explicitBinaryPath)
    this.spawnArgs = options.mode === 'wgc-window' ? ['--wgc-window'] : []
  }

  /** Ensure the native helper process is running and has reported `ready`. */
  async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new RealtimeError('NativeVisionBackend has already been disposed', 'NATIVE_ENGINE_FAILED')
    }
    if (this.readyPromise !== null) {
      await this.readyPromise
      return
    }
    this.readyPromise = this.spawnProcess()
    try {
      await this.readyPromise
    } catch (error: unknown) {
      this.readyPromise = null
      throw error
    }
  }

  async start(config: VisionStreamConfig): Promise<void> {
    await this.ensureStarted()
    this.writeCommand({
      cmd: 'start',
      target: config.target,
      ...config.streamMode !== undefined ? { streamMode: config.streamMode } : {},
      ...config.streamId !== undefined ? { streamId: config.streamId } : {},
      ...config.hwnd !== undefined ? { hwnd: config.hwnd } : {},
      ...config.windowTitle !== undefined ? { windowTitle: config.windowTitle } : {},
      minIntervalMs: config.minIntervalMs,
      maxIntervalMs: config.maxIntervalMs,
      minEmitGapMs: config.minEmitGapMs,
      diffThreshold: config.diffThreshold,
      blockDiffThreshold: config.blockDiffThreshold,
      jpegQuality: config.jpegQuality,
      maxWidth: config.maxWidth,
      keepaliveMs: config.keepaliveMs,
      forceInitial: config.forceInitial,
      ...config.thumbWidth !== undefined ? { thumbWidth: config.thumbWidth } : {},
      ...config.thumbQuality !== undefined ? { thumbQuality: config.thumbQuality } : {},
      ...config.thumbIntervalMs !== undefined ? { thumbIntervalMs: config.thumbIntervalMs } : {},
    })
  }

  /** Update adaptive sampling parameters of the running stream without resetting seq/filter state. */
  tune(partial: Partial<Pick<VisionStreamConfig, 'minIntervalMs' | 'maxIntervalMs' | 'minEmitGapMs' | 'diffThreshold' | 'keepaliveMs' | 'thumbIntervalMs'>>): void {
    if (this.child === null || this.child.killed || !this.child.stdin.writable) return
    const payload: Record<string, unknown> = { cmd: 'tune' }
    for (const key of ['minIntervalMs', 'maxIntervalMs', 'minEmitGapMs', 'diffThreshold', 'keepaliveMs', 'thumbIntervalMs'] as const) {
      const value = partial[key]
      if (value !== undefined) payload[key] = value
    }
    this.writeCommand(payload)
  }

  /** Ask the native helper for the current top-level window catalog. */
  async listWindows(timeoutMs: number = 4000): Promise<NativeWindowInfo[]> {
    await this.ensureStarted()
    const requestId = `winlist-${++this.requestSeq}`
    return new Promise<NativeWindowInfo[]>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        rejectPromise(new RealtimeError('Native window listing timed out', 'NATIVE_ENGINE_FAILED'))
      }, timeoutMs)
      this.pendingRequests.set(requestId, { resolve: (value) => resolvePromise(value as NativeWindowInfo[]), reject: rejectPromise, timer })
      try {
        this.writeCommand({ cmd: 'listWindows', requestId })
      } catch (error: unknown) {
        clearTimeout(timer)
        this.pendingRequests.delete(requestId)
        rejectPromise(error instanceof Error ? error : new RealtimeError(String(error), 'NATIVE_ENGINE_FAILED'))
      }
    })
  }

  /** Ask the native helper to bring a window to the foreground and report whether it succeeded. */
  async ensureForeground(target: { readonly hwnd?: string; readonly title?: string }, timeoutMs: number = 3000): Promise<NativeForegroundResult> {
    await this.ensureStarted()
    const requestId = `fg-${++this.requestSeq}`
    return new Promise<NativeForegroundResult>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        rejectPromise(new RealtimeError('Native foreground activation timed out', 'NATIVE_ENGINE_FAILED'))
      }, timeoutMs)
      this.pendingRequests.set(requestId, { resolve: (value) => resolvePromise(value as NativeForegroundResult), reject: rejectPromise, timer })
      try {
        this.writeCommand({
          cmd: 'ensureForeground',
          id: requestId,
          ...target.hwnd !== undefined ? { hwnd: target.hwnd } : {},
          ...target.title !== undefined ? { windowTitle: target.title } : {},
        })
      } catch (error: unknown) {
        clearTimeout(timer)
        this.pendingRequests.delete(requestId)
        rejectPromise(error instanceof Error ? error : new RealtimeError(String(error), 'NATIVE_ENGINE_FAILED'))
      }
    })
  }

  onState(listener: (event: NativeStreamStateEvent) => void): () => void {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  /** Subscribe to scoped non-injected input observations from the native helper. */
  onHumanInput(listener: (event: NativeHumanInputEvent) => void): () => void {
    this.humanInputListeners.add(listener)
    return () => { this.humanInputListeners.delete(listener) }
  }

  /** Return the latest native input epoch used to reject stale actions. */
  controlEpoch(): number {
    return this.currentControlEpoch
  }

  /** Enable or disable native low-level input observation for this stream. */
  async watchHumanInput(enabled: boolean): Promise<void> {
    await this.ensureStarted()
    this.writeCommand({ cmd: 'watch_human_input', enabled })
  }

  async stop(): Promise<void> {
    if (this.child === null || this.child.killed) return
    this.writeCommand({ cmd: 'stop' })
  }

  async snapshot(zoom?: ZoomRequest): Promise<void> {
    await this.ensureStarted()
    if (!zoom) return this.writeCommand({ cmd: 'snapshot' })
    const { regions, ...reference } = zoom
    const payload: Record<string, unknown> = { cmd: 'snapshot', ...reference }
    // The native JSON reader uses indexed fields for a bounded batch.
    for (const [index, region] of regions.entries()) {
      for (const [key, value] of Object.entries(region)) payload[`${key}${index}`] = value
    }
    this.writeCommand(payload)
  }

  async executeAction(
    id: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>,
    space?: ActionCoordinateSpace,
    options: { readonly requireForeground?: boolean; readonly controlEpoch?: number } = {},
  ): Promise<VisionActionExecutionResult> {
    await this.ensureStarted()
    return new Promise<VisionActionExecutionResult>((resolvePromise, rejectPromise) => {
      const timeoutMs = action.op === 'wait'
        ? action.ms + 5000
        : action.op === 'stroke' || action.op === 'drag'
          ? (action.durationMs ?? (action.op === 'stroke' ? 4500 : 3000)) + 6000
          : 10000
      const timer = setTimeout(() => {
        this.pendingActions.delete(id)
        rejectPromise(new RealtimeError(`Native action "${id}" (${action.op}) timed out`, 'ACTION_FAILED'))
      }, timeoutMs)

      this.pendingActions.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      })

      try {
        const payload = action.op === 'stroke'
          ? {
            op: 'stroke',
            points: action.points.map(point => `${point.x},${point.y}`).join(' '),
            ...action.durationMs !== undefined ? { durationMs: action.durationMs } : {},
          }
          : action
        this.writeCommand({
          cmd: 'action',
          id,
          ...payload,
          ...space?.refWidth !== undefined ? { refWidth: space.refWidth } : {},
          ...space?.refHeight !== undefined ? { refHeight: space.refHeight } : {},
          ...options.requireForeground === true ? { requireForeground: true } : {},
          ...options.controlEpoch !== undefined ? { controlEpoch: options.controlEpoch } : {},
        })
      } catch (error: unknown) {
        clearTimeout(timer)
        this.pendingActions.delete(id)
        rejectPromise(error instanceof Error ? error : new RealtimeError(String(error), 'ACTION_FAILED'))
      }
    })
  }

  onFrame(listener: (frame: VisionFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => { this.frameListeners.delete(listener) }
  }

  onMetrics(listener: (metrics: VisionMetrics) => void): () => void {
    this.metricsListeners.add(listener)
    return () => { this.metricsListeners.delete(listener) }
  }

  onError(listener: (message: string) => void): () => void {
    this.errorListeners.add(listener)
    return () => { this.errorListeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const [id, waiter] of this.pendingActions) {
      clearTimeout(waiter.timer)
      waiter.reject(new RealtimeError(`Action "${id}" cancelled during shutdown`, 'EXECUTION_INTERRUPTED'))
    }
    this.pendingActions.clear()
    for (const [id, waiter] of this.pendingRequests) {
      clearTimeout(waiter.timer)
      waiter.reject(new RealtimeError(`Request "${id}" cancelled during shutdown`, 'EXECUTION_INTERRUPTED'))
    }
    this.pendingRequests.clear()

    const proc = this.child
    this.child = null
    this.readyPromise = null
    if (this.rl !== null) {
      this.rl.close()
      this.rl = null
    }
    if (proc === null || proc.exitCode !== null) return

    await new Promise<void>((resolveExit) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolveExit()
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill()
        } catch (_killErr) {
          // Process already exited.
        }
        done()
      }, 600)
      proc.once('exit', () => {
        clearTimeout(killTimer)
        done()
      })
      try {
        proc.stdin.write('{"cmd":"quit"}\n')
        proc.stdin.end()
      } catch (_stdinErr) {
        try {
          proc.kill()
        } catch (_killErr2) {
          // Ignore.
        }
        clearTimeout(killTimer)
        done()
      }
    })
  }

  private writeCommand(payload: Record<string, unknown>): void {
    if (this.child === null || this.child.killed || !this.child.stdin.writable) {
      throw new RealtimeError('Native vision process is not running', 'NATIVE_ENGINE_FAILED')
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private spawnProcess(): Promise<void> {
    return new Promise<void>((resolveReady, rejectReady) => {
      let settledReady = false
      const proc = spawn(this.binaryPath, [...this.spawnArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.child = proc

      const startupTimer = setTimeout(() => {
        if (settledReady) return
        settledReady = true
        try {
          proc.kill()
        } catch (_killErr) {
          // Ignore.
        }
        rejectReady(new RealtimeError('Timed out waiting for realtime-vision.exe ready event', 'NATIVE_ENGINE_FAILED'))
      }, 8000)

      proc.once('error', (err) => {
        clearTimeout(startupTimer)
        if (!settledReady) {
          settledReady = true
          rejectReady(new RealtimeError(`Failed to spawn realtime-vision.exe: ${err.message}`, 'NATIVE_ENGINE_FAILED', { cause: err }))
        }
        this.emitError(`Native vision spawn error: ${err.message}`)
      })

      proc.stderr.on('data', (chunk: Buffer) => {
        const msg = chunk.toString('utf8').trim()
        if (msg.length > 0) this.emitError(msg)
      })

      const rl = createInterface({ input: proc.stdout })
      this.rl = rl

      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (trimmed.length === 0) return
        let ev: NativeEventPayload
        try {
          ev = JSON.parse(trimmed) as NativeEventPayload
        } catch (_parseErr) {
          return
        }

        if (ev.event === 'ready') {
          this.backendName = ev.backend === 'gdi' ? 'gdi' : 'dxgi'
          this.screenWidth = ev.screenWidth ?? 1920
          this.screenHeight = ev.screenHeight ?? 1080
          this.currentControlEpoch = ev.epoch ?? this.currentControlEpoch
          if (!settledReady) {
            settledReady = true
            clearTimeout(startupTimer)
            resolveReady()
          }
          return
        }

        if (ev.event === 'frame' && typeof ev.jpegBase64 === 'string') {
          const frame: VisionFrame = {
            ...ev.zoom !== undefined ? { zoom: ev.zoom } : {},
            seq: ev.seq ?? 0,
            tMs: ev.tMs ?? Date.now(),
            width: ev.width ?? this.screenWidth,
            height: ev.height ?? this.screenHeight,
            srcX: ev.srcX ?? 0,
            srcY: ev.srcY ?? 0,
            srcW: ev.srcW ?? this.screenWidth,
            srcH: ev.srcH ?? this.screenHeight,
            dirtyRatio: ev.dirtyRatio ?? 0,
            changedBlockRatio: ev.changedBlockRatio ?? 0,
            meanAbsDiff: ev.meanAbsDiff ?? 0,
            changedBlocks: ev.changedBlocks ?? 0,
            totalBlocks: ev.totalBlocks ?? 576,
            motionRate: ev.motionRate ?? 0,
            adaptiveFps: ev.adaptiveFps ?? 2,
            jpegBytes: ev.jpegBytes ?? 0,
            reason: ev.reason ?? 'motion',
            jpegBase64: ev.jpegBase64,
            ...ev.streamId !== undefined ? { streamId: ev.streamId } : {},
            ...ev.thumbBase64 !== undefined && ev.thumbBase64.length > 0 ? { thumbBase64: ev.thumbBase64 } : {},
          }
          for (const listener of this.frameListeners) {
            try {
              listener(frame)
            } catch (_listenerErr) {
              // Keep stream alive even if a listener throws.
            }
          }
          return
        }

        if (ev.event === 'human_input_watch') {
          this.currentControlEpoch = ev.epoch ?? this.currentControlEpoch
          return
        }

        if (ev.event === 'human_input' && typeof ev.kind === 'string') {
          this.currentControlEpoch = ev.epoch ?? this.currentControlEpoch
          const input: NativeHumanInputEvent = {
            kind: ev.kind,
            tMs: ev.tMs ?? Date.now(),
            epoch: ev.epoch ?? this.currentControlEpoch,
            scope: ev.scope ?? 'desktop',
            ...ev.streamId !== undefined ? { streamId: ev.streamId } : {},
            ...ev.button !== undefined ? { button: ev.button } : {},
            ...ev.key !== undefined ? { key: ev.key } : {},
            ...ev.detail !== undefined ? { detail: ev.detail } : {},
            ...ev.x !== undefined ? { x: ev.x } : {},
            ...ev.y !== undefined ? { y: ev.y } : {},
            ...ev.agentUi !== undefined ? { agentUi: ev.agentUi } : {},
            ...ev.fgHwnd !== undefined || ev.fgPid !== undefined || ev.fgProcess !== undefined || ev.fgTitle !== undefined
              ? {
                  foreground: {
                    ...ev.fgHwnd !== undefined ? { hwnd: ev.fgHwnd } : {},
                    ...ev.fgPid !== undefined ? { pid: ev.fgPid } : {},
                    ...ev.fgProcess !== undefined ? { process: ev.fgProcess } : {},
                    ...ev.fgTitle !== undefined ? { title: ev.fgTitle } : {},
                  },
                }
              : {},
          }
          for (const listener of this.humanInputListeners) {
            try { listener(input) } catch { /* one listener must not break input observation */ }
          }
          return
        }

        if (ev.event === 'stream_state' && typeof ev.state === 'string') {
          const stateEvent: NativeStreamStateEvent = {
            streamId: ev.streamId ?? '',
            state: ev.state,
            ...ev.hwnd !== undefined ? { hwnd: ev.hwnd } : {},
            ...ev.title !== undefined ? { title: ev.title } : {},
            ...ev.process !== undefined ? { process: ev.process } : {},
            ...ev.bounds !== undefined ? { bounds: ev.bounds } : {},
            ...ev.message !== undefined ? { message: ev.message } : {},
          }
          for (const listener of this.stateListeners) {
            try { listener(stateEvent) } catch { /* ignore */ }
          }
          return
        }

        if (ev.event === 'window_list' && typeof ev.requestId === 'string') {
          const waiter = this.pendingRequests.get(ev.requestId)
          if (waiter !== undefined) {
            this.pendingRequests.delete(ev.requestId)
            clearTimeout(waiter.timer)
            waiter.resolve(Array.isArray(ev.windows) ? ev.windows : [])
          }
          return
        }

        if (ev.event === 'foreground_result' && typeof ev.id === 'string') {
          const waiter = this.pendingRequests.get(ev.id)
          if (waiter !== undefined) {
            this.pendingRequests.delete(ev.id)
            clearTimeout(waiter.timer)
            waiter.resolve({
              ok: ev.ok === true,
              ...ev.targetHwnd !== undefined ? { targetHwnd: ev.targetHwnd } : {},
              ...ev.foregroundHwnd !== undefined ? { foregroundHwnd: ev.foregroundHwnd } : {},
            })
          }
          return
        }

        if (ev.event === 'metrics') {
          const metrics: VisionMetrics = {
            tMs: ev.tMs ?? Date.now(),
            backend: ev.backend === 'gdi' ? 'gdi' : 'dxgi',
            captured: ev.captured ?? 0,
            droppedStatic: ev.droppedStatic ?? 0,
            emitted: ev.emitted ?? 0,
            motionRate: ev.motionRate ?? 0,
            adaptiveFps: ev.adaptiveFps ?? 1.67,
          }
          for (const listener of this.metricsListeners) {
            try {
              listener(metrics)
            } catch (_metricsErr) {
              // Ignore listener errors.
            }
          }
          return
        }

        if (ev.event === 'action_done' && typeof ev.id === 'string') {
          this.currentControlEpoch = ev.epoch ?? this.currentControlEpoch
          const waiter = this.pendingActions.get(ev.id)
          if (waiter !== undefined) {
            this.pendingActions.delete(ev.id)
            clearTimeout(waiter.timer)
            waiter.resolve({
              id: ev.id,
              op: ev.op ?? 'click',
              ...ev.inputBlockReason !== undefined ? { inputBlockReason: ev.inputBlockReason } : {},
              ok: ev.ok === true,
              tMs: ev.tMs ?? Date.now(),
              ...ev.pxX !== undefined ? { pxX: ev.pxX } : {},
              ...ev.pxY !== undefined ? { pxY: ev.pxY } : {},
              ...ev.actualX !== undefined ? { actualX: ev.actualX } : {},
              ...ev.actualY !== undefined ? { actualY: ev.actualY } : {},
              ...ev.fgTitle !== undefined ? { fgTitle: ev.fgTitle } : {},
              ...ev.fgProcess !== undefined ? { fgProcess: ev.fgProcess } : {},
              ...ev.hitTitle !== undefined ? { hitTitle: ev.hitTitle } : {},
              ...ev.hitProcess !== undefined ? { hitProcess: ev.hitProcess } : {},
              ...ev.error !== undefined ? { error: ev.error } : {},
            })
          }
          return
        }

        if (ev.event === 'error' && typeof ev.message === 'string') {
          this.emitError(ev.message)
        }
      })

      proc.once('exit', (code) => {
        clearTimeout(startupTimer)
        if (!settledReady) {
          settledReady = true
          rejectReady(new RealtimeError(`realtime-vision.exe exited prematurely with code ${String(code)}`, 'NATIVE_ENGINE_FAILED'))
        }
        if (this.child === proc) {
          this.child = null
          this.readyPromise = null
        }
        for (const [id, waiter] of this.pendingActions) {
          clearTimeout(waiter.timer)
          waiter.reject(new RealtimeError(`Native vision process exited before completing action "${id}"`, 'NATIVE_ENGINE_FAILED'))
        }
        this.pendingActions.clear()
        for (const [id, waiter] of this.pendingRequests) {
          clearTimeout(waiter.timer)
          waiter.reject(new RealtimeError(`Native vision process exited before answering request "${id}"`, 'NATIVE_ENGINE_FAILED'))
        }
        this.pendingRequests.clear()
      })
    })
  }

  private emitError(message: string): void {
    for (const listener of this.errorListeners) {
      try {
        listener(message)
      } catch (_errListener) {
        // Ignore.
      }
    }
  }
}

/** Evaluation output of the pure-TypeScript classic motion & adaptive FPS filter. */
export interface FilterEvaluation {
  readonly shouldEmit: boolean
  readonly reason: FrameEmitReason | 'dropped'
  readonly changedBlocks: number
  readonly totalBlocks: number
  readonly changedBlockRatio: number
  readonly meanAbsDiff: number
  readonly motionRate: number
  readonly targetIntervalMs: number
  readonly adaptiveFps: number
}

/**
 * Pure-TypeScript mirror of the native 32x18 luma block-diff & adaptive FPS controller.
 * Used both for deterministic unit tests and for mock/synthetic vision stream fixtures.
 */
export class AdaptiveMotionFilter {
  private readonly cfg: VisionStreamConfig
  private lastEmittedGrid: Uint8Array | null = null
  private prevSampleGrid: Uint8Array | null = null
  private motionEma = 0
  private wasMoving = false
  private lastEmitAtMs = -Infinity
  private postActionBoostUntilMs = 0

  constructor(config: Partial<VisionStreamConfig> = {}) {
    this.cfg = { ...DEFAULT_STREAM_CONFIG, ...config }
  }

  /** Signal that an input action just executed so sampling ramps up for immediate visual feedback. */
  notifyActionExecuted(nowMs: number, boostDurationMs: number = 1500): void {
    this.postActionBoostUntilMs = Math.max(this.postActionBoostUntilMs, nowMs + boostDurationMs)
  }

  /** Reset filter state for a fresh stream. */
  reset(): void {
    this.lastEmittedGrid = null
    this.prevSampleGrid = null
    this.motionEma = 0
    this.wasMoving = false
    this.lastEmitAtMs = -Infinity
    this.postActionBoostUntilMs = 0
  }

  /** Evaluate one incoming luma grid (length e.g. 576) and dirty ratio at timestamp `nowMs`. */
  evaluate(grid: Uint8Array, dirtyRatio: number, nowMs: number, forceSnapshot: boolean = false): FilterEvaluation {
    const totalBlocks = grid.length
    let changedFromEmit = totalBlocks
    let meanAbsDiff = 1
    if (this.lastEmittedGrid !== null && this.lastEmittedGrid.length === totalBlocks) {
      changedFromEmit = 0
      let sumAbs = 0
      for (let i = 0; i < totalBlocks; i += 1) {
        const d = Math.abs((grid[i] ?? 0) - (this.lastEmittedGrid[i] ?? 0))
        sumAbs += d
        if (d >= this.cfg.blockDiffThreshold) changedFromEmit += 1
      }
      meanAbsDiff = totalBlocks > 0 ? sumAbs / (totalBlocks * 255) : 0
    }
    const changedBlockRatio = totalBlocks > 0 ? changedFromEmit / totalBlocks : 0

    let velocityRatio = changedBlockRatio
    if (this.prevSampleGrid !== null && this.prevSampleGrid.length === totalBlocks) {
      let changedFromPrev = 0
      for (let i = 0; i < totalBlocks; i += 1) {
        const d = Math.abs((grid[i] ?? 0) - (this.prevSampleGrid[i] ?? 0))
        if (d >= this.cfg.blockDiffThreshold) changedFromPrev += 1
      }
      velocityRatio = totalBlocks > 0 ? changedFromPrev / totalBlocks : 0
    }

    const instantMotion = Math.max(velocityRatio, dirtyRatio * 0.5)
    this.motionEma = 0.65 * this.motionEma + 0.35 * instantMotion

    const inBoost = nowMs < this.postActionBoostUntilMs
    let targetIntervalMs = this.cfg.maxIntervalMs
    if (inBoost || this.motionEma >= 0.04) {
      targetIntervalMs = this.cfg.minIntervalMs
    } else if (this.motionEma >= 0.015) {
      targetIntervalMs = Math.min(this.cfg.maxIntervalMs, Math.max(this.cfg.minIntervalMs, 125))
    } else if (this.motionEma >= 0.004) {
      targetIntervalMs = Math.min(this.cfg.maxIntervalMs, Math.max(this.cfg.minIntervalMs, 250))
    }
    const adaptiveFps = Math.round((1000 / Math.max(1, targetIntervalMs)) * 100) / 100

    let shouldEmit = false
    let reason: FrameEmitReason | 'dropped' = 'dropped'
    const elapsedSinceEmit = nowMs - this.lastEmitAtMs

    if (forceSnapshot) {
      shouldEmit = true
      reason = 'snapshot'
    } else if (this.cfg.forceInitial && this.lastEmittedGrid === null) {
      shouldEmit = true
      reason = 'initial'
    } else if (changedBlockRatio >= this.cfg.diffThreshold && elapsedSinceEmit >= this.cfg.minEmitGapMs) {
      shouldEmit = true
      reason = 'motion'
    } else if (
      this.wasMoving &&
      velocityRatio < 0.004 &&
      changedBlockRatio >= this.cfg.diffThreshold * 0.5 &&
      elapsedSinceEmit >= this.cfg.minEmitGapMs
    ) {
      shouldEmit = true
      reason = 'settled'
    } else if (this.cfg.keepaliveMs > 0 && elapsedSinceEmit >= this.cfg.keepaliveMs) {
      shouldEmit = true
      reason = 'keepalive'
    }

    this.wasMoving = velocityRatio >= 0.015
    this.prevSampleGrid = new Uint8Array(grid)
    if (shouldEmit) {
      this.lastEmittedGrid = new Uint8Array(grid)
      this.lastEmitAtMs = nowMs
    }

    return {
      shouldEmit,
      reason,
      changedBlocks: changedFromEmit,
      totalBlocks,
      changedBlockRatio,
      meanAbsDiff,
      motionRate: this.motionEma,
      targetIntervalMs,
      adaptiveFps,
    }
  }
}

/** Deterministic mock backend for unit & integration tests (supports scripted frame injection and action capture). */
export class MockVisionBackend implements VisionBackend {
  readonly backendName = 'mock' as const
  readonly screenWidth = 1280
  readonly screenHeight = 720
  running = false
  lastConfig: VisionStreamConfig | null = null
  /** Optional scripted frame pushed when snapshot() is called (for standalone realtime_look tests). */
  autoSnapshotFrame: (Partial<VisionFrame> & { readonly jpegBase64: string }) | null = null
  readonly executedActions: Array<{
    readonly id: string
    readonly action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>
    readonly space?: ActionCoordinateSpace
    readonly atMs: number
  }> = []

  private readonly frameListeners = new Set<(frame: VisionFrame) => void>()
  private readonly metricsListeners = new Set<(metrics: VisionMetrics) => void>()
  private readonly errorListeners = new Set<(message: string) => void>()
  private readonly filter = new AdaptiveMotionFilter()
  private seq = 0

  async start(config: VisionStreamConfig): Promise<void> {
    this.running = true
    this.lastConfig = config
    this.filter.reset()
  }

  async stop(): Promise<void> {
    this.running = false
  }

  async snapshot(): Promise<void> {
    const pending = this.autoSnapshotFrame
    if (pending !== null) this.pushFrame({ ...pending, reason: 'snapshot' })
  }

  async executeAction(
    id: string,
    action: Exclude<VisionAction, { readonly op: 'done' | 'skip' }>,
    space?: ActionCoordinateSpace,
  ): Promise<VisionActionExecutionResult> {
    const atMs = Date.now()
    this.executedActions.push({ id, action, ...space !== undefined ? { space } : {}, atMs })
    this.filter.notifyActionExecuted(atMs)
    if (action.op === 'wait') {
      await new Promise<void>(resolveWait => setTimeout(resolveWait, Math.min(action.ms, 20)))
    }
    return { id, op: action.op, ok: true, tMs: Date.now() }
  }

  /** Push a pre-filtered keyframe directly to listeners. */
  pushFrame(partial: Partial<VisionFrame> & { readonly jpegBase64: string }): VisionFrame {
    this.seq += 1
    const frame: VisionFrame = {
      seq: partial.seq ?? this.seq,
      tMs: partial.tMs ?? Date.now(),
      width: partial.width ?? this.screenWidth,
      height: partial.height ?? this.screenHeight,
      srcX: partial.srcX ?? 0,
      srcY: partial.srcY ?? 0,
      srcW: partial.srcW ?? this.screenWidth,
      srcH: partial.srcH ?? this.screenHeight,
      dirtyRatio: partial.dirtyRatio ?? 0.08,
      changedBlockRatio: partial.changedBlockRatio ?? 0.08,
      meanAbsDiff: partial.meanAbsDiff ?? 0.05,
      changedBlocks: partial.changedBlocks ?? 46,
      totalBlocks: partial.totalBlocks ?? 576,
      motionRate: partial.motionRate ?? 0.06,
      adaptiveFps: partial.adaptiveFps ?? 15,
      jpegBytes: partial.jpegBytes ?? Math.floor((partial.jpegBase64.length * 3) / 4),
      reason: partial.reason ?? 'motion',
      jpegBase64: partial.jpegBase64,
      ...partial.streamId !== undefined ? { streamId: partial.streamId } : {},
      ...partial.thumbBase64 !== undefined ? { thumbBase64: partial.thumbBase64 } : {},
    }
    for (const listener of this.frameListeners) listener(frame)
    return frame
  }

  onFrame(listener: (frame: VisionFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => { this.frameListeners.delete(listener) }
  }

  onMetrics(listener: (metrics: VisionMetrics) => void): () => void {
    this.metricsListeners.add(listener)
    return () => { this.metricsListeners.delete(listener) }
  }

  onError(listener: (message: string) => void): () => void {
    this.errorListeners.add(listener)
    return () => { this.errorListeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    this.running = false
    this.frameListeners.clear()
    this.metricsListeners.clear()
    this.errorListeners.clear()
  }
}
