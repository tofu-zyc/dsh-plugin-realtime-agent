import { describe, expect, it } from 'vitest'
import {
  UnifiedStreamParser,
  buildUnifiedProtocolPrompt,
  describeUnifiedCommand,
  parseUnifiedCommandLine,
  type UnifiedCommand,
  type UnifiedStreamEvent,
} from '../src/unified-protocol.ts'

function pushAll(parser: UnifiedStreamParser, text: string): UnifiedStreamEvent[] {
  const events: UnifiedStreamEvent[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const suffix = i < lines.length - 1 ? '\n' : ''
    events.push(...parser.push(`${lines[i] ?? ''}${suffix}`))
  }
  return events
}

function commands(events: readonly UnifiedStreamEvent[]): UnifiedCommand[] {
  return events.flatMap(event => event.kind === 'command' ? [event.command] : [])
}

describe('UnifiedStreamParser', () => {
  it('accepts mixed zoom commands across chunks and rejects nonpositive crop sizes', () => {
    const parser = new UnifiedStreamParser()
    const events = [...parser.push('ZOOM_CURSOR ZOOM 91 80 14'), ...parser.push('0 120\n'), ...parser.finish()]
    expect(commands(events).map(describeUnifiedCommand)).toEqual(['ZOOM_CURSOR', 'ZOOM(91, 80, 140, 120)'])
    expect(() => parseUnifiedCommandLine('ZOOM 0 0 0 1', 1)).toThrow()
  })

  it('parses every task, note, semantic, raw, and control command with monotonic ids', () => {
    const parser = new UnifiedStreamParser()
    const script = [
      'TASK_ADD "Open report" 60 stream-1',
      'TASK_ADD "Simple" 0',
      'TASK_ACTIVATE t-1',
      'TASK_COMPLETE t-1 "title visible"',
      'TASK_BLOCK t-2 "login required"',
      'NOTE_SET goal "export pdf" fact',
      'NOTE_SET plain "no kind"',
      'NOTE_APPEND goal " as table"',
      'NOTE_DELETE old-key',
      'ACTIVATE @btn.save:1',
      'FILL @input:name "Ada Lovelace"',
      'SELECT @row_2',
      'MENU_SELECT "File > Save As"',
      'DRAG_TO @src.item @dst.target',
      'GRAB @window.main',
      'WAIT_UNTIL "dialog:save:visible" 5000',
      'CLICK 10 20',
      'DOUBLE_CLICK 30.56 40.04',
      'RIGHT_CLICK 4096 0',
      'MOVE 100.5 200.5',
      'DRAG 1 2 3 4',
      'SCROLL 500 600 -12',
      'TYPE "hello world"',
      'KEY ctrl+shift+s',
      'WAIT 250',
      'YIELD',
      'YIELD "waiting for render"',
      'NOOP',
      'NOOP "idle"',
      'SAY "working on it"',
      'DONE',
      'DONE "report exported"',
    ].join('\n') + '\n'
    const parsed = commands(pushAll(parser, script))
    expect(parsed).toHaveLength(32)
    expect(parsed.map(c => c.id)).toEqual(Array.from({ length: 32 }, (_v, i) => i + 1))
    expect(parsed.every(c => c.rawLine.length > 0)).toBe(true)
    expect(parsed.map(c => c.kind)).toEqual([
      'task_add', 'task_add', 'task_activate', 'task_complete', 'task_block',
      'note_set', 'note_set', 'note_append', 'note_delete',
      'activate', 'fill', 'select', 'menu_select', 'drag_to', 'grab', 'wait_until',
      'click', 'double_click', 'right_click', 'move', 'drag', 'scroll',
      'type', 'key', 'wait',
      'yield', 'yield', 'noop', 'noop', 'say', 'done', 'done',
    ])
    expect(parsed[0]).toEqual({
      id: 1, rawLine: 'TASK_ADD "Open report" 60 stream-1',
      kind: 'task_add', title: 'Open report', priority: 60, streamId: 'stream-1',
    })
    expect(parsed[1]).toEqual({ id: 2, rawLine: 'TASK_ADD "Simple" 0', kind: 'task_add', title: 'Simple', priority: 0 })
    expect(parsed[3]).toMatchObject({ kind: 'task_complete', taskId: 't-1', evidence: 'title visible' })
    expect(parsed[5]).toMatchObject({ kind: 'note_set', key: 'goal', value: 'export pdf', noteKind: 'fact' })
    expect(parsed[6]).toEqual({ id: 7, rawLine: 'NOTE_SET plain "no kind"', kind: 'note_set', key: 'plain', value: 'no kind' })
    expect(parsed[9]).toMatchObject({ kind: 'activate', target: 'btn.save:1' })
    expect(parsed[10]).toMatchObject({ kind: 'fill', target: 'input:name', text: 'Ada Lovelace' })
    expect(parsed[13]).toMatchObject({ kind: 'drag_to', source: 'src.item', target: 'dst.target' })
    expect(parsed[15]).toMatchObject({ kind: 'wait_until', condition: 'dialog:save:visible', timeoutMs: 5000 })
    expect(parsed[17]).toMatchObject({ kind: 'double_click', x: 30.6, y: 40 })
    expect(parsed[20]).toMatchObject({ kind: 'drag', x: 1, y: 2, x2: 3, y2: 4 })
    expect(parsed[21]).toMatchObject({ kind: 'scroll', x: 500, y: 600, dy: -12 })
    expect(parsed[22]).toMatchObject({ kind: 'type', text: 'hello world' })
    expect(parsed[25]).toEqual({ id: 26, rawLine: 'YIELD', kind: 'yield' })
    expect(parsed[26]).toMatchObject({ kind: 'yield', reason: 'waiting for render' })
    expect(parsed[30]).toEqual({ id: 31, rawLine: 'DONE', kind: 'done' })
    expect(parsed[31]).toMatchObject({ kind: 'done', summary: 'report exported' })
    expect(parser.isHalted).toBe(false)
    expect(parser.finish()).toEqual([])
  })

  it('buffers partial tokens across chunks and emits a fixed-arity command once arguments complete', () => {
    const parser = new UnifiedStreamParser()
    expect(parser.push('CLICK 1')).toEqual([])
    expect(parser.push(' 2')).toEqual([])
    expect(parser.push(' ')).toEqual([
      {
        kind: 'command',
        command: {
          id: 1,
          rawLine: 'CLICK 1 2',
          kind: 'click',
          x: 1,
          y: 2,
        },
      },
    ])
    expect(parser.push('WAIT 250\nCLICK 3 4\n')).toEqual([
      {
        kind: 'command',
        command: { id: 2, rawLine: 'WAIT 250', kind: 'wait', ms: 250 },
      },
      {
        kind: 'command',
        command: { id: 3, rawLine: 'CLICK 3 4', kind: 'click', x: 3, y: 4 },
      },
    ])
    expect(parser.finish()).toEqual([])
  })

  it('executes several commands on one line before the newline and emits a string argument on its closing quote', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push('CLICK 10 20 WAIT 300 TYPE "ok"')
    expect(commands(events)).toEqual([
      { id: 1, rawLine: 'CLICK 10 20', kind: 'click', x: 10, y: 20 },
      { id: 2, rawLine: 'WAIT 300', kind: 'wait', ms: 300 },
      { id: 3, rawLine: 'TYPE "ok"', kind: 'type', text: 'ok' },
    ])
    expect(parser.push(' SAY "hi" ')).toEqual([
      { kind: 'command', command: { id: 4, rawLine: 'SAY "hi"', kind: 'say', text: 'hi' } },
    ])
    expect(parser.finish()).toEqual([])
  })

  it('parses DRAG/STROKE optional durations and lookahead across the next command', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push('DRAG 10 20 30 40 500 STROKE "100,100 120,90; 140,100" 300 WAIT 200\n')
    const parsed = commands(events)
    expect(parsed).toHaveLength(3)
    expect(parsed[0]).toMatchObject({ kind: 'drag', x: 10, y: 20, x2: 30, y2: 40, durationMs: 500 })
    expect(parsed[1]).toEqual({
      id: 2,
      rawLine: 'STROKE "100,100 120,90; 140,100" 300',
      kind: 'stroke',
      points: [{ x: 100, y: 100 }, { x: 120, y: 90 }, { x: 140, y: 100 }],
      durationMs: 300,
    })
    expect(parsed[2]).toMatchObject({ kind: 'wait', ms: 200 })
    const noDuration = commands(new UnifiedStreamParser().push('DRAG 1 2 3 4\nSTROKE "1,2 3,4"\n'))
    expect(noDuration[0]).toMatchObject({ kind: 'drag', x: 1, y: 2, x2: 3, y2: 4 })
    expect(noDuration).toHaveLength(2)
    expect(noDuration[0]).not.toHaveProperty('durationMs')
    expect(noDuration[1]).toMatchObject({ kind: 'stroke', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] })
    expect(noDuration[1]).not.toHaveProperty('durationMs')
  })

  it('keeps optional arguments separate from the next command keyword and resolves absent optionals at line end', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push(
      'TASK_ADD "Open report" 60 stream-1\n' +
      'TASK_ADD "Open" 60 CLICK 1 2\n' +
      'NOTE_SET goal "x" fact CLICK 3 4\n' +
      'NOTE_SET plain "no kind"\r\n' +
      'YIELD "waiting" NOOP DONE "all set"\n',
    )
    const parsed = commands(events)
    expect(parsed.map(c => c.kind)).toEqual([
      'task_add', 'task_add', 'click', 'note_set', 'click', 'note_set', 'yield', 'noop', 'done',
    ])
    expect(parsed[0]).toEqual({
      id: 1,
      rawLine: 'TASK_ADD "Open report" 60 stream-1',
      kind: 'task_add',
      title: 'Open report',
      priority: 60,
      streamId: 'stream-1',
    })
    expect(parsed[1]).toEqual({ id: 2, rawLine: 'TASK_ADD "Open" 60', kind: 'task_add', title: 'Open', priority: 60 })
    expect(parsed[2]).toMatchObject({ id: 3, kind: 'click', x: 1, y: 2 })
    expect(parsed[3]).toMatchObject({ id: 4, kind: 'note_set', key: 'goal', value: 'x', noteKind: 'fact' })
    expect(parsed[4]).toMatchObject({ id: 5, kind: 'click', x: 3, y: 4 })
    expect(parsed[5]).toEqual({ id: 6, rawLine: 'NOTE_SET plain "no kind"', kind: 'note_set', key: 'plain', value: 'no kind' })
    expect(parsed[6]).toMatchObject({ id: 7, kind: 'yield', reason: 'waiting' })
    expect(parsed[7]).toEqual({ id: 8, rawLine: 'NOOP', kind: 'noop' })
    expect(parsed[8]).toMatchObject({ id: 9, kind: 'done', summary: 'all set' })
    expect(parser.finish()).toEqual([])
  })

  it('handles multiple commands in one chunk and ignores blank lines', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push('\n  \nWAIT 100\nSAY "ok"\n\nDONE\n')
    expect(commands(events).map(c => c.kind)).toEqual(['wait', 'say', 'done'])
    expect(commands(events).map(c => c.id)).toEqual([1, 2, 3])
  })

  it('emits a quoted trailing command before finish, flushes an unquoted trailing word at finish, and ignores later input', () => {
    const parser = new UnifiedStreamParser()
    expect(parser.push('SAY "tail"')).toEqual([
      { kind: 'command', command: { id: 1, rawLine: 'SAY "tail"', kind: 'say', text: 'tail' } },
    ])
    expect(parser.push('WAIT 25')).toEqual([])
    expect(parser.finish()).toEqual([
      { kind: 'command', command: { id: 2, rawLine: 'WAIT 25', kind: 'wait', ms: 25 } },
    ])
    expect(parser.isFinished).toBe(true)
    expect(parser.finish()).toEqual([])
    expect(parser.push('CLICK 1 2\n')).toEqual([])
  })

  it('skips prose and malformed lines in non-strict mode while executing later commands', () => {
    const parser = new UnifiedStreamParser({ strict: false })
    const events = parser.push(
      '我先解释一下：这里不是命令。\n' +
      'TYPE "unterminated\n' +
      'NOTE_SET checkpoint "focused" fact\n' +
      'CLICK 40 40 WAIT 100\n',
    )
    expect(commands(events).map(c => c.kind)).toEqual(['note_set', 'click', 'wait'])
    expect(commands(events).map(c => c.id)).toEqual([1, 2, 3])
  })

  it('rejects unknown commands with PROTOCOL_VIOLATION and rawLine, then halts', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push('CLICK 1 2\nSHELL rm -rf /\nCLICK 3 4\n')
    expect(events).toEqual([
      { kind: 'command', command: { id: 1, rawLine: 'CLICK 1 2', kind: 'click', x: 1, y: 2 } },
      { kind: 'error', code: 'PROTOCOL_VIOLATION', message: expect.stringContaining('SHELL'), rawLine: 'SHELL rm -rf /' },
    ])
    expect(parser.isHalted).toBe(true)
    expect(parser.push('CLICK 5 6\n')).toEqual([])
    expect(parser.finish()).toEqual([])
  })

  it('rejects invalid arguments with INVALID_ARGUMENTS and rawLine', () => {
    const cases: Array<[string, string, string?]> = [
      ['TASK_ADD "t" 101', 'priority above range'],
      ['TASK_ADD "t" -1', 'priority below range'],
      ['TASK_ADD "t" 1.5', 'priority not integer'],
      ['TASK_ADD t 10', 'title not quoted'],
      ['TASK_ADD "t" 10 bad/id', 'invalid streamId'],
      ['TASK_ACTIVATE', 'missing task id'],
      ['TASK_COMPLETE t-1 evidence', 'evidence not quoted'],
      ['TASK_BLOCK t-1', 'missing reason'],
      ['NOTE_SET k "v" instruction', 'invalid note kind'],
      ['NOTE_APPEND k v', 'value not quoted'],
      ['ACTIVATE btn', 'target missing @'],
      ['FILL @ok ""', 'empty text'],
      ['SELECT @bad/name', 'invalid target chars'],
      ['MENU_SELECT File > Save As', 'menu not quoted', 'MENU_SELECT File'],
      ['DRAG_TO @one', 'missing target'],
      ['GRAB', 'missing target'],
      ['WAIT_UNTIL "cond" 49', 'timeout below range'],
      ['WAIT_UNTIL "cond" 30001', 'timeout above range'],
      ['WAIT_UNTIL "" 500', 'empty condition'],
      ['CLICK 4097 0', 'x above range'],
      ['CLICK -1 0', 'x negative'],
      ['DOUBLE_CLICK 0 5000', 'y above range'],
      ['RIGHT_CLICK 1', 'missing y'],
      ['DRAG 1 2 3', 'missing coordinate'],
      ['DRAG 1 2 3 4 5001', 'duration above range'],
      ['DRAG 1 2 3 4 49', 'duration below range'],
      ['STROKE "1,2"', 'too few points'],
      ['STROKE "1,2 3"', 'odd coordinate count'],
      ['STROKE "1,2 3,4" 5001', 'stroke duration above range'],
      ['STROKE "1,2 3,4" 49', 'stroke duration below range'],
      ['SCROLL 1 2 51', 'dy above range'],
      ['SCROLL 1 2 -51', 'dy below range'],
      ['TYPE "unterminated', 'unterminated string'],
      ['TYPE "\\q"', 'invalid escape'],
      ['TYPE', 'missing text'],
      ['KEY ctrl+shift+$', 'invalid key chars'],
      ['WAIT 0', 'wait below range'],
      ['WAIT 10001', 'wait above range'],
      ['WAIT 1.5', 'wait not integer'],
      ['SAY 42', 'say not quoted'],
    ]
    for (const [line, label, rawLine] of cases) {
      const parser = new UnifiedStreamParser()
      const events = parser.push(`${line}\n`)
      expect(events, label).toHaveLength(1)
      expect(events[0], label).toMatchObject({ kind: 'error', code: 'INVALID_ARGUMENTS', rawLine: rawLine ?? line })
      expect(parser.isHalted, label).toBe(true)
    }
  })

  it('emits a fixed-arity command before reporting trailing tokens in strict mode', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push('MOVE 1 2 3\n')
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ kind: 'command', command: { id: 1, rawLine: 'MOVE 1 2', kind: 'move', x: 1, y: 2 } })
    expect(events[1]).toMatchObject({ kind: 'error', code: 'PROTOCOL_VIOLATION', rawLine: '3' })
    expect(parser.isHalted).toBe(true)
  })

  it('rejects protocol errors on the flushed finish line', () => {
    const parser = new UnifiedStreamParser()
    expect(parser.push('BOGUS')).toEqual([])
    expect(parser.finish()).toEqual([
      { kind: 'error', code: 'PROTOCOL_VIOLATION', message: expect.stringContaining('BOGUS'), rawLine: 'BOGUS' },
    ])
  })

  it('validates numeric and key boundaries inclusively', () => {
    expect(parseUnifiedCommandLine('CLICK 0 4096', 1)).toMatchObject({ kind: 'click', x: 0, y: 4096 })
    expect(parseUnifiedCommandLine('WAIT 1', 1)).toMatchObject({ kind: 'wait', ms: 1 })
    expect(parseUnifiedCommandLine('WAIT 10000', 1)).toMatchObject({ kind: 'wait', ms: 10000 })
    expect(parseUnifiedCommandLine('WAIT_UNTIL "c" 50', 1)).toMatchObject({ timeoutMs: 50 })
    expect(parseUnifiedCommandLine('WAIT_UNTIL "c" 30000', 1)).toMatchObject({ timeoutMs: 30000 })
    expect(parseUnifiedCommandLine('SCROLL 0 0 -50', 1)).toMatchObject({ dy: -50 })
    expect(parseUnifiedCommandLine('SCROLL 0 0 50', 1)).toMatchObject({ dy: 50 })
    expect(parseUnifiedCommandLine('TASK_ADD "t" 0', 1)).toMatchObject({ priority: 0 })
    expect(parseUnifiedCommandLine('TASK_ADD "t" 100', 1)).toMatchObject({ priority: 100 })
    expect(parseUnifiedCommandLine('KEY Esc', 1)).toMatchObject({ keys: 'Esc' })
    expect(parseUnifiedCommandLine('KEY ArrowLeft', 1)).toMatchObject({ keys: 'left' })
    expect(parseUnifiedCommandLine('KEY ArrowDown', 1)).toMatchObject({ keys: 'down' })
    expect(parseUnifiedCommandLine('KEY Control+Shift+S', 1)).toMatchObject({ keys: 'ctrl+Shift+S' })
  })

  it('decodes JSON string escapes in text arguments', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push(
      'TYPE "quote \\" backslash \\\\ newline \\n tab \\t unicode \\u4f60\\u597d"\n' +
      'SAY "say \\"hi\\""\n' +
      'MENU_SELECT "File > Save \\"As\\""\n' +
      'FILL @field "line1\\nline2"\n' +
      'NOTE_SET note "a\\tb"\n' +
      'TASK_COMPLETE t1 "evidence: \\"ok\\""\n',
    )
    const parsed = commands(events)
    expect(parsed[0]).toMatchObject({
      kind: 'type',
      text: 'quote " backslash \\ newline \n tab \t unicode 你好',
    })
    expect(parsed[1]).toMatchObject({ kind: 'say', text: 'say "hi"' })
    expect(parsed[2]).toMatchObject({ kind: 'menu_select', menu: 'File > Save "As"' })
    expect(parsed[3]).toMatchObject({ kind: 'fill', text: 'line1\nline2' })
    expect(parsed[4]).toMatchObject({ kind: 'note_set', value: 'a\tb' })
    expect(parsed[5]).toMatchObject({ kind: 'task_complete', evidence: 'evidence: "ok"' })
  })

  it('preserves the original line in rawLine and id', () => {
    const line = '  ACTIVATE @target  '
    expect(parseUnifiedCommandLine(line, 7)).toEqual({
      id: 7,
      rawLine: line,
      kind: 'activate',
      target: 'target',
    })
  })
})

