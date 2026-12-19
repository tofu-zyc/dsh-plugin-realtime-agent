import { describe, expect, it } from 'vitest'
import { AdaptiveMotionFilter } from '../src/vision-backend.ts'

function makeGrid(fill = 128, overrides: ReadonlyArray<readonly [number, number]> = []): Uint8Array {
  const grid = new Uint8Array(576)
  grid.fill(fill)
  for (const [idx, val] of overrides) {
    grid[idx] = val
  }
  return grid
}

describe('AdaptiveMotionFilter', () => {
  it('emits initial frame, drops static frames and tiny clock-tick noise, and emits real visual changes', () => {
    const filter = new AdaptiveMotionFilter({
      diffThreshold: 0.012, // ~7 of 576 blocks
      blockDiffThreshold: 14,
      minEmitGapMs: 150,
      minIntervalMs: 66,
      maxIntervalMs: 600,
    })

    // 1. Initial frame emits immediately
    const g0 = makeGrid(120)
    const r0 = filter.evaluate(g0, 1.0, 0)
    expect(r0.shouldEmit).toBe(true)
    expect(r0.reason).toBe('initial')

    // 2. Identical static frame -> dropped
    const r1 = filter.evaluate(makeGrid(120), 0.0, 300)
    expect(r1.shouldEmit).toBe(false)
    expect(r1.changedBlocks).toBe(0)

    // 3. Tiny clock tick (2 blocks changed out of 576 = 0.35% < 1.2%) -> dropped
    const clockTick = makeGrid(120, [[574, 220], [575, 220]])
    const r2 = filter.evaluate(clockTick, 0.002, 600)
    expect(r2.shouldEmit).toBe(false)
    expect(r2.changedBlocks).toBe(2)

    // 4. Meaningful UI change (20 blocks changed = 3.5% >= 1.2%) -> emitted!
    const changes: Array<readonly [number, number]> = []
    for (let i = 100; i < 120; i += 1) changes.push([i, 240])
    const r3 = filter.evaluate(makeGrid(120, changes), 0.05, 900)
    expect(r3.shouldEmit).toBe(true)
    expect(r3.reason).toBe('motion')
    expect(r3.changedBlocks).toBe(20)
  })

  it('dynamically ramps adaptive FPS up during high motion / post-action boost and decays back when static', () => {
    const filter = new AdaptiveMotionFilter({
      minIntervalMs: 66,
      maxIntervalMs: 600,
      minEmitGapMs: 100,
      diffThreshold: 0.012,
    })

    filter.evaluate(makeGrid(100), 0.0, 0)

    // Several static frames decay motionRate & adaptiveFps down to idle (~1.67 fps)
    let idleEval = filter.evaluate(makeGrid(100), 0.0, 500)
    for (let t = 1000; t <= 7000; t += 500) {
      idleEval = filter.evaluate(makeGrid(100), 0.0, t)
    }
    expect(idleEval.adaptiveFps).toBeLessThanOrEqual(2.0)

    // High motion frame (150 blocks changed -> ~26% change) ramps adaptiveFps sharply up!
    const burst: Array<readonly [number, number]> = []
    for (let i = 0; i < 150; i += 1) burst.push([i, 230])
    const movingEval = filter.evaluate(makeGrid(100, burst), 0.25, 4200)
    expect(movingEval.shouldEmit).toBe(true)
    expect(movingEval.adaptiveFps).toBeGreaterThanOrEqual(10)

    // Post-action boost keeps sampling fast (~15 fps) right after clicking
    filter.notifyActionExecuted(5000, 1500)
    const boosted = filter.evaluate(makeGrid(100, burst), 0.0, 5200)
    expect(boosted.adaptiveFps).toBeGreaterThanOrEqual(15)
  })
})
