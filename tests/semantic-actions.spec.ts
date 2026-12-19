import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ActionRouter, DesktopActionArbiter } from '../src/action-router.ts'
import type { SemanticCommand } from '../src/action-router.ts'
import type { StreamBackend } from '../src/stream-manager.ts'
import type { StreamDesc } from '../src/types.ts'

interface RawCall {
  readonly method: string
  readonly params: Record<string, unknown>
}

type GetStateHandler = () => unknown

function fakeContext(rawTool: Partial<ToolDefinition> | null): Context {
  return {
    tools: { get: (name: string) => (name === 'cua' ? rawTool ?? undefined : undefined) },
    get: () => undefined,
  } as unknown as Context
}

const fakeAgent = { id: 'agent-1', session: {} } as unknown as Agent
const fakeBackend = {} as unknown as StreamBackend
const windowStream: StreamDesc = {
  streamId: 'win-1',
  scope: 'window',
  title: 'Notes - Notepad',
  process: 'notepad',
  hwnd: '1234',
  bounds: { x: 100, y: 200, width: 800, height: 600 },
  state: 'streaming',
  fps: 10,
  lastSeq: 1,
}
const desktopStream: StreamDesc = {
  streamId: 'desktop',
  scope: 'desktop',
  title: 'Desktop',
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  state: 'streaming',
  fps: 10,
  lastSeq: 1,
}

function treeOf(...lines: string[]): string {
  return ['AX scope=window offsets=UTF-16 bounds=global-points', ...lines].join('\n')
}

function stateResponse(snapshotId: string, tree: string, bounds = { x: 100, y: 200, width: 800, height: 600 }) {
  return {
    appHandle: 'app-1',
    windowId: 'w1',
    snapshotId,
    tree,
    windows: [{ windowId: 'w1', appName: 'Notepad', title: 'Notes - Notepad', bounds }],
    truncated: false,
  }
}

function makeHarness(options: {
  states?: GetStateHandler[]
  onCall?: (call: RawCall) => unknown
  rawTool?: boolean
} = {}) {
  const calls: RawCall[] = []
  const states = [...(options.states ?? [])]
  const rawTool = options.rawTool === false
    ? null
    : {
      name: 'cua',
      execute: async (args: RawCall) => {
        calls.push({ method: args.method, params: args.params })
        if (options.onCall !== undefined) {
          const handled = options.onCall(args)
          if (handled !== undefined) return handled
        }
        if (args.method === 'listApps') return [{ id: 'notes', name: 'Notepad', isRunning: true, pid: 100 }]
        if (args.method === 'getApp') return { appHandle: 'app-1', name: 'Notepad', running: true }
        if (args.method === 'listWindows') {
          return [{
            windowId: 'w1',
            appName: 'Notepad',
            title: 'Notes - Notepad',
            bounds: { x: 100, y: 200, width: 800, height: 600 },
            isOnScreen: true,
            onCurrentSpace: true,
          }]
        }
        if (args.method === 'screenshot') {
          return {
            mimeType: 'image/png',
            data: '',
            pixelWidth: 800,
            pixelHeight: 600,
            windowId: 'w1',
            bounds: { x: 100, y: 200, width: 800, height: 600 },
            coordinateSpace: 'screenshot-pixels',
          }
        }
        if (args.method === 'getState') {
          const next = states.shift()
          if (next === undefined) throw new Error('unexpected getState call')
          return next()
        }
        if (args.method === 'invoke' || args.method === 'setValue' || args.method === 'click' || args.method === 'drag') {
          return { dispatched: true, foregroundChanged: null }
        }
        return {}
      },
    }
  const router = new ActionRouter({
    ctx: fakeContext(rawTool as Partial<ToolDefinition> | null),
    mode: 'auto',
    arbiter: new DesktopActionArbiter(),
  })
  return { router, calls }
}

function command(input: SemanticCommand): SemanticCommand {
  return input
}