describe('UnifiedStreamParser bounds', () => {
  it('rejects an unterminated command that grows beyond the parser buffer limit', () => {
    const parser = new UnifiedStreamParser()
    const events = parser.push(`TYPE "${'x'.repeat(20_000)}`)
    expect(events).toEqual([
      { kind: 'error', code: 'PROTOCOL_VIOLATION', message: expect.stringContaining('16384'), rawLine: expect.any(String) },
    ])
    expect(parser.isHalted).toBe(true)
    expect(parser.push('CLICK 1 2\n')).toEqual([])
  })
})

describe('describeUnifiedCommand', () => {
  it('redacts TYPE and FILL text to character counts', () => {
    const type = parseUnifiedCommandLine('TYPE "super secret password"', 1)
    const fill = parseUnifiedCommandLine('FILL @password "hunter2"', 2)
    const describedType = describeUnifiedCommand(type)
    const describedFill = describeUnifiedCommand(fill)
    expect(describedType).toBe('TYPE(21 chars)')
    expect(describedType).not.toContain('secret')
    expect(describedFill).toBe('FILL(@password, 7 chars)')
    expect(describedFill).not.toContain('hunter2')
  })

  it('describes every command kind stably', () => {
    const lines = [
      'TASK_ADD "Open" 10 s1',
      'TASK_ACTIVATE t1',
      'TASK_COMPLETE t1 "done"',
      'TASK_BLOCK t1 "blocked"',
      'NOTE_SET k "v" fact',
      'NOTE_APPEND k "more"',
      'NOTE_DELETE k',
      'ACTIVATE @a',
      'FILL @a "hello"',
      'SELECT @a',
      'MENU_SELECT "File > Save As"',
      'DRAG_TO @a @b',
      'GRAB @a',
      'WAIT_UNTIL "ready" 1000',
      'CLICK 1 2',
      'DOUBLE_CLICK 1 2',
      'RIGHT_CLICK 1 2',
      'MOVE 1 2',
      'DRAG 1 2 3 4',
      'STROKE "1,2 3,4 5,6" 300',
      'SCROLL 1 2 -3',
      'TYPE "abc"',
      'KEY ctrl+c',
      'WAIT 5',
      'YIELD',
      'YIELD "why"',
      'NOOP',
      'NOOP "why"',
      'SAY "hi"',
      'DONE',
      'DONE "all set"',
    ]
    const descriptions = lines.map((line, index) => describeUnifiedCommand(parseUnifiedCommandLine(line, index + 1)))
    expect(descriptions).toEqual([
      'TASK_ADD("Open", priority=10, stream=s1)',
      'TASK_ACTIVATE(t1)',
      'TASK_COMPLETE(t1, "done")',
      'TASK_BLOCK(t1, "blocked")',
      'NOTE_SET(k, kind=fact, "v")',
      'NOTE_APPEND(k, "more")',
      'NOTE_DELETE(k)',
      'ACTIVATE(@a)',
      'FILL(@a, 5 chars)',
      'SELECT(@a)',
      'MENU_SELECT("File > Save As")',
      'DRAG_TO(@a -> @b)',
      'GRAB(@a)',
      'WAIT_UNTIL("ready", 1000ms)',
      'CLICK(1, 2)',
      'DOUBLE_CLICK(1, 2)',
      'RIGHT_CLICK(1, 2)',
      'MOVE(1, 2)',
      'DRAG(1, 2 -> 3, 4)',
      'STROKE(3 pts, 300ms)',
      'SCROLL(1, 2, dy=-3)',
      'TYPE(3 chars)',
      'KEY(ctrl+c)',
      'WAIT(5ms)',
      'YIELD()',
      'YIELD("why")',
      'NOOP()',
      'NOOP("why")',
      'SAY("hi")',
      'DONE()',
      'DONE("all set")',
    ])
  })
})

