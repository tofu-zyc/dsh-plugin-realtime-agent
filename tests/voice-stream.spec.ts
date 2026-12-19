import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { VoiceBridgeHandlers, VoiceInputSource } from '../src/voice-input.ts'
import type { VoiceStreamEvent } from '../src/voice-router.ts'
import {
  DshSpeechVoiceStream,
  SystemSpeechVoiceStream,
  WebSocketVoiceStream,
  createVoiceStreamProvider,
  parseVoiceStreamFrame,
  type MicProcessLike,
  type SpeechServiceLike,
  type VoiceSocketLike,
} from '../src/voice-stream.ts'
import type { RealtimeVoiceConfig } from '../src/types.ts'

function voiceConfig(overrides: Partial<RealtimeVoiceConfig> = {}): RealtimeVoiceConfig {
  return {
    enabled: true,
    provider: 'dsh-speech',
    culture: 'zh-CN',
    wsUrl: 'ws://127.0.0.1:8765/asr',
    wsReconnectMs: 1000,
    interimWakeMs: 250,
    bargeInKeywords: ['停'],
    ignoreBackchannels: ['嗯'],
    ...overrides,
  }
}

describe('parseVoiceStreamFrame', () => {
  it('decodes stream events, ready, error, and ignores unknown payloads', () => {
    expect(parseVoiceStreamFrame('{"type":"vad_start","tMs":10}')).toEqual({
      kind: 'event',
      event: { type: 'vad_start', tMs: 10 },
    })
    expect(parseVoiceStreamFrame('{"type":"interim","text":"打开设置"}')).toEqual({
      kind: 'event',
      event: { type: 'interim', text: '打开设置' },
    })
    expect(parseVoiceStreamFrame('{"type":"final","text":"打开设置"}')).toEqual({
      kind: 'event',
      event: { type: 'final', text: '打开设置' },
    })
    expect(parseVoiceStreamFrame('{"type":"vad_end"}')).toEqual({
      kind: 'event',
      event: { type: 'vad_end' },
    })
    expect(parseVoiceStreamFrame('{"type":"ready","detail":"sherpa"}')).toEqual({ kind: 'ready', detail: 'sherpa' })
    expect(parseVoiceStreamFrame('{"type":"error","message":"mic denied"}')).toEqual({ kind: 'error', message: 'mic denied' })
    expect(parseVoiceStreamFrame('{"type":"interim"}')).toEqual({ kind: 'ignore' })
    expect(parseVoiceStreamFrame('not-json')).toEqual({ kind: 'ignore' })
    expect(parseVoiceStreamFrame(123)).toEqual({ kind: 'ignore' })
    const bytes = new TextEncoder().encode('{"type":"final","text":"ok"}')
    expect(parseVoiceStreamFrame(bytes)).toEqual({ kind: 'event', event: { type: 'final', text: 'ok' } })
  })
})

describe('SystemSpeechVoiceStream', () => {
  it('maps legacy dictation callbacks to normalized voice stream events', () => {
    let sourceHandlers: VoiceBridgeHandlers | undefined
    let stopped = false
    const source: VoiceInputSource = {
      start(handlers) { sourceHandlers = handlers },
      stop() { stopped = true },
    }
    const provider = new SystemSpeechVoiceStream({ culture: 'zh-CN', sourceFactory: () => source })
    const events: VoiceStreamEvent[] = []
    const errors: string[] = []
    const ready: string[] = []
    provider.start({
      onReady: detail => { ready.push(detail) },
      onEvent: event => { events.push(event) },
      onError: message => { errors.push(message) },
    })
    sourceHandlers!.onReady?.('zh-CN')
    sourceHandlers!.onSpeechStart?.()
    sourceHandlers!.onInterim?.('帮我')
    sourceHandlers!.onSpeech('帮我画只猫')
    sourceHandlers!.onSpeechEnd?.()
    sourceHandlers!.onError?.('boom')
    expect(ready).toEqual(['system-speech:zh-CN'])
    expect(events).toEqual([
      { type: 'vad_start' },
      { type: 'interim', text: '帮我' },
      { type: 'final', text: '帮我画只猫' },
      { type: 'vad_end' },
    ])
    expect(errors).toEqual(['boom'])
    provider.stop()
    expect(stopped).toBe(true)
  })
})

