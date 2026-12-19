import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  CuaActionExecutor,
  decideActionRoute,
  mapImagePointToRelative,
  parseKeyCombo,
  readCuaAnimationsBlocked,
} from '../src/cua-executor.ts'

function fakeContext(options: {
  tool?: Partial<ToolDefinition> | null
  rawTool?: Partial<ToolDefinition> | null
  turnOpen?: boolean
}): Context {
  const agents = {
    turnBoundaryOf: () => ({ openTurnStartSeq: options.turnOpen === false ? null : 1 }),
  }
  return {
    tools: {
      get: (name: string) => {
        if (name === 'cua') return options.rawTool ?? undefined
        if (name !== 'cua_run_code') return undefined
        if (options.tool === null) return undefined
        return options.tool
      },
    },
    get: (name: string) => (name === 'agents' ? agents : undefined),
  } as unknown as Context
}

const fakeAgent = { id: 'agent-1', session: {} } as unknown as Agent

function programResult(value: unknown) {
  return { logs: ['__RTCUA__' + JSON.stringify(value)] }
}

describe('decideActionRoute', () => {
  it('routes ordinary desktop windows through CUA in auto mode', () => {
    expect(decideActionRoute({ mode: 'auto', actionOp: 'click', windowTitle: 'Google Chrome' })).toEqual({ useCua: true })
    expect(decideActionRoute({ mode: 'cua', actionOp: 'type', windowTitle: 'Notes' })).toEqual({ useCua: true })
  })

  it('lets CUA decide for every window (no forced native app list)', () => {
    expect(decideActionRoute({ mode: 'auto', actionOp: 'click', windowTitle: 'pvz_perf' })).toEqual({ useCua: true })
    expect(decideActionRoute({ mode: 'cua', actionOp: 'click', windowTitle: '微信' })).toEqual({ useCua: true })
  })

  it('routes screen target, wait, scroll and forced-native mode to the native backend', () => {
    expect(decideActionRoute({ mode: 'auto', actionOp: 'click' })).toEqual({ useCua: false, reason: 'screen_target_uses_native_sendinput' })
    expect(decideActionRoute({ mode: 'auto', actionOp: 'wait', windowTitle: 'Chrome' })).toEqual({ useCua: false, reason: 'wait_runs_on_native_backend' })
    expect(decideActionRoute({ mode: 'auto', actionOp: 'scroll', windowTitle: 'Chrome' })).toEqual({ useCua: false, reason: 'cua_scroll_uses_system_pointer' })
    expect(decideActionRoute({ mode: 'native', actionOp: 'click', windowTitle: 'Chrome' })).toEqual({ useCua: false, reason: 'executor_mode_native' })
  })
})

describe('mapImagePointToRelative', () => {
  it('maps a frame pixel through the capture ROI into CUA 0..999 window coordinates', () => {
    const frameSrc = { x: 626, y: 370, w: 1924, h: 1260 }
    const bounds = { x: 626, y: 370, width: 1924, height: 1260 }
    expect(mapImagePointToRelative(0, 0, 960, 629, frameSrc, bounds)).toEqual({ x: 0, y: 0 })
    expect(mapImagePointToRelative(480, 314.5, 960, 629, frameSrc, bounds)).toEqual({ x: 500, y: 500 })
    expect(mapImagePointToRelative(959, 628, 960, 629, frameSrc, bounds)).toEqual({ x: 999, y: 998 })
  })

  it('handles a capture ROI clipped smaller than the CUA window bounds', () => {
    const frameSrc = { x: 0, y: 0, w: 100, h: 100 }
    const bounds = { x: -50, y: 0, width: 200, height: 100 }
    expect(mapImagePointToRelative(50, 50, 100, 100, frameSrc, bounds)).toEqual({ x: 500, y: 500 })
  })

  it('falls back to pure frame-relative mapping when geometry is absent', () => {
    expect(mapImagePointToRelative(480, 300, 960, 600, undefined, undefined)).toEqual({ x: 500, y: 500 })
    expect(mapImagePointToRelative(2000, -5, 0, 0, undefined, undefined)).toEqual({ x: 999, y: 0 })
  })
})

