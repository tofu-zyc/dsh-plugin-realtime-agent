import { describe, expect, it } from 'vitest'
import { VoiceRouter, VoiceStreamBuffer } from '../src/voice-router.ts'

describe('VoiceStreamBuffer', () => {
  it('tracks live interim text, commits finals, and advances the consumed cursor', () => {
    let now = 1000
    const buffer = new VoiceStreamBuffer({ nowMs: () => now, recentHistoryWindowMs: 5000 })

    buffer.applyEvent({ type: 'vad_start', tMs: 1000 })
    expect(buffer.snapshot()).toEqual({
      isSpeaking: true,
      committedSinceLastTurn: [],
      liveUtterance: '',
      recentHistory: [],
    })

    buffer.applyEvent({ type: 'interim', text: '打开设置', tMs: 1100 })
    expect(buffer.snapshot()).toEqual({
      isSpeaking: true,
      committedSinceLastTurn: [],
      liveUtterance: '打开设置',
      recentHistory: [],
    })

    buffer.applyEvent({ type: 'final', text: '打开设置', tMs: 1200 })
    expect(buffer.snapshot()).toEqual({
      isSpeaking: false,
      committedSinceLastTurn: ['打开设置'],
      liveUtterance: '',
      recentHistory: [],
    })

    now = 1300
    buffer.applyEvent({ type: 'final', text: '然后点击确定', tMs: 1250 })
    expect(buffer.snapshot().committedSinceLastTurn).toEqual(['打开设置', '然后点击确定'])

    buffer.markConsumed('turn-1')
    expect(buffer.snapshot().committedSinceLastTurn).toEqual([])
    expect(buffer.snapshot().recentHistory).toEqual(['打开设置', '然后点击确定'])
    expect(buffer.segments().every(segment => segment.consumedByTurn === 'turn-1')).toBe(true)

    buffer.applyEvent({ type: 'final', text: '新指令', tMs: 1400 })
    expect(buffer.snapshot().committedSinceLastTurn).toEqual(['新指令'])

    now = 8000
    expect(buffer.snapshot().recentHistory).toEqual([])
  })

  it('bounds retained committed segments and history entries', () => {
    let now = 0
    const buffer = new VoiceStreamBuffer({ nowMs: () => now, maxSegments: 2, recentHistoryLimit: 1, recentHistoryWindowMs: 99_999 })
    buffer.applyEvent({ type: 'final', text: 'one' })
    buffer.applyEvent({ type: 'final', text: 'two' })
    buffer.applyEvent({ type: 'final', text: 'three' })
    expect(buffer.segments().map(segment => segment.text)).toEqual(['two', 'three'])
    buffer.markConsumed('t1')
    buffer.applyEvent({ type: 'final', text: 'four' })
    buffer.markConsumed('t2')
    expect(buffer.snapshot().recentHistory).toEqual(['four'])
  })
})