function makeRequest(
  routerCommand: SemanticCommand,
  overrides: {
    stream?: StreamDesc
    assertControlCurrent?: () => boolean
  } = {},
) {
  return {
    sessionId: 's1',
    agent: fakeAgent,
    stream: overrides.stream ?? windowStream,
    backend: fakeBackend,
    command: routerCommand,
    actionId: 'a1',
    turnId: 't1',
    index: 1,
    ensureForeground: async () => ({ ok: true }),
    ...overrides.assertControlCurrent !== undefined ? { assertControlCurrent: overrides.assertControlCurrent } : {},
  }
}

const activateBtn: SemanticCommand = {
  id: 1,
  rawLine: 'ACTIVATE @btn.save',
  kind: 'activate',
  target: 'btn.save',
}

describe('ActionRouter.observeSemantic', () => {
  it('reads a fresh accessibility snapshot each time for window streams', async () => {
    const { router, calls } = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]')),
        () => stateResponse('snap-2', treeOf('- [btn.save] Button "保存" focused bounds=[10,20,80,30]')),
      ],
    })
    const first = await router.observeSemantic({ agent: fakeAgent, stream: windowStream })
    const second = await router.observeSemantic({ agent: fakeAgent, stream: windowStream })
    expect(first).toEqual({
      ok: true,
      streamId: 'win-1',
      tree: treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]'),
      snapshotId: 'snap-1',
    })
    expect(second.snapshotId).toBe('snap-2')
    const stateCalls = calls.filter(call => call.method === 'getState')
    expect(stateCalls).toHaveLength(2)
    expect(stateCalls[0]!.params).toMatchObject({
      appHandle: 'app-1',
      windowId: 'w1',
      details: true,
      includeMenus: true,
    })
    expect(stateCalls[0]!.params.maxElements).toBeGreaterThan(0)
  })

  it('fails clearly for desktop streams without calling CUA', async () => {
    const { router, calls } = makeHarness({
      states: [() => stateResponse('snap-1', treeOf())],
    })
    const observed = await router.observeSemantic({ agent: fakeAgent, stream: desktopStream })
    expect(observed).toMatchObject({ ok: false, streamId: 'desktop', tree: '', error: 'SEMANTIC_REQUIRES_WINDOW_STREAM' })
    expect(calls).toHaveLength(0)
  })

  it('fails clearly when the raw CUA tool is unavailable', async () => {
    const { router } = makeHarness({ rawTool: false })
    const observed = await router.observeSemantic({ agent: fakeAgent, stream: windowStream })
    expect(observed.ok).toBe(false)
    expect(observed.error).toContain('CUA_TOOL_UNAVAILABLE')
  })
})

