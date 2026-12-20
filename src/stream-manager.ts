/**
 * StreamManager (v2 observation layer): owns all monitored streams of one realtime session.
 *
 * - Window streams use the native WGC single-window helper (`realtime-vision.exe --wgc-window`),
 *   one helper process per stream, each with its own ring buffer and lifecycle state.
 * - The desktop stream reuses the existing whole-screen DXGI helper.
 * - Frames are re-timestamped onto one session-relative monotonic clock (`frameTMs`) so
 *   asynchronous Jev triggers from different streams can be merged and sorted deterministically.
 *
 * @module @deepseek-ai/dsh-realtime-agent/stream-manager
 */
import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'
import type {
  FrameEmitReason,
  FrameSrcRect,
  RealtimeLookFrame,
  RealtimeLookResult,
  StreamBounds,
  StreamDesc,
  StreamFrame,
  StreamLifecycleState,
  StreamScope,
  SnapshotFrame,
  VisionBackend,
  VisionFrame,
  VisionStreamConfig,
  ZoomRequest,
  ZoomResult,
} from './types.ts'
import { RealtimeError } from './types.ts'
import {
  NativeVisionBackend,
  type NativeForegroundResult,
  type NativeHumanInputEvent,
  type NativeStreamStateEvent,
  type NativeWindowInfo,
} from './vision-backend.ts'

/** Optional extended capabilities implemented by native stream backends. */
export interface StreamBackend extends VisionBackend {
  executeAction(
    id: string,
    action: Exclude<import('./types.ts').VisionAction, { readonly op: 'done' | 'skip' }>,
    space?: import('./types.ts').ActionCoordinateSpace,
    options?: { readonly requireForeground?: boolean; readonly controlEpoch?: number },
  ): Promise<import('./types.ts').VisionActionExecutionResult>
  tune?(partial: Partial<Pick<VisionStreamConfig, 'minIntervalMs' | 'maxIntervalMs' | 'minEmitGapMs' | 'diffThreshold' | 'keepaliveMs' | 'thumbIntervalMs'>>): void
  listWindows?(timeoutMs?: number): Promise<NativeWindowInfo[]>
  ensureForeground?(target: { readonly hwnd?: string; readonly title?: string }, timeoutMs?: number): Promise<NativeForegroundResult>
  onState?(listener: (event: NativeStreamStateEvent) => void): () => void
  onHumanInput?(listener: (event: NativeHumanInputEvent) => void): () => void
  watchHumanInput?(enabled: boolean): Promise<void>
  controlEpoch?(): number
}

/** Factory used by StreamManager to create one backend per stream (replaceable in tests). */
export interface StreamBackendFactory {
  createWindowBackend(streamId: string): StreamBackend
  createDesktopBackend(): StreamBackend
  createCatalogBackend?(): StreamBackend
}

/** Default factory: one native helper process per stream. */
export function createNativeStreamBackendFactory(binaryPath?: string): StreamBackendFactory {
  return {
    createWindowBackend: () => new NativeVisionBackend(binaryPath, { mode: 'wgc-window' }),
    createDesktopBackend: () => new NativeVisionBackend(binaryPath, { mode: 'dxgi' }),
    createCatalogBackend: () => new NativeVisionBackend(binaryPath, { mode: 'wgc-window' }),
  }
}

/** Events emitted by StreamManager for logging / session coordination. */
export type StreamManagerEvent =
  | { readonly type: 'added'; readonly stream: StreamDesc }
  | { readonly type: 'removed'; readonly stream: StreamDesc; readonly reason: string }
  | { readonly type: 'state'; readonly stream: StreamDesc; readonly previousState: StreamLifecycleState; readonly message?: string }
  | { readonly type: 'error'; readonly stream: StreamDesc; readonly message: string }

export interface StreamManagerOptions {
  readonly binaryPath?: string
  /** Base stream tuning (adaptive intervals, JPEG quality, thumbnails). */
  readonly baseConfig: VisionStreamConfig
  readonly maxStreams?: number
  readonly ringCapacity?: number
  readonly createBackend?: StreamBackendFactory
  readonly nowMs?: () => number
  readonly onFrame?: (stream: StreamDesc, frame: StreamFrame) => void
  readonly onEvent?: (event: StreamManagerEvent) => void
  readonly onHumanInput?: (stream: StreamDesc, event: NativeHumanInputEvent) => void
}

