/**
 * Unified streaming command protocol for the single-model realtime desktop agent.
 *
 * Consumes incremental model text chunks and emits each validated command as soon as its
 * required arguments complete. Whitespace (spaces, tabs, or newlines) separates commands,
 * so several commands may share one line and fixed-arity commands execute before a line
 * ends. Text arguments are JSON double-quoted strings; strings and their closing quote
 * delimit themselves. Protocol errors reject the command with a code and raw text; in
 * strict mode the parser then halts so no later command executes.
 *
 * Syntax: fixed uppercase command name, space-separated arguments, JSON double-quoted
 * strings for text values, and `@name` targets matching `[A-Za-z0-9_.:-]+`.
 *
 * @module @deepseek-ai/dsh-realtime-agent/unified-protocol
 */

import { RealtimeError } from './types.ts'

/** Task priority range accepted by `TASK_ADD`. */
export type TaskPriority = number

/** Structured note categories accepted by `NOTE_SET`. */
export type NoteKind = 'fact' | 'hypothesis' | 'constraint' | 'checkpoint' | 'skill'

/** Error codes emitted by the unified protocol parser. */
export type UnifiedProtocolErrorCode = 'PROTOCOL_VIOLATION' | 'INVALID_ARGUMENTS'

interface UnifiedCommandBase {
  /** Monotonic command identifier, starting at 1 per parser instance. */
  readonly id: number
  /** Original command text without surrounding whitespace separators. */
  readonly rawLine: string
}

/** Validated command parsed from one completed line. */
export type UnifiedCommand = UnifiedCommandBase & (
  | { readonly kind: 'task_add'; readonly title: string; readonly priority: number; readonly streamId?: string }
  | { readonly kind: 'task_activate'; readonly taskId: string }
  | { readonly kind: 'task_complete'; readonly taskId: string; readonly evidence: string }
  | { readonly kind: 'task_block'; readonly taskId: string; readonly reason: string }
  | { readonly kind: 'note_set'; readonly key: string; readonly value: string; readonly noteKind?: NoteKind }
  | { readonly kind: 'note_append'; readonly key: string; readonly value: string }
  | { readonly kind: 'note_delete'; readonly key: string }
  | { readonly kind: 'activate'; readonly target: string }
  | { readonly kind: 'fill'; readonly target: string; readonly text: string }
  | { readonly kind: 'select'; readonly target: string }
  | { readonly kind: 'menu_select'; readonly menu: string }
  | { readonly kind: 'drag_to'; readonly source: string; readonly target: string }
  | { readonly kind: 'grab'; readonly target: string }
  | { readonly kind: 'wait_until'; readonly condition: string; readonly timeoutMs: number }
  | { readonly kind: 'plan'; readonly goal: string }
  | { readonly kind: 'plan_update'; readonly goal: string }
  | { readonly kind: 'plan_cancel'; readonly reason?: string }
  | { readonly kind: 'plan_assume'; readonly text: string }
  | { readonly kind: 'plan_missing'; readonly text: string }
  | { readonly kind: 'plan_next'; readonly text: string }
  | { readonly kind: 'plan_prepare'; readonly key: string; readonly value: string }
  | { readonly kind: 'await'; readonly mode: 'input' | 'more_context' | 'user_confirmation'; readonly reason?: string }
  | { readonly kind: 'open_app'; readonly name: string }
  | { readonly kind: 'focus_window'; readonly query: string }
  | { readonly kind: 'zoom'; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  | { readonly kind: 'zoom_cursor' }
  | { readonly kind: 'click'; readonly x: number; readonly y: number }
  | { readonly kind: 'double_click'; readonly x: number; readonly y: number }
  | { readonly kind: 'right_click'; readonly x: number; readonly y: number }
  | { readonly kind: 'move'; readonly x: number; readonly y: number }
  | { readonly kind: 'drag'; readonly x: number; readonly y: number; readonly x2: number; readonly y2: number; readonly durationMs?: number }
  | { readonly kind: 'stroke'; readonly points: readonly { readonly x: number; readonly y: number }[]; readonly durationMs?: number }
  | { readonly kind: 'scroll'; readonly x: number; readonly y: number; readonly dy: number }
  | { readonly kind: 'scroll_up'; readonly x: number; readonly y: number; readonly amount: number }
  | { readonly kind: 'scroll_down'; readonly x: number; readonly y: number; readonly amount: number }
  | { readonly kind: 'type'; readonly text: string }
  | { readonly kind: 'key'; readonly keys: string }
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'yield'; readonly reason?: string }
  | { readonly kind: 'noop'; readonly reason?: string }
  | { readonly kind: 'say'; readonly text: string }
  | { readonly kind: 'done'; readonly summary?: string }
)

/** Event emitted by the parser for each completed non-empty line. */
export type UnifiedStreamEvent =
  | { readonly kind: 'command'; readonly command: UnifiedCommand }
  | { readonly kind: 'error'; readonly code: UnifiedProtocolErrorCode; readonly message: string; readonly rawLine: string }

const IDENT_RE = /^[A-Za-z0-9_.:-]+$/
const TARGET_RE = /^@([A-Za-z0-9_.:-]+)$/
const KEY_COMBO_RE = /^[a-zA-Z0-9_+.-]{1,40}$/
const KEY_ALIASES: ReadonlyMap<string, string> = new Map<string, string>([
  ['arrowleft', 'left'],
  ['leftarrow', 'left'],
  ['arrowright', 'right'],
  ['rightarrow', 'right'],
  ['arrowup', 'up'],
  ['uparrow', 'up'],
  ['arrowdown', 'down'],
  ['downarrow', 'down'],
  ['control', 'ctrl'],
  ['option', 'alt'],
  ['return', 'enter'],
  ['escape', 'esc'],
  ['del', 'delete'],
  ['ins', 'insert'],
  ['bs', 'backspace'],
  ['pgup', 'pageup'],
  ['pgdn', 'pagedown'],
  ['spacebar', 'space'],
  ['meta', 'win'],
  ['cmd', 'win'],
  ['super', 'win'],
])

function normalizeKeyCombo(keys: string): string {
  return keys.split('+').map((part) => {
    const trimmed = part.trim()
    return KEY_ALIASES.get(trimmed.toLowerCase()) ?? trimmed
  }).join('+')
}
const NUMBER_RE = /^-?\d+(?:\.\d+)?$/
const INTEGER_RE = /^-?\d+$/
const NOTE_KINDS: ReadonlySet<string> = new Set<NoteKind>([
  'fact',
  'hypothesis',
  'constraint',
  'checkpoint',
  'skill',
])