describe('WebSocketVoiceStream', () => {
  class FakeSocket implements VoiceSocketLike {
    onopen: VoiceSocketLike['onopen'] = null
    onmessage: VoiceSocketLike['onmessage'] = null
    onerror: VoiceSocketLike['onerror'] = null
    onclose: VoiceSocketLike['onclose'] = null
    closed = false
    close(): void { this.closed = true }
    open(): void { this.onopen?.({}) }
    message(data: unknown): void { this.onmessage?.({ data }) }
    fail(): void { this.onerror?.({}) }
    drop(code = 1006): void { this.onclose?.({ code }) }
  }

  it('forwards server events and stops cleanly', () => {
    const sockets: FakeSocket[] = []
    const provider = new WebSocketVoiceStream({
      wsUrl: 'ws://127.0.0.1:8765/asr',
      reconnectMs: 0,
      createSocket: () => {
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
    })
    const events: VoiceStreamEvent[] = []
    const errors: string[] = []
    const ready: string[] = []
    provider.start({
      onReady: detail => { ready.push(detail) },
      onEvent: event => { events.push(event) },
      onError: message => { errors.push(message) },
    })
    expect(sockets).toHaveLength(1)
    sockets[0]!.open()
    sockets[0]!.message('{"type":"vad_start"}')
    sockets[0]!.message('{"type":"interim","text":"打开桌面上的设置"}')
    sockets[0]!.message('{"type":"final","text":"打开桌面上的设置"}')
    sockets[0]!.message('{"type":"vad_end"}')
    sockets[0]!.fail()
    provider.stop()
    expect(sockets[0]!.closed).toBe(true)
    expect(ready).toEqual(['ws://127.0.0.1:8765/asr'])
    expect(events).toEqual([
      { type: 'vad_start' },
      { type: 'interim', text: '打开桌面上的设置' },
      { type: 'final', text: '打开桌面上的设置' },
      { type: 'vad_end' },
    ])
    expect(errors).toEqual(['ws-asr connection error'])
  })

  it('reconnects after an unexpected close until stopped', () => {
    vi.useFakeTimers()
    try {
      const sockets: FakeSocket[] = []
      const events: VoiceStreamEvent[] = []
      const provider = new WebSocketVoiceStream({
        wsUrl: 'ws://127.0.0.1:8765/asr',
        reconnectMs: 50,
        createSocket: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
      })
      provider.start({ onEvent: event => { events.push(event) } })
      sockets[0]!.drop(1006)
      expect(sockets).toHaveLength(1)
      vi.advanceTimersByTime(49)
      expect(sockets).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(sockets).toHaveLength(2)
      sockets[1]!.message('{"type":"final","text":"恢复"}')
      expect(events).toEqual([{ type: 'final', text: '恢复' }])
      provider.stop()
      expect(sockets[1]!.closed).toBe(true)
      vi.advanceTimersByTime(1000)
      expect(sockets).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('DshSpeechVoiceStream', () => {
  class FakeMic extends EventEmitter implements MicProcessLike {
    readonly stdout = new PassThrough()
    readonly stderr = new PassThrough()
    readonly stdin = { end() {} }
    killed = false
    kill(): void { this.killed = true }
  }

  function loudPcm(): string {
    const buffer = Buffer.alloc(1600)
    for (let index = 0; index < buffer.length; index += 2) {
      buffer.writeInt16LE(((index / 2) % 2 === 0 ? 1 : -1) * 4000, index)
    }
    return `{"type":"pcm","data":"${buffer.toString('base64')}"}\n`
  }

  function silentPcm(): string {
    return `{"type":"pcm","data":"${Buffer.alloc(1600).toString('base64')}"}\n`
  }

  it('segments microphone audio and streams interim/final transcripts through speechToText', async () => {
    const mic = new FakeMic()
    const events: VoiceStreamEvent[] = []
    const errors: string[] = []
    const ready: string[] = []
    const requests: Uint8Array[] = []
    let now = 1000
    let call = 0
    const service: SpeechServiceLike = {
      resolve(request) {
        requests.push(request.audio)
        return request
      },
      transcribe() {
        call += 1
        return Promise.resolve({ text: call === 1 ? '打开' : '打开设置' })
      },
    }
    const provider = new DshSpeechVoiceStream({
      speechToText: service,
      spawnMic: () => mic,
      nowMs: () => now,
      silenceMs: 550,
      partialIntervalMs: 800,
      maxSegmentMs: 4000,
    })
    provider.start({
      onReady: detail => { ready.push(detail) },
      onEvent: event => { events.push(event) },
      onError: message => { errors.push(message) },
    })
    mic.stdout.write('{"type":"ready"}\n')
    mic.stdout.write(loudPcm())
    now += 300
    mic.stdout.write(loudPcm())
    now += 600
    mic.stdout.write(loudPcm())
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(events.map(event => event.type)).toEqual(['vad_start', 'interim'])
    expect(events[1]).toMatchObject({ type: 'interim', text: '打开' })
    now += 700
    mic.stdout.write(silentPcm())
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(events.map(event => event.type)).toEqual(['vad_start', 'interim', 'final', 'vad_end'])
    expect(events[2]).toMatchObject({ type: 'final', text: '打开设置' })
    expect(requests.length).toBeGreaterThanOrEqual(2)
    const wav = requests[0]!
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE')
    expect(ready).toEqual(['dsh-speech'])
    expect(errors).toEqual([])
    provider.stop()
    expect(mic.killed).toBe(true)
  })
})

describe('createVoiceStreamProvider', () => {
  it('selects dsh-speech, system-speech, or ws-asr from config', () => {
    const speechToText: SpeechServiceLike = {
      resolve: request => request,
      transcribe: () => Promise.resolve({ text: '' }),
    }
    const dsh = createVoiceStreamProvider(voiceConfig({ provider: 'dsh-speech' }), { speechToText })
    expect(dsh).toBeInstanceOf(DshSpeechVoiceStream)
    const fallback = createVoiceStreamProvider(voiceConfig({ provider: 'dsh-speech' }), {
      sourceFactory: () => ({ start() {}, stop() {} }),
    })
    expect(fallback).toBeInstanceOf(SystemSpeechVoiceStream)
    const system = createVoiceStreamProvider(voiceConfig({ provider: 'system-speech' }), {
      sourceFactory: () => ({ start() {}, stop() {} }),
    })
    expect(system).toBeInstanceOf(SystemSpeechVoiceStream)
    const ws = createVoiceStreamProvider(voiceConfig({ provider: 'ws-asr', wsUrl: 'ws://127.0.0.1:9999/asr' }), {
      createSocket: () => {
        const socket: VoiceSocketLike = { onopen: null, onmessage: null, onerror: null, onclose: null, close() {} }
        return socket
      },
    })
    expect(ws).toBeInstanceOf(WebSocketVoiceStream)
  })
})
