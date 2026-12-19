/**
 * Streaming voice input providers for the duplex realtime agent.
 *
 * Normalizes local System.Speech dictation and external WebSocket ASR services
 * into `VoiceStreamEvent` values consumed by `VoiceRouter`.
 *
 * @module @deepseek-ai/dsh-realtime-agent/voice-stream
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { VoiceInputSource } from './voice-input.ts'
import { WindowsVoiceInput } from './voice-input.ts'
import type { VoiceStreamEvent } from './voice-router.ts'
import type { RealtimeVoiceConfig } from './types.ts'

/** Callbacks consumed by a {@link VoiceStreamProvider}. */
export interface VoiceStreamHandlers {
  readonly onReady?: (detail: string) => void
  readonly onEvent: (event: VoiceStreamEvent) => void
  readonly onError?: (message: string) => void
}

/** Streaming voice transport abstraction. */
export interface VoiceStreamProvider {
  start(handlers: VoiceStreamHandlers): void
  stop(): void
}

/** Decoded message from a WebSocket ASR server. */
export type VoiceStreamFrameParse =
  | { readonly kind: 'event'; readonly event: VoiceStreamEvent }
  | { readonly kind: 'ready'; readonly detail: string }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ignore' }

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Parse one text JSON frame from a WebSocket streaming ASR service.
 * @param data - string, ArrayBuffer, or typed-array payload.
 * @returns normalized event, ready/error signal, or ignore.
 */
export function parseVoiceStreamFrame(data: unknown): VoiceStreamFrameParse {
  let text: string
  if (typeof data === 'string') text = data
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data)
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data)
  else return { kind: 'ignore' }
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { kind: 'ignore' } }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { kind: 'ignore' }
  const record = raw as Record<string, unknown>
  const tMs = finiteNumber(record.tMs)
  switch (record.type) {
    case 'ready':
      return { kind: 'ready', detail: typeof record.detail === 'string' ? record.detail : 'ws-asr' }
    case 'vad_start':
      return { kind: 'event', event: { type: 'vad_start', ...(tMs !== undefined ? { tMs } : {}) } }
    case 'vad_end':
      return { kind: 'event', event: { type: 'vad_end', ...(tMs !== undefined ? { tMs } : {}) } }
    case 'interim':
      if (typeof record.text !== 'string') return { kind: 'ignore' }
      return { kind: 'event', event: { type: 'interim', text: record.text, ...(tMs !== undefined ? { tMs } : {}) } }
    case 'final':
      if (typeof record.text !== 'string') return { kind: 'ignore' }
      return { kind: 'event', event: { type: 'final', text: record.text, ...(tMs !== undefined ? { tMs } : {}) } }
    case 'error':
      return { kind: 'error', message: typeof record.message === 'string' ? record.message : 'voice stream error' }
    default:
      return { kind: 'ignore' }
  }
}

/** Options for {@link SystemSpeechVoiceStream}. */
export interface SystemSpeechVoiceStreamOptions {
  /** Recognizer culture, e.g. zh-CN. */
  readonly culture: string
  /** Optional pre-built legacy voice source. */
  readonly source?: VoiceInputSource
  /** Optional legacy voice source factory. */
  readonly sourceFactory?: () => VoiceInputSource
}

/**
 * Local Windows System.Speech provider implementing the streaming event contract.
 */
export class SystemSpeechVoiceStream implements VoiceStreamProvider {
  private readonly options: SystemSpeechVoiceStreamOptions
  private source: VoiceInputSource | undefined

  /** @param options - recognizer culture and optional source injection. */
  constructor(options: SystemSpeechVoiceStreamOptions) {
    this.options = options
  }

  /**
   * Start the underlying dictation source and map bridge callbacks to stream events.
   * @param handlers - event, ready, and error handlers.
   */
  start(handlers: VoiceStreamHandlers): void {
    if (this.source !== undefined) return
    const source = this.options.source ?? this.options.sourceFactory?.() ?? new WindowsVoiceInput({ culture: this.options.culture })
    this.source = source
    source.start({
      onReady: (culture) => {
        if (this.source === source) handlers.onReady?.(`system-speech:${culture}`)
      },
      onSpeechStart: () => {
        if (this.source === source) handlers.onEvent({ type: 'vad_start' })
      },
      onInterim: (text) => {
        if (this.source === source) handlers.onEvent({ type: 'interim', text })
      },
      onSpeech: (text) => {
        if (this.source === source) handlers.onEvent({ type: 'final', text })
      },
      onSpeechEnd: () => {
        if (this.source === source) handlers.onEvent({ type: 'vad_end' })
      },
      onError: (message) => {
        if (this.source === source) handlers.onError?.(message)
      },
    })
  }