interface StringToken {
  readonly kind: 'string'
  readonly value: string
}

interface WordToken {
  readonly kind: 'word'
  readonly value: string
}

type Token = StringToken | WordToken

function invalid(message: string): RealtimeError {
  return new RealtimeError(message, 'INVALID_ARGUMENTS')
}

function tokenize(rest: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < rest.length) {
    if (rest[i] === ' ' || rest[i] === '\t') {
      i += 1
      continue
    }
    if (rest[i] === '"') {
      let j = i + 1
      let escaped = false
      while (j < rest.length) {
        const ch = rest[j]
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          break
        }
        j += 1
      }
      if (j >= rest.length) {
        throw invalid('Unterminated JSON string argument')
      }
      const raw = rest.slice(i, j + 1)
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        throw new RealtimeError('Invalid JSON string argument', 'INVALID_ARGUMENTS', { cause: error })
      }
      if (typeof parsed !== 'string') {
        throw invalid('String argument must be a JSON string')
      }
      tokens.push({ kind: 'string', value: parsed })
      i = j + 1
      continue
    }
    let j = i
    while (j < rest.length && rest[j] !== ' ' && rest[j] !== '\t') {
      j += 1
    }
    tokens.push({ kind: 'word', value: rest.slice(i, j) })
    i = j
  }
  return tokens
}

function requireCount(tokens: readonly Token[], command: string, min: number, max: number): void {
  if (tokens.length < min || tokens.length > max) {
    const expected = min === max ? String(min) : `${min}..${max}`
    throw invalid(`${command} expects ${expected} argument(s), got ${tokens.length}`)
  }
}

function requireString(tokens: readonly Token[], index: number, label: string): string {
  const token = tokens[index]
  if (token === undefined || token.kind !== 'string') {
    throw invalid(`${label} must be a JSON double-quoted string`)
  }
  return token.value
}

function requireWord(tokens: readonly Token[], index: number, label: string): string {
  const token = tokens[index]
  if (token === undefined || token.kind !== 'word') {
    throw invalid(`${label} must be an unquoted token`)
  }
  return token.value
}

function requireIdent(tokens: readonly Token[], index: number, label: string): string {
  const value = requireWord(tokens, index, label)
  if (!IDENT_RE.test(value)) {
    throw invalid(`${label} must match [A-Za-z0-9_.:-]+ (got "${value}")`)
  }
  return value
}

function requireTarget(tokens: readonly Token[], index: number, label: string): string {
  const value = requireWord(tokens, index, label)
  const match = TARGET_RE.exec(value)
  if (match === null) {
    throw invalid(`${label} must be @target matching [A-Za-z0-9_.:-]+ (got "${value}")`)
  }
  return match[1] ?? ''
}

function requireInt(tokens: readonly Token[], index: number, label: string, min: number, max: number): number {
  const value = requireWord(tokens, index, label)
  if (!INTEGER_RE.test(value)) {
    throw invalid(`${label} must be an integer in ${min}..${max} (got "${value}")`)
  }
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw invalid(`${label} must be an integer in ${min}..${max} (got "${value}")`)
  }
  return n
}

function requireCoord(tokens: readonly Token[], index: number, label: string): number {
  const value = requireWord(tokens, index, label)
  if (!NUMBER_RE.test(value)) {
    throw invalid(`${label} must be a coordinate in 0..4096 (got "${value}")`)
  }
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 4096) {
    throw invalid(`${label} must be a coordinate in 0..4096 (got "${value}")`)
  }
  return Math.round(n * 10) / 10
}

function parseStrokePoints(value: string): Array<{ readonly x: number; readonly y: number }> {
  const parts = value.trim().split(/[\s,;]+/).filter(part => part.length > 0)
  if (parts.length < 4 || parts.length % 2 !== 0) {
    throw invalid('STROKE points must contain at least 2 "x,y" pairs with an even coordinate count')
  }
  if (parts.length > 256) throw invalid('STROKE supports at most 128 points')
  const points: Array<{ readonly x: number; readonly y: number }> = []
  for (let i = 0; i < parts.length; i += 2) {
    const xs = parts[i] ?? ''
    const ys = parts[i + 1] ?? ''
    if (!NUMBER_RE.test(xs) || !NUMBER_RE.test(ys)) {
      throw invalid('STROKE points must be numeric coordinates')
    }
    const x = Number(xs)
    const y = Number(ys)
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 4096 || y < 0 || y > 4096) {
      throw invalid('STROKE coordinates must be in 0..4096')
    }
    points.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 })
  }
  return points
}

function requireNonEmpty(value: string, label: string): string {
  if (value.length === 0) {
    throw invalid(`${label} must not be empty`)
  }
  return value
}

function optionalString(tokens: readonly Token[], label: string): string | undefined {
  requireCount(tokens, label, 0, 1)
  if (tokens.length === 0) return undefined
  return requireString(tokens, 0, label)
}

/**
 * Parse and validate one complete command line.
 *
 * @param line - Complete line without terminator; surrounding whitespace is ignored for parsing and preserved in `rawLine`.
 * @param id - Monotonic command id to attach.
 * @returns The validated command with its id and original line.
 * @throws {RealtimeError} `PROTOCOL_VIOLATION` for an unknown command and `INVALID_ARGUMENTS` for malformed arguments.
 */
