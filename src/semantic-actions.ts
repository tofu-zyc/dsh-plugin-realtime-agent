/**
 * Semantic element actions for the unified realtime protocol.
 *
 * Resolves `@elementId` targets from a fresh CUA accessibility tree, dispatches one CUA
 * element operation per action, and verifies value writes through a second fresh tree read.
 * Pre-dispatch stale targets may trigger exactly one fresh re-observation; failures after a
 * dispatch is issued are never retried implicitly.
 *
 * @module @deepseek-ai/dsh-realtime-agent/semantic-actions
 */
import type { UnifiedCommand } from './unified-protocol.ts'
import type { WindowBoundsRect } from './types.ts'

/** Semantic commands shared by the unified protocol and the CUA semantic executor. */
export type SemanticCommand = Extract<
  UnifiedCommand,
  { readonly kind: 'activate' | 'fill' | 'select' | 'menu_select' | 'drag_to' | 'grab' }
>

/** Action outcome reported alongside an {@link ActionRecord}. */
export type SemanticOutcome =
  | 'SUCCEEDED'
  | 'NO_EFFECT'
  | 'STALE_TARGET'
  | 'UNCERTAIN'
  | 'HUMAN_INTERRUPTED'

declare module './types.ts' {
  interface ActionRecord {
    /** Semantic action outcome when the action was executed through the semantic path. */
    readonly outcome?: SemanticOutcome
  }
}

/** Value read from one accessibility tree element row. */
export type ParsedElementValue =
  | { readonly kind: 'value'; readonly text: string }
  | { readonly kind: 'unavailable' }

/** One element parsed from a CUA accessibility tree row. */
export interface ParsedAccessibilityElement {
  /** Provider-issued element id from the row's `[...]` prefix. */
  readonly id: string
  /** Provider control role, e.g. `Button`, `AXButton`, `MenuItem`. */
  readonly role: string
  /** Quoted accessible name when present. */
  readonly name?: string
  /** Quoted element value or an explicit unavailable marker. */
  readonly value?: ParsedElementValue
  /** Global native bounds when the row includes finite `bounds=[x,y,w,h]`. */
  readonly bounds?: WindowBoundsRect
  /** Indentation depth in the observed tree. */
  readonly depth: number
  /** Original tree row. */
  readonly line: string
}

/** Successful fresh accessibility state read from one CUA window. */
export interface SemanticStateSnapshot {
  readonly ok: true
  readonly appHandle: string
  readonly windowId: string
  readonly snapshotId: string
  readonly tree: string
  /** Current bounds of the observed window when the provider returned them. */
  readonly windowBounds?: WindowBoundsRect
  readonly truncated?: boolean
}

/** Failed accessibility state read from one CUA window. */
export interface SemanticStateFailure {
  readonly ok: false
  readonly error: string
  readonly code?: string
}

/** Result of a fresh CUA accessibility state read. */
export type SemanticStateRead = SemanticStateSnapshot | SemanticStateFailure

/** Result of one CUA element or relative-drag operation. */
export interface SemanticMutationResult {
  /** True when the CUA call completed and its result was parsed. */
  readonly ok: boolean
  /** Provider `dispatched` flag; `false` means no applicable operation ran. */
  readonly dispatched?: boolean
  readonly error?: string
  readonly code?: string
}

/** Minimal CUA operations required by semantic actions. */
export interface SemanticElementDriver {
  /** Read a fresh accessibility tree and its current snapshot id. */
  observeState(): Promise<SemanticStateRead>
  /** Invoke one element's default accessibility action from the current snapshot. */
  invokeElement(elementId: string, snapshotId: string): Promise<SemanticMutationResult>
  /** Write one element's value from the current snapshot. */
  setValueElement(elementId: string, value: string, snapshotId: string): Promise<SemanticMutationResult>
  /** Click one element by id from the current snapshot. */
  clickElement(elementId: string, snapshotId: string): Promise<SemanticMutationResult>
  /** Drag between two relative 0..999 window points. */
  dragRelative(
    from: { readonly x: number; readonly y: number },
    to: { readonly x: number; readonly y: number },
    snapshotId: string,
  ): Promise<SemanticMutationResult>
}