  /** Stop the underlying dictation source. */
  stop(): void {
    const source = this.source
    this.source = undefined
    if (source === undefined) return
    try { source.stop() } catch { /* source shutdown is best effort */ }
  }
}

/** Minimal WebSocket shape used by {@link WebSocketVoiceStream}. */
export interface VoiceSocketLike {
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null
  close(code?: number, reason?: string): void
}

/** Creates a WebSocket-like connection for a URL. */
export type VoiceSocketFactory = (url: string) => VoiceSocketLike

function wrapWebSocket(url: string): VoiceSocketLike {
  const socket = new WebSocket(url)
  const adapter: VoiceSocketLike = {
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    close: (code, reason) => {
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      socket.close(code, reason)
    },
  }
  socket.onopen = () => { adapter.onopen?.({}) }
  socket.onmessage = (event) => { adapter.onmessage?.({ data: event.data }) }
  socket.onerror = (event) => { adapter.onerror?.(event) }
  socket.onclose = (event) => { adapter.onclose?.({ code: event.code, reason: event.reason }) }
  return adapter
}

/** Options for {@link WebSocketVoiceStream}. */
export interface WebSocketVoiceStreamOptions {
  /** WebSocket ASR server URL. */
  readonly wsUrl: string
  /** Reconnect delay after disconnect, in ms; 0 disables reconnecting. */
  readonly reconnectMs?: number
  /** Optional WebSocket factory for tests or custom transports. */
  readonly createSocket?: VoiceSocketFactory
}

/**
 * WebSocket streaming ASR client. The local service owns microphone capture and
 * pushes JSON events (`ready`, `vad_start`, `interim`, `final`, `vad_end`, `error`).
 */
export class WebSocketVoiceStream implements VoiceStreamProvider {
  private readonly options: WebSocketVoiceStreamOptions
  private handlers: VoiceStreamHandlers | undefined
  private socket: VoiceSocketLike | undefined
  private stopped = true
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null

  /** @param options - server URL, reconnect delay, and optional socket factory. */
  constructor(options: WebSocketVoiceStreamOptions) {
    this.options = options
  }

  /**
   * Connect to the ASR service and forward parsed frames as voice stream events.
   * @param handlers - event, ready, and error handlers.
   */
  start(handlers: VoiceStreamHandlers): void {
    this.stop()
    this.stopped = false
    this.handlers = handlers
    this.connect()
  }

  /** Close the connection and cancel any scheduled reconnect. */
  stop(): void {
    this.stopped = true
    this.handlers = undefined
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const socket = this.socket
    this.socket = undefined
    if (socket === undefined) return
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try { socket.close() } catch { /* closing an already closed socket is best effort */ }
  }

  private connect(): void {
    if (this.stopped || this.handlers === undefined) return
    const handlers = this.handlers
    let socket: VoiceSocketLike
    try {
      const factory = this.options.createSocket ?? wrapWebSocket
      socket = factory(this.options.wsUrl)
    } catch (error: unknown) {
      handlers.onError?.(error instanceof Error ? error.message : String(error))
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      handlers.onReady?.(this.options.wsUrl)
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket) return
      const parsed = parseVoiceStreamFrame(event.data)
      if (parsed.kind === 'event') handlers.onEvent(parsed.event)
      else if (parsed.kind === 'ready') handlers.onReady?.(parsed.detail)
      else if (parsed.kind === 'error') handlers.onError?.(parsed.message)
    }
    socket.onerror = () => {
      if (this.socket !== socket) return
      handlers.onError?.('ws-asr connection error')
    }
    socket.onclose = (event) => {
      if (this.socket !== socket) return
      this.socket = undefined
      if (this.stopped) return
      const detail = [
        event.code !== undefined ? `code ${event.code}` : '',
        event.reason !== undefined && event.reason.length > 0 ? event.reason : '',
      ].filter(part => part.length > 0).join(' ')
      handlers.onError?.(detail.length > 0 ? `ws-asr closed (${detail})` : 'ws-asr closed')
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.handlers === undefined) return
    const reconnectMs = this.options.reconnectMs ?? 1000
    if (reconnectMs <= 0) return
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, reconnectMs)
  }
}

