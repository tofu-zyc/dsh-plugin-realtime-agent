import { describe, expect, it } from 'vitest'
import { FrameRingBuffer } from '../src/frame-buffer.ts'
import { UtteranceAssembler } from '../src/utterance.ts'
import type { VisionFrame } from '../src/types.ts'

function makeFrame(seq: number, overrides: Partial<VisionFrame> = {}): VisionFrame {
  return {
    seq,
    tMs: seq * 100,
    width: 960,
    height: 600,
    srcX: 0,
    srcY: 0,
    srcW: 1920,
    srcH: 1200,
    dirtyRatio: 0.1,
    changedBlockRatio: seq % 2 === 0 ? 0.2 : 0.05,
    meanAbsDiff: 0.1,
    changedBlocks: 10,
    totalBlocks: 576,
    motionRate: 0.1,
    adaptiveFps: 15,
    jpegBytes: 4,
    reason: 'motion',
    jpegBase64: 'AAAA',
    ...overrides,
  }
}

describe('FrameRingBuffer', () => {
  it('selects chronological frames inside the time window and evenly downsamples to maxFrames', () => {
    const ring = new FrameRingBuffer(10)
    for (let i = 1; i <= 5; i += 1) ring.push(makeFrame(i), (i - 1) * 200)

    const clip = ring.select({ nowMs: 800, windowMs: 1000, maxFrames: 3 })
    expect(clip.entries.map(entry => entry.frame.seq)).toEqual([1, 3, 5])
    expect(clip.entries.map(entry => entry.tOffsetMs)).toEqual([-800, -400, 0])
    expect(clip.referenceMs).toBe(800)
    expect(clip.spanMs).toBe(800)

    const narrow = ring.select({ nowMs: 800, windowMs: 300, maxFrames: 6 })
    expect(narrow.entries.map(entry => entry.frame.seq)).toEqual([4, 5])
    expect(narrow.spanMs).toBe(200)
  })

  it('uses the endSeq frame timestamp as reference and excludes later frames', () => {
    const ring = new FrameRingBuffer(10)
    ring.push(makeFrame(1), 0)
    ring.push(makeFrame(2), 300)
    ring.push(makeFrame(3), 600)
    ring.push(makeFrame(4), 900)

    const clip = ring.select({ nowMs: 5000, windowMs: 1000, maxFrames: 6, endSeq: 3 })
    expect(clip.entries.map(entry => entry.frame.seq)).toEqual([1, 2, 3])
    expect(clip.entries.map(entry => entry.tOffsetMs)).toEqual([-600, -300, 0])
    expect(clip.referenceMs).toBe(600)
  })

  it('falls back to the latest frame only when requested and evicts old entries at capacity', () => {
    const ring = new FrameRingBuffer(2)
    ring.push(makeFrame(1), 0)
    ring.push(makeFrame(2), 100)
    ring.push(makeFrame(3), 200)
    expect(ring.size).toBe(2)
    expect(ring.snapshot().map(entry => entry.frame.seq)).toEqual([2, 3])
    expect(ring.latest?.frame.seq).toBe(3)

    const fallback = ring.select({ nowMs: 5000, windowMs: 500, maxFrames: 6 })
    expect(fallback.entries.map(entry => entry.frame.seq)).toEqual([3])
    expect(fallback.entries[0]?.tOffsetMs).toBe(-4800)

    const noFallback = ring.select({ nowMs: 5000, windowMs: 500, maxFrames: 6, includeLatestIfOld: false })
    expect(noFallback.entries).toEqual([])
    expect(noFallback.spanMs).toBe(0)

    ring.clear()
    expect(ring.latest).toBeUndefined()
    expect(ring.select({ nowMs: 0, windowMs: 1000, maxFrames: 1 }).entries).toEqual([])
  })

  it('applies afterSeq and endSeq bounds before selecting the clip', () => {
    const ring = new FrameRingBuffer(10)
    ring.push(makeFrame(1), 100)
    ring.push(makeFrame(2), 200)
    ring.push(makeFrame(3), 300)
    ring.push(makeFrame(4), 400)

    const after = ring.select({ nowMs: 450, windowMs: 1000, maxFrames: 6, afterSeq: 2 })
    expect(after.entries.map(entry => entry.frame.seq)).toEqual([3, 4])
    expect(after.entries.map(entry => entry.tOffsetMs)).toEqual([-150, -50])

    const bounded = ring.select({ nowMs: 450, windowMs: 1000, maxFrames: 6, afterSeq: 1, endSeq: 3 })
    expect(bounded.entries.map(entry => entry.frame.seq)).toEqual([2, 3])

    const none = ring.select({ nowMs: 450, windowMs: 1000, maxFrames: 6, afterSeq: 99 })
    expect(none.entries).toEqual([])
  })

  it('keeps only the newest frame when maxFrames is 1', () => {
    const ring = new FrameRingBuffer(5)
    for (let i = 1; i <= 3; i += 1) ring.push(makeFrame(i), i * 100)
    const clip = ring.select({ nowMs: 300, windowMs: 1000, maxFrames: 1 })
    expect(clip.entries.map(entry => entry.frame.seq)).toEqual([3])
  })
})

describe('UtteranceAssembler', () => {
  it('commits typed utterances immediately and trims whitespace', () => {
    const assembler = new UtteranceAssembler()
    const u1 = assembler.commitText('  帮我看一下屏幕  ', 120)
    expect(u1).toEqual({ id: 'u1', modality: 'text', text: '帮我看一下屏幕', startedAtMs: 120, endedAtMs: 120 })
    expect(() => assembler.commitText('   ', 130)).toThrow()
    const u2 = assembler.commitText('继续', 140)
    expect(u2.id).toBe('u2')
  })

  it('reserves the voice pipeline with partial transcripts and endpoint finalization', () => {
    const assembler = new UtteranceAssembler()
    expect(assembler.isSpeaking()).toBe(false)
    const id = assembler.beginVoice(100)
    expect(id).toBe('u1')
    expect(assembler.isSpeaking()).toBe(true)
    expect(assembler.appendVoicePartial('unknown', 'x', 110)).toBe(false)
    expect(assembler.appendVoicePartial(id, '帮我', 150)).toBe(true)
    expect(assembler.appendVoicePartial(id, '帮我打开设置', 300)).toBe(true)
    const utterance = assembler.endVoice(id, undefined, 450, 'audio-ref-1')
    expect(utterance).toEqual({
      id,
      modality: 'voice',
      text: '帮我打开设置',
      startedAtMs: 100,
      endedAtMs: 450,
      partials: [
        { tMs: 150, text: '帮我' },
        { tMs: 300, text: '帮我打开设置' },
      ],
      audioRef: 'audio-ref-1',
    })
    expect(assembler.isSpeaking()).toBe(false)
    expect(assembler.commitText('typed next', 500).id).toBe('u2')
  })

  it('prefers the explicit final transcript and rejects unknown/empty voice utterances', () => {
    const assembler = new UtteranceAssembler()
    const id = assembler.beginVoice(10)
    assembler.appendVoicePartial(id, '临时结果', 20)
    const final = assembler.endVoice(id, '最终文本', 30)
    expect(final.text).toBe('最终文本')
    expect(() => assembler.endVoice('missing', 'x', 40)).toThrow()

    const emptyId = assembler.beginVoice(50)
    assembler.reset()
    expect(() => assembler.endVoice(emptyId, undefined, 60)).toThrow()
  })
})