/** Result of executing one semantic action. */
export interface SemanticActionResult {
  readonly ok: boolean
  readonly outcome?: SemanticOutcome
  readonly error?: string
}

/** Options for {@link executeSemanticAction}. */
export interface SemanticActionOptions {
  /** Synchronous control-epoch guard checked immediately before each dispatch. */
  readonly assertControlCurrent?: () => boolean
}

const TREE_LINE_RE = /^(\s*)-\s+\[([^\]]+)\]\s+(\S+)(.*)$/
const STALE_PROVIDER_RE = /STALE_SNAPSHOT|INVALID_ELEMENT/i

interface JsonStringRead {
  readonly value: string
  readonly end: number
}

function readJsonString(source: string, start: number): JsonStringRead | undefined {
  if (source[start] !== '"') return undefined
  let index = start + 1
  let escaped = false
  while (index < source.length) {
    const char = source[index]
    if (escaped) {
      escaped = false
    } else if (char === '\\') {
      escaped = true
    } else if (char === '"') {
      break
    }
    index += 1
  }
  if (index >= source.length) return undefined
  const raw = source.slice(start, index + 1)
  const end = index + 1
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'string') return undefined
    return { value: parsed, end }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { value: raw.slice(1, -1), end }
  }
}

function readUntilWhitespace(source: string, start: number): number {
  let index = start
  while (index < source.length && source[index] !== ' ' && source[index] !== '\t') index += 1
  return index
}

function readBracket(source: string, start: number): number | undefined {
  if (source[start] !== '[') return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '[') {
      depth += 1
    } else if (char === ']') {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return undefined
}

function parseBounds(raw: string | undefined): WindowBoundsRect | undefined {
  if (raw === undefined || !raw.startsWith('[') || !raw.endsWith(']')) return undefined
  const parts = raw.slice(1, -1).split(',').map(part => Number(part.trim()))
  if (parts.length !== 4) return undefined
  const [x, y, width, height] = parts
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
  if (![x, y, width, height].every(Number.isFinite)) return undefined
  if (width < 0 || height < 0) return undefined
  return { x, y, width, height }
}