/** Construction options for {@link createVoiceStreamProvider}. */
export interface VoiceStreamProviderOptions {
  /** Optional legacy System.Speech source factory. */
  readonly sourceFactory?: () => VoiceInputSource
  /** Optional WebSocket factory. */
  readonly createSocket?: VoiceSocketFactory
  /** Optional host speech-to-text service for the dsh-speech provider. */
  readonly speechToText?: SpeechServiceLike
  /** Optional microphone process factory for the dsh-speech provider. */
  readonly spawnMic?: () => MicProcessLike
}

/**
 * Build the configured streaming voice provider.
 * @param config - voice configuration selecting provider, culture, URL, and reconnect delay.
 * @param options - optional transport factories for tests or custom deployments.
 * @returns configured streaming voice provider.
 */
export function createVoiceStreamProvider(
  config: RealtimeVoiceConfig,
  options: VoiceStreamProviderOptions = {},
): VoiceStreamProvider {
  if (config.provider === 'ws-asr') {
    return new WebSocketVoiceStream({
      wsUrl: config.wsUrl,
      reconnectMs: config.wsReconnectMs,
      ...(options.createSocket !== undefined ? { createSocket: options.createSocket } : {}),
    })
  }
  if (config.provider === 'dsh-speech' && options.speechToText !== undefined) {
    return new DshSpeechVoiceStream({
      speechToText: options.speechToText,
      ...(options.spawnMic !== undefined ? { spawnMic: options.spawnMic } : {}),
    })
  }
  return new SystemSpeechVoiceStream({
    culture: config.culture,
    ...(options.sourceFactory !== undefined ? { sourceFactory: options.sourceFactory } : {}),
  })
}

/** Minimal structural view of the DSH speech-to-text service (`ctx.speechToText`). */
export interface SpeechServiceLike {
  resolve(request: { readonly audio: Uint8Array; readonly providerId?: string; readonly language?: string }): unknown
  transcribe(spec: unknown, signal: AbortSignal): Promise<{ readonly text: string }>
}

/** Minimal microphone child-process shape used by {@link DshSpeechVoiceStream}. */
export interface MicProcessLike {
  readonly stdout: {
    setEncoding?(encoding: string): unknown
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  } | null
  readonly stderr?: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  readonly stdin?: { end(): unknown } | null
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  kill(): unknown
}

/** Options for {@link DshSpeechVoiceStream}. */
export interface DshSpeechVoiceStreamOptions {
  /** Host speech-to-text service (cloud DeepSeek ASR or local SenseVoice via DSH voice-input bundle). */
  readonly speechToText: SpeechServiceLike
  /** Optional microphone process factory; defaults to bundled `realtime-mic.exe`. */
  readonly spawnMic?: () => MicProcessLike
  /** Clock returning milliseconds for VAD timing; defaults to `Date.now`. */
  readonly nowMs?: () => number
  /** RMS threshold (0..1) that starts/extends a speech segment. Default 0.015. */
  readonly speechRmsThreshold?: number
  /** Silence duration that finalizes a speech segment, in ms. Default 550. */
  readonly silenceMs?: number
  /** Maximum segment duration before forced finalization, in ms. Default 4000. */
  readonly maxSegmentMs?: number
  /** Minimum spacing between partial interim transcriptions, in ms. Default 800. */
  readonly partialIntervalMs?: number
}

function micBinaryCandidates(explicit?: string): string[] {
  if (explicit !== undefined && explicit.length > 0) return [explicit]
  const here = dirname(fileURLToPath(import.meta.url))
  return [
    join(here, 'bin', 'realtime-mic.exe'),
    join(here, 'bin', 'win32-x64', 'realtime-mic.exe'),
    resolve(here, '..', 'bin', 'realtime-mic.exe'),
    resolve(here, '..', 'bin', 'win32-x64', 'realtime-mic.exe'),
    resolve(here, '..', 'native', 'bin', 'win32-x64', 'realtime-mic.exe'),
    resolve(here, '..', '..', 'native', 'bin', 'win32-x64', 'realtime-mic.exe'),
  ]
}