describe('semantic element actions', () => {
  it('invokes an activated element once with the fresh snapshot id', async () => {
    const { router, calls } = makeHarness({
      states: [() => stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]'))],
    })
    const record = await router.executeSemantic(makeRequest(activateBtn))
    expect(record).toMatchObject({
      turnId: 't1',
      index: 1,
      streamId: 'win-1',
      action: 'ACTIVATE(@btn.save)',
      op: 'activate',
      executor: 'cua',
      ok: true,
      outcome: 'SUCCEEDED',
    })
    const invokes = calls.filter(call => call.method === 'invoke')
    expect(invokes).toHaveLength(1)
    expect(invokes[0]!.params).toMatchObject({
      appHandle: 'app-1',
      windowId: 'w1',
      snapshotId: 'snap-1',
      elementId: 'btn.save',
    })
  })

  it('fills via setValue and verifies the value from a second fresh snapshot', async () => {
    const fill: SemanticCommand = {
      id: 2,
      rawLine: 'FILL @input.name "hello"',
      kind: 'fill',
      target: 'input.name',
      text: 'hello',
    }
    const { router, calls } = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [input.name] Edit "Name" = "old" bounds=[10,20,100,30]')),
        () => stateResponse('snap-2', treeOf('- [input.name] Edit "Name" = "hello" bounds=[10,20,100,30]')),
      ],
    })
    const record = await router.executeSemantic(makeRequest(fill))
    expect(record).toMatchObject({ ok: true, outcome: 'SUCCEEDED', action: 'FILL(@input.name, 5 chars)' })
    expect(record.action).not.toContain('hello')
    const stateCalls = calls.filter(call => call.method === 'getState')
    expect(stateCalls).toHaveLength(2)
    const setValues = calls.filter(call => call.method === 'setValue')
    expect(setValues).toHaveLength(1)
    expect(setValues[0]!.params).toMatchObject({ snapshotId: 'snap-1', elementId: 'input.name', value: 'hello' })
  })

  it('reports FILL verification as NO_EFFECT on mismatch and UNCERTAIN when unreadable', async () => {
    const fill: SemanticCommand = {
      id: 3,
      rawLine: 'FILL @input.name "hello"',
      kind: 'fill',
      target: 'input.name',
      text: 'hello',
    }
    const mismatch = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [input.name] Edit "Name" = "old" bounds=[10,20,100,30]')),
        () => stateResponse('snap-2', treeOf('- [input.name] Edit "Name" = "other" bounds=[10,20,100,30]')),
      ],
    })
    const mismatchRecord = await mismatch.router.executeSemantic(makeRequest(fill))
    expect(mismatchRecord).toMatchObject({ ok: false, outcome: 'NO_EFFECT', error: 'FILL_VALUE_MISMATCH' })

    const unreadable = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [input.name] Edit "Name" = "old" bounds=[10,20,100,30]')),
        () => stateResponse('snap-2', treeOf('- [input.name] Edit "Name" bounds=[10,20,100,30]')),
      ],
    })
    const unreadableRecord = await unreadable.router.executeSemantic(makeRequest(fill))
    expect(unreadableRecord).toMatchObject({ ok: false, outcome: 'UNCERTAIN', error: 'FILL_VERIFY_VALUE_UNAVAILABLE' })
    expect(unreadable.calls.filter(call => call.method === 'setValue')).toHaveLength(1)
  })

  it('clicks select and grab targets once and re-observes the grab outcome', async () => {
    const select: SemanticCommand = {
      id: 4,
      rawLine: 'SELECT @row_2',
      kind: 'select',
      target: 'row_2',
    }
    const { router, calls } = makeHarness({
      states: [() => stateResponse('snap-1', treeOf('- [row_2] Button "Row 2" bounds=[10,20,80,30]'))],
    })
    const selected = await router.executeSemantic(makeRequest(select))
    expect(selected).toMatchObject({ ok: true, outcome: 'SUCCEEDED', op: 'select' })
    const clicks = calls.filter(call => call.method === 'click')
    expect(clicks).toHaveLength(1)
    expect(clicks[0]!.params).toMatchObject({ snapshotId: 'snap-1', elementId: 'row_2', clickCount: 1 })

    const grab: SemanticCommand = {
      id: 5,
      rawLine: 'GRAB @handle.move',
      kind: 'grab',
      target: 'handle.move',
    }
    const grabHarness = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [handle.move] Button "Move" bounds=[10,20,80,30]')),
        () => stateResponse('snap-2', treeOf('- [handle.move] Button "Move" bounds=[12,20,80,30]')),
      ],
    })
    const grabbed = await grabHarness.router.executeSemantic(makeRequest(grab))
    expect(grabbed).toMatchObject({ ok: true, outcome: 'SUCCEEDED', op: 'grab' })
    expect(grabHarness.calls.filter(call => call.method === 'getState')).toHaveLength(2)
    expect(grabHarness.calls.filter(call => call.method === 'click')).toHaveLength(1)
  })
})