function parseElementRow(line: string): ParsedAccessibilityElement | undefined {
  const match = TREE_LINE_RE.exec(line)
  if (match === null) return undefined
  const indent = match[1] ?? ''
  const id = match[2]
  const role = match[3]
  const rest = match[4] ?? ''
  if (id === undefined || role === undefined) return undefined
  let name: string | undefined
  let value: ParsedElementValue | undefined
  const attrs: Record<string, string> = {}
  let index = 0
  while (index < rest.length) {
    while (rest[index] === ' ' || rest[index] === '\t') index += 1
    if (index >= rest.length) break
    const char = rest[index]
    if (char === '"') {
      const quoted = readJsonString(rest, index)
      if (quoted === undefined) break
      if (name === undefined) name = quoted.value
      index = quoted.end
      continue
    }
    if (char === '=') {
      let cursor = index + 1
      while (rest[cursor] === ' ' || rest[cursor] === '\t') cursor += 1
      if (rest[cursor] === '"') {
        const quoted = readJsonString(rest, cursor)
        if (quoted === undefined) break
        value = { kind: 'value', text: quoted.value }
        index = quoted.end
      } else {
        const end = readUntilWhitespace(rest, cursor)
        const raw = rest.slice(cursor, end)
        if (raw === 'unavailable') value = { kind: 'unavailable' }
        else if (raw.length > 0) value = { kind: 'value', text: raw }
        index = end
      }
      continue
    }
    const keyEnd = (() => {
      let cursor = index
      while (cursor < rest.length && rest[cursor] !== ' ' && rest[cursor] !== '\t' && rest[cursor] !== '=') cursor += 1
      return cursor
    })()
    const token = rest.slice(index, keyEnd)
    if (rest[keyEnd] !== '=') {
      index = keyEnd
      continue
    }
    let cursor = keyEnd + 1
    while (rest[cursor] === ' ' || rest[cursor] === '\t') cursor += 1
    if (rest[cursor] === '"') {
      const quoted = readJsonString(rest, cursor)
      if (quoted === undefined) break
      attrs[token] = quoted.value
      index = quoted.end
    } else if (rest[cursor] === '[') {
      const bracketEnd = readBracket(rest, cursor)
      if (bracketEnd === undefined) break
      attrs[token] = rest.slice(cursor, bracketEnd)
      index = bracketEnd
    } else {
      const end = readUntilWhitespace(rest, cursor)
      attrs[token] = rest.slice(cursor, end)
      index = end
    }
  }
  const bounds = parseBounds(attrs.bounds)
  return {
    id,
    role,
    ...(name !== undefined ? { name } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(bounds !== undefined ? { bounds } : {}),
    depth: Math.floor(indent.length / 2),
    line,
  }
}

/**
 * Parse every element row of a CUA accessibility tree.
 *
 * @param tree - Raw accessibility tree text from `getState`.
 * @returns Parsed elements in tree order; header and non-element lines are skipped.
 */
export function parseAccessibilityTree(tree: string): ParsedAccessibilityElement[] {
  const elements: ParsedAccessibilityElement[] = []
  for (const line of tree.split(/\r?\n/)) {
    const element = parseElementRow(line)
    if (element !== undefined) elements.push(element)
  }
  return elements
}

/**
 * Split a `MENU_SELECT` path into trimmed segments.
 *
 * @param menu - Path such as `"File > Save As"`.
 * @returns Non-empty segments, or an empty list when any segment is blank.
 */
export function parseMenuPath(menu: string): string[] {
  const parts = menu.split('>').map(part => part.trim())
  if (parts.length === 0 || parts.some(part => part.length === 0)) return []
  return parts
}

function clampRelativeCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(999, Math.max(0, Math.round(value)))
}

/**
 * Convert a global native point into CUA relative 0..999 window coordinates.
 *
 * @param point - Global native point in pixels.
 * @param windowBounds - Current window bounds in native pixels.
 * @returns Relative window coordinates.
 */
export function relativePointInWindow(
  point: { readonly x: number; readonly y: number },
  windowBounds: WindowBoundsRect,
): { readonly x: number; readonly y: number } {
  return {
    x: clampRelativeCoordinate(((point.x - windowBounds.x) / windowBounds.width) * 1000),
    y: clampRelativeCoordinate(((point.y - windowBounds.y) / windowBounds.height) * 1000),
  }
}

/**
 * Convert one element's global bounds into the relative center of its window.
 *
 * @param bounds - Element global bounds in native pixels.
 * @param windowBounds - Current window bounds in native pixels.
 * @returns Relative 0..999 center point, or undefined when either rect is unusable.
 */
export function elementCenterRelative(
  bounds: WindowBoundsRect | undefined,
  windowBounds: WindowBoundsRect | undefined,
): { readonly x: number; readonly y: number } | undefined {
  if (bounds === undefined || windowBounds === undefined) return undefined
  if (!(windowBounds.width > 0) || !(windowBounds.height > 0)) return undefined
  const centerX = bounds.x + bounds.width / 2
  const centerY = bounds.y + bounds.height / 2
  if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) return undefined
  return relativePointInWindow({ x: centerX, y: centerY }, windowBounds)
}

function errorTextOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function providerError(error: string | undefined, code: string | undefined): string {
  if (code !== undefined && error !== undefined) return `${code}: ${error}`
  return error ?? code ?? 'CUA_ACTION_FAILED'
}

function staleTarget(): SemanticActionResult {
  return { ok: false, outcome: 'STALE_TARGET', error: 'STALE_TARGET' }
}

