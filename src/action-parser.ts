/**
 * Strict line-oriented streaming action protocol parser for the Skydive-style realtime agent.
 *
 * Consumes incremental LLM text-delta chunks from DSH's `agent/assistant-stream`,
 * buffers incomplete lines (never executing partial tokens), and immediately emits each
 * validated visual meta-action on its terminating newline so execution overlaps with generation.
 *
 * Supported protocol:
 * ```text
 * <action:open_preview> - begin
 * CLICK 512 430
 * WAIT 300
 * <action:open_preview> - end
 * ```
 *
 * Whitelisted commands (coordinates normalized 0..1000):
 * - CLICK <x> <y>
 * - DOUBLE_CLICK <x> <y>
 * - RIGHT_CLICK <x> <y>
 * - MOVE <x> <y>
 * - DRAG <x1> <y1> <x2> <y2>
 * - SCROLL <x> <y> <dy>
 * - TYPE <text>
 * - KEY <combo>
 * - WAIT <ms>
 * - DONE [reason]
 *
 * @module @deepseek-ai/dsh-realtime-agent/action-parser
 */

import { RealtimeError, type VisionAction } from './types.ts'

/** Events emitted synchronously as complete lines arrive in the stream. */
export type ParsedStreamEvent =
  | { readonly kind: 'begin'; readonly actionId: string; readonly name: string }
  | { readonly kind: 'action'; readonly actionId: string; readonly name: string; readonly index: number; readonly action: VisionAction; readonly rawLine: string }
  | { readonly kind: 'end'; readonly actionId: string; readonly name: string }
  | { readonly kind: 'error'; readonly actionId?: string; readonly code: 'PROTOCOL_VIOLATION' | 'INVALID_ARGUMENTS'; readonly message: string; readonly rawLine?: string }

const BEGIN_RE = /^<\/?action:([a-zA-Z0-9_-]+)>\s*-\s*begin\s*>?$/
const END_RE = /^<\/?action:([a-zA-Z0-9_-]+)>\s*-\s*end\s*>?$/
const KEY_COMBO_RE = /^[a-zA-Z0-9_+.-]{1,40}$/

function parseCoord(raw: string, label: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || n > 4096) {
    throw new RealtimeError(`${label} must be a non-negative image pixel coordinate in 0..4096 (got "${raw}")`, 'INVALID_ARGUMENTS')
  }
  return Math.round(n * 10) / 10
}

function parseIntInRange(raw: string, min: number, max: number, label: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new RealtimeError(`${label} must be an integer in ${min}..${max} (got "${raw}")`, 'INVALID_ARGUMENTS')
  }
  return n
}

function extractNumbers(rest: string): string[] {
  const cleaned = rest.trim().replace(/^\(/, '').replace(/\)$/, '').trim()
  if (cleaned.length === 0) return []
  return cleaned.split(/[\s,]+/).filter(part => part.length > 0)
}