/**
 * Locate the bundled microphone PCM capture executable.
 * @param explicit - Optional explicit executable path.
 * @returns first existing executable path.
 */
export function resolveMicBinaryPath(explicit?: string): string {
  const candidates = micBinaryCandidates(explicit)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`realtime-mic.exe not found (checked: ${candidates.join(', ')})`)
}

function spawnDefaultMic(): MicProcessLike {
  const binary = resolveMicBinaryPath()
  return spawn(binary, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

function encodeWavPcm16(pcm: Uint8Array, sampleRate = 16000, channels = 1): Uint8Array {
  const bytesPerSample = 2
  const dataSize = pcm.byteLength
  const wav = new Uint8Array(44 + dataSize)
  const view = new DataView(wav.buffer)
  const writeAscii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) wav[offset + index] = text.charCodeAt(index)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataSize, true)
  wav.set(pcm, 44)
  return wav
}

function pcmRms(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.byteLength / 2)
  if (samples === 0) return 0
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let sum = 0
  for (let index = 0; index < samples; index += 1) {
    const value = view.getInt16(index * 2, true) / 32768
    sum += value * value
  }
  return Math.sqrt(sum / samples)
}

/**
 * Host-side microphone capture + DSH speech-to-text provider (cloud ASR or local SenseVoice).
 */
export class DshSpeechVoiceStream implements VoiceStreamProvider {
  private readonly options: DshSpeechVoiceStreamOptions
  private readonly nowMs: () => number
  private readonly speechRmsThreshold: number
  private readonly silenceMs: number
  private readonly maxSegmentMs: number
  private readonly partialIntervalMs: number
  private handlers: VoiceStreamHandlers | undefined
  private process: MicProcessLike | undefined
  private stopped = true
  private readBuffer = ''
  private active = false
  private generation = 0
  private chunks: Buffer[] = []
  private segmentStartedAt = 0
  private lastVoiceAt = 0
  private lastPartialAt = 0
  private partialInFlight = false
  private lastEmittedInterim = ''
  private lifetime = new AbortController()

  /** @param options - speech service, mic process factory, clock, and VAD timing parameters. */
  constructor(options: DshSpeechVoiceStreamOptions) {
    this.options = options
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.speechRmsThreshold = options.speechRmsThreshold ?? 0.015
    this.silenceMs = options.silenceMs ?? 550
    this.maxSegmentMs = options.maxSegmentMs ?? 4000
    this.partialIntervalMs = options.partialIntervalMs ?? 800
  }