describe('stale targets and control epoch', () => {
  it('returns STALE_TARGET without dispatching when the element is absent from fresh snapshots', async () => {
    const { router, calls } = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [other] Button "Other" bounds=[1,2,3,4]')),
        () => stateResponse('snap-2', treeOf('- [other] Button "Other" bounds=[1,2,3,4]')),
      ],
    })
    const record = await router.executeSemantic(makeRequest(activateBtn))
    expect(record).toMatchObject({ ok: false, outcome: 'STALE_TARGET', error: 'STALE_TARGET' })
    expect(calls.filter(call => call.method === 'invoke')).toHaveLength(0)
    expect(calls.filter(call => call.method === 'getState')).toHaveLength(2)
  })

  it('re-observes once for a pre-dispatch stale target and uses the new snapshot', async () => {
    const { router, calls } = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [other] Button "Other" bounds=[1,2,3,4]')),
        () => stateResponse('snap-2', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]')),
      ],
    })
    const record = await router.executeSemantic(makeRequest(activateBtn))
    expect(record).toMatchObject({ ok: true, outcome: 'SUCCEEDED' })
    const invokes = calls.filter(call => call.method === 'invoke')
    expect(invokes).toHaveLength(1)
    expect(invokes[0]!.params).toMatchObject({ snapshotId: 'snap-2', elementId: 'btn.save' })
  })

  it('maps STALE_SNAPSHOT and INVALID_ELEMENT provider errors to STALE_TARGET and retries once before dispatch', async () => {
    let invokeAttempts = 0
    const { router, calls } = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]')),
        () => stateResponse('snap-2', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]')),
      ],
      onCall: (call) => {
        if (call.method !== 'invoke') return undefined
        invokeAttempts += 1
        if (invokeAttempts === 1) {
          const error = new Error('snapshot changed') as Error & { code: string }
          error.code = 'STALE_SNAPSHOT'
          throw error
        }
        return { dispatched: true }
      },
    })
    const record = await router.executeSemantic(makeRequest(activateBtn))
    expect(record).toMatchObject({ ok: true, outcome: 'SUCCEEDED' })
    const invokes = calls.filter(call => call.method === 'invoke')
    expect(invokes).toHaveLength(2)
    expect(invokes[0]!.params.snapshotId).toBe('snap-1')
    expect(invokes[1]!.params.snapshotId).toBe('snap-2')

    const staleHarness = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]')),
        () => stateResponse('snap-2', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]')),
      ],
      onCall: (call) => {
        if (call.method !== 'invoke') return undefined
        const error = new Error('INVALID_ELEMENT: gone') as Error & { code: string }
        error.code = 'INVALID_ELEMENT'
        throw error
      },
    })
    const staleRecord = await staleHarness.router.executeSemantic(makeRequest(activateBtn))
    expect(staleRecord).toMatchObject({ ok: false, outcome: 'STALE_TARGET', error: 'STALE_TARGET' })
    expect(staleHarness.calls.filter(call => call.method === 'invoke')).toHaveLength(2)
  })

  it('does not dispatch when the control epoch is stale before the action', async () => {
    const { router, calls } = makeHarness({
      states: [() => stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]'))],
    })
    const record = await router.executeSemantic(makeRequest(activateBtn, {
      assertControlCurrent: () => false,
    }))
    expect(record).toMatchObject({ ok: false, error: 'STALE_CONTROL_EPOCH' })
    expect(calls).toHaveLength(0)
  })

  it('re-checks the control epoch after observation and before dispatch', async () => {
    let observed = false
    const { router, calls } = makeHarness({
      states: [() => {
        observed = true
        return stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]'))
      }],
    })
    const record = await router.executeSemantic(makeRequest(activateBtn, {
      assertControlCurrent: () => !observed,
    }))
    expect(record).toMatchObject({ ok: false, error: 'STALE_CONTROL_EPOCH' })
    expect(calls.filter(call => call.method === 'getState')).toHaveLength(1)
    expect(calls.filter(call => call.method === 'invoke')).toHaveLength(0)
  })

  it('does not retry implicitly after a non-stale dispatch failure', async () => {
    const { router, calls } = makeHarness({
      states: [() => stateResponse('snap-1', treeOf('- [btn.save] Button "保存" bounds=[10,20,80,30]'))],
      onCall: (call) => {
        if (call.method !== 'invoke') return undefined
        throw new Error('dispatch failed after sending input')
      },
    })
    const record = await router.executeSemantic(makeRequest(activateBtn))
    expect(record).toMatchObject({ ok: false, outcome: 'UNCERTAIN' })
    expect(record.error).toContain('dispatch failed after sending input')
    expect(calls.filter(call => call.method === 'invoke')).toHaveLength(1)
    expect(calls.filter(call => call.method === 'getState')).toHaveLength(1)
  })
})