function unquoteTypeText(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch (_jsonFallback) {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Parse and validate one single action line inside an active `<action:...>` block. */
export function parseVisionActionLine(line: string): VisionAction {
  const trimmed = line.trim()
  const match = /^([A-Za-z_]+)(?:\s+|\()?(.*)$/.exec(trimmed)
  if (match === null) {
    throw new RealtimeError(`Unrecognized action line: "${trimmed}"`, 'PROTOCOL_VIOLATION')
  }
  const keyword = (match[1] ?? '').toUpperCase()
  const rawRest = trimmed.slice(keyword.length).trim()

  switch (keyword) {
    case 'CLICK':
    case 'DOUBLE_CLICK':
    case 'RIGHT_CLICK':
    case 'MOVE': {
      const nums = extractNumbers(rawRest)
      if (nums.length !== 2) {
        throw new RealtimeError(`${keyword} requires 2 image pixel coordinates <x> <y>`, 'INVALID_ARGUMENTS')
      }
      const x = parseCoord(nums[0] ?? '', 'x')
      const y = parseCoord(nums[1] ?? '', 'y')
      if (keyword === 'CLICK') return { op: 'click', x, y }
      if (keyword === 'DOUBLE_CLICK') return { op: 'double_click', x, y }
      if (keyword === 'RIGHT_CLICK') return { op: 'right_click', x, y }
      return { op: 'move', x, y }
    }
    case 'DRAG': {
      const nums = extractNumbers(rawRest)
      if (nums.length !== 4) {
        throw new RealtimeError('DRAG requires 4 coordinates <x1> <y1> <x2> <y2>', 'INVALID_ARGUMENTS')
      }
      return {
        op: 'drag',
        x: parseCoord(nums[0] ?? '', 'x1'),
        y: parseCoord(nums[1] ?? '', 'y1'),
        x2: parseCoord(nums[2] ?? '', 'x2'),
        y2: parseCoord(nums[3] ?? '', 'y2'),
      }
    }
    case 'SCROLL': {
      const nums = extractNumbers(rawRest)
      if (nums.length !== 3) {
        throw new RealtimeError('SCROLL requires <x> <y> <dy>', 'INVALID_ARGUMENTS')
      }
      return {
        op: 'scroll',
        x: parseCoord(nums[0] ?? '', 'x'),
        y: parseCoord(nums[1] ?? '', 'y'),
        dy: parseIntInRange(nums[2] ?? '', -50, 50, 'dy'),
      }
    }
    case 'TYPE': {
      if (rawRest.length === 0) {
        throw new RealtimeError('TYPE requires non-empty text', 'INVALID_ARGUMENTS')
      }
      const text = unquoteTypeText(rawRest)
      if (text.length === 0) {
        throw new RealtimeError('TYPE text must not be empty', 'INVALID_ARGUMENTS')
      }
      return { op: 'type', text }
    }
    case 'KEY': {
      const cleaned = rawRest.replace(/^["'(]+|["')]+$/g, '').trim()
      if (!KEY_COMBO_RE.test(cleaned)) {
        throw new RealtimeError(`Invalid KEY combo: "${rawRest}"`, 'INVALID_ARGUMENTS')
      }
      return { op: 'key', keys: cleaned }
    }
    case 'WAIT': {
      const nums = extractNumbers(rawRest)
      if (nums.length !== 1) {
        throw new RealtimeError('WAIT requires integer milliseconds <ms>', 'INVALID_ARGUMENTS')
      }
      return { op: 'wait', ms: parseIntInRange(nums[0] ?? '', 1, 10000, 'ms') }
    }
    case 'LOOK': {
      const nums = extractNumbers(rawRest)
      if (nums.length > 2) {
        throw new RealtimeError('LOOK accepts optional [count] [spanMs]', 'INVALID_ARGUMENTS')
      }
      const count = nums[0] !== undefined ? parseIntInRange(nums[0], 1, 12, 'count') : undefined
      const spanMs = nums[1] !== undefined ? parseIntInRange(nums[1], 50, 10000, 'spanMs') : undefined
      return {
        op: 'look',
        ...count !== undefined ? { count } : {},
        ...spanMs !== undefined ? { spanMs } : {},
      }
    }
    case 'SKIP':
    case 'NOOP':
    case 'PASS': {
      return { op: 'skip', reason: rawRest.length > 0 ? unquoteTypeText(rawRest) : 'no action needed' }
    }
    case 'DONE': {
      return { op: 'done', reason: rawRest.length > 0 ? unquoteTypeText(rawRest) : 'goal completed' }
    }
    default:
      throw new RealtimeError(`Unregistered command "${keyword}" is rejected`, 'PROTOCOL_VIOLATION')
  }
}

/** Format a concise human-readable description of a parsed action for logs & recent-action history. */
export function describeVisionAction(action: VisionAction): string {
  switch (action.op) {
    case 'click':
      return `CLICK(${action.x}, ${action.y})`
    case 'double_click':
      return `DOUBLE_CLICK(${action.x}, ${action.y})`
    case 'right_click':
      return `RIGHT_CLICK(${action.x}, ${action.y})`
    case 'move':
      return `MOVE(${action.x}, ${action.y})`
    case 'drag':
      return `DRAG(${action.x}, ${action.y} -> ${action.x2}, ${action.y2}${action.durationMs !== undefined ? `, ${action.durationMs}ms` : ''})`
    case 'stroke':
      return `STROKE(${action.points.length} pts${action.durationMs !== undefined ? `, ${action.durationMs}ms` : ''})`
    case 'scroll':
      return `SCROLL(${action.x}, ${action.y}, dy=${action.dy})`
    case 'type':
      return `TYPE(${action.text.length} chars)`
    case 'key':
      return `KEY(${action.keys})`
    case 'wait':
      return `WAIT(${action.ms}ms)`
    case 'look':
      return `LOOK(count=${action.count ?? 'default'}, spanMs=${action.spanMs ?? 'default'})`
    case 'skip':
      return `SKIP(${action.reason})`
    case 'done':
      return `DONE(${action.reason})`
  }
}

/**
 * Stateful incremental line parser for one assistant streaming turn.
 *
 * Rules:
 * - Never executes an incomplete line; buffers until `\n` (or clean `finish()`).
 * - Requires `<action:name> - begin` / `<action:name> - end` matching markers; nesting is forbidden.
 * - Ignores empty lines and markdown code fences outside/around blocks.
 * - Rejects unregistered commands inside an active block without executing them.
 */
export class StreamingVisionActionParser {
  private buffer = ''
  private actionCounter = 0
  private activeBlock: { readonly actionId: string; readonly name: string; commandIndex: number } | null = null
  private halted = false

  /** Feed an incremental text chunk and return events parsed from complete newline-terminated lines. */
  push(chunk: string): ParsedStreamEvent[] {
    if (this.halted || chunk.length === 0) return []
    this.buffer += chunk
    const events: ParsedStreamEvent[] = []
    let newlineIdx = this.buffer.indexOf('\n')
    while (newlineIdx !== -1) {
      const rawLine = this.buffer.slice(0, newlineIdx).replace(/\r$/, '')
      this.buffer = this.buffer.slice(newlineIdx + 1)
      this.processLine(rawLine, events)
      if (this.halted) break
      newlineIdx = this.buffer.indexOf('\n')
    }
    return events
  }

  /** Flush the final buffered line on normal stream EOF and verify no block was left unclosed. */
  finish(): ParsedStreamEvent[] {
    if (this.halted) return []
    const events: ParsedStreamEvent[] = []
    if (this.buffer.length > 0) {
      const trailing = this.buffer.replace(/\r$/, '')
      this.buffer = ''
      this.processLine(trailing, events)
    }
    if (!this.halted && this.activeBlock !== null) {
      const open = this.activeBlock
      this.activeBlock = null
      this.halted = true
      events.push({
        kind: 'error',
        actionId: open.actionId,
        code: 'PROTOCOL_VIOLATION',
        message: `Stream ended before closing <action:${open.name}> - end`,
      })
    }
    return events
  }

  /** Whether an action block is currently open. */
  get isInBlock(): boolean {
    return this.activeBlock !== null
  }

  /** Whether the parser halted due to a protocol error. */
  get isHalted(): boolean {
    return this.halted
  }

  private processLine(rawLine: string, out: ParsedStreamEvent[]): void {
    const line = rawLine.trim()
    if (line.length === 0) return
    if (line.startsWith('```')) return

    const beginMatch = BEGIN_RE.exec(line)
    if (beginMatch !== null) {
      const name = beginMatch[1] ?? 'action'
      if (this.activeBlock !== null) {
        this.halted = true
        out.push({
          kind: 'error',
          actionId: this.activeBlock.actionId,
          code: 'PROTOCOL_VIOLATION',
          message: `Nested <action:${name}> - begin inside active <action:${this.activeBlock.name}>`,
          rawLine: line,
        })
        return
      }
      this.actionCounter += 1
      const actionId = `a${this.actionCounter}`
      this.activeBlock = { actionId, name, commandIndex: 0 }
      out.push({ kind: 'begin', actionId, name })
      return
    }

    const endMatch = END_RE.exec(line)
    if (endMatch !== null) {
      const name = endMatch[1] ?? ''
      if (this.activeBlock === null) {
        this.halted = true
        out.push({
          kind: 'error',
          code: 'PROTOCOL_VIOLATION',
          message: `Unexpected <action:${name}> - end with no open block`,
          rawLine: line,
        })
        return
      }
      if (this.activeBlock.name !== name) {
        const activeId = this.activeBlock.actionId
        const activeName = this.activeBlock.name
        this.activeBlock = null
        this.halted = true
        out.push({
          kind: 'error',
          actionId: activeId,
          code: 'PROTOCOL_VIOLATION',
          message: `Mismatched end marker: expected <action:${activeName}> - end, got <action:${name}> - end`,
          rawLine: line,
        })
        return
      }
      const closed = this.activeBlock
      this.activeBlock = null
      out.push({ kind: 'end', actionId: closed.actionId, name: closed.name })
      return
    }

    // Outside any `<action:...>` block: ignore conversational prose safely.
    if (this.activeBlock === null) return

    try {
      const action = parseVisionActionLine(line)
      this.activeBlock.commandIndex += 1
      out.push({
        kind: 'action',
        actionId: this.activeBlock.actionId,
        name: this.activeBlock.name,
        index: this.activeBlock.commandIndex,
        action,
        rawLine: line,
      })
    } catch (error: unknown) {
      const code = error instanceof RealtimeError && error.code === 'INVALID_ARGUMENTS'
        ? 'INVALID_ARGUMENTS'
        : 'PROTOCOL_VIOLATION'
      const message = error instanceof Error ? error.message : String(error)
      this.halted = true
      out.push({
        kind: 'error',
        actionId: this.activeBlock.actionId,
        code,
        message,
        rawLine: line,
      })
    }
  }
}