  /**
   * Start microphone capture and stream VAD, interim, and final events.
   * @param handlers - event, ready, and error handlers.
   */
  start(handlers: VoiceStreamHandlers): void {
    if (!this.stopped) return
    this.stopped = false
    this.handlers = handlers
    this.lifetime = new AbortController()
    this.generation = 0
    this.active = false
    this.chunks = []
    this.readBuffer = ''
    this.lastEmittedInterim = ''
    let child: MicProcessLike
    try {
      child = (this.options.spawnMic ?? spawnDefaultMic)()
    } catch (error: unknown) {
      this.stopped = true
      this.handlers = undefined
      handlers.onError?.(error instanceof Error ? error.message : String(error))
      return
    }
    this.process = child
    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => {
      if (this.process !== child) return
      this.onStdout(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${typeof chunk === 'string' ? chunk : chunk.toString('utf8')}`.slice(-2000)
    })
    child.on('error', (error) => {
      if (this.process !== child) return
      if (!this.stopped) handlers.onError?.(error.message)
    })
    child.on('exit', (code, signal) => {
      if (this.process !== child) return
      this.process = undefined
      if (this.stopped) return
      const detail = stderr.trim()
      handlers.onError?.(detail.length > 0 ? detail : `mic capture exited with code ${code}${signal !== null ? ` (${signal})` : ''}`)
    })
  }

  /** Stop microphone capture and abort pending transcriptions. */
  stop(): void {
    this.stopped = true
    this.handlers = undefined
    this.lifetime.abort()
    this.active = false
    this.chunks = []
    const child = this.process
    this.process = undefined
    if (child === undefined) return
    try { child.stdin?.end() } catch { /* closing stdin is best effort */ }
    try { child.kill() } catch { /* killing an exited process is best effort */ }
  }

  private onStdout(chunk: string): void {
    this.readBuffer += chunk
    let newline = this.readBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.readBuffer.slice(0, newline).trim()
      this.readBuffer = this.readBuffer.slice(newline + 1)
      if (line.length > 0) this.handleLine(line)
      newline = this.readBuffer.indexOf('\n')
      if (this.stopped) return
    }
  }

  private handleLine(line: string): void {
    let raw: unknown
    try { raw = JSON.parse(line) } catch { return }
    if (typeof raw !== 'object' || raw === null) return
    const record = raw as Record<string, unknown>
    if (record.type === 'ready') {
      this.handlers?.onReady?.('dsh-speech')
      return
    }
    if (record.type === 'error' && typeof record.message === 'string') {
      this.handlers?.onError?.(record.message)
      return
    }
    if (record.type === 'pcm' && typeof record.data === 'string') {
      let pcm: Buffer
      try { pcm = Buffer.from(record.data, 'base64') } catch { return }
      if (pcm.byteLength > 0) this.handlePcm(pcm)
    }
  }

  private handlePcm(pcm: Buffer): void {
    if (this.stopped || this.handlers === undefined) return
    const now = this.nowMs()
    const rms = pcmRms(pcm)
    const isVoice = rms >= this.speechRmsThreshold
    if (!this.active) {
      if (!isVoice) return
      this.active = true
      this.generation += 1
      this.chunks = [pcm]
      this.segmentStartedAt = now
      this.lastVoiceAt = now
      this.lastPartialAt = now
      this.lastEmittedInterim = ''
      this.handlers.onEvent({ type: 'vad_start', tMs: now })
      this.maybePartial(now)
      return
    }
    this.chunks.push(pcm)
    if (isVoice || rms >= this.speechRmsThreshold * 0.5) this.lastVoiceAt = now
    if (now - this.segmentStartedAt >= this.maxSegmentMs || now - this.lastVoiceAt >= this.silenceMs) {
      this.finalizeSegment(now)
      return
    }
    this.maybePartial(now)
  }

  private maybePartial(now: number): void {
    if (this.partialInFlight || now - this.lastPartialAt < this.partialIntervalMs) return
    const audio = this.segmentWav()
    if (audio.byteLength <= 44) return
    this.lastPartialAt = now
    this.partialInFlight = true
    const generation = this.generation
    void this.transcribeAudio(audio).then((text) => {
      this.partialInFlight = false
      if (this.stopped || !this.active || generation !== this.generation) return
      const trimmed = text.trim()
      if (trimmed.length === 0 || trimmed === this.lastEmittedInterim) return
      this.lastEmittedInterim = trimmed
      this.handlers?.onEvent({ type: 'interim', text: trimmed, tMs: this.nowMs() })
    }, (error: unknown) => {
      this.partialInFlight = false
      if (this.stopped) return
      this.handlers?.onError?.(error instanceof Error ? error.message : String(error))
    })
  }

  private finalizeSegment(now: number): void {
    const audio = this.segmentWav()
    this.active = false
    this.chunks = []
    this.generation += 1
    this.partialInFlight = false
    const handlers = this.handlers
    if (handlers === undefined) return
    if (audio.byteLength <= 44) {
      handlers.onEvent({ type: 'vad_end', tMs: now })
      return
    }
    void this.transcribeAudio(audio).then((text) => {
      if (this.stopped) return
      const trimmed = text.trim()
      if (trimmed.length > 0) handlers.onEvent({ type: 'final', text: trimmed, tMs: this.nowMs() })
      handlers.onEvent({ type: 'vad_end', tMs: this.nowMs() })
    }, (error: unknown) => {
      if (this.stopped) return
      handlers.onError?.(error instanceof Error ? error.message : String(error))
      handlers.onEvent({ type: 'vad_end', tMs: this.nowMs() })
    })
  }

  private segmentWav(): Uint8Array {
    return encodeWavPcm16(Buffer.concat(this.chunks))
  }

  private transcribeAudio(audio: Uint8Array): Promise<string> {
    try {
      const spec = this.options.speechToText.resolve({ audio })
      return this.options.speechToText.transcribe(spec, this.lifetime.signal).then(result => result.text)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
  }
}