function staleControl(): SemanticActionResult {
  return { ok: false, error: 'STALE_CONTROL_EPOCH' }
}

function successful(): SemanticActionResult {
  return { ok: true, outcome: 'SUCCEEDED' }
}

function noEffect(error: string): SemanticActionResult {
  return { ok: false, outcome: 'NO_EFFECT', error }
}

function uncertain(error: string): SemanticActionResult {
  return { ok: false, outcome: 'UNCERTAIN', error }
}

function isStaleProviderError(result: { readonly code?: string; readonly error?: string }): boolean {
  return STALE_PROVIDER_RE.test(`${result.code ?? ''} ${result.error ?? ''}`)
}

function controlCurrent(options: SemanticActionOptions): boolean {
  if (options.assertControlCurrent === undefined) return true
  try {
    return options.assertControlCurrent() === true
  } catch {
    return false
  }
}

interface RetryBudget {
  remaining: number
}

async function observeFresh(
  driver: SemanticElementDriver,
  budget: RetryBudget,
): Promise<{ readonly state: SemanticStateSnapshot } | { readonly failure: SemanticActionResult }> {
  for (;;) {
    const read = await driver.observeState()
    if (read.ok) return { state: read }
    if (isStaleProviderError(read)) {
      if (budget.remaining > 0) {
        budget.remaining -= 1
        continue
      }
      return { failure: staleTarget() }
    }
    return { failure: { ok: false, error: providerError(read.error, read.code) } }
  }
}

interface ResolvedElement {
  readonly state: SemanticStateSnapshot
  readonly element: ParsedAccessibilityElement
}

async function resolveTargetElement(
  driver: SemanticElementDriver,
  targetId: string,
  budget: RetryBudget,
  initialState?: SemanticStateSnapshot,
): Promise<{ readonly resolved: ResolvedElement } | { readonly failure: SemanticActionResult }> {
  let state = initialState
  for (;;) {
    if (state === undefined) {
      const observed = await observeFresh(driver, budget)
      if ('failure' in observed) return observed
      state = observed.state
    }
    const matches = parseAccessibilityTree(state.tree).filter(element => element.id === targetId)
    if (matches.length === 1 && matches[0] !== undefined) {
      return { resolved: { state, element: matches[0] } }
    }
    if (budget.remaining > 0) {
      budget.remaining -= 1
      state = undefined
      continue
    }
    return { failure: staleTarget() }
  }
}

async function runSingleTargetAction(
  driver: SemanticElementDriver,
  targetId: string,
  options: SemanticActionOptions,
  perform: (
    state: SemanticStateSnapshot,
    element: ParsedAccessibilityElement,
  ) => Promise<SemanticMutationResult>,
  verify?: () => Promise<SemanticActionResult>,
): Promise<SemanticActionResult> {
  const budget: RetryBudget = { remaining: 1 }
  let resolved = await resolveTargetElement(driver, targetId, budget)
  if ('failure' in resolved) return resolved.failure
  for (;;) {
    if (!controlCurrent(options)) return staleControl()
    const mutation = await perform(resolved.resolved.state, resolved.resolved.element)
    if (mutation.ok) {
      if (mutation.dispatched !== true) {
        return noEffect('CUA_ACTION_NOT_DISPATCHED')
      }
      if (verify !== undefined) return verify()
      return successful()
    }
    if (isStaleProviderError(mutation)) {
      if (budget.remaining <= 0) return staleTarget()
      budget.remaining -= 1
      const next = await resolveTargetElement(driver, targetId, budget)
      if ('failure' in next) return next.failure
      resolved = next
      continue
    }
    return uncertain(providerError(mutation.error, mutation.code))
  }
}