export function parseUnifiedCommandLine(line: string, id: number): UnifiedCommand {
  const trimmed = line.trim()
  if (trimmed.length === 0) {
    throw new RealtimeError('Empty command line', 'PROTOCOL_VIOLATION')
  }
  const match = /^([A-Z_]+)(?:[ \t]+(.*))?$/.exec(trimmed)
  if (match === null) {
    throw new RealtimeError(`Unrecognized command line: "${trimmed}"`, 'PROTOCOL_VIOLATION')
  }
  const name = match[1] ?? ''
  const tokens = tokenize(match[2] ?? '')

  switch (name) {
    case 'TASK_ADD': {
      requireCount(tokens, name, 2, 3)
      const title = requireNonEmpty(requireString(tokens, 0, 'title'), 'title')
      const priority = requireInt(tokens, 1, 'priority', 0, 100)
      if (tokens.length === 3) {
        const streamId = requireIdent(tokens, 2, 'streamId')
        return { id, rawLine: line, kind: 'task_add', title, priority, streamId }
      }
      return { id, rawLine: line, kind: 'task_add', title, priority }
    }
    case 'TASK_ACTIVATE': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'task_activate', taskId: requireIdent(tokens, 0, 'taskId') }
    }
    case 'TASK_COMPLETE': {
      requireCount(tokens, name, 2, 2)
      return {
        id,
        rawLine: line,
        kind: 'task_complete',
        taskId: requireIdent(tokens, 0, 'taskId'),
        evidence: requireString(tokens, 1, 'evidence'),
      }
    }
    case 'TASK_BLOCK': {
      requireCount(tokens, name, 2, 2)
      return {
        id,
        rawLine: line,
        kind: 'task_block',
        taskId: requireIdent(tokens, 0, 'taskId'),
        reason: requireString(tokens, 1, 'reason'),
      }
    }
    case 'NOTE_SET': {
      requireCount(tokens, name, 2, 3)
      const key = requireIdent(tokens, 0, 'key')
      const value = requireString(tokens, 1, 'value')
      if (tokens.length === 3) {
        const noteKind = requireWord(tokens, 2, 'noteKind')
        if (!NOTE_KINDS.has(noteKind)) {
          throw invalid(`noteKind must be one of fact|hypothesis|constraint|checkpoint|skill (got "${noteKind}")`)
        }
        return { id, rawLine: line, kind: 'note_set', key, value, noteKind: noteKind as NoteKind }
      }
      return { id, rawLine: line, kind: 'note_set', key, value }
    }
    case 'NOTE_APPEND': {
      requireCount(tokens, name, 2, 2)
      return {
        id,
        rawLine: line,
        kind: 'note_append',
        key: requireIdent(tokens, 0, 'key'),
        value: requireString(tokens, 1, 'value'),
      }
    }
    case 'NOTE_DELETE': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'note_delete', key: requireIdent(tokens, 0, 'key') }
    }
    case 'ACTIVATE': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'activate', target: requireTarget(tokens, 0, 'target') }
    }
    case 'FILL': {
      requireCount(tokens, name, 2, 2)
      const target = requireTarget(tokens, 0, 'target')
      const text = requireNonEmpty(requireString(tokens, 1, 'text'), 'text')
      return { id, rawLine: line, kind: 'fill', target, text }
    }
    case 'SELECT': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'select', target: requireTarget(tokens, 0, 'target') }
    }
    case 'MENU_SELECT': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'menu_select', menu: requireString(tokens, 0, 'menu') }
    }
    case 'DRAG_TO': {
      requireCount(tokens, name, 2, 2)
      return {
        id,
        rawLine: line,
        kind: 'drag_to',
        source: requireTarget(tokens, 0, 'source'),
        target: requireTarget(tokens, 1, 'target'),
      }
    }
    case 'GRAB': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'grab', target: requireTarget(tokens, 0, 'target') }
    }
    case 'WAIT_UNTIL': {
      requireCount(tokens, name, 2, 2)
      const condition = requireNonEmpty(requireString(tokens, 0, 'condition'), 'condition')
      const timeoutMs = requireInt(tokens, 1, 'timeoutMs', 50, 30000)
      return { id, rawLine: line, kind: 'wait_until', condition, timeoutMs }
    }
    case 'ZOOM_CURSOR':
      requireCount(tokens, name, 0, 0)
      return { id, rawLine: line, kind: 'zoom_cursor' }
    case 'ZOOM':
      requireCount(tokens, name, 4, 4)
      return {
        id, rawLine: line, kind: 'zoom',
        x: requireInt(tokens, 0, 'x', 0, 16383),
        y: requireInt(tokens, 1, 'y', 0, 16383),
        width: requireInt(tokens, 2, 'width', 1, 16384),
        height: requireInt(tokens, 3, 'height', 1, 16384),
      }
    case 'CLICK':
    case 'DOUBLE_CLICK':
    case 'RIGHT_CLICK':
    case 'MOVE': {
      requireCount(tokens, name, 2, 2)
      const x = requireCoord(tokens, 0, 'x')
      const y = requireCoord(tokens, 1, 'y')
      if (name === 'CLICK') return { id, rawLine: line, kind: 'click', x, y }
      if (name === 'DOUBLE_CLICK') return { id, rawLine: line, kind: 'double_click', x, y }
      if (name === 'RIGHT_CLICK') return { id, rawLine: line, kind: 'right_click', x, y }
      return { id, rawLine: line, kind: 'move', x, y }
    }
    case 'DRAG': {
      requireCount(tokens, name, 4, 5)
      return {
        id,
        rawLine: line,
        kind: 'drag',
        x: requireCoord(tokens, 0, 'x1'),
        y: requireCoord(tokens, 1, 'y1'),
        x2: requireCoord(tokens, 2, 'x2'),
        y2: requireCoord(tokens, 3, 'y2'),
        ...tokens.length === 5 ? { durationMs: requireInt(tokens, 4, 'durationMs', 50, 5000) } : {},
      }
    }
    case 'STROKE': {
      requireCount(tokens, name, 1, 2)
      const points = parseStrokePoints(requireString(tokens, 0, 'points'))
      return {
        id,
        rawLine: line,
        kind: 'stroke',
        points,
        ...tokens.length === 2 ? { durationMs: requireInt(tokens, 1, 'durationMs', 50, 5000) } : {},
      }
    }
    case 'SCROLL': {
      requireCount(tokens, name, 3, 3)
      return {
        id,
        rawLine: line,
        kind: 'scroll',
        x: requireCoord(tokens, 0, 'x'),
        y: requireCoord(tokens, 1, 'y'),
        dy: requireInt(tokens, 2, 'dy', -50, 50),
      }
    }
    case 'SCROLL_UP':
    case 'SCROLL_DOWN': {
      requireCount(tokens, name, 3, 3)
      const x = requireCoord(tokens, 0, 'x')
      const y = requireCoord(tokens, 1, 'y')
      const amount = requireInt(tokens, 2, 'amount', 1, 50)
      return { id, rawLine: line, kind: name === 'SCROLL_UP' ? 'scroll_up' : 'scroll_down', x, y, amount }
    }
    case 'PLAN': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'plan', goal: requireNonEmpty(requireString(tokens, 0, 'goal'), 'goal') }
    }
    case 'PLAN_UPDATE': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'plan_update', goal: requireNonEmpty(requireString(tokens, 0, 'goal'), 'goal') }
    }
    case 'PLAN_CANCEL': {
      const reason = optionalString(tokens, name)
      return { id, rawLine: line, kind: 'plan_cancel', ...reason !== undefined ? { reason } : {} }
    }
    case 'ASSUME': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'plan_assume', text: requireNonEmpty(requireString(tokens, 0, 'text'), 'text') }
    }
    case 'MISSING': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'plan_missing', text: requireNonEmpty(requireString(tokens, 0, 'text'), 'text') }
    }
    case 'NEXT': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'plan_next', text: requireNonEmpty(requireString(tokens, 0, 'text'), 'text') }
    }
    case 'PREPARE': {
      requireCount(tokens, name, 2, 2)
      const key = requireIdent(tokens, 0, 'key')
      const value = requireNonEmpty(requireString(tokens, 1, 'value'), 'value')
      return { id, rawLine: line, kind: 'plan_prepare', key, value }
    }
    case 'AWAIT_INPUT':
    case 'AWAIT_MORE_CONTEXT':
    case 'AWAIT_USER_CONFIRMATION': {
      const reason = optionalString(tokens, name)
      const mode = name === 'AWAIT_INPUT' ? 'input' : name === 'AWAIT_MORE_CONTEXT' ? 'more_context' : 'user_confirmation'
      return { id, rawLine: line, kind: 'await', mode, ...reason !== undefined ? { reason } : {} }
    }
    case 'OPEN_APP': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'open_app', name: requireNonEmpty(requireString(tokens, 0, 'name'), 'name') }
    }
    case 'FOCUS_WINDOW': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'focus_window', query: requireNonEmpty(requireString(tokens, 0, 'query'), 'query') }
    }
    case 'TYPE': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'type', text: requireNonEmpty(requireString(tokens, 0, 'text'), 'text') }
    }
    case 'KEY': {
      requireCount(tokens, name, 1, 1)
      const token = tokens[0]
      if (token === undefined) throw invalid('KEY requires a combo')
      const keys = normalizeKeyCombo(token.value)
      if (!KEY_COMBO_RE.test(keys)) {
        throw invalid(`KEY combo must match [A-Za-z0-9_+.-]{1,40} (got "${token.value}")`)
      }
      return { id, rawLine: line, kind: 'key', keys }
    }
    case 'WAIT': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'wait', ms: requireInt(tokens, 0, 'ms', 1, 10000) }
    }
    case 'YIELD': {
      const reason = optionalString(tokens, name)
      if (reason === undefined) return { id, rawLine: line, kind: 'yield' }
      return { id, rawLine: line, kind: 'yield', reason }
    }
    case 'NOOP': {
      const reason = optionalString(tokens, name)
      if (reason === undefined) return { id, rawLine: line, kind: 'noop' }
      return { id, rawLine: line, kind: 'noop', reason }
    }
    case 'SAY': {
      requireCount(tokens, name, 1, 1)
      return { id, rawLine: line, kind: 'say', text: requireString(tokens, 0, 'text') }
    }
    case 'DONE': {
      const summary = optionalString(tokens, name)
      if (summary === undefined) return { id, rawLine: line, kind: 'done' }
      return { id, rawLine: line, kind: 'done', summary }
    }
    default:
      throw new RealtimeError(`Unregistered command "${name}" is rejected`, 'PROTOCOL_VIOLATION')
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected unified command: ${String(value)}`)
}

/**
 * Format a redacted single-line description of a command for logs and recent-action history.
 * `TYPE` and `FILL` expose only the typed character count so text content never leaks.
 *
 * @param command - Validated command to describe.
 * @returns Stable human-readable description without raw typed text.
 */
export function describeUnifiedCommand(command: UnifiedCommand): string {
  switch (command.kind) {
    case 'task_add': {
      const suffix = command.streamId === undefined ? '' : `, stream=${command.streamId}`
      return `TASK_ADD(${JSON.stringify(command.title)}, priority=${command.priority}${suffix})`
    }
    case 'task_activate':
      return `TASK_ACTIVATE(${command.taskId})`
    case 'task_complete':
      return `TASK_COMPLETE(${command.taskId}, ${JSON.stringify(command.evidence)})`
    case 'task_block':
      return `TASK_BLOCK(${command.taskId}, ${JSON.stringify(command.reason)})`
    case 'note_set': {
      const suffix = command.noteKind === undefined ? '' : `, kind=${command.noteKind}`
      return `NOTE_SET(${command.key}${suffix}, ${JSON.stringify(command.value)})`
    }
    case 'note_append':
      return `NOTE_APPEND(${command.key}, ${JSON.stringify(command.value)})`
    case 'note_delete':
      return `NOTE_DELETE(${command.key})`
    case 'activate':
      return `ACTIVATE(@${command.target})`
    case 'fill':
      return `FILL(@${command.target}, ${command.text.length} chars)`
    case 'select':
      return `SELECT(@${command.target})`
    case 'menu_select':
      return `MENU_SELECT(${JSON.stringify(command.menu)})`
    case 'drag_to':
      return `DRAG_TO(@${command.source} -> @${command.target})`
    case 'grab':
      return `GRAB(@${command.target})`
    case 'wait_until':
      return `WAIT_UNTIL(${JSON.stringify(command.condition)}, ${command.timeoutMs}ms)`
    case 'zoom':
      return `ZOOM(${command.x}, ${command.y}, ${command.width}, ${command.height})`
    case 'zoom_cursor':
      return 'ZOOM_CURSOR'
    case 'click':
      return `CLICK(${command.x}, ${command.y})`
    case 'double_click':
      return `DOUBLE_CLICK(${command.x}, ${command.y})`
    case 'right_click':
      return `RIGHT_CLICK(${command.x}, ${command.y})`
    case 'move':
      return `MOVE(${command.x}, ${command.y})`
    case 'drag':
      return `DRAG(${command.x}, ${command.y} -> ${command.x2}, ${command.y2}${command.durationMs !== undefined ? `, ${command.durationMs}ms` : ''})`
    case 'stroke':
      return `STROKE(${command.points.length} pts${command.durationMs !== undefined ? `, ${command.durationMs}ms` : ''})`
    case 'scroll':
      return `SCROLL(${command.x}, ${command.y}, dy=${command.dy})`
    case 'type':
      return `TYPE(${command.text.length} chars)`
    case 'key':
      return `KEY(${command.keys})`
    case 'wait':
      return `WAIT(${command.ms}ms)`
    case 'yield':
      return command.reason === undefined ? 'YIELD()' : `YIELD(${JSON.stringify(command.reason)})`
    case 'noop':
      return command.reason === undefined ? 'NOOP()' : `NOOP(${JSON.stringify(command.reason)})`
    case 'say':
      return `SAY(${JSON.stringify(command.text)})`
    case 'scroll_up':
      return `SCROLL_UP(${command.x}, ${command.y}, ${command.amount})`
    case 'scroll_down':
      return `SCROLL_DOWN(${command.x}, ${command.y}, ${command.amount})`
    case 'plan':
      return `PLAN(${JSON.stringify(command.goal)})`
    case 'plan_update':
      return `PLAN_UPDATE(${JSON.stringify(command.goal)})`
    case 'plan_cancel':
      return command.reason === undefined ? 'PLAN_CANCEL()' : `PLAN_CANCEL(${JSON.stringify(command.reason)})`
    case 'plan_assume':
      return `ASSUME(${JSON.stringify(command.text)})`
    case 'plan_missing':
      return `MISSING(${JSON.stringify(command.text)})`
    case 'plan_next':
      return `NEXT(${JSON.stringify(command.text)})`
    case 'plan_prepare':
      return `PREPARE(${command.key}, ${command.value.length} chars)`
    case 'await':
      return `AWAIT_${command.mode.toUpperCase()}(${command.reason === undefined ? '' : JSON.stringify(command.reason)})`
    case 'open_app':
      return `OPEN_APP(${JSON.stringify(command.name)})`
    case 'focus_window':
      return `FOCUS_WINDOW(${JSON.stringify(command.query)})`
    case 'done':
      return command.summary === undefined ? 'DONE()' : `DONE(${JSON.stringify(command.summary)})`
    default:
      return assertNever(command)
  }
}

const UNIFIED_PROTOCOL_PROMPT = `You control a desktop through a streaming command protocol.