interface ManagedStream {
  desc: StreamDesc
  readonly scope: StreamScope
  readonly backend: StreamBackend
  readonly frames: StreamFrame[]
  readonly snapshotWaiters: Set<(frame: StreamFrame | null, zoom?: ZoomResult) => void>
  readonly disposeFns: Array<() => void>
  firstFrameWaiters: Array<{ resolve: (frame: StreamFrame | null) => void }>
  nativeOffset?: number
  lastFrameTMs: number
  lastThumbBase64?: string
  paused: boolean
  suspended: boolean
  config?: VisionStreamConfig
  seenFirstFrame: boolean
  stateMessage?: string
}

export interface FrameClipSelection {
  readonly entries: ReadonlyArray<{ readonly frame: StreamFrame; readonly tOffsetMs: number }>
  readonly referenceMs: number
  readonly spanMs: number
}

/**
 * Pure chronological frame selection shared by look requests and packet building.
 * Frames are sorted by (frameTMs, seq) ascending and deduped by (streamId, seq).
 */
export function selectFramesFromRing(
  frames: readonly StreamFrame[],
  options: {
    readonly nowMs: number
    readonly windowMs: number
    readonly maxFrames: number
    readonly endTMs?: number
    readonly afterSeq?: number
    readonly includeLatestIfOld?: boolean
  },
): FrameClipSelection {
  const seen = new Set<string>()
  let candidates = [...frames]
    .filter(frame => options.afterSeq === undefined || frame.seq > options.afterSeq)
    .sort((a, b) => (a.frameTMs - b.frameTMs) || (a.seq - b.seq))
  const endTMs = options.endTMs
  if (endTMs !== undefined) candidates = candidates.filter(frame => frame.frameTMs <= endTMs + 1)
  const deduped: StreamFrame[] = []
  for (const frame of candidates) {
    const key = `${frame.streamId}:${frame.seq}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(frame)
  }
  const referenceMs = endTMs ?? Math.max(options.nowMs, deduped[deduped.length - 1]?.frameTMs ?? options.nowMs)
  const windowStart = referenceMs - Math.max(0, options.windowMs)
  let picked = deduped.filter(frame => frame.frameTMs >= windowStart && frame.frameTMs <= referenceMs + 1)
  if (picked.length === 0 && (options.includeLatestIfOld ?? true) && deduped.length > 0) {
    picked = [deduped[deduped.length - 1]!]
  }
  const limit = Math.max(1, Math.floor(options.maxFrames))
  if (picked.length > limit) {
    if (limit === 1) {
      picked = [picked[picked.length - 1]!]
    } else {
      const indices = new Set<number>()
      for (let i = 0; i < limit; i += 1) indices.add(Math.round((i * (picked.length - 1)) / (limit - 1)))
      picked = [...indices].sort((a, b) => a - b).map(idx => picked[idx]!)
    }
  }
  const reference = picked[picked.length - 1]?.frameTMs ?? referenceMs
  const entries = picked.map(frame => ({ frame, tOffsetMs: frame.frameTMs - reference }))
  const spanMs = entries.length >= 2
    ? entries[entries.length - 1]!.frame.frameTMs - entries[0]!.frame.frameTMs
    : 0
  return { entries, referenceMs: reference, spanMs }
}

function cloneDesc(desc: StreamDesc): StreamDesc {
  return { ...desc, bounds: { ...desc.bounds } }
}

function isDesktopWindowBounds(bounds: StreamBounds): boolean {
  return Number.isFinite(bounds.width) && bounds.width > 0 && Number.isFinite(bounds.height) && bounds.height > 0
}

/** Owns all streams of one realtime session. */
export class StreamManager {
  private readonly options: StreamManagerOptions
  private readonly factory: StreamBackendFactory
  private readonly streams = new Map<string, ManagedStream>()
  private readonly t0 = performance.now()
  private readonly maxStreams: number
  private readonly ringCapacity: number
  private windowSeq = 0
  private catalogBackend: StreamBackend | null = null
  private disposed = false

  constructor(options: StreamManagerOptions) {
    this.options = options
    this.factory = options.createBackend ?? createNativeStreamBackendFactory(options.binaryPath)
    this.maxStreams = options.maxStreams ?? 5
    this.ringCapacity = options.ringCapacity ?? 24
  }

  /** Session-relative monotonic clock in ms (shared by all streams). */
  nowMs(): number {
    if (this.options.nowMs !== undefined) return Math.round(this.options.nowMs())
    return Math.round(performance.now() - this.t0)
  }

  setFrameListener(listener: (stream: StreamDesc, frame: StreamFrame) => void): void {
    ;(this.options as { onFrame?: (stream: StreamDesc, frame: StreamFrame) => void }).onFrame = listener
  }

  listStreams(): StreamDesc[] {
    return [...this.streams.values()].map(managed => cloneDesc(managed.desc))
  }

  getStream(streamId: string): StreamDesc | undefined {
    const managed = this.streams.get(streamId)
    return managed === undefined ? undefined : cloneDesc(managed.desc)
  }

  getDesktopStream(): StreamDesc | undefined {
    for (const managed of this.streams.values()) {
      if (managed.scope === 'desktop') return cloneDesc(managed.desc)
    }
    return undefined
  }

  hasStream(streamId: string): boolean {
    return this.streams.has(streamId)
  }

  /** Frames currently retained for a stream (oldest -> newest). */
  getFrames(streamId: string): readonly StreamFrame[] {
    return this.streams.get(streamId)?.frames ?? []
  }

  getLatestFrame(streamId: string): StreamFrame | undefined {
    const frames = this.streams.get(streamId)?.frames
    return frames === undefined || frames.length === 0 ? undefined : frames[frames.length - 1]
  }

  getLatestThumb(streamId: string): string | undefined {
    return this.streams.get(streamId)?.lastThumbBase64
  }

  /** Native backend of one stream (used by ActionRouter for native fallback / desktop actions). */
  getBackend(streamId: string): StreamBackend | undefined {
    return this.streams.get(streamId)?.backend
  }

  /** Ask the native helper for the current top-level window catalog. */
  async listWindows(): Promise<NativeWindowInfo[]> {
    let backend: StreamBackend | undefined
    for (const managed of this.streams.values()) {
      if (typeof managed.backend.listWindows === 'function') {
        backend = managed.backend
        break
      }
    }
    if (backend === undefined) {
      if (this.catalogBackend === null) {
        this.catalogBackend = this.factory.createCatalogBackend?.() ?? this.factory.createWindowBackend('catalog')
      }
      backend = this.catalogBackend
    }
    if (typeof backend.listWindows !== 'function') return []
    try {
      return await backend.listWindows()
    } catch {
      return []
    }
  }

  /** Add one WGC window stream, resolving the target window by hwnd or title substring. */
  async addWindowStream(query: { readonly title?: string; readonly hwnd?: string }): Promise<StreamDesc> {
    if (this.disposed) throw new RealtimeError('StreamManager has been disposed', 'REALTIME_DISABLED')
    const title = query.title?.trim() ?? ''
    const hwnd = query.hwnd?.trim() ?? ''
    if (title.length === 0 && hwnd.length === 0) {
      throw new RealtimeError('addWindowStream requires a window title or hwnd', 'INVALID_ARGUMENTS')
    }
    for (const managed of this.streams.values()) {
      if (managed.scope !== 'window') continue
      if (hwnd.length > 0 && managed.desc.hwnd === hwnd) return cloneDesc(managed.desc)
      if (hwnd.length === 0 && title.length > 0 && managed.desc.sourceQuery === title) return cloneDesc(managed.desc)
    }
    if (this.streams.size >= this.maxStreams) {
      throw new RealtimeError(`Maximum simultaneous streams (${this.maxStreams}) reached; remove a stream first.`, 'INVALID_ARGUMENTS')
    }

    const streamId = `win-${++this.windowSeq}`
    const backend = this.factory.createWindowBackend(streamId)
    const desc: StreamDesc = {
      streamId,
      scope: 'window',
      title: title.length > 0 ? title : `window ${hwnd}`,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      state: 'starting',
      fps: 0,
      lastSeq: 0,
      ...hwnd.length > 0 ? { hwnd } : {},
      sourceQuery: title.length > 0 ? title : hwnd,
    }
    const managed = this.registerStream(desc, backend)
    const startConfig: VisionStreamConfig = {
      ...this.options.baseConfig,
      target: 'window',
      streamMode: 'wgc-window',
      streamId,
      ...hwnd.length > 0 ? { hwnd } : {},
      ...title.length > 0 ? { windowTitle: title } : {},
      thumbWidth: this.options.baseConfig.thumbWidth ?? 320,
      thumbQuality: this.options.baseConfig.thumbQuality ?? 45,
      thumbIntervalMs: this.options.baseConfig.thumbIntervalMs ?? 250,
    }
    managed.config = startConfig

    try {
      await backend.start(startConfig)
      await this.watchHumanInput(streamId, true)
    } catch (error: unknown) {
      await this.removeStream(streamId, 'start_failed')
      const message = error instanceof Error ? error.message : String(error)
      throw new RealtimeError(`Failed to start WGC window stream: ${message}`, 'NATIVE_ENGINE_FAILED')
    }

    const ready = await this.waitForFirstFrame(managed, 5000)
    if (ready === null || managed.desc.state === 'closed' || managed.desc.state === 'minimized' || managed.desc.state === 'starting') {
      const detail = managed.stateMessage ?? (managed.desc.state === 'minimized'
        ? 'target window is minimized'
        : managed.desc.state === 'closed'
          ? 'window not found or closed'
          : 'no WGC frame arrived within timeout')
      let available: string[] = []
      try {
        available = (await this.listWindows()).filter(w => !w.minimized).map(w => `${w.title} [${w.process}]`)
      } catch { /* best effort */ }
      await this.removeStream(streamId, 'window_not_available')
      throw new RealtimeError(
        `Unable to capture window "${title || hwnd}": ${detail}${available.length > 0 ? `; available windows: ${available.slice(0, 15).join(' | ')}` : ''}`,
        'INVALID_ARGUMENTS',
      )
    }
    this.emit({ type: 'added', stream: cloneDesc(managed.desc) })
    return cloneDesc(managed.desc)
  }

  /** Add (or return) the single whole-screen DXGI desktop stream. */
  async addDesktopStream(): Promise<StreamDesc> {
    if (this.disposed) throw new RealtimeError('StreamManager has been disposed', 'REALTIME_DISABLED')
    const existing = this.getDesktopStream()
    if (existing !== undefined) return existing
    if (this.streams.size >= this.maxStreams) {
      throw new RealtimeError(`Maximum simultaneous streams (${this.maxStreams}) reached; remove a stream first.`, 'INVALID_ARGUMENTS')
    }
    const streamId = 'desktop'
    const backend = this.factory.createDesktopBackend()
    const desc: StreamDesc = {
      streamId,
      scope: 'desktop',
      title: 'Desktop',
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      state: 'starting',
      fps: 0,
      lastSeq: 0,
      sourceQuery: 'desktop',
    }
    const managed = this.registerStream(desc, backend)
    const startConfig: VisionStreamConfig = {
      ...this.options.baseConfig,
      target: 'screen',
      streamMode: 'dxgi',
      streamId,
      thumbWidth: this.options.baseConfig.thumbWidth ?? 320,
      thumbQuality: this.options.baseConfig.thumbQuality ?? 45,
      thumbIntervalMs: this.options.baseConfig.thumbIntervalMs ?? 250,
    }
    managed.config = startConfig
    try {
      await backend.start(startConfig)
      await this.watchHumanInput(streamId, true)
    } catch (error: unknown) {
      await this.removeStream(streamId, 'start_failed')
      const message = error instanceof Error ? error.message : String(error)
      throw new RealtimeError(`Failed to start desktop stream: ${message}`, 'NATIVE_ENGINE_FAILED')
    }
    const ready = await this.waitForFirstFrame(managed, 5000)
    if (ready === null) {
      await this.removeStream(streamId, 'desktop_start_timeout')
      throw new RealtimeError('Desktop stream produced no initial frame within timeout', 'NATIVE_ENGINE_FAILED')
    }
    if (!isDesktopWindowBounds(managed.desc.bounds)) {
      managed.desc.bounds = { x: 0, y: 0, width: backend.screenWidth, height: backend.screenHeight }
    }
    this.emit({ type: 'added', stream: cloneDesc(managed.desc) })
    return cloneDesc(managed.desc)
  }

  /** Stop and remove one stream. */
  async removeStream(streamId: string, reason: string = 'removed'): Promise<boolean> {
    const managed = this.streams.get(streamId)
    if (managed === undefined) return false
    this.streams.delete(streamId)
    for (const dispose of managed.disposeFns) {
      try { dispose() } catch { /* ignore */ }
    }
    managed.disposeFns.length = 0
    for (const wake of [...managed.snapshotWaiters]) wake(null)
    managed.snapshotWaiters.clear()
    for (const waiter of managed.firstFrameWaiters) waiter.resolve(null)
    managed.firstFrameWaiters = []
    try { await managed.backend.stop() } catch { /* ignore */ }
    try { await managed.backend.dispose() } catch { /* ignore */ }
    this.emit({ type: 'removed', stream: cloneDesc(managed.desc), reason })
    return true
  }

  /** Request a fresh snapshot frame from one stream's backend and wait for it (null on timeout). */
  async requestSnapshot(streamId: string, timeoutMs: number = 500, zoom?: ZoomRequest): Promise<SnapshotFrame | null> {
    const managed = this.streams.get(streamId)
    if (managed === undefined) return null
    return new Promise<SnapshotFrame | null>((resolvePromise) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        managed.snapshotWaiters.delete(wake)
        resolvePromise(null)
      }, Math.max(1, timeoutMs))
      const wake = (frame: StreamFrame | null, result?: ZoomResult) => {
        if (settled) return
        if (frame !== null && zoom !== undefined && zoom.zoomId !== result?.zoomId) return
        settled = true
        clearTimeout(timer)
        managed.snapshotWaiters.delete(wake)
        // Never retain detail images in the shared chronological ring.
        resolvePromise(frame && zoom ? { ...frame, zoom: result } : frame)
      }
      managed.snapshotWaiters.add(wake)
      try {
        void managed.backend.snapshot(zoom).catch(() => wake(null))
      } catch {
        wake(null)
      }
    })
  }

  /**
   * Return a chronological frame clip for a look request. When `fresh` is true, a snapshot is
   * requested first so a static screen still yields a current frame.
   */
  async look(streamId: string, options: { readonly count?: number; readonly spanMs?: number; readonly fresh?: boolean; readonly afterSeq?: number } = {}): Promise<{
    readonly clip: FrameClipSelection
    readonly latest?: StreamFrame
  }> {
    const managed = this.streams.get(streamId)
    if (managed === undefined) throw new RealtimeError(`Unknown streamId "${streamId}"`, 'INVALID_ARGUMENTS')
    const count = Math.max(1, Math.min(12, Math.round(options.count ?? 6)))
    const spanMs = Math.max(50, Math.min(10000, Math.round(options.spanMs ?? 1000)))
    if ((options.fresh ?? true) && typeof managed.backend.snapshot === 'function') {
      await this.requestSnapshot(streamId, 450)
    }
    const nowMs = this.nowMs()
    const clip = selectFramesFromRing(managed.frames, {
      nowMs,
      windowMs: spanMs,
      maxFrames: count,
      ...options.afterSeq !== undefined ? { afterSeq: Math.floor(options.afterSeq) } : {},
      includeLatestIfOld: true,
    })
    const latest = managed.frames[managed.frames.length - 1]
    return { clip, ...latest !== undefined ? { latest } : {} }
  }

  /** Build a RealtimeLookResult with saved image attachments (shared by realtime_look tool). */
  async buildLookResult(
    streamId: string,
    options: { readonly count?: number; readonly spanMs?: number; readonly fresh?: boolean; readonly afterSeq?: number },
    saveAttachment: (frame: StreamFrame, index: number) => Promise<RealtimeLookFrame['attachment'] | undefined>,
  ): Promise<RealtimeLookResult> {
    const { clip, latest } = await this.look(streamId, options)
    const frames: RealtimeLookFrame[] = []
    for (let idx = 0; idx < clip.entries.length; idx += 1) {
      const entry = clip.entries[idx]!
      const attachment = await saveAttachment(entry.frame, idx)
      frames.push({
        seq: entry.frame.seq,
        tOffsetMs: entry.tOffsetMs,
        width: entry.frame.width,
        height: entry.frame.height,
        changedBlockRatio: entry.frame.changedBlockRatio,
        reason: entry.frame.reason,
        streamId: entry.frame.streamId,
        frameTMs: entry.frame.frameTMs,
        ...attachment !== undefined ? { attachment } : {},
      })
    }
    if (frames.length === 0 || latest === undefined) {
      return {
        ok: false,
        source: 'session',
        fresh: options.fresh ?? true,
        frameCount: 0,
        spanMs: 0,
        latestWidth: 0,
        latestHeight: 0,
        frames: [],
        streamId,
        message: 'No frames available for this look request.',
      }
    }
    return {
      ok: true,
      source: 'session',
      fresh: options.fresh ?? true,
      frameCount: frames.length,
      spanMs: clip.spanMs,
      latestWidth: latest.width,
      latestHeight: latest.height,
      frames,
      streamId,
    }
  }

  /** Return the current native input epoch for one stream. */
  controlEpoch(streamId: string): number {
    const backend = this.streams.get(streamId)?.backend
    return typeof backend?.controlEpoch === 'function' ? backend.controlEpoch() : 0
  }

  /** Enable or disable native input observation for one stream. */
  async watchHumanInput(streamId: string, enabled: boolean): Promise<void> {
    const backend = this.streams.get(streamId)?.backend
    if (typeof backend?.watchHumanInput === 'function') await backend.watchHumanInput(enabled)
  }

  /** Pause: keep capturing at a much lower rate (cards stay visible). Resume restores base tuning. */
  setPaused(paused: boolean): void {
    const base = this.options.baseConfig
    for (const managed of this.streams.values()) {
      if (managed.paused === paused) continue
      managed.paused = paused
      if (typeof managed.backend.tune !== 'function') continue
      try {
        if (paused) {
          const slowMin = Math.max(450, base.minIntervalMs)
          managed.backend.tune({
            minIntervalMs: slowMin,
            maxIntervalMs: Math.max(slowMin, 1500, base.maxIntervalMs),
            minEmitGapMs: Math.max(450, base.minEmitGapMs),
          })
        } else {
          managed.backend.tune({
            minIntervalMs: base.minIntervalMs,
            maxIntervalMs: base.maxIntervalMs,
            minEmitGapMs: base.minEmitGapMs,
          })
        }
      } catch { /* tuning is best effort */ }
    }
  }

  /** Forward foreground activation request to the stream's native backend (mocks assume success). */
  async ensureForeground(streamId: string): Promise<NativeForegroundResult> {
    const managed = this.streams.get(streamId)
    if (managed === undefined) return { ok: false }
    if (typeof managed.backend.ensureForeground !== 'function') return { ok: true }
    try {
      return await managed.backend.ensureForeground({
        ...managed.desc.hwnd !== undefined ? { hwnd: managed.desc.hwnd } : {},
        ...managed.desc.title.length > 0 ? { title: managed.desc.title } : {},
      })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'error', stream: cloneDesc(managed.desc), message: `ensureForeground failed: ${message}` })
      return { ok: false }
    }
  }

  /** Forward foreground activation for an explicit target window (FOCUS_WINDOW / OPEN_APP). */
  async focusWindow(streamId: string, target: { readonly hwnd?: string; readonly title?: string }): Promise<NativeForegroundResult> {
    const managed = this.streams.get(streamId)
    if (managed === undefined) return { ok: false }
    if (typeof managed.backend.ensureForeground !== 'function') return { ok: true }
    try {
      return await managed.backend.ensureForeground({
        ...target.hwnd !== undefined ? { hwnd: target.hwnd } : {},
        ...target.title !== undefined ? { title: target.title } : {},
      })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'error', stream: cloneDesc(managed.desc), message: `focusWindow failed: ${message}` })
      return { ok: false }
    }
  }

  /** Stop capture and human-input observation on every stream while keeping registrations for resume. */
  async suspend(): Promise<void> {
    if (this.disposed) return
    for (const managed of this.streams.values()) {
      if (managed.suspended) continue
      managed.suspended = true
      try { await this.watchHumanInput(managed.desc.streamId, false) } catch { /* best effort */ }
      try { await managed.backend.stop() } catch { /* best effort */ }
    }
  }

  /** Restart capture and human-input observation for streams suspended by {@link suspend}. */
  async resume(): Promise<void> {
    if (this.disposed) return
    for (const managed of this.streams.values()) {
      if (!managed.suspended) continue
      managed.suspended = false
      const config = managed.config
      if (config === undefined) continue
      try {
        managed.seenFirstFrame = false
        await managed.backend.start(config)
        await this.watchHumanInput(managed.desc.streamId, true)
        if (typeof managed.backend.snapshot === 'function') void managed.backend.snapshot().catch(() => undefined)
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        this.emit({ type: 'error', stream: cloneDesc(managed.desc), message: `resume stream failed: ${message}` })
      }
    }
  }

  /** Stop and dispose every stream. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const ids = [...this.streams.keys()]
    for (const id of ids) await this.removeStream(id, 'session_stopped')
    if (this.catalogBackend !== null) {
      const backend = this.catalogBackend
      this.catalogBackend = null
      try { await backend.dispose() } catch { /* ignore */ }
    }
  }

  private registerStream(desc: StreamDesc, backend: StreamBackend): ManagedStream {
    const managed: ManagedStream = {
      desc,
      scope: desc.scope,
      backend,
      frames: [],
      snapshotWaiters: new Set(),
      disposeFns: [],
      firstFrameWaiters: [],
      lastFrameTMs: -1,
      paused: false,
      suspended: false,
      seenFirstFrame: false,
    }
    this.streams.set(desc.streamId, managed)
    managed.disposeFns.push(backend.onFrame((frame) => { this.handleBackendFrame(managed, frame) }))
    managed.disposeFns.push(backend.onMetrics((metrics) => {
      if (managed.desc.state === 'closed') return
      managed.desc.fps = metrics.adaptiveFps
    }))
    managed.disposeFns.push(backend.onError((message) => {
      this.emit({ type: 'error', stream: cloneDesc(managed.desc), message })
    }))
    if (typeof backend.onState === 'function') {
      managed.disposeFns.push(backend.onState((event) => { this.handleBackendState(managed, event) }))
    }
    if (typeof backend.onHumanInput === 'function') {
      managed.disposeFns.push(backend.onHumanInput((event) => {
        if (this.streams.get(managed.desc.streamId) !== managed) return
        try {
          this.options.onHumanInput?.(cloneDesc(managed.desc), event)
        } catch { /* input observation must continue after listener failures */ }
      }))
    }
    return managed
  }

  private handleBackendFrame(managed: ManagedStream, frame: VisionFrame): void {
    if (this.streams.get(managed.desc.streamId) !== managed) return
    const now = this.nowMs()
    if (managed.nativeOffset === undefined) managed.nativeOffset = frame.tMs - now
    let frameTMs = Math.max(0, Math.round(frame.tMs - managed.nativeOffset))
    if (frameTMs < managed.lastFrameTMs) frameTMs = managed.lastFrameTMs
    managed.lastFrameTMs = frameTMs
    const srcRect: FrameSrcRect = { x: frame.srcX, y: frame.srcY, w: frame.srcW, h: frame.srcH }
    const streamFrame: StreamFrame = {
      streamId: managed.desc.streamId,
      seq: frame.seq,
      frameTMs,
      width: frame.width,
      height: frame.height,
      srcRect,
      changedBlockRatio: frame.changedBlockRatio,
      reason: frame.reason as FrameEmitReason,
      jpegBase64: frame.jpegBase64,
      ...frame.thumbBase64 !== undefined ? { thumbBase64: frame.thumbBase64 } : {},
      ...frame.adaptiveFps !== undefined ? { adaptiveFps: frame.adaptiveFps } : {},
      capturedAtWallMs: Date.now(),
    }
    if (streamFrame.thumbBase64 !== undefined && streamFrame.thumbBase64.length > 0) {
      managed.lastThumbBase64 = streamFrame.thumbBase64
    }
    managed.frames.push(streamFrame)
    while (managed.frames.length > this.ringCapacity) managed.frames.shift()

    const desc = managed.desc
    desc.lastSeq = frame.seq
    desc.lastFrameTMs = frameTMs
    desc.lastChangedBlockRatio = frame.changedBlockRatio
    if (frame.adaptiveFps !== undefined) desc.fps = frame.adaptiveFps
    if (desc.state === 'starting') desc.state = 'streaming'
    else if (desc.state === 'minimized' && !this.isIconicState()) desc.state = 'streaming'
    if (srcRect.w > 0 && srcRect.h > 0) {
      desc.bounds = { x: srcRect.x, y: srcRect.y, width: srcRect.w, height: srcRect.h }
    }
    if (!managed.seenFirstFrame) {
      managed.seenFirstFrame = true
      const waiters = managed.firstFrameWaiters
      managed.firstFrameWaiters = []
      for (const waiter of waiters) waiter.resolve(streamFrame)
    }
    if (streamFrame.reason === 'snapshot' && managed.snapshotWaiters.size > 0) {
      for (const wake of [...managed.snapshotWaiters]) wake(streamFrame, frame.zoom)
    }
    try {
      this.options.onFrame?.(cloneDesc(desc), streamFrame)
    } catch { /* listener errors must not break capture */ }
  }

  private isIconicState(): boolean {
    return false
  }

  private handleBackendState(managed: ManagedStream, event: NativeStreamStateEvent): void {
    if (this.streams.get(managed.desc.streamId) !== managed) return
    const desc = managed.desc
    const previousState = desc.state
    let changed = false
    if (event.state !== previousState) {
      desc.state = event.state
      changed = true
    }
    if (event.title !== undefined && event.title.length > 0 && event.title !== desc.title) {
      desc.title = event.title
      changed = true
    }
    if (event.process !== undefined && event.process.length > 0 && event.process !== desc.process) {
      desc.process = event.process
      changed = true
    }
    if (event.hwnd !== undefined && event.hwnd.length > 0 && event.hwnd !== desc.hwnd) {
      desc.hwnd = event.hwnd
      changed = true
    }
    if (event.bounds !== undefined && event.bounds.width > 0 && event.bounds.height > 0) {
      const b = desc.bounds
      if (b.x !== event.bounds.x || b.y !== event.bounds.y || b.width !== event.bounds.width || b.height !== event.bounds.height) {
        desc.bounds = { ...event.bounds }
        changed = true
      }
    }
    const message = event.message ?? (event.state === 'closed' ? 'window closed' : undefined)
    if (message !== undefined) managed.stateMessage = message
    if (changed) {
      if (event.state === 'streaming' && previousState === 'starting') {
        // Initial streaming state: frames will follow; keep waiting for the first frame.
      }
      this.emit({
        type: 'state',
        stream: cloneDesc(desc),
        previousState,
        ...message !== undefined ? { message } : {},
      })
    }
    if ((event.state === 'closed' || event.state === 'minimized') && !managed.seenFirstFrame) {
      const waiters = managed.firstFrameWaiters
      managed.firstFrameWaiters = []
      for (const waiter of waiters) waiter.resolve(null)
    }
  }

  private waitForFirstFrame(managed: ManagedStream, timeoutMs: number): Promise<StreamFrame | null> {
    if (managed.seenFirstFrame) return Promise.resolve(managed.frames[managed.frames.length - 1] ?? null)
    if (managed.desc.state === 'closed' || managed.desc.state === 'minimized') return Promise.resolve(null)
    return new Promise<StreamFrame | null>((resolvePromise) => {
      let settled = false
      const waiter = {
        resolve: (frame: StreamFrame | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolvePromise(frame)
        },
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const idx = managed.firstFrameWaiters.indexOf(waiter)
        if (idx >= 0) managed.firstFrameWaiters.splice(idx, 1)
        resolvePromise(null)
      }, Math.max(1, timeoutMs))
      managed.firstFrameWaiters.push(waiter)
    })
  }

  private emit(event: StreamManagerEvent): void {
    try { this.options.onEvent?.(event) } catch { /* ignore */ }
  }
}

/** Convert base64 JPEG to raw bytes length (for logging). */
export function jpegBytesFromBase64(base64: string): number {
  return Math.floor((base64.length * 3) / 4)
}

/** Utility used by logs/tests. */
export function streamFrameSummary(frame: StreamFrame): Record<string, unknown> {
  return {
    streamId: frame.streamId,
    seq: frame.seq,
    frameTMs: frame.frameTMs,
    width: frame.width,
    height: frame.height,
    reason: frame.reason,
    jpegBytes: Buffer.byteLength(frame.jpegBase64, 'base64'),
  }
}