describe('parseKeyCombo', () => {
  it('splits modifiers and normalizes key names for CUA pressKey', () => {
    expect(parseKeyCombo('ctrl+shift+s')).toEqual({ key: 's', modifiers: ['ctrl', 'shift'] })
    expect(parseKeyCombo('Return')).toEqual({ key: 'enter', modifiers: [] })
    expect(parseKeyCombo('alt+esc')).toEqual({ key: 'escape', modifiers: ['alt'] })
  })

  it('rejects unsupported modifiers', () => {
    expect(() => parseKeyCombo('super+x')).toThrow(/Unsupported key modifier/)
  })
})

describe('readCuaAnimationsBlocked', () => {
  it('reads the live cuaAnimationPreference.blocked value and tolerates absence', () => {
    const withValue = (value: boolean) => ({
      get: (name: string) => (name === 'cuaAnimationPreference' ? { blocked: { get: () => value } } : undefined),
    }) as unknown as Context
    expect(readCuaAnimationsBlocked(withValue(true))).toBe(true)
    expect(readCuaAnimationsBlocked(withValue(false))).toBe(false)
    expect(readCuaAnimationsBlocked(fakeContext({}))).toBeUndefined()
  })
})

describe('CuaActionExecutor', () => {
  it('maps raw CUA actions with the latest frame geometry when the window moves between actions', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    let bounds = { x: 626, y: 370, width: 1924, height: 1260 }
    const rawTool = {
      name: 'cua',
      execute: async (args: { method: string; params: Record<string, unknown> }) => {
        calls.push(args)
        if (args.method === 'listApps') return [{ id: 'E:\\Games\\pvz_perf\\pvz_perf.exe', name: 'pvz_perf', isRunning: true }]
        if (args.method === 'getApp') return { appHandle: 'app-1', name: 'pvz_perf', running: true }
        if (args.method === 'listWindows') return [{ windowId: 'w1', appName: 'pvz_perf', title: 'pvz_perf', bounds, isOnScreen: true, onCurrentSpace: null }]
        if (args.method === 'screenshot') return { bounds, pixelWidth: bounds.width, pixelHeight: bounds.height, windowId: 'w1', coordinateSpace: 'screenshot-pixels' }
        if (args.method === 'click') return { dispatched: true, foregroundChanged: null }
        return {}
      },
    } as unknown as Partial<ToolDefinition>
    const executor = new CuaActionExecutor({
      ctx: fakeContext({ rawTool }),
      agent: fakeAgent,
      windowTitle: 'pvz_perf',
      processName: 'pvz_perf',
      allowProgramPath: false,
      config: { mode: 'auto' },
    })
    const first = await executor.execute('a1', { op: 'click', x: 660, y: 170 }, { refWidth: 960, refHeight: 629 }, { x: 626, y: 370, w: 1924, h: 1260 })
    expect(first).toMatchObject({ ok: true, route: 'raw' })
    bounds = { x: 1342, y: 357, width: 1924, height: 1260 }
    const second = await executor.execute('a2', { op: 'click', x: 660, y: 170 }, { refWidth: 960, refHeight: 629 }, { x: 1342, y: 357, w: 1924, h: 1260 })
    expect(second).toMatchObject({ ok: true, route: 'raw' })
    const clicks = calls.filter(call => call.method === 'click')
    expect(clicks).toHaveLength(2)
    expect(clicks[0]!.params).toMatchObject({ appHandle: 'app-1', windowId: 'w1', x: 688, y: 270, relative: true, mouseButton: 'left', clickCount: 1 })
    expect(clicks[1]!.params).toMatchObject({ appHandle: 'app-1', windowId: 'w1', x: 688, y: 270, relative: true, mouseButton: 'left', clickCount: 1 })
  })

  it('establishes the window session once and then issues one window-directed click per action', async () => {
    const codes: string[] = []
    const tool = {
      execute: async (args: { code: string }) => {
        codes.push(args.code)
        if (args.code.includes('cua.listApps')) {
          return programResult({ ok: true, cached: false, bounds: { x: 626, y: 370, width: 1924, height: 1260 }, windowId: '39519084', title: 'Notepad' })
        }
        return programResult({ ok: true, res: { dispatched: true, foregroundChanged: null } })
      },
    } as unknown as Partial<ToolDefinition>
    const executor = new CuaActionExecutor({
      ctx: fakeContext({ tool }),
      agent: fakeAgent,
      windowTitle: 'Notepad',
      config: { mode: 'auto' },
    })
    expect(executor.route({ op: 'click', x: 480, y: 300 }).useCua).toBe(true)
    const first = await executor.execute('a1', { op: 'click', x: 480, y: 300 }, { refWidth: 960, refHeight: 600 }, { x: 626, y: 370, w: 1924, h: 1260 })
    expect(first).toMatchObject({ ok: true, op: 'click' })
    expect(codes).toHaveLength(2)
    expect(codes[0]).toContain('cua.listApps')
    expect(codes[0]).toContain('win.getScreenshot()')
    // 300 / 600 of the 1260px-tall window is the vertical center -> relative y 500
    expect(codes[1]).toContain('win.click([500, 500], { relative: true })')

    const second = await executor.execute('a2', { op: 'type', text: 'hello "world"' }, { refWidth: 960, refHeight: 600 })
    expect(second).toMatchObject({ ok: true, op: 'type' })
    expect(codes).toHaveLength(3)
    expect(codes[2]).not.toContain('cua.listApps')
    expect(codes[2]).toContain('win.typeText("hello \\"world\\"")')
  })

  it('degrades to native after a CUA failure and stops routing later actions to CUA', async () => {
    const tool = {
      execute: async (args: { code: string }) => {
        if (args.code.includes('cua.listApps')) {
          return programResult({ ok: true, cached: false, bounds: { x: 0, y: 0, width: 800, height: 600 } })
        }
        return programResult({ ok: false, code: 'CUA_ACTION_FAILED', message: 'background input unsupported' })
      },
    } as unknown as Partial<ToolDefinition>
    const executor = new CuaActionExecutor({
      ctx: fakeContext({ tool }),
      agent: fakeAgent,
      windowTitle: 'WeChat',
      config: { mode: 'auto' },
    })
    const result = await executor.execute('a1', { op: 'click', x: 100, y: 100 }, { refWidth: 800, refHeight: 600 })
    expect(result.ok).toBe(false)
    expect(result.degrade).toBe(true)
    expect(executor.route({ op: 'click', x: 1, y: 1 })).toEqual({ useCua: false, reason: 'cua_degraded:CUA_ACTION_FAILED' })
  })

  it('degrades when cua_run_code is not registered', async () => {
    const executor = new CuaActionExecutor({
      ctx: fakeContext({ tool: null }),
      agent: fakeAgent,
      windowTitle: 'Notepad',
      config: { mode: 'auto' },
    })
    const result = await executor.execute('a1', { op: 'click', x: 1, y: 1 }, { refWidth: 800, refHeight: 600 })
    expect(result).toMatchObject({ ok: false, code: 'CUA_TOOL_UNAVAILABLE', degrade: true })
    expect(executor.route({ op: 'click', x: 1, y: 1 }).useCua).toBe(false)
  })

  it('does not degrade when the DSH turn is already closed (PTC log safety)', async () => {
    let called = false
    const tool = {
      execute: async () => {
        called = true
        return programResult({ ok: true })
      },
    } as unknown as Partial<ToolDefinition>
    const executor = new CuaActionExecutor({
      ctx: fakeContext({ tool, turnOpen: false }),
      agent: fakeAgent,
      windowTitle: 'Notepad',
      config: { mode: 'auto' },
    })
    const result = await executor.execute('a1', { op: 'click', x: 1, y: 1 }, { refWidth: 800, refHeight: 600 })
    expect(result).toMatchObject({ ok: false, code: 'CUA_TURN_CLOSED', degrade: false })
    expect(called).toBe(false)
    expect(executor.route({ op: 'click', x: 1, y: 1 }).useCua).toBe(true)
  })

  it('surfaces program exceptions as a degradable failure', async () => {
    const tool = {
      execute: async () => {
        throw new Error('FOREGROUND_DENIED: Windows refused foreground access')
      },
    } as unknown as Partial<ToolDefinition>
    const executor = new CuaActionExecutor({
      ctx: fakeContext({ tool }),
      agent: fakeAgent,
      windowTitle: 'Notepad',
      config: { mode: 'auto' },
    })
    const result = await executor.execute('a1', { op: 'click', x: 1, y: 1 }, { refWidth: 800, refHeight: 600 })
    expect(result.ok).toBe(false)
    expect(result.degrade).toBe(true)
    expect(result.error).toContain('FOREGROUND_DENIED')
  })
})