Protocol rules:
- Write commands using the exact uppercase command name followed by space-separated arguments. Separate commands with whitespace (newlines or spaces). Text arguments are JSON double-quoted strings.
- A command executes as soon as its required arguments are complete, without waiting for a newline. Never split one command across lines. Blank lines are ignored and unknown commands are rejected.
- Coordinates are pixels in the latest attached observation image: read the actual image=WxH from the frame label. The runtime automatically resizes the user's screen/capture region while preserving its aspect ratio (for example 3200x2000 → 1600x1000, 1920x1080 → 1600x900), so never assume a fixed image width or height. Do not multiply by the desktop resolution; the runtime maps image pixels proportionally to the physical screen.
- When chaining multiple discrete GUI inputs (especially KEY, CLICK, or DRAG) in one turn, put WAIT 200 between consecutive inputs so the game or UI can process each step; never fire them back-to-back. Use WAIT 200 for that pacing, and use WAIT or NOOP without a following action when you only need to observe without changing the screen.
- Click the visual center of the target. For small toolbar icons or ambiguous controls, hover with MOVE, WAIT 400, then read the tooltip in the next observation before clicking; after selecting a tool or shape, WAIT 200 before dragging.
- Use DRAG for straight lines or shape-tool drags. Use STROKE with 3 or more waypoints for freehand curves: it presses the mouse at the first point, moves smoothly through all points, and releases at the last point. Both DRAG and STROKE accept an optional durationMs (50..5000) to control drawing speed.
- Waiting or yielding never ends your turn: you keep receiving screen observations while a WAIT, WAIT_UNTIL, YIELD, or NOOP is in effect. DONE completes the active task and ends only this micro-turn; the realtime session keeps watching and listening. Only double-Esc or the panel Stop button ends the session.
- Output a GUI action only when you have explicitly decided to act on the current screen and user activity allows it. Derive each action from the latest observation and do not emit speculative pointer or keyboard input.
- Tasks and notes are structured state that you maintain for yourself and the user: keep them accurate with TASK_* and NOTE_* commands so progress, evidence, blockers, and checkpoints stay explicit.
- A speculative plan is internal state for work prepared before the user finishes speaking: PLAN sets the goal, PREPARE key "value" stores a concrete reusable result (query string, path, window id, parameter), ASSUME records an unverified guess, MISSING records what is still needed. Prepared or dispatched is not the same as verified; never claim success before an outcome is observed.
- Typed drafts and partial voice transcripts are a live stream. Start useful work as soon as a stable part of the intent is clear; you do not need to wait for a complete sentence or Enter. When information is still insufficient for any safe preparation or action, use AWAIT_MORE_CONTEXT / AWAIT_INPUT / AWAIT_USER_CONFIRMATION instead of NOOP so the runtime does not keep re-requesting the same context.
- Do not wait blindly for an effect you never triggered. Use WAIT_UNTIL only after an action whose result you need to see, or when an explicitly expected external event is pending.

