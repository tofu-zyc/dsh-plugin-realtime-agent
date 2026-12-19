import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  DirectActJevRouter,
  OpenAiCompatVisualJevRouter,
  SafeVisualJevRouter,
  SystemOneVisualJevRouter,
} from '../src/jev.ts'
import type { JevVisualInput, StreamFrame, TriggerEvent, VisionFrame } from '../src/types.ts'
import { createVisualJevJudge, JevRunner } from '../src/jev-runner.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 2500, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function sampleFrame(seq = 1): VisionFrame {
  return {
    seq,
    tMs: 1000,
    width: 1280,
    height: 720,
    srcX: 0,
    srcY: 0,
    srcW: 1920,
    srcH: 1080,
    dirtyRatio: 0.05,
    changedBlockRatio: 0.04,
    meanAbsDiff: 0.02,
    changedBlocks: 23,
    totalBlocks: 576,
    motionRate: 0.04,
    adaptiveFps: 15,
    jpegBytes: 12,
    reason: 'motion',
    jpegBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
  }
}

function sampleInput(seq = 1): JevVisualInput {
  return {
    goal: 'Open report R17 preview when ready',
    frame: sampleFrame(seq),
    elapsedS: 2.5,
    recentActions: [],
    escalatedTurns: 0,
  }
}