describe('buildUnifiedProtocolPrompt', () => {
  it('returns stable English protocol instructions', () => {
    const first = buildUnifiedProtocolPrompt()
    const second = buildUnifiedProtocolPrompt()
    expect(first).toBe(second)
    expect(first.length).toBeGreaterThan(0)
    expect(first).toContain('streaming command protocol')
    expect(first).toContain('Separate commands with whitespace')
    expect(first).toContain('without waiting for a newline')
    expect(first).toContain('WAIT 200 between consecutive inputs')
    expect(first).toContain('observations while')
    expect(first).toContain('explicitly decided to act')
    expect(first).toContain('Tasks and notes are structured state')
    for (const name of [
      'TASK_ADD', 'TASK_ACTIVATE', 'TASK_COMPLETE', 'TASK_BLOCK',
      'NOTE_SET', 'NOTE_APPEND', 'NOTE_DELETE', 'WAIT_UNTIL',
      'CLICK', 'DOUBLE_CLICK', 'RIGHT_CLICK', 'MOVE', 'DRAG', 'STROKE', 'SCROLL', 'TYPE', 'KEY', 'WAIT',
      'YIELD', 'NOOP', 'SAY', 'DONE',
    ]) {
      expect(first).toContain(name)
    }
    expect(first).toContain('WAIT_UNTIL "human_idle"|"frame_change"')
    expect(first).toContain('image=WxH')
    expect(first).toContain('aspect ratio')
    expect(first).not.toContain('ACTIVATE @target')
    expect(first).not.toContain('0..4096')
    expect(first).not.toMatch(/action:\w+>?\s*-\s*(begin|end)/)
  })
})