async function verifyFillValue(
  driver: SemanticElementDriver,
  targetId: string,
  expected: string,
): Promise<SemanticActionResult> {
  const read = await driver.observeState()
  if (!read.ok) return uncertain(providerError(read.error, read.code))
  const matches = parseAccessibilityTree(read.tree).filter(element => element.id === targetId)
  if (matches.length !== 1 || matches[0] === undefined) return uncertain('FILL_VERIFY_ELEMENT_MISSING')
  const value = matches[0].value
  if (value === undefined || value.kind === 'unavailable') return uncertain('FILL_VERIFY_VALUE_UNAVAILABLE')
  if (value.text === expected) return successful()
  return noEffect('FILL_VALUE_MISMATCH')
}

async function verifyGrabOutcome(driver: SemanticElementDriver): Promise<SemanticActionResult> {
  const read = await driver.observeState()
  if (!read.ok) return uncertain(providerError(read.error, read.code))
  return successful()
}

async function executeDragTo(
  driver: SemanticElementDriver,
  sourceId: string,
  targetId: string,
  options: SemanticActionOptions,
): Promise<SemanticActionResult> {
  const budget: RetryBudget = { remaining: 1 }
  for (;;) {
    const observed = await observeFresh(driver, budget)
    if ('failure' in observed) return observed.failure
    const state = observed.state
    const elements = parseAccessibilityTree(state.tree)
    const sourceMatches = elements.filter(element => element.id === sourceId)
    const targetMatches = elements.filter(element => element.id === targetId)
    if (sourceMatches.length !== 1 || targetMatches.length !== 1 || sourceMatches[0] === undefined || targetMatches[0] === undefined) {
      if (budget.remaining > 0) {
        budget.remaining -= 1
        continue
      }
      return staleTarget()
    }
    const from = elementCenterRelative(sourceMatches[0].bounds, state.windowBounds)
    const to = elementCenterRelative(targetMatches[0].bounds, state.windowBounds)
    if (from === undefined || to === undefined) {
      if (budget.remaining > 0) {
        budget.remaining -= 1
        continue
      }
      return staleTarget()
    }
    if (!controlCurrent(options)) return staleControl()
    const mutation = await driver.dragRelative(from, to, state.snapshotId)
    if (mutation.ok) {
      if (mutation.dispatched !== true) return noEffect('CUA_ACTION_NOT_DISPATCHED')
      return successful()
    }
    if (isStaleProviderError(mutation)) {
      if (budget.remaining > 0) {
        budget.remaining -= 1
        continue
      }
      return staleTarget()
    }
    return uncertain(providerError(mutation.error, mutation.code))
  }
}

function isMenuRole(role: string): boolean {
  const normalized = role.replace(/^AX/i, '').toLowerCase()
  return normalized === 'menuitem' || normalized === 'menubaritem' || normalized.endsWith('menuitem')
}

type MenuMatch =
  | { readonly kind: 'found'; readonly element: ParsedAccessibilityElement }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous'; readonly count: number }

function findMenuControl(elements: readonly ParsedAccessibilityElement[], segment: string): MenuMatch {
  const menuItems = elements.filter(element => isMenuRole(element.role))
  const exact = menuItems.filter(element => element.name === segment)
  const candidates = exact.length > 0
    ? exact
    : menuItems.filter(element => element.name !== undefined && element.name.toLowerCase() === segment.toLowerCase())
  if (candidates.length === 0) return { kind: 'missing' }
  if (candidates.length > 1) return { kind: 'ambiguous', count: candidates.length }
  const element = candidates[0]
  if (element === undefined) return { kind: 'missing' }
  return { kind: 'found', element }
}