describe('Visual Jev routers', () => {
  it('SystemOneVisualJevRouter sends native images array and parses structured choice', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    let receivedAuth = ''
    const server = createServer((req, res) => {
      receivedAuth = req.headers.authorization ?? ''
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        receivedBodies.push(parsed)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'dec-1',
          object: 'structured_decision',
          model: 'Qwen4-35B-A3B',
          answers: {
            route: {
              type: 'choice',
              choice: 'ACT',
              confidence: 0.94,
              probabilities: { IGNORE: 0.03, WAIT: 0.03, ACT: 0.94 },
            },
          },
          diagnostics: { route: { label_mass: 0.999 } },
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo

    try {
      const router = new SystemOneVisualJevRouter({
        endpoint: `http://127.0.0.1:${addr.port}/v1/systemone`,
        model: 'Qwen4-35B-A3B',
        apiKey: 'secret-token',
        disableThinking: true,
      })
      const decision = await router.decide(sampleInput(3), new AbortController().signal)
      expect(decision.decision).toBe('ACT')
      expect(decision.confidence).toBeCloseTo(0.94, 2)
      expect(decision.labelMass).toBeCloseTo(0.999, 3)
      expect(receivedAuth).toBe('Bearer secret-token')
      const body = receivedBodies[0]
      expect(body?.model).toBe('Qwen4-35B-A3B')
      expect(body?.chat_template_kwargs).toEqual({ enable_thinking: false })
      expect(Array.isArray(body?.images)).toBe(true)
      expect((body?.images as string[])[0]?.startsWith('data:image/jpeg;base64,')).toBe(true)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('SafeVisualJevRouter escalates at most once on timeout/failure and deduplicates repeat seq', async () => {
    const broken = new SystemOneVisualJevRouter({
      endpoint: 'http://127.0.0.1:1/v1/systemone',
      model: 'Qwen4-35B-A3B',
      timeoutMs: 200,
      fetchImpl: async () => {
        throw new Error('connection refused')
      },
    })
    const safe = new SafeVisualJevRouter(broken, 200)
    const first = await safe.decide(sampleInput(7), new AbortController().signal)
    expect(first.decision).toBe('ACT')
    expect(first.fallback).toBe(true)

    const duplicate = await safe.decide(sampleInput(7), new AbortController().signal)
    expect(duplicate.decision).toBe('IGNORE')
    expect(duplicate.fallback).toBe(true)
  })

  it('OpenAiCompatVisualJevRouter strips think tags and parses WAIT/IGNORE/ACT', async () => {
    const router = new OpenAiCompatVisualJevRouter({
      baseUrl: 'http://mock.local/v1',
      model: 'qwen-vl',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: '<think>checking frame</think>\nWAIT' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    const result = await router.decide(sampleInput(2), new AbortController().signal)
    expect(result.decision).toBe('WAIT')
  })

  it('DirectActJevRouter always returns ACT for ablation comparisons', async () => {
    const router = new DirectActJevRouter()
    const result = await router.decide(sampleInput(1), new AbortController().signal)
    expect(result.decision).toBe('ACT')
  })

  it('batches same-stream Jev tasks into one SystemOne request with one thumbnail image and distributes maxTriggers/cooldown', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let triggerIds: string[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        bodies.push(parsed)
        const questions = (parsed.questions ?? {}) as Record<string, unknown>
        const answers: Record<string, { choice: string; confidence: number }> = {}
        for (const key of Object.keys(questions)) {
          answers[key] = { choice: triggerIds.includes(key) ? 'ACT' : 'IGNORE', confidence: 0.9 }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ answers }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo
    let now = 1000
    const triggers: TriggerEvent[] = []
    const runner = new JevRunner({
      judge: createVisualJevJudge({
        mode: 'systemone',
        endpoint: `http://127.0.0.1:${addr.port}/v1/systemone`,
        model: 'Qwen4-35B-A3B',
        disableThinking: true,
      }),
      nowMs: () => now,
      timeoutMs: 1000,
      onTrigger: event => triggers.push(event),
    })
    try {
      const labels = ['IGNORE', 'WAIT', 'ACT']
      const t1 = runner.upsertTask({ name: 'hit-once', streamId: 'win-1', criterion: 'first', labels, cooldownMs: 1000, maxTriggers: 1 })
      const t2 = runner.upsertTask({ streamId: 'win-1', criterion: 'second', labels, cooldownMs: 0 })
      const t3 = runner.upsertTask({ streamId: 'win-1', criterion: 'third', labels, cooldownMs: 0 })
      const t4 = runner.upsertTask({ streamId: 'win-1', criterion: 'fourth', labels, cooldownMs: 1000 })
      const t5 = runner.upsertTask({ streamId: 'win-1', criterion: 'fifth', labels, cooldownMs: 0 })
      triggerIds = [t1.id, t4.id]
      const thumb = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]).toString('base64')
      const frame: StreamFrame = {
        streamId: 'win-1', seq: 1, frameTMs: 1000, width: 640, height: 360,
        srcRect: { x: 0, y: 0, w: 640, h: 360 }, changedBlockRatio: 0.1, reason: 'motion',
        jpegBase64: Buffer.from([9, 9, 9]).toString('base64'), thumbBase64: thumb,
      }
      runner.handleFrame(frame)
      await waitFor(() => triggers.length >= 2, 2000, 'two batch triggers')
      expect(bodies).toHaveLength(1)
      const firstBody = bodies[0]!
      expect(Object.keys(firstBody.questions as Record<string, unknown>)).toHaveLength(5)
      expect(((firstBody.images as string[]) ?? [])[0]).toBe(`data:image/jpeg;base64,${thumb}`)
      expect(triggers.map(trigger => trigger.jevId).sort()).toEqual([t1.id, t4.id].sort())
      expect(runner.getTask(t1.id)!.enabled).toBe(false)
      expect(runner.getTask(t1.id)!.disabledReason).toBe('max_triggers')
      expect(runner.getTask(t4.id)!.triggerCount).toBe(1)
      expect(runner.getStreamStatus()[0]).toMatchObject({ streamId: 'win-1', lastBatchTaskCount: 5 })

      // Within cooldown t1 is disabled and t4 is cooling down; only the other three tasks are batched.
      runner.handleFrame({ ...frame, seq: 2, frameTMs: 1100 })
      await waitFor(() => bodies.length >= 2, 2000, 'second batch')
      const secondKeys = Object.keys(bodies[1]!.questions as Record<string, unknown>)
      expect(secondKeys).toHaveLength(3)
      expect(secondKeys).not.toContain(t1.id)
      expect(secondKeys).not.toContain(t4.id)
      expect(secondKeys).toEqual(expect.arrayContaining([t2.id, t3.id, t5.id]))
    } finally {
      await runner.dispose()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
