/**
 * Deterministic user-input intent classification for the duplex realtime session.
 *
 * The event-arrival path uses these helpers to decide quickly whether a new draft,
 * transcript, or message merely refines the current instruction, replaces the
 * target (revoking in-flight actions), or cancels it. Heuristics are local and
 * side-effect free so they can run before any model request starts.
 *
 * @module @deepseek-ai/dsh-realtime-agent/input-intent
 */

/** Coarse change class derived from two consecutive user inputs. */
export type InputChangeKind = 'ignored' | 'refine' | 'replace' | 'cancel'

/** Classification of one user-input text change. */
export interface InputChange {
  readonly kind: InputChangeKind
  /** True when parameter text changed and dependent steps must refresh. */
  readonly revisionBump: boolean
  /** True when the previous target is invalid and its queued actions must be revoked. */
  readonly intentEpochBump: boolean
  readonly reason: string
}

const NEGATED_STOP_PATTERN = /(?:(?:不要|不用|别|先别|无需|不需要|不)\s*(?:停止|停下|停|暂停|取消|别动|别点)|(?:not|never|don'?t|do not|dont)\s*(?:stop|pause|cancel))/iu
const CANCEL_PATTERN = /^(?:算了|取消|不用了|不需要了|不要了|不找了|先不(?:要|用)?了|forget it|cancel|nevermind|never mind)(?:[\s，,。.!！、]|$)/iu
const REPLACE_PATTERN = /(不对|错了|不是这个|不是|改成|换成|改为|应该是|其实是|重新(?:搜|查|打开|来)?|还是(?:搜|查|打开|用))/u
const SEARCH_VERB_PATTERN = /(搜索|搜一下|搜|查询|查一下|查|search(?:\s+for)?)/iu

/**
 * True when a transcript contains a stop keyword inside a negated phrase,
 * e.g. "不要停止录制" or "don't stop". Such text must not trigger barge-in.
 */
export function isNegatedStopPhrase(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  return NEGATED_STOP_PATTERN.test(trimmed)
}

function normalize(text: string): string {
  return text.trim()
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let index = 0
  while (index < limit && a[index] === b[index]) index += 1
  return index
}

/**
 * Whether `next` looks like a compatible refinement of `previous`
 * (append, truncate, or shared leading phrase such as "搜索 ACL" -> "搜索 EMNLP").
 */
export function isCompatibleRefinement(previous: string, next: string): boolean {
  if (previous.length === 0 || next.length === 0) return false
  if (next.startsWith(previous) || previous.startsWith(next)) return true
  // A shared search verb with a revised keyword ("搜索 ACL" -> "搜索 EMNLP") stays compatible;
  // a shared open verb with a different app ("打开浏览器" -> "打开 Steam") does not.
  const shared = commonPrefixLength(previous, next)
  if (shared < 2) return false
  const prevPrefix = previous.slice(0, shared)
  const nextPrefix = next.slice(0, shared)
  return SEARCH_VERB_PATTERN.test(prevPrefix) && SEARCH_VERB_PATTERN.test(nextPrefix)
}

/** Remove a leading correction/cancel phrase, returning the remaining instruction text. */
export function stripLeadingCorrection(text: string): string {
  const trimmed = text.trim()
  const stripped = trimmed
    .replace(CANCEL_PATTERN, '')
    .replace(/^(?:嗯|啊|哦|呃)[\s，,。.!！]*/u, '')
    .replace(/^(?:不对|错了|不是这个|不是|应该是|其实是)[\s，,。.!！]*/u, '')
    .replace(/^(?:改成|换成|改为|重新搜|重新查|重新打开|重新)[\s，,。.!！]*/u, '')
    .replace(/^(?:再)?(?:搜一下|搜索|搜|查一下|查询|查)[\s，,。.!！:：]*/u, '')
    .trim()
  return stripped
}

/**
 * Classify how `next` changes the user's instruction relative to `previous`.
 *
 * - identical text is `ignored` (repeated finals must not re-execute);
 * - an empty next text after non-empty previous text is a `cancel` (Esc/clear draft);
 * - explicit correction or cancellation markers bump the intent epoch;
 * - a materially different final instruction replaces the target;
 * - appending/refining wording only bumps the revision, keeping compatible preparation.
 */
export function classifyInputChange(previous: string, next: string, options: { readonly final?: boolean } = {}): InputChange {
  const prev = normalize(previous)
  const text = normalize(next)
  if (prev === text) {
    return { kind: 'ignored', revisionBump: false, intentEpochBump: false, reason: 'unchanged' }
  }
  if (text.length === 0) {
    return { kind: 'cancel', revisionBump: true, intentEpochBump: true, reason: 'cleared' }
  }
  if (isNegatedStopPhrase(text)) {
    // A negated stop phrase such as "不要停止录制" is a normal refinement, never a cancel/barge-in.
    return { kind: 'refine', revisionBump: true, intentEpochBump: false, reason: 'negated_stop' }
  }
  if (CANCEL_PATTERN.test(text)) {
    return { kind: 'cancel', revisionBump: true, intentEpochBump: true, reason: 'cancel_marker' }
  }
  if (REPLACE_PATTERN.test(text)) {
    return { kind: 'replace', revisionBump: true, intentEpochBump: true, reason: 'replace_marker' }
  }
  if (prev.length > 0 && options.final === true && !isCompatibleRefinement(prev, text)) {
    return { kind: 'replace', revisionBump: true, intentEpochBump: true, reason: 'different_final' }
  }
  return { kind: 'refine', revisionBump: true, intentEpochBump: false, reason: 'refine' }
}

/** Extract the search keyword from a typed or spoken instruction, if any. */
export function extractSearchQuery(text: string, previousQuery?: string, replace = false): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  const match = SEARCH_VERB_PATTERN.exec(trimmed)
  if (match !== null) {
    const tail = trimmed.slice(match.index + match[0].length).replace(/^[\s，,。.!！:：]+/u, '').replace(/[。.!！?？\s]+$/u, '').trim()
    if (tail.length > 0) return tail
  }
  if (replace && previousQuery !== undefined) {
    const remainder = stripLeadingCorrection(trimmed)
    if (remainder.length > 0 && remainder !== previousQuery) return remainder
  }
  return undefined
}