async function resolveMenuSegment(
  driver: SemanticElementDriver,
  segment: string,
  budget: RetryBudget,
  initialState?: SemanticStateSnapshot,
): Promise<{ readonly resolution: ResolvedElement } | { readonly failure: SemanticActionResult }> {
  let state = initialState
  for (;;) {
    if (state === undefined) {
      const observed = await observeFresh(driver, budget)
      if ('failure' in observed) return observed
      state = observed.state
    }
    const match = findMenuControl(parseAccessibilityTree(state.tree), segment)
    if (match.kind === 'found') return { resolution: { state, element: match.element } }
    if (match.kind === 'ambiguous') {
      return {
        failure: {
          ok: false,
          outcome: 'STALE_TARGET',
          error: `MENU_TARGET_AMBIGUOUS: "${segment}" matched ${match.count} menu items`,
        },
      }
    }
    if (budget.remaining > 0) {
      budget.remaining -= 1
      state = undefined
      continue
    }
    return {
      failure: {
        ok: false,
        outcome: 'STALE_TARGET',
        error: `MENU_TARGET_NOT_FOUND: "${segment}"`,
      },
    }
  }
}

async function executeMenuSelect(
  driver: SemanticElementDriver,
  menu: string,
  options: SemanticActionOptions,
): Promise<SemanticActionResult> {
  const segments = parseMenuPath(menu)
  if (segments.length === 0) return { ok: false, error: 'INVALID_MENU_PATH' }
  const budget: RetryBudget = { remaining: 1 }
  let state: SemanticStateSnapshot | undefined
  for (const segment of segments) {
    let resolved = await resolveMenuSegment(driver, segment, budget, state)
    if ('failure' in resolved) return resolved.failure
    for (;;) {
      if (!controlCurrent(options)) return staleControl()
      const mutation = await driver.invokeElement(resolved.resolution.element.id, resolved.resolution.state.snapshotId)
      if (mutation.ok) {
        if (mutation.dispatched !== true) return noEffect('CUA_ACTION_NOT_DISPATCHED')
        break
      }
      if (isStaleProviderError(mutation)) {
        if (budget.remaining <= 0) return staleTarget()
        budget.remaining -= 1
        resolved = await resolveMenuSegment(driver, segment, budget)
        if ('failure' in resolved) return resolved.failure
        continue
      }
      return uncertain(providerError(mutation.error, mutation.code))
    }
    const after = await observeFresh(driver, budget)
    if ('failure' in after) {
      return uncertain(after.failure.error ?? 'MENU_OBSERVE_FAILED')
    }
    state = after.state
  }
  return successful()
}

/**
 * Execute one semantic command against a CUA accessibility driver.
 *
 * @param driver - CUA state and element-operation primitives.
 * @param command - Parsed semantic command with an `@elementId` or menu path target.
 * @param options - Optional synchronous control-epoch guard checked before dispatch.
 * @returns Action result with outcome classification; `ok` requires dispatch and required verification.
 */
export async function executeSemanticAction(
  driver: SemanticElementDriver,
  command: SemanticCommand,
  options: SemanticActionOptions = {},
): Promise<SemanticActionResult> {
  try {
    switch (command.kind) {
      case 'activate':
        return await runSingleTargetAction(
          driver,
          command.target,
          options,
          (state, element) => driver.invokeElement(element.id, state.snapshotId),
        )
      case 'select':
        return await runSingleTargetAction(
          driver,
          command.target,
          options,
          (state, element) => driver.clickElement(element.id, state.snapshotId),
        )
      case 'fill':
        return await runSingleTargetAction(
          driver,
          command.target,
          options,
          (state, element) => driver.setValueElement(element.id, command.text, state.snapshotId),
          () => verifyFillValue(driver, command.target, command.text),
        )
      case 'grab':
        return await runSingleTargetAction(
          driver,
          command.target,
          options,
          (state, element) => driver.clickElement(element.id, state.snapshotId),
          () => verifyGrabOutcome(driver),
        )
      case 'drag_to':
        return await executeDragTo(driver, command.source, command.target, options)
      case 'menu_select':
        return await executeMenuSelect(driver, command.menu, options)
      default: {
        const unexpected: never = command
        return { ok: false, outcome: 'UNCERTAIN', error: `UNSUPPORTED_SEMANTIC_COMMAND:${String(unexpected)}` }
      }
    }
  } catch (error) {
    return uncertain(`SEMANTIC_ACTION_EXCEPTION: ${errorTextOf(error)}`)
  }
}
