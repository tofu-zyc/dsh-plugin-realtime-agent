import { describe, expect, it } from 'vitest'
import { StreamingVisionActionParser, parseVisionActionLine } from '../src/action-parser.ts'

describe('StreamingVisionActionParser', () => {
  it('buffers incomplete lines across chunks and emits actions immediately on newline', () => {
    const parser = new StreamingVisionActionParser()
    expect(parser.push('<action:open_pre')).toEqual([])
    expect(parser.push('view> - begin\nCLI')).toEqual([
      { kind: 'begin', actionId: 'a1', name: 'open_preview' },
    ])
    expect(parser.push('CK 512 430\n')).toEqual([
      {
        kind: 'action',
        actionId: 'a1',
        name: 'open_preview',
        index: 1,
        action: { op: 'click', x: 512, y: 430 },
        rawLine: 'CLICK 512 430',
      },
    ])
    expect(parser.push('WAIT 250\n<action:open_preview> - end\n')).toEqual([
      {
        kind: 'action',
        actionId: 'a1',
        name: 'open_preview',
        index: 2,
        action: { op: 'wait', ms: 250 },
        rawLine: 'WAIT 250',
      },
      { kind: 'end', actionId: 'a1', name: 'open_preview' },
    ])
    expect(parser.finish()).toEqual([])
  })

  it('parses all whitelisted visual actions and tolerates parenthesized coordinates', () => {
    expect(parseVisionActionLine('CLICK(100, 200)')).toEqual({ op: 'click', x: 100, y: 200 })
    expect(parseVisionActionLine('DOUBLE_CLICK 300 400')).toEqual({ op: 'double_click', x: 300, y: 400 })
    expect(parseVisionActionLine('RIGHT_CLICK 450.5 600.2')).toEqual({ op: 'right_click', x: 450.5, y: 600.2 })
    expect(parseVisionActionLine('MOVE 10 20')).toEqual({ op: 'move', x: 10, y: 20 })
    expect(parseVisionActionLine('DRAG 100 100 600 600')).toEqual({ op: 'drag', x: 100, y: 100, x2: 600, y2: 600 })
    expect(parseVisionActionLine('SCROLL 500 500 -4')).toEqual({ op: 'scroll', x: 500, y: 500, dy: -4 })
    expect(parseVisionActionLine('TYPE "hello world"')).toEqual({ op: 'type', text: 'hello world' })
    expect(parseVisionActionLine('KEY ctrl+shift+s')).toEqual({ op: 'key', keys: 'ctrl+shift+s' })
    expect(parseVisionActionLine('WAIT 500')).toEqual({ op: 'wait', ms: 500 })
    expect(parseVisionActionLine('LOOK')).toEqual({ op: 'look' })
    expect(parseVisionActionLine('LOOK 4')).toEqual({ op: 'look', count: 4 })
    expect(parseVisionActionLine('LOOK 4 1500')).toEqual({ op: 'look', count: 4, spanMs: 1500 })
    expect(parseVisionActionLine('SKIP animation playing')).toEqual({ op: 'skip', reason: 'animation playing' })
    expect(parseVisionActionLine('NOOP')).toEqual({ op: 'skip', reason: 'no action needed' })
    expect(parseVisionActionLine('DONE Report R17 title is visible')).toEqual({
      op: 'done',
      reason: 'Report R17 title is visible',
    })
  })

  it('rejects unregistered commands, out-of-range coordinates, nesting, and unclosed blocks', () => {
    const p1 = new StreamingVisionActionParser()
    const e1 = p1.push('<action:bad> - begin\nSHELL rm -rf /\n')
    expect(e1[1]?.kind).toBe('error')
    expect(p1.isHalted).toBe(true)

    const p2 = new StreamingVisionActionParser()
    const e2 = p2.push('<action:oob> - begin\nCLICK 5000 500\n')
    expect(e2[1]?.kind).toBe('error')

    const p3 = new StreamingVisionActionParser()
    const e3 = p3.push('<action:outer> - begin\n<action:inner> - begin\n')
    expect(e3[1]?.kind).toBe('error')

    const p4 = new StreamingVisionActionParser()
    p4.push('<action:unclosed> - begin\nCLICK 100 100\n')
    const tail = p4.finish()
    expect(tail).toHaveLength(1)
    expect(tail[0]?.kind).toBe('error')

    expect(() => parseVisionActionLine('LOOK 0')).toThrow()
    expect(() => parseVisionActionLine('LOOK 4 10')).toThrow()
    expect(() => parseVisionActionLine('LOOK 1 2 3')).toThrow()
  })

  it('parses named compound action blocks with in-block WAIT steps', () => {
    const parser = new StreamingVisionActionParser()
    const events = parser.push('<action:plant_peashooter> - begin\nCLICK 120 70\nWAIT 80\nCLICK 450 352\n<action:plant_peashooter> - end\n')
    expect(events.map(event => event.kind)).toEqual(['begin', 'action', 'action', 'action', 'end'])
    expect(events[0]).toMatchObject({ kind: 'begin', name: 'plant_peashooter' })
    expect(events[2]).toMatchObject({ kind: 'action', name: 'plant_peashooter', action: { op: 'wait', ms: 80 } })
    expect(events[4]).toMatchObject({ kind: 'end', name: 'plant_peashooter' })
  })

  it('accepts a stray trailing ">" on end markers instead of halting the turn', () => {
    const parser = new StreamingVisionActionParser()
    const events = parser.push('<action:act> - begin\nCLICK 10 20\n<action:act> - end>\n')
    expect(events.map(event => event.kind)).toEqual(['begin', 'action', 'end'])
    expect(parser.isHalted).toBe(false)
    expect(parser.finish()).toEqual([])
  })

  it('ignores prose and code fences outside action blocks', () => {
    const parser = new StreamingVisionActionParser()
    const events = parser.push('Sure, acting now:\n```text\n<action:step1> - begin\nCLICK 250 750\n<action:step1> - end\n```\nAll done.\n')
    expect(events).toEqual([
      { kind: 'begin', actionId: 'a1', name: 'step1' },
      {
        kind: 'action',
        actionId: 'a1',
        name: 'step1',
        index: 1,
        action: { op: 'click', x: 250, y: 750 },
        rawLine: 'CLICK 250 750',
      },
      { kind: 'end', actionId: 'a1', name: 'step1' },
    ])
  })
})