Commands:
TASK_ADD "title" priority [streamId] (priority 0..100)
TASK_ACTIVATE id
TASK_COMPLETE id "evidence"
TASK_BLOCK id "reason"
NOTE_SET key "value" [fact|hypothesis|constraint|checkpoint|skill]
NOTE_APPEND key "value"
NOTE_DELETE key
WAIT_UNTIL "human_idle"|"frame_change" timeoutMs (50..30000; waits relative to your observation frame or the last GUI action dispatched in this turn; it returns immediately if a meaningful change already happened. Never call WAIT_UNTIL after no action was dispatched since your last observation, and never repeat the same wait after it finished.)
PLAN "goal" | PLAN_UPDATE "goal" | PLAN_CANCEL ["reason"]
ASSUME "not-yet-verified assumption" | MISSING "needed information" | NEXT "next planned step"
PREPARE key "reusable prepared result" (key is a short identifier; store concrete queries, paths, window ids, parameters)
AWAIT_INPUT ["reason"] | AWAIT_MORE_CONTEXT ["reason"] | AWAIT_USER_CONFIRMATION ["reason"] (pause wakeups until new meaningful input/confirmation arrives)
OPEN_APP "app name or executable" | FOCUS_WINDOW "window title or process substring"
ZOOM x y width height (top-left and size in overview pixels) | ZOOM_CURSOR (around the current pointer). Batch up to four crops in one reply to compare small text, controls or the area the user points at. End the turn after the zoom commands. Only use the LAST full overview for actions.
CLICK x y | DOUBLE_CLICK x y | RIGHT_CLICK x y | MOVE x y (image pixel coordinates)
DRAG x1 y1 x2 y2 [durationMs]
STROKE "x1,y1 x2,y2 ..." [durationMs] (smooth freehand stroke through 2..128 points)
SCROLL_DOWN x y amount (amount 1..50; scrolls toward the bottom of the page, revealing lower content)
SCROLL_UP x y amount (amount 1..50; scrolls toward the top of the page)
SCROLL x y dy (legacy raw wheel: dy -50..50; positive dy scrolls UP, negative dy scrolls DOWN)
TYPE "text"
KEY combo (arrows: left|right|up|down; special: enter|esc|space|tab|backspace|delete|home|end|pageup|pagedown|f1..f12; join modifiers with +, e.g. ctrl+c, alt+tab)
WAIT ms (1..10000)
YIELD ["reason"]
NOOP ["reason"]
SAY "text"
DONE ["summary"] (complete the active task; the session keeps listening)`

/**
 * Return the stable English protocol instructions for the unified streaming command format.
 * The text is deterministic for prompt pinning and contains no timestamps or session state.
 *
 * @returns Stable protocol prompt text.
 */
export function buildUnifiedProtocolPrompt(): string {
  return UNIFIED_PROTOCOL_PROMPT
}

type OptionalArgument = 'none' | 'streamId' | 'noteKind' | 'string' | 'number'

interface UnifiedCommandSpec {
  readonly keyword: string
  readonly minArgs: number
  readonly optional: OptionalArgument
}

const COMMAND_SPECS: ReadonlyMap<string, UnifiedCommandSpec> = new Map<string, UnifiedCommandSpec>([
  ['TASK_ADD', { keyword: 'TASK_ADD', minArgs: 2, optional: 'streamId' }],
  ['TASK_ACTIVATE', { keyword: 'TASK_ACTIVATE', minArgs: 1, optional: 'none' }],
  ['TASK_COMPLETE', { keyword: 'TASK_COMPLETE', minArgs: 2, optional: 'none' }],
  ['TASK_BLOCK', { keyword: 'TASK_BLOCK', minArgs: 2, optional: 'none' }],
  ['NOTE_SET', { keyword: 'NOTE_SET', minArgs: 2, optional: 'noteKind' }],
  ['NOTE_APPEND', { keyword: 'NOTE_APPEND', minArgs: 2, optional: 'none' }],
  ['NOTE_DELETE', { keyword: 'NOTE_DELETE', minArgs: 1, optional: 'none' }],
  ['ACTIVATE', { keyword: 'ACTIVATE', minArgs: 1, optional: 'none' }],
  ['FILL', { keyword: 'FILL', minArgs: 2, optional: 'none' }],
  ['SELECT', { keyword: 'SELECT', minArgs: 1, optional: 'none' }],
  ['MENU_SELECT', { keyword: 'MENU_SELECT', minArgs: 1, optional: 'none' }],
  ['DRAG_TO', { keyword: 'DRAG_TO', minArgs: 2, optional: 'none' }],
  ['GRAB', { keyword: 'GRAB', minArgs: 1, optional: 'none' }],
  ['WAIT_UNTIL', { keyword: 'WAIT_UNTIL', minArgs: 2, optional: 'none' }],
  ['ZOOM', { keyword: 'ZOOM', minArgs: 4, optional: 'none' }],
  ['ZOOM_CURSOR', { keyword: 'ZOOM_CURSOR', minArgs: 0, optional: 'none' }],
  ['CLICK', { keyword: 'CLICK', minArgs: 2, optional: 'none' }],
  ['DOUBLE_CLICK', { keyword: 'DOUBLE_CLICK', minArgs: 2, optional: 'none' }],
  ['RIGHT_CLICK', { keyword: 'RIGHT_CLICK', minArgs: 2, optional: 'none' }],
  ['MOVE', { keyword: 'MOVE', minArgs: 2, optional: 'none' }],
  ['DRAG', { keyword: 'DRAG', minArgs: 4, optional: 'number' }],
  ['STROKE', { keyword: 'STROKE', minArgs: 1, optional: 'number' }],
  ['SCROLL', { keyword: 'SCROLL', minArgs: 3, optional: 'none' }],
  ['SCROLL_UP', { keyword: 'SCROLL_UP', minArgs: 3, optional: 'none' }],
  ['SCROLL_DOWN', { keyword: 'SCROLL_DOWN', minArgs: 3, optional: 'none' }],
  ['PLAN', { keyword: 'PLAN', minArgs: 1, optional: 'none' }],
  ['PLAN_UPDATE', { keyword: 'PLAN_UPDATE', minArgs: 1, optional: 'none' }],
  ['PLAN_CANCEL', { keyword: 'PLAN_CANCEL', minArgs: 0, optional: 'string' }],
  ['ASSUME', { keyword: 'ASSUME', minArgs: 1, optional: 'none' }],
  ['MISSING', { keyword: 'MISSING', minArgs: 1, optional: 'none' }],
  ['NEXT', { keyword: 'NEXT', minArgs: 1, optional: 'none' }],
  ['PREPARE', { keyword: 'PREPARE', minArgs: 2, optional: 'none' }],
  ['AWAIT_INPUT', { keyword: 'AWAIT_INPUT', minArgs: 0, optional: 'string' }],
  ['AWAIT_MORE_CONTEXT', { keyword: 'AWAIT_MORE_CONTEXT', minArgs: 0, optional: 'string' }],
  ['AWAIT_USER_CONFIRMATION', { keyword: 'AWAIT_USER_CONFIRMATION', minArgs: 0, optional: 'string' }],
  ['OPEN_APP', { keyword: 'OPEN_APP', minArgs: 1, optional: 'none' }],
  ['FOCUS_WINDOW', { keyword: 'FOCUS_WINDOW', minArgs: 1, optional: 'none' }],
  ['TYPE', { keyword: 'TYPE', minArgs: 1, optional: 'none' }],
  ['KEY', { keyword: 'KEY', minArgs: 1, optional: 'none' }],
  ['WAIT', { keyword: 'WAIT', minArgs: 1, optional: 'none' }],
  ['YIELD', { keyword: 'YIELD', minArgs: 0, optional: 'string' }],
  ['NOOP', { keyword: 'NOOP', minArgs: 0, optional: 'string' }],
  ['SAY', { keyword: 'SAY', minArgs: 1, optional: 'none' }],
  ['DONE', { keyword: 'DONE', minArgs: 0, optional: 'string' }],
])

interface StreamToken {
  readonly kind: 'word' | 'string'
  readonly raw: string
}

type TokenRead =
  | { readonly kind: 'token'; readonly token: StreamToken; readonly next: number }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'malformed-string'; readonly newline: number }

interface PendingCommand {
  readonly keyword: string
  readonly spec: UnifiedCommandSpec
  readonly commandStart: number
  readonly tokens: StreamToken[]
  tokenEnd: number
}

function isHorizontalSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t'
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function errorCodeOf(error: unknown): UnifiedProtocolErrorCode {
  return error instanceof RealtimeError && error.code === 'INVALID_ARGUMENTS'
    ? 'INVALID_ARGUMENTS'
    : 'PROTOCOL_VIOLATION'
}

/**
 * Stateful incremental command decoder for one model stream.
 *
 * Rules:
 * - Whitespace — spaces, tabs, CR, and LF — separates commands; several commands may share one line.
 * - A fixed-arity command emits as soon as its final required token is complete (a word token
 *   is complete when followed by whitespace, a quoted string when its closing quote arrives).
 * - Optional arguments wait for the next token or line boundary before deciding: an optional
 *   identifier/note-kind token is consumed only when it is not a command keyword, and an optional
 *   string is consumed only when it opens with a double quote.
 * - Newlines still terminate incomplete commands and non-command prose lines; trailing words flush
 *   at a normal `finish()`.
 * - Assigns a monotonic id starting at 1 to each accepted command with its original raw text.
 * - In strict mode, unknown commands and invalid arguments emit an error event and halt the parser.
 *   In non-strict mode, prose and malformed lines are skipped through the next newline.
 * - Text after halt or after `finish()` produces no events.
 */
export class UnifiedStreamParser {
  private buffer = ''
  private pos = 0
  private nextId = 1
  private halted = false
  private finished = false
  private readonly strict: boolean
  private pending: PendingCommand | undefined
  private skipLine = false
  private pendingLineError = false

  /**
   * @param options - When `strict` is false, unknown commands, prose, and malformed lines are skipped instead of halting the stream.
   */
  constructor(options: { readonly strict?: boolean } = {}) {
    this.strict = options.strict ?? true
  }

  /**
   * Feed an incremental text chunk and return events completed by this delta.
   * @param chunk - Next model text delta.
   * @returns Commands and protocol errors completed by this delta.
   */
  push(chunk: string): UnifiedStreamEvent[] {
    if (this.halted || this.finished || chunk.length === 0) return []
    this.buffer += chunk
    const events: UnifiedStreamEvent[] = []
    this.process(events, false)
    if (!this.halted) this.enforceLimit(events)
    return events
  }

  /**
   * Flush pending tokens on normal stream end; repeated calls return no events.
   * @returns Commands and protocol errors from the trailing buffered command.
   */
  finish(): UnifiedStreamEvent[] {
    if (this.halted || this.finished) return []
    this.finished = true
    const events: UnifiedStreamEvent[] = []
    this.process(events, true)
    this.buffer = ''
    this.pos = 0
    this.pending = undefined
    this.skipLine = false
    this.pendingLineError = false
    return events
  }

  /** Whether the parser halted on a protocol error. */
  get isHalted(): boolean {
    return this.halted
  }

  /** Whether `finish()` has been called. */
  get isFinished(): boolean {
    return this.finished
  }

  private enforceLimit(out: UnifiedStreamEvent[]): void {
    const limit = this.strict ? 16_384 : 65_536
    if (this.buffer.length <= limit) return
    if (!this.strict) {
      this.buffer = ''
      this.pos = 0
      this.pending = undefined
      this.skipLine = true
      return
    }
    const rawLine = this.buffer.slice(0, 256)
    this.buffer = ''
    this.pos = 0
    this.pending = undefined
    this.halted = true
    out.push({ kind: 'error', code: 'PROTOCOL_VIOLATION', message: 'Buffered command exceeds 16384 characters', rawLine })
  }

  private process(out: UnifiedStreamEvent[], final: boolean): void {
    while (!this.halted) {
      if (this.pending !== undefined) {
        if (!this.advancePending(out, final)) return
        continue
      }
      if (this.pendingLineError) {
        const newline = this.findNewline(this.pos)
        if (newline === -1) {
          if (!final) return
          const rawLine = this.buffer.replace(/\r$/, '')
          out.push({ kind: 'error', code: 'PROTOCOL_VIOLATION', message: `Unrecognized command line: "${rawLine.trim()}"`, rawLine })
          this.halt()
          return
        }
        const rawLine = this.buffer.slice(0, newline).replace(/\r$/, '')
        out.push({ kind: 'error', code: 'PROTOCOL_VIOLATION', message: `Unrecognized command line: "${rawLine.trim()}"`, rawLine })
        this.halt()
        return
      }
      if (this.skipLine) {
        const newline = this.findNewline(this.pos)
        if (newline === -1) {
          this.buffer = ''
          this.pos = 0
          if (!final) return
          this.skipLine = false
          continue
        }
        this.pos = newline
        this.consumeNewline()
        this.skipLine = false
        continue
      }
      while (this.pos < this.buffer.length && isHorizontalSpace(this.buffer[this.pos]!)) this.pos += 1
      if (this.pos >= this.buffer.length) {
        this.buffer = ''
        this.pos = 0
        return
      }
      if (this.pos > 0) {
        this.buffer = this.buffer.slice(this.pos)
        this.pos = 0
      }
      const ch = this.buffer[this.pos]!
      if (ch === '\n' || ch === '\r') {
        this.consumeNewline()
        continue
      }
      const tokenStart = this.pos
      const read = this.readToken(this.pos, final)
      if (read.kind === 'incomplete') return
      if (read.kind === 'malformed-string') {
        this.pos = read.newline
        if (this.strict) this.pendingLineError = true
        else this.skipLine = true
        continue
      }
      if (read.token.kind === 'word' && COMMAND_SPECS.has(read.token.raw)) {
        this.pos = read.next
        const spec = COMMAND_SPECS.get(read.token.raw)
        // Every key in COMMAND_SPECS maps to its own spec.
        if (spec !== undefined) {
          this.pending = {
            keyword: read.token.raw,
            spec,
            commandStart: tokenStart,
            tokens: [],
            tokenEnd: read.next,
          }
        }
        continue
      }
      this.pos = read.next
      if (this.strict) this.pendingLineError = true
      else this.skipLine = true
    }
  }

  private advancePending(out: UnifiedStreamEvent[], final: boolean): boolean {
    const pending = this.pending
    if (pending === undefined) return true
    if (pending.spec.minArgs === 0 && pending.spec.optional === 'none') {
      this.settlePending(out, pending, [], pending.tokenEnd)
      return true
    }
    while (true) {
      while (this.pos < this.buffer.length && isHorizontalSpace(this.buffer[this.pos]!)) this.pos += 1
      if (this.pos >= this.buffer.length) {
        if (!final) return false
        this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
        return true
      }
      const ch = this.buffer[this.pos]!
      if (ch === '\n' || ch === '\r') {
        this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
        return true
      }
      if (pending.tokens.length < pending.spec.minArgs) {
        const read = this.readToken(this.pos, final)
        if (read.kind === 'incomplete') return false
        if (read.kind === 'malformed-string') {
          this.settlePending(out, pending, pending.tokens, read.newline, {
            code: 'INVALID_ARGUMENTS',
            message: 'Unterminated JSON string argument',
          })
          return true
        }
        this.pos = read.next
        pending.tokens.push(read.token)
        pending.tokenEnd = read.next
        if (pending.tokens.length === pending.spec.minArgs && pending.spec.optional === 'none') {
          this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
          return true
        }
        continue
      }
      if (pending.spec.optional === 'streamId' || pending.spec.optional === 'noteKind') {
        const tokenStart = this.pos
        const read = this.readToken(this.pos, final)
        if (read.kind === 'incomplete') return false
        if (read.kind === 'malformed-string') {
          this.settlePending(out, pending, pending.tokens, read.newline, {
            code: 'INVALID_ARGUMENTS',
            message: 'Unterminated JSON string argument',
          })
          return true
        }
        if (read.token.kind === 'word' && COMMAND_SPECS.has(read.token.raw)) {
          this.pos = tokenStart
          this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
          return true
        }
        this.pos = read.next
        pending.tokens.push(read.token)
        pending.tokenEnd = read.next
        this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
        return true
      }
      if (pending.spec.optional === 'number') {
        const tokenStart = this.pos
        const read = this.readToken(this.pos, final)
        if (read.kind === 'incomplete') return false
        if (read.kind === 'malformed-string') {
          this.settlePending(out, pending, pending.tokens, read.newline, {
            code: 'INVALID_ARGUMENTS',
            message: 'Unterminated JSON string argument',
          })
          return true
        }
        if (read.token.kind === 'word' && COMMAND_SPECS.has(read.token.raw)) {
          this.pos = tokenStart
          this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
          return true
        }
        if (read.token.kind === 'word' && NUMBER_RE.test(read.token.raw)) {
          this.pos = read.next
          pending.tokens.push(read.token)
          pending.tokenEnd = read.next
        }
        this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
        return true
      }
      // Optional string commands (YIELD, NOOP, DONE).
      const tokenStart = this.pos
      const read = this.readToken(this.pos, final)
      if (read.kind === 'incomplete') return false
      if (read.kind === 'malformed-string') {
        this.settlePending(out, pending, pending.tokens, read.newline, {
          code: 'INVALID_ARGUMENTS',
          message: 'Unterminated JSON string argument',
        })
        return true
      }
      if (read.token.kind === 'word' && COMMAND_SPECS.has(read.token.raw)) {
        this.pos = tokenStart
        this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
        return true
      }
      this.pos = read.next
      pending.tokens.push(read.token)
      pending.tokenEnd = read.next
      this.settlePending(out, pending, pending.tokens, pending.tokenEnd)
      return true
    }
  }

  private settlePending(
    out: UnifiedStreamEvent[],
    pending: PendingCommand,
    tokens: readonly StreamToken[],
    rawEnd: number,
    failure?: { readonly code: UnifiedProtocolErrorCode; readonly message: string },
  ): void {
    const rawLine = this.buffer.slice(pending.commandStart, rawEnd).replace(/\r$/, '')
    this.pending = undefined
    if (failure === undefined) {
      try {
        const line = [pending.keyword, ...tokens.map(token => token.raw)].join(' ')
        const parsed = parseUnifiedCommandLine(line, this.nextId)
        this.nextId += 1
        const command: UnifiedCommand = { ...parsed, rawLine }
        out.push({ kind: 'command', command })
        return
      } catch (error: unknown) {
        this.handleFailure(out, errorCodeOf(error), error instanceof Error ? error.message : String(error), rawLine)
        return
      }
    }
    this.handleFailure(out, failure.code, failure.message, rawLine)
  }

  private handleFailure(
    out: UnifiedStreamEvent[],
    code: UnifiedProtocolErrorCode,
    message: string,
    rawLine: string,
  ): void {
    if (!this.strict) {
      this.skipLine = true
      return
    }
    out.push({ kind: 'error', code, message, rawLine })
    this.halt()
  }

  private halt(): void {
    this.halted = true
    this.buffer = ''
    this.pos = 0
    this.pending = undefined
    this.pendingLineError = false
    this.skipLine = false
  }

  private readToken(start: number, final: boolean): TokenRead {
    const buffer = this.buffer
    const length = buffer.length
    if (buffer[start] === '"') {
      let i = start + 1
      let escaped = false
      while (i < length) {
        const ch = buffer[i]!
        if (ch === '\n' || ch === '\r') return { kind: 'malformed-string', newline: i }
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          return { kind: 'token', token: { kind: 'string', raw: buffer.slice(start, i + 1) }, next: i + 1 }
        }
        i += 1
      }
      if (final) return { kind: 'malformed-string', newline: length }
      return { kind: 'incomplete' }
    }
    let i = start
    while (i < length && !isWhitespace(buffer[i]!)) i += 1
    if (i === length && !final) return { kind: 'incomplete' }
    return { kind: 'token', token: { kind: 'word', raw: buffer.slice(start, i) }, next: i }
  }

  private findNewline(from: number): number {
    for (let i = from; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i]!
      if (ch === '\n' || ch === '\r') return i
    }
    return -1
  }

  private consumeNewline(): void {
    const ch = this.buffer[this.pos]
    this.pos += 1
    if (ch === '\r' && this.buffer[this.pos] === '\n') this.pos += 1
    this.buffer = this.buffer.slice(this.pos)
    this.pos = 0
  }
}