describe('DRAG_TO and MENU_SELECT', () => {
  it('converts element centers to relative window coordinates and issues one raw drag', async () => {
    const dragTo: SemanticCommand = command({
      id: 6,
      rawLine: 'DRAG_TO @src.item @dst.target',
      kind: 'drag_to',
      source: 'src.item',
      target: 'dst.target',
    })
    const { router, calls } = makeHarness({
      states: [() => stateResponse('snap-1', treeOf(
        '- [src.item] Button "Source" bounds=[300,400,100,100]',
        '- [dst.target] Button "Target" bounds=[700,500,200,100]',
      ))],
    })
    const record = await router.executeSemantic(makeRequest(dragTo))
    expect(record).toMatchObject({
      ok: true,
      outcome: 'SUCCEEDED',
      op: 'drag_to',
      action: 'DRAG_TO(@src.item -> @dst.target)',
    })
    const drags = calls.filter(call => call.method === 'drag')
    expect(drags).toHaveLength(1)
    expect(drags[0]!.params).toMatchObject({
      appHandle: 'app-1',
      windowId: 'w1',
      snapshotId: 'snap-1',
      fromX: 313,
      fromY: 417,
      toX: 875,
      toY: 583,
      relative: true,
    })
  })

  it('returns STALE_TARGET without dragging when element bounds are missing', async () => {
    const dragTo: SemanticCommand = {
      id: 7,
      rawLine: 'DRAG_TO @src.item @dst.target',
      kind: 'drag_to',
      source: 'src.item',
      target: 'dst.target',
    }
    const tree = treeOf(
      '- [src.item] Button "Source" bounds=unavailable',
      '- [dst.target] Button "Target" bounds=[700,500,200,100]',
    )
    const { router, calls } = makeHarness({
      states: [
        () => stateResponse('snap-1', tree),
        () => stateResponse('snap-2', tree),
      ],
    })
    const record = await router.executeSemantic(makeRequest(dragTo))
    expect(record).toMatchObject({ ok: false, outcome: 'STALE_TARGET', error: 'STALE_TARGET' })
    expect(calls.filter(call => call.method === 'drag')).toHaveLength(0)
  })

  it('walks menu path segments from fresh trees and stops on ambiguity', async () => {
    const menu: SemanticCommand = {
      id: 8,
      rawLine: 'MENU_SELECT "File > Save"',
      kind: 'menu_select',
      menu: 'File > Save',
    }
    const named = (name: string, role = 'MenuItem') => `- [${name.toLowerCase()}] ${role} "${name}" bounds=[1,2,3,4]`
    const success = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf('- [file] MenuItem "File" bounds=[1,2,3,4]')),
        () => stateResponse('snap-2', treeOf('- [file] MenuItem "File" bounds=[1,2,3,4]', '- [save] MenuItem "Save" bounds=[1,2,3,4]')),
        () => stateResponse('snap-3', treeOf('- [file] MenuItem "File" bounds=[1,2,3,4]')),
      ],
    })
    const succeeded = await success.router.executeSemantic(makeRequest(menu))
    expect(succeeded).toMatchObject({ ok: true, outcome: 'SUCCEEDED' })
    const invokes = success.calls.filter(call => call.method === 'invoke')
    expect(invokes.map(call => call.params)).toEqual([
      expect.objectContaining({ snapshotId: 'snap-1', elementId: 'file' }),
      expect.objectContaining({ snapshotId: 'snap-2', elementId: 'save' }),
    ])

    const ambiguous = makeHarness({
      states: [
        () => stateResponse('snap-1', treeOf(named('File'))),
        () => stateResponse('snap-2', treeOf(
          named('File'),
          '- [save1] MenuItem "Save" bounds=[1,2,3,4]',
          '- [save2] MenuItem "Save" bounds=[1,2,3,4]',
        )),
      ],
    })
    const ambiguousRecord = await ambiguous.router.executeSemantic(makeRequest(menu))
    expect(ambiguousRecord).toMatchObject({ ok: false, outcome: 'STALE_TARGET' })
    expect(ambiguousRecord.error).toContain('MENU_TARGET_AMBIGUOUS')
    expect(ambiguous.calls.filter(call => call.method === 'invoke')).toHaveLength(1)
  })
})