describe('VoiceRouter', () => {
  it('never routes stop or barge-in keywords as HARD_BARGE_IN, even while busy', () => {
    let now = 0
    const router = new VoiceRouter({ nowMs: () => now, interimWakeMs: 0, bargeInKeywords: ['停', '停止', '别点', 'stop'] })
    expect(router.process({ type: 'interim', text: '别点那里' }, { busy: false }).tier).toBe('VOICE_DELTA')
    now = 500
    expect(router.process({ type: 'interim', text: '别点那里' }, { busy: true })).toMatchObject({
      tier: 'IGNORE',
      reason: 'unchanged',
    })
    expect(router.process({ type: 'interim', text: '停止录制' }, { busy: true })).toMatchObject({
      tier: 'VOICE_DELTA',
      text: '停止录制',
    })
    expect(router.process({ type: 'interim', text: 'stop now' }, { busy: true }).tier).toBe('VOICE_DELTA')
  })

  it('ignores backchannels and noise without waking the model', () => {
    const router = new VoiceRouter()
    for (const text of ['嗯', '嗯嗯', '好的', '好的。', '啊', '哦', '', '停']) {
      const decision = router.process({ type: 'interim', text }, { busy: true })
      expect(decision.tier, text).toBe('IGNORE')
    }
    expect(router.process({ type: 'interim', text: '停止播放' }, { busy: true }).tier).toBe('VOICE_DELTA')
    expect(router.process({ type: 'vad_start' }).tier).toBe('IGNORE')
  })

  it('throttles interim wakes, ignores identical interim text, and always emits finals', () => {
    let now = 0
    const router = new VoiceRouter({ nowMs: () => now, interimWakeMs: 250 })
    expect(router.process({ type: 'interim', text: '打开' }).tier).toBe('VOICE_DELTA')
    now = 100
    expect(router.process({ type: 'interim', text: '打开设置' })).toMatchObject({ tier: 'IGNORE', reason: 'throttled' })
    now = 300
    expect(router.process({ type: 'interim', text: '打开设置面板' }).tier).toBe('VOICE_DELTA')
    now = 500
    expect(router.process({ type: 'interim', text: '打开设置面板' })).toMatchObject({ tier: 'IGNORE', reason: 'unchanged' })
    now = 900
    expect(router.process({ type: 'interim', text: '打开设置面板' })).toMatchObject({ tier: 'IGNORE', reason: 'unchanged' })
    now = 1000
    expect(router.process({ type: 'final', text: '打开设置面板' }).tier).toBe('VOICE_DELTA')
    now = 1100
    expect(router.process({ type: 'interim', text: '打开设置面板' }).tier).toBe('VOICE_DELTA')
    expect(router.process({ type: 'vad_start' }).tier).toBe('IGNORE')
    now = 1200
    expect(router.process({ type: 'interim', text: '打开设置面板' }).tier).toBe('VOICE_DELTA')
  })

  it('projects committed and live text through the shared buffer', () => {
    const router = new VoiceRouter()
    router.process({ type: 'interim', text: '帮我把那个' })
    router.process({ type: 'final', text: '帮我把那个' })
    expect(router.snapshot().committedSinceLastTurn).toEqual(['帮我把那个'])
    router.markConsumed('turn-9')
    expect(router.snapshot().committedSinceLastTurn).toEqual([])
    expect(router.snapshot().recentHistory).toEqual(['帮我把那个'])
  })

  it('assigns utterance ids and archives late or out-of-order results without overwriting the latest target', () => {
    let now = 0
    const router = new VoiceRouter({ nowMs: () => now, interimWakeMs: 0 })
    const start1 = router.process({ type: 'vad_start', utteranceId: 'u1', tMs: now })
    expect(start1.utteranceId).toBe('u1')
    expect(router.process({ type: 'interim', text: '打开浏览器', utteranceId: 'u1', seq: 1 }).tier).toBe('VOICE_DELTA')
    // A newer utterance starts and finalizes first.
    router.process({ type: 'vad_start', utteranceId: 'u2', tMs: (now += 100) })
    expect(router.process({ type: 'interim', text: '搜索 EMNLP', utteranceId: 'u2', seq: 1 }).tier).toBe('VOICE_DELTA')
    const final2 = router.process({ type: 'final', text: '搜索 EMNLP', utteranceId: 'u2', seq: 2 })
    expect(final2).toMatchObject({ tier: 'VOICE_DELTA', utteranceId: 'u2' })
    expect(router.snapshot().committedSinceLastTurn).toEqual(['搜索 EMNLP'])
    // The older utterance's late final arrives afterwards: archived, never committed as the target.
    const late = router.process({ type: 'final', text: '搜索 ACL', utteranceId: 'u1', seq: 2 })
    expect(late).toMatchObject({ tier: 'IGNORE', reason: 'stale_utterance', stale: true })
    expect(router.snapshot().committedSinceLastTurn).toEqual(['搜索 EMNLP'])
    expect(router.snapshot().liveUtterance).toBe('')
    // A non-monotonic sequence within the same utterance is ignored too.
    router.process({ type: 'vad_start', utteranceId: 'u3' })
    router.process({ type: 'interim', text: '打开设置', utteranceId: 'u3', seq: 3 })
    expect(router.process({ type: 'interim', text: '打开', utteranceId: 'u3', seq: 2 })).toMatchObject({ tier: 'IGNORE', reason: 'stale_utterance', stale: true })
    expect(router.snapshot().liveUtterance).toBe('打开设置')
  })

  it('routes both negated and ordinary stop phrases as VOICE_DELTA instead of stopping the loop', () => {
    const router = new VoiceRouter({ nowMs: () => Date.now(), interimWakeMs: 0 })
    expect(router.process({ type: 'interim', text: '不要停止录制' }, { busy: true })).toMatchObject({ tier: 'VOICE_DELTA' })
    expect(router.process({ type: 'interim', text: "don't stop recording" }, { busy: true })).toMatchObject({ tier: 'VOICE_DELTA' })
    expect(router.process({ type: 'interim', text: '停止录制' }, { busy: true })).toMatchObject({ tier: 'VOICE_DELTA' })
    expect(router.process({ type: 'final', text: '停止' }, { busy: true })).toMatchObject({ tier: 'VOICE_DELTA' })
  })
})
