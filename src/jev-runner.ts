/**
 * JevRunner (v2): runs multiple independent visual watchdog tasks (one criterion each) against
 * frames from the streams they subscribe to.
 *
 * - Each task has its own labels, sampling rate, cooldown and max trigger count.
 * - Judging runs asynchronously with bounded global concurrency (default 4) and a per-call timeout.
 * - A hit (any label other than IGNORE/WAIT) produces a TriggerEvent for TriggerIngress; Jev tasks
 *   never call the executor directly and never retain frame images after the decision.
 * - Judge failures are never swallowed: they are recorded on the task/lastDecision and in JSONL logs.
 *
 * @module @deepseek-ai/dsh-realtime-agent/jev-runner
 */
import { Buffer } from 'node:buffer'
import type { RealtimeTrajectoryLogger } from './logger.ts'
import {
  RealtimeError,
  type JevDeliver,
  type JevLastDecision,
  type JevTask,
  type StreamFrame,
  type TriggerEvent,
} from './types.ts'

/** Input passed to a Jev judge backend. */
export interface JevJudgeInput {
  readonly task: JevTask
  readonly frame: StreamFrame
  readonly signal: AbortSignal
}

/** Result returned by a Jev judge backend. */
export interface JevJudgeResult {
  readonly label: string
  readonly reason: string
  readonly confidence?: number
  readonly durationMs: number
  readonly rawOutput?: string
}

/** Input for one batched evaluation of multiple Jev tasks against a single frame. */
export interface JevBatchJudgeInput {
  readonly tasks: readonly JevTask[]
  readonly frame: StreamFrame
  readonly signal: AbortSignal
}

/** Pluggable per-Jev visual judge. */
export interface JevJudge {
  readonly name: string
  judge(input: JevJudgeInput, signal: AbortSignal): Promise<JevJudgeResult>
  /** Optional batched evaluation: all tasks share one frame and one network round trip. */
  judgeBatch?(input: JevBatchJudgeInput, signal: AbortSignal): Promise<ReadonlyMap<string, JevJudgeResult>>
}

/** Configuration needed to build an HTTP-backed visual judge. */
export interface VisualJevJudgeOptions {
  readonly mode: 'systemone' | 'openai-compat' | 'direct'
  readonly endpoint: string
  readonly model: string
  readonly apiKey?: string
  readonly disableThinking?: boolean
  readonly fetchImpl?: typeof fetch
}

function stripThinkTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

function criteriaForTask(task: JevTask): Record<string, string> {
  const criteria: Record<string, string> = {}
  for (const label of task.labels) {
    const upper = label.toUpperCase()
    if (upper === 'IGNORE') {
      criteria[label] = `Do NOT trigger. The criterion "${task.criterion}" is not satisfied by this frame (or the change is irrelevant noise). Answer ${label}.`
    } else if (upper === 'WAIT') {
      criteria[label] = `Not yet. The criterion "${task.criterion}" is still loading/in progress; keep waiting. Answer ${label}.`
    } else {
      criteria[label] = `Trigger ${label}. The criterion "${task.criterion}" IS satisfied by this frame right now. Answer ${label}.`
    }
  }
  return criteria
}

function isBatchUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Visual Jev HTTP (400|422)\b/.test(message)
}

/** HTTP-backed visual Jev judge for SystemOne (`/v1/systemone`) or OpenAI-compatible chat completions. */
export class VisualJevJudge implements JevJudge {
  readonly name: string
  private readonly options: VisualJevJudgeOptions
  private batchSupported = true

  constructor(options: VisualJevJudgeOptions) {
    this.options = options
    this.name = options.mode === 'systemone' ? 'systemone-visual-judge' : options.mode === 'direct' ? 'direct-judge' : 'openai-compat-visual-judge'
  }

  /** Whether SystemOne multi-question batch requests are still attempted. */
  isBatchSupported(): boolean {
    return this.batchSupported
  }

  async judge(input: JevJudgeInput, signal: AbortSignal): Promise<JevJudgeResult> {
    if (this.options.mode === 'direct') {
      const label = input.task.labels.find(entry => entry.toUpperCase() !== 'IGNORE' && entry.toUpperCase() !== 'WAIT') ?? input.task.labels[input.task.labels.length - 1] ?? 'ACT'
      return { label, reason: 'direct_ablation', durationMs: 0 }
    }
    const startedAt = Date.now()
    if (this.options.mode === 'systemone') {
      const result = await this.judgeSystemOne(input, signal)
      return { ...result, durationMs: Math.max(0, Date.now() - startedAt) }
    }
    const result = await this.judgeOpenAiCompat(input, signal)
    return { ...result, durationMs: Math.max(0, Date.now() - startedAt) }
  }

  /** Evaluate many tasks bound to one frame with a single request/image upload when supported. */
  async judgeBatch(input: JevBatchJudgeInput, signal: AbortSignal): Promise<ReadonlyMap<string, JevJudgeResult>> {
    if (this.options.mode === 'direct') {
      const results = new Map<string, JevJudgeResult>()
      for (const task of input.tasks) {
        results.set(task.id, await this.judge({ task, frame: input.frame, signal }, signal))
      }
      return results
    }
    if (this.options.mode === 'systemone') {
      if (this.batchSupported) {
        try {
          return await this.judgeSystemOneBatch(input, signal)
        } catch (error: unknown) {
          if (isBatchUnsupportedError(error)) {
            this.batchSupported = false
          } else {
            throw error
          }
        }
      }
      return this.judgeTasksIndividually(input, signal)
    }
    const batch = await this.judgeOpenAiCompatBatch(input, signal)
    if (batch !== undefined) return batch
    return this.judgeTasksIndividually(input, signal)
  }

  private async judgeTasksIndividually(input: JevBatchJudgeInput, signal: AbortSignal): Promise<ReadonlyMap<string, JevJudgeResult>> {
    const results = new Map<string, JevJudgeResult>()
    for (const task of input.tasks) {
      results.set(task.id, await this.judge({ task, frame: input.frame, signal }, signal))
    }
    return results
  }

  private async judgeSystemOneBatch(input: JevBatchJudgeInput, signal: AbortSignal): Promise<ReadonlyMap<string, JevJudgeResult>> {
    const { tasks, frame } = input
    const startedAt = Date.now()
    const questions: Record<string, unknown> = {}
    for (const task of tasks) {
      questions[task.id] = { type: 'choice', criteria: criteriaForTask(task) }
    }
    const body: Record<string, unknown> = {
      model: this.options.model,
      instructions: 'Evaluate each independent visual watchdog question against the single attached frame.',
      state: {
        stream: frame.streamId,
        frame_seq: frame.seq,
        frame_t_ms: frame.frameTMs,
        changed_block_ratio: Math.round(frame.changedBlockRatio * 1000) / 1000,
      },
      images: [`data:image/jpeg;base64,${frame.jpegBase64}`],
      questions,
      ...this.options.disableThinking !== false ? { chat_template_kwargs: { enable_thinking: false } } : {},
    }
    const res = await (this.options.fetchImpl ?? globalThis.fetch)(this.systemOneEndpoint(), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new RealtimeError(`Visual Jev HTTP ${res.status}: ${errText.slice(0, 200)}`, 'JEV_UNAVAILABLE')
    }
    const data = await res.json() as {
      readonly answers?: Record<string, { readonly choice?: string; readonly confidence?: number }>
    }
    const durationMs = Math.max(0, Date.now() - startedAt)
    const results = new Map<string, JevJudgeResult>()
    for (const task of tasks) {
      const answer = data.answers?.[task.id]
      const rawChoice = (answer?.choice ?? '').trim()
      const matched = matchLabel(task.labels, rawChoice)
      const confidence = answer?.confidence
      if (matched === undefined) {
        results.set(task.id, {
          label: rawChoice.length > 0 ? rawChoice : '__UNKNOWN__',
          reason: `systemone batch unknown choice "${rawChoice.slice(0, 80)}"`,
          ...confidence !== undefined ? { confidence } : {},
          rawOutput: rawChoice,
          durationMs,
        })
      } else {
        results.set(task.id, {
          label: matched,
          reason: `systemone choice ${matched}${confidence !== undefined ? ` (p=${Math.round(confidence * 100) / 100})` : ''}`,
          ...confidence !== undefined ? { confidence } : {},
          rawOutput: rawChoice,
          durationMs,
        })
      }
    }
    return results
  }

  private async judgeOpenAiCompatBatch(input: JevBatchJudgeInput, signal: AbortSignal): Promise<ReadonlyMap<string, JevJudgeResult> | undefined> {
    const { tasks, frame } = input
    const startedAt = Date.now()
    const trimmed = this.options.endpoint.replace(/\/+$/, '')
    const endpoint = trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
    const system = [
      'You are a fast visual watchdog (Jev) for a realtime desktop agent.',
      'Evaluate EVERY task independently against the single attached frame.',
      'Reply ONLY with a JSON object mapping each task id to {"label":"<one of that task labels>","reason":"short reason","confidence":0.0}.',
      'Do not add prose, markdown fences, or extra keys.',
    ].join(' ')
    const body: Record<string, unknown> = {
      model: this.options.model,
      temperature: 0,
      max_tokens: Math.max(200, tasks.length * 90),
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                tasks: tasks.map(task => ({ id: task.id, name: task.name, criterion: task.criterion, labels: task.labels })),
                frame_seq: frame.seq,
                frame_t_ms: frame.frameTMs,
                changed_block_ratio: Math.round(frame.changedBlockRatio * 1000) / 1000,
              }),
            },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frame.jpegBase64}` } },
          ],
        },
      ],
      ...this.options.disableThinking !== false ? { chat_template_kwargs: { enable_thinking: false } } : {},
    }
    const res = await (this.options.fetchImpl ?? globalThis.fetch)(endpoint, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new RealtimeError(`Visual Jev HTTP ${res.status}: ${errText.slice(0, 200)}`, 'JEV_UNAVAILABLE')
    }
    const data = await res.json() as { readonly choices?: Array<{ readonly message?: { readonly content?: string } }> }
    const raw = stripThinkTags(data.choices?.[0]?.message?.content ?? '')
    const parsed = parseBatchJudgeJson(raw)
    if (parsed === undefined) return undefined
    const durationMs = Math.max(0, Date.now() - startedAt)
    const results = new Map<string, JevJudgeResult>()
    for (const task of tasks) {
      const entry = parsed[task.id]
      if (entry === undefined || typeof entry.label !== 'string') return undefined
      const reason = typeof entry.reason === 'string' && entry.reason.length > 0 ? entry.reason.slice(0, 240) : `openai-compat batch ${entry.label}`
      results.set(task.id, {
        label: entry.label,
        reason,
        ...typeof entry.confidence === 'number' && Number.isFinite(entry.confidence) ? { confidence: entry.confidence } : {},
        rawOutput: raw,
        durationMs,
      })
    }
    return results
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...this.options.apiKey !== undefined && this.options.apiKey.length > 0 ? { authorization: `Bearer ${this.options.apiKey}` } : {},
    }
  }

  private systemOneEndpoint(): string {
    const trimmed = this.options.endpoint.replace(/\/+$/, '')
    if (trimmed.endsWith('/v1/systemone') || trimmed.endsWith('/systemone')) return trimmed
    if (trimmed.endsWith('/v1')) return `${trimmed}/systemone`
    return `${trimmed}/v1/systemone`
  }

  private async judgeSystemOne(input: JevJudgeInput, signal: AbortSignal): Promise<Omit<JevJudgeResult, 'durationMs'>> {
    const { task, frame } = input
    const body: Record<string, unknown> = {
      model: this.options.model,
      instructions: 'You are a fast visual watchdog (Jev) for a realtime desktop agent. Inspect the attached frame and decide which label best matches the single criterion. Answer with one label only.',
      state: {
        jev: task.name,
        criterion: task.criterion,
        frame_seq: frame.seq,
        frame_t_ms: frame.frameTMs,
        changed_block_ratio: Math.round(frame.changedBlockRatio * 1000) / 1000,
        reason: frame.reason,
      },
      images: [`data:image/jpeg;base64,${frame.jpegBase64}`],
      questions: {
        route: {
          type: 'choice',
          criteria: criteriaForTask(task),
        },
      },
      ...this.options.disableThinking !== false ? { chat_template_kwargs: { enable_thinking: false } } : {},
    }
    const res = await (this.options.fetchImpl ?? globalThis.fetch)(this.systemOneEndpoint(), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new RealtimeError(`Visual Jev HTTP ${res.status}: ${errText.slice(0, 200)}`, 'JEV_UNAVAILABLE')
    }
    const data = await res.json() as {
      readonly answers?: { readonly route?: { readonly choice?: string; readonly confidence?: number; readonly probabilities?: Record<string, number> } }
    }
    const rawChoice = (data.answers?.route?.choice ?? '').trim()
    const matched = matchLabel(task.labels, rawChoice)
    if (matched === undefined) {
      throw new RealtimeError(`Ambiguous SystemOne Jev choice: "${rawChoice.slice(0, 80)}"`, 'JEV_UNAVAILABLE')
    }
    const confidence = data.answers?.route?.confidence
    return {
      label: matched,
      reason: `systemone choice ${matched}${confidence !== undefined ? ` (p=${Math.round(confidence * 100) / 100})` : ''}`,
      ...confidence !== undefined ? { confidence } : {},
      rawOutput: rawChoice,
    }
  }

  private async judgeOpenAiCompat(input: JevJudgeInput, signal: AbortSignal): Promise<Omit<JevJudgeResult, 'durationMs'>> {
    const { task, frame } = input
    const trimmed = this.options.endpoint.replace(/\/+$/, '')
    const endpoint = trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
    const labelsText = task.labels.join(', ')
    const system = [
      'You are a fast visual watchdog (Jev) for a realtime desktop agent.',
      'Decide whether the single criterion is satisfied by the attached frame.',
      `Reply ONLY with a JSON object: {"label":"<one of: ${labelsText}>","reason":"short reason","confidence":0.0}.`,
      'Do not add prose, markdown fences, or extra keys.',
    ].join(' ')
    const body: Record<string, unknown> = {
      model: this.options.model,
      temperature: 0,
      max_tokens: 120,
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: [
            { type: 'text', text: JSON.stringify({ jev: task.name, criterion: task.criterion, frame_seq: frame.seq, frame_t_ms: frame.frameTMs, changed_block_ratio: Math.round(frame.changedBlockRatio * 1000) / 1000 }) },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frame.jpegBase64}` } },
          ],
        },
      ],
      ...this.options.disableThinking !== false ? { chat_template_kwargs: { enable_thinking: false } } : {},
    }
    const res = await (this.options.fetchImpl ?? globalThis.fetch)(endpoint, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new RealtimeError(`Visual Jev HTTP ${res.status}: ${errText.slice(0, 200)}`, 'JEV_UNAVAILABLE')
    }
    const data = await res.json() as { readonly choices?: Array<{ readonly message?: { readonly content?: string } }> }
    const raw = stripThinkTags(data.choices?.[0]?.message?.content ?? '')
    const parsed = parseJudgeJson(raw)
    const chosenRaw = parsed?.label ?? raw
    const matched = matchLabel(task.labels, chosenRaw)
    if (matched === undefined) {
      throw new RealtimeError(`Ambiguous visual Jev output: "${raw.slice(0, 80)}"`, 'JEV_UNAVAILABLE')
    }
    const reason = parsed?.reason !== undefined && parsed.reason.length > 0 ? parsed.reason.slice(0, 240) : `openai-compat choice ${matched}`
    return {
      label: matched,
      reason,
      ...parsed?.confidence !== undefined ? { confidence: parsed.confidence } : {},
      rawOutput: raw,
    }
  }
}

/** Structural subset of DSH's llm service used by the DSH-model Jev judge. */
export interface DshLlmJudgeLlm {
  stream(options: {
    readonly provider: string
    readonly model: string
    readonly system?: string
    readonly messages: ReadonlyArray<{ readonly role: 'user'; readonly content: ReadonlyArray<Record<string, unknown>> }>
    readonly maxTokens?: number
    readonly temperature?: number
    readonly signal?: AbortSignal
  }): AsyncIterable<{
    readonly type: string
    readonly text?: string
    readonly reason?: { readonly kind: string; readonly failure?: { readonly code?: string; readonly message?: string } }
  }>
}

/** Minimal attachment store used to attach the judged frame to a DSH llm message. */
export interface DshLlmJudgeAttachments {
  saveImage(input: { readonly data: Uint8Array; readonly mediaType: string; readonly name?: string }): Promise<unknown>
}

export interface DshLlmJevJudgeOptions {
  readonly llm: DshLlmJudgeLlm
  readonly attachments?: DshLlmJudgeAttachments
  readonly provider: string
  readonly model: string
  readonly maxOutputTokens?: number
}

/**
 * Visual Jev judge backed by a DSH-configured provider/model through `ctx.llm.stream`.
 * Runs a one-shot tool-less, session-less request with the judged frame attached and expects one label.
 */
export class DshLlmJevJudge implements JevJudge {
  readonly name = 'dsh-llm-visual-judge'
  private readonly options: DshLlmJevJudgeOptions

  constructor(options: DshLlmJevJudgeOptions) {
    this.options = options
  }

  async judge(input: JevJudgeInput, signal: AbortSignal): Promise<JevJudgeResult> {
    const { task, frame } = input
    const startedAt = Date.now()
    const attachments = this.options.attachments
    if (attachments === undefined) {
      throw new RealtimeError('DSH attachments service is unavailable; the llm Jev judge cannot attach frame images.', 'JEV_UNAVAILABLE')
    }
    const ref = await attachments.saveImage({
      data: Buffer.from(frame.jpegBase64, 'base64'),
      mediaType: 'image/jpeg',
      name: `realtime-jev-${task.id}-f${frame.seq}.jpg`,
    })
    const criteria = criteriaForTask(task)
    const labelLines = task.labels.map(label => `- ${label}: ${criteria[label] ?? ''}`).join('\n')
    const system = [
      'You are a fast visual watchdog (Jev) for a realtime desktop agent.',
      'Inspect the attached frame and decide which single label best matches the criterion.',
      'Answer with ONLY the exact label text, nothing else.',
      `Criterion: ${task.criterion}`,
      `Labels:\n${labelLines}`,
    ].join('\n')
    const options = {
      provider: this.options.provider,
      model: this.options.model,
      system,
      messages: [{
        role: 'user' as const,
        content: [
          { type: 'text', text: `Jev "${task.name}" criterion: ${task.criterion}\nFrame seq=${frame.seq} frameTMs=${frame.frameTMs} changed=${Math.round(frame.changedBlockRatio * 1000) / 1000} reason=${frame.reason}\nAnswer with one label: ${task.labels.join(' / ')}` },
          { type: 'image', attachment: ref },
        ] as Array<Record<string, unknown>>,
      }],
      maxTokens: this.options.maxOutputTokens ?? 64,
      temperature: 0,
      signal,
    }
    let text = ''
    let failure: string | undefined
    for await (const chunk of this.options.llm.stream(options)) {
      if (signal.aborted) throw new RealtimeError('llm Jev judge aborted', 'EXECUTION_INTERRUPTED')
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) text += chunk.text
      else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        failure = `${chunk.reason.failure?.code ?? 'ERROR'}: ${chunk.reason.failure?.message ?? 'llm stream failed'}`
      }
    }
    if (failure !== undefined) throw new RealtimeError(`LLM Jev model failed: ${failure}`, 'JEV_UNAVAILABLE')
    const raw = stripThinkTags(text).trim()
    const matched = matchLabel(task.labels, raw)
    if (matched === undefined) {
      throw new RealtimeError(`Ambiguous LLM Jev output: "${raw.slice(0, 80)}"`, 'JEV_UNAVAILABLE')
    }
    return { label: matched, reason: `llm choice ${matched}`, durationMs: Math.max(0, Date.now() - startedAt), rawOutput: raw }
  }
}

/** Build a DSH-configured provider/model Jev judge. */
export function createDshLlmJevJudge(options: DshLlmJevJudgeOptions): JevJudge {
  return new DshLlmJevJudge(options)
}

function parseBatchJudgeJson(raw: string): Record<string, { readonly label?: unknown; readonly reason?: unknown; readonly confidence?: unknown }> | undefined {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(raw.slice(start, end + 1)) as unknown
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return value as Record<string, { readonly label?: unknown; readonly reason?: unknown; readonly confidence?: unknown }>
  } catch {
    return undefined
  }
}

function parseJudgeJson(raw: string): { readonly label?: string; readonly reason?: string; readonly confidence?: number } | undefined {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(raw.slice(start, end + 1)) as { readonly label?: unknown; readonly reason?: unknown; readonly confidence?: unknown }
      return {
        ...typeof value.label === 'string' ? { label: value.label } : {},
        ...typeof value.reason === 'string' ? { reason: value.reason } : {},
        ...typeof value.confidence === 'number' && Number.isFinite(value.confidence) ? { confidence: value.confidence } : {},
      }
    } catch { /* fall through to word scan */ }
  }
  return undefined
}

/** Case-insensitive label match allowing the model to wrap the label in short text. */
export function matchLabel(labels: readonly string[], raw: string): string | undefined {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\u4e00-\u9fff]+/g, ' ').trim().toUpperCase()
  if (cleaned.length === 0) return undefined
  for (const label of labels) {
    if (label.toUpperCase() === cleaned) return label
  }
  for (const label of labels) {
    const upper = label.toUpperCase()
    if (upper.length > 0 && (new RegExp(`(^|[^A-Z0-9_])${upper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Z0-9_]|$)`).test(cleaned))) return label
  }
  return undefined
}

/** Input for creating or updating one Jev task via planner tools. */
export interface JevSetInput {
  readonly id?: string
  readonly name?: string
  readonly streamId: string
  readonly criterion: string
  readonly labels?: readonly string[]
  readonly deliver?: JevDeliver
  readonly sampleFps?: number
  readonly cooldownMs?: number
  readonly maxTriggers?: number
  readonly directive?: string
  readonly enabled?: boolean
}

/** Options for {@link JevRunner}. */
export interface JevRunnerOptions {
  readonly judge: JevJudge
  readonly nowMs: () => number
  readonly timeoutMs?: number
  readonly concurrency?: number
  readonly useThumbFrame?: boolean
  readonly logger?: RealtimeTrajectoryLogger
  readonly onTrigger: (event: TriggerEvent) => void
  readonly onDecision?: (task: JevTask, decision: JevLastDecision, hit: boolean) => void
  readonly onTaskChange?: (task: JevTask) => void
}

/** Observable per-stream batch judging state for the monitor panel. */
export interface JevStreamStatus {
  readonly streamId: string
  readonly inFlight: boolean
  readonly pendingFrameSeq?: number
  readonly lastRunAtMs: number
  readonly lastBatchDurationMs: number
  readonly lastBatchTaskCount: number
  readonly failureStreak: number
  readonly backoffMultiplier: number
  readonly backoffUntilMs: number
  readonly degradedNetwork: boolean
}

interface StreamJudgeSlot {
  inFlight: boolean
  latestFrame?: StreamFrame | undefined
  lastRunAtMs: number
  backoffMultiplier: number
  backoffUntilMs: number
  failureStreak: number
  lastBatchDurationMs: number
  lastBatchTaskCount: number
}

function cloneTask(task: JevTask): JevTask {
  return {
    ...task,
    labels: [...task.labels],
    ...task.lastDecision !== undefined ? { lastDecision: { ...task.lastDecision } } : {},
    ...task.recentDecisions !== undefined ? { recentDecisions: task.recentDecisions.map(entry => ({ ...entry })) } : {},
  }
}

function isNonHitLabel(label: string): boolean {
  const upper = label.toUpperCase()
  return upper === 'IGNORE' || upper === 'WAIT'
}

/** Runs multiple Jev tasks with per-stream latest-frame slots, batched judging and timeout backoff. */
export class JevRunner {
  private readonly options: JevRunnerOptions
  private readonly tasks = new Map<string, JevTask>()
  private readonly lastSampleAtMs = new Map<string, number>()
  private readonly slots = new Map<string, StreamJudgeSlot>()
  private readonly timeoutMs: number
  private readonly concurrency: number
  private readonly useThumbFrame: boolean
  private taskSeq = 0
  private running = 0
  private paused = false
  private stopped = false
  private sessionAbort = new AbortController()
  private backoffTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: JevRunnerOptions) {
    this.options = options
    this.timeoutMs = Math.max(100, options.timeoutMs ?? 4500)
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 4))
    this.useThumbFrame = options.useThumbFrame !== false
  }

  /** Create or update one Jev task (single criterion + label set + delivery target). */
  upsertTask(input: JevSetInput): JevTask {
    const criterion = input.criterion.trim()
    if (criterion.length === 0) throw new RealtimeError('Jev criterion must not be empty', 'INVALID_ARGUMENTS')
    if (input.streamId.trim().length === 0) throw new RealtimeError('Jev streamId must not be empty', 'INVALID_ARGUMENTS')
    const existing = input.id !== undefined ? this.tasks.get(input.id) : undefined
    if (input.id !== undefined && existing === undefined) {
      throw new RealtimeError(`Unknown Jev task id "${input.id}"`, 'INVALID_ARGUMENTS')
    }
    const rawLabels = input.labels !== undefined && input.labels.length > 0
      ? input.labels
      : existing?.labels ?? ['IGNORE', 'ACT']
    const labels: string[] = []
    for (const raw of rawLabels) {
      const label = raw.trim()
      if (label.length === 0) continue
      if (!labels.includes(label)) labels.push(label)
    }
    if (labels.length === 0) throw new RealtimeError('Jev labels must contain at least one label', 'INVALID_ARGUMENTS')
    if (!labels.some(label => !isNonHitLabel(label))) {
      throw new RealtimeError('Jev labels must include at least one triggering label (not IGNORE/WAIT)', 'INVALID_ARGUMENTS')
    }
    const now = this.options.nowMs()
    const name = input.name?.trim() !== undefined && input.name.trim().length > 0 ? input.name.trim() : existing?.name ?? `Jev ${this.taskSeq + 1}`
    const cooldownMs = Math.max(0, Math.round(input.cooldownMs ?? existing?.cooldownMs ?? 1500))
    if (existing !== undefined) {
      const updated: JevTask = {
        ...existing,
        name,
        streamId: input.streamId.trim(),
        criterion,
        labels,
        deliver: input.deliver ?? existing.deliver,
        ...input.sampleFps !== undefined ? { sampleFps: Math.max(0.1, input.sampleFps) } : existing.sampleFps !== undefined ? { sampleFps: existing.sampleFps } : {},
        cooldownMs,
        ...input.maxTriggers !== undefined ? { maxTriggers: Math.max(1, Math.round(input.maxTriggers)) } : existing.maxTriggers !== undefined ? { maxTriggers: existing.maxTriggers } : {},
        enabled: input.enabled ?? existing.enabled,
        ...input.directive !== undefined ? { directive: input.directive } : existing.directive !== undefined ? { directive: existing.directive } : {},
        updatedAtMs: now,
      }
      this.tasks.set(existing.id, updated)
      this.slotFor(updated.streamId)
      this.taskChanged(updated)
      return cloneTask(updated)
    }
    this.taskSeq += 1
    const task: JevTask = {
      id: input.id ?? `jev-${this.taskSeq}`,
      name,
      streamId: input.streamId.trim(),
      criterion,
      labels,
      deliver: input.deliver ?? 'executor',
      ...input.sampleFps !== undefined ? { sampleFps: Math.max(0.1, input.sampleFps) } : {},
      cooldownMs,
      ...input.maxTriggers !== undefined ? { maxTriggers: Math.max(1, Math.round(input.maxTriggers)) } : {},
      enabled: input.enabled ?? true,
      ...input.directive !== undefined && input.directive.length > 0 ? { directive: input.directive } : {},
      triggerCount: 0,
      createdAtMs: now,
      updatedAtMs: now,
    }
    this.tasks.set(task.id, task)
    this.slotFor(task.streamId)
    this.taskChanged(task)
    return cloneTask(task)
  }

  listTasks(): JevTask[] {
    return [...this.tasks.values()].map(cloneTask)
  }

  getTask(id: string): JevTask | undefined {
    const task = this.tasks.get(id)
    return task === undefined ? undefined : cloneTask(task)
  }

  /** Per-stream batch judging status (in-flight, batch duration, timeout backoff). */
  getStreamStatus(): JevStreamStatus[] {
    return [...this.slots.entries()].map(([streamId, slot]) => ({
      streamId,
      inFlight: slot.inFlight,
      ...slot.latestFrame !== undefined ? { pendingFrameSeq: slot.latestFrame.seq } : {},
      lastRunAtMs: slot.lastRunAtMs,
      lastBatchDurationMs: slot.lastBatchDurationMs,
      lastBatchTaskCount: slot.lastBatchTaskCount,
      failureStreak: slot.failureStreak,
      backoffMultiplier: slot.backoffMultiplier,
      backoffUntilMs: slot.backoffUntilMs,
      degradedNetwork: slot.backoffMultiplier > 1 || slot.failureStreak > 0,
    }))
  }

  /** Enable/disable one Jev task from the panel or planner. */
  setEnabled(id: string, enabled: boolean): JevTask {
    const task = this.tasks.get(id)
    if (task === undefined) throw new RealtimeError(`Unknown Jev task id "${id}"`, 'INVALID_ARGUMENTS')
    const updated: JevTask = { ...task, enabled, updatedAtMs: this.options.nowMs() }
    if (enabled) {
      delete updated.disabledReason
    }
    this.tasks.set(id, updated)
    this.taskChanged(updated)
    return cloneTask(updated)
  }

  removeTask(id: string): boolean {
    if (!this.tasks.delete(id)) return false
    this.lastSampleAtMs.delete(id)
    return true
  }

  /** Feed one captured frame to every enabled task bound to its stream (latest frame overwrites stale pending ones). */
  handleFrame(frame: StreamFrame): void {
    if (this.paused || this.stopped) return
    const now = this.options.nowMs()
    const due = this.dueTasksForFrame(frame, now, false)
    if (due.length === 0) return
    const slot = this.slotFor(frame.streamId)
    slot.latestFrame = frame
    this.pumpStreams()
  }

  /** Pause judging: abort in-flight judge calls and drop pending frames. */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      for (const slot of this.slots.values()) slot.latestFrame = undefined
      if (this.backoffTimer !== null) {
        clearTimeout(this.backoffTimer)
        this.backoffTimer = null
      }
      try { this.sessionAbort.abort(new RealtimeError('jev runner paused', 'EXECUTION_INTERRUPTED')) } catch { /* ignore */ }
    } else {
      this.sessionAbort = new AbortController()
      this.pumpStreams()
    }
  }

  async dispose(): Promise<void> {
    this.stopped = true
    for (const slot of this.slots.values()) slot.latestFrame = undefined
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    try { this.sessionAbort.abort(new RealtimeError('jev runner disposed', 'EXECUTION_INTERRUPTED')) } catch { /* ignore */ }
  }

  private slotFor(streamId: string): StreamJudgeSlot {
    let slot = this.slots.get(streamId)
    if (slot === undefined) {
      slot = {
        inFlight: false,
        lastRunAtMs: 0,
        backoffMultiplier: 1,
        backoffUntilMs: 0,
        failureStreak: 0,
        lastBatchDurationMs: 0,
        lastBatchTaskCount: 0,
      }
      this.slots.set(streamId, slot)
    }
    return slot
  }

  private dueTasksForFrame(frame: StreamFrame, now: number, consumeSample: boolean): JevTask[] {
    const due: JevTask[] = []
    for (const task of this.tasks.values()) {
      if (!task.enabled || task.streamId !== frame.streamId) continue
      if (task.maxTriggers !== undefined && task.triggerCount >= task.maxTriggers) {
        const disabled: JevTask = { ...task, enabled: false, disabledReason: 'max_triggers', updatedAtMs: now }
        this.tasks.set(task.id, disabled)
        this.taskChanged(disabled)
        continue
      }
      if (task.sampleFps !== undefined && task.sampleFps > 0) {
        const minGap = 1000 / task.sampleFps
        const last = this.lastSampleAtMs.get(task.id)
        if (last !== undefined && frame.frameTMs - last < minGap - 1) continue
        if (consumeSample) this.lastSampleAtMs.set(task.id, frame.frameTMs)
      }
      if (task.cooldownMs > 0 && task.lastTriggerAtMs !== undefined && now - task.lastTriggerAtMs < task.cooldownMs) continue
      due.push(task)
    }
    return due
  }

  private selectJudgeFrame(frame: StreamFrame): StreamFrame {
    if (this.useThumbFrame && frame.thumbBase64 !== undefined && frame.thumbBase64.length > 0) {
      return { ...frame, jpegBase64: frame.thumbBase64 }
    }
    return frame
  }

  private pumpStreams(): void {
    if (this.paused || this.stopped) return
    const now = this.options.nowMs()
    for (const slot of this.slots.values()) {
      if (this.running >= this.concurrency) break
      if (slot.inFlight) continue
      const frame = slot.latestFrame
      if (frame === undefined) continue
      if (now < slot.backoffUntilMs) continue
      const due = this.dueTasksForFrame(frame, now, true)
      if (due.length === 0) {
        slot.latestFrame = undefined
        continue
      }
      slot.latestFrame = undefined
      slot.inFlight = true
      slot.lastRunAtMs = now
      this.running += 1
      void this.runStreamBatch(slot, frame, due).finally(() => {
        slot.inFlight = false
        this.running -= 1
        this.pumpStreams()
      })
    }
    this.scheduleBackoffTimer()
  }

  private scheduleBackoffTimer(): void {
    if (this.backoffTimer !== null || this.paused || this.stopped) return
    const now = this.options.nowMs()
    let nextDelay = Number.POSITIVE_INFINITY
    for (const slot of this.slots.values()) {
      if (slot.latestFrame !== undefined && !slot.inFlight && slot.backoffUntilMs > now) {
        nextDelay = Math.min(nextDelay, slot.backoffUntilMs - now)
      }
    }
    if (!Number.isFinite(nextDelay)) return
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (this.paused || this.stopped) return
      this.pumpStreams()
    }, Math.max(1, Math.round(nextDelay)))
  }

  private recordSlotFailure(slot: StreamJudgeSlot, now: number): void {
    slot.failureStreak += 1
    if (slot.failureStreak >= 2) {
      slot.backoffMultiplier = Math.min(8, Math.pow(2, slot.failureStreak - 1))
      slot.backoffUntilMs = now + Math.min(8000, slot.backoffMultiplier * 1000)
    }
  }

  private async runStreamBatch(slot: StreamJudgeSlot, frame: StreamFrame, tasks: readonly JevTask[]): Promise<void> {
    const snapshots = tasks.map(cloneTask)
    const judgedFrame = this.selectJudgeFrame(frame)
    const controller = new AbortController()
    let timedOut = false
    const timeoutMessage = `Jev judge timed out after ${this.timeoutMs}ms`
    const timer = setTimeout(() => {
      timedOut = true
      try { controller.abort(new RealtimeError(timeoutMessage, 'JEV_TIMEOUT')) } catch { /* ignore */ }
    }, this.timeoutMs)
    const mergedSignal = AbortSignal.any([this.sessionAbort.signal, controller.signal])
    const startedAt = this.options.nowMs()
    let hadFailure = false
    const pausedOrStopped = (): boolean => this.paused || this.stopped || this.sessionAbort.signal.aborted
    try {
      const batchFn = this.options.judge.judgeBatch
      if (typeof batchFn === 'function') {
        try {
          const batch = await batchFn.call(this.options.judge, { tasks: snapshots, frame: judgedFrame, signal: mergedSignal }, mergedSignal)
          if (pausedOrStopped()) return
          if (timedOut) throw new RealtimeError(timeoutMessage, 'JEV_TIMEOUT')
          for (const snapshot of snapshots) {
            if (pausedOrStopped()) return
            const result = batch.get(snapshot.id)
            if (result === undefined) {
              hadFailure = true
              this.recordTaskError(snapshot, frame, 'Jev batch returned no result', startedAt)
            } else {
              this.applyJudgeResult(snapshot, frame, result)
            }
          }
        } catch (error: unknown) {
          if (pausedOrStopped()) return
          const message = timedOut
            ? timeoutMessage
            : error instanceof Error ? error.message : String(error)
          hadFailure = true
          for (const snapshot of snapshots) {
            if (pausedOrStopped()) return
            this.recordTaskError(snapshot, frame, message, startedAt)
          }
        }
      } else {
        // Judges without batch support still evaluate the stream's tasks concurrently against one frame.
        const outcomes = await Promise.all(snapshots.map(async (snapshot): Promise<{ readonly snapshot: JevTask; readonly error: string } | undefined> => {
          if (pausedOrStopped()) return undefined
          try {
            const result = await this.options.judge.judge({ task: snapshot, frame: judgedFrame, signal: mergedSignal }, mergedSignal)
            if (pausedOrStopped()) return undefined
            if (timedOut) return { snapshot, error: timeoutMessage }
            this.applyJudgeResult(snapshot, frame, result)
            return undefined
          } catch (error: unknown) {
            if (pausedOrStopped()) return undefined
            const message = timedOut
              ? timeoutMessage
              : error instanceof Error ? error.message : String(error)
            return { snapshot, error: message }
          }
        }))
        for (const outcome of outcomes) {
          if (outcome === undefined) continue
          hadFailure = true
          this.recordTaskError(outcome.snapshot, frame, outcome.error, startedAt)
        }
      }
    } finally {
      clearTimeout(timer)
      const finishedAt = this.options.nowMs()
      slot.lastBatchDurationMs = Math.max(0, finishedAt - startedAt)
      slot.lastBatchTaskCount = snapshots.length
      if (!pausedOrStopped()) {
        if (hadFailure) {
          this.recordSlotFailure(slot, finishedAt)
        } else {
          slot.failureStreak = 0
          slot.backoffMultiplier = 1
          slot.backoffUntilMs = 0
        }
      }
    }
  }

  private applyJudgeResult(snapshot: JevTask, frame: StreamFrame, result: JevJudgeResult): void {
    const matched = matchLabel(snapshot.labels, result.label)
    if (matched === undefined) {
      this.recordTaskError(snapshot, frame, `Jev judge returned unknown label "${result.label}"`, this.options.nowMs())
      return
    }
    const atMs = this.options.nowMs()
    const decision: JevLastDecision = {
      frameSeq: frame.seq,
      frameTMs: frame.frameTMs,
      label: matched,
      reason: result.reason,
      atMs,
      durationMs: Math.max(0, result.durationMs),
    }
    const hit = !isNonHitLabel(matched)
    this.applyDecision(snapshot.id, decision)
    const fresh = this.tasks.get(snapshot.id)
    if (fresh === undefined) return
    this.options.onDecision?.(cloneTask(fresh), decision, hit)
    this.logDecision(fresh, decision, hit, result.confidence)
    if (hit && fresh.enabled) this.emitTrigger(fresh, frame, matched, result.reason, atMs, result.confidence)
  }

  private recordTaskError(snapshot: JevTask, frame: StreamFrame, message: string, startedAt: number): void {
    if (!this.tasks.has(snapshot.id)) return
    const atMs = this.options.nowMs()
    const decision: JevLastDecision = {
      frameSeq: frame.seq,
      frameTMs: frame.frameTMs,
      label: 'ERROR',
      reason: message,
      atMs,
      durationMs: Math.max(0, atMs - startedAt),
      error: message,
    }
    this.applyDecision(snapshot.id, decision, true)
    const fresh = this.tasks.get(snapshot.id)
    if (fresh === undefined) return
    this.options.onDecision?.(cloneTask(fresh), decision, false)
    this.logDecision(fresh, decision, false, undefined, message)
  }

  private applyDecision(taskId: string, decision: JevLastDecision, isError = false): void {
    const task = this.tasks.get(taskId)
    if (task === undefined) return
    const recent = [...(task.recentDecisions ?? []), decision].slice(-5)
    const updated: JevTask = {
      ...task,
      lastDecision: decision,
      recentDecisions: recent,
      ...isError ? { errors: (task.errors ?? 0) + 1 } : {},
      updatedAtMs: this.options.nowMs(),
    }
    this.tasks.set(taskId, updated)
  }

  private emitTrigger(task: JevTask, frame: StreamFrame, label: string, reason: string, triggerAtMs: number, confidence?: number): void {
    const maxTriggers = task.maxTriggers
    const triggerCount = task.triggerCount + 1
    const updated: JevTask = {
      ...task,
      triggerCount,
      lastTriggerAtMs: triggerAtMs,
      updatedAtMs: triggerAtMs,
      ...maxTriggers !== undefined && triggerCount >= maxTriggers
        ? { enabled: false, disabledReason: 'max_triggers' }
        : {},
    }
    this.tasks.set(task.id, updated)
    this.taskChanged(updated)
    const event: TriggerEvent = {
      jevId: task.id,
      jevName: task.name,
      streamId: frame.streamId,
      frameSeq: frame.seq,
      frameTMs: frame.frameTMs,
      label,
      reason,
      ...confidence !== undefined ? { confidence } : {},
      triggerAtMs,
      ...task.directive !== undefined && task.directive.length > 0 ? { directive: task.directive } : {},
      deliver: task.deliver,
    }
    try { this.options.onTrigger(event) } catch { /* ignore ingress errors */ }
  }

  private logDecision(task: JevTask, decision: JevLastDecision, hit: boolean, _confidence?: number, error?: string): void {
    const logger = this.options.logger
    if (logger === undefined) return
    logger.append({
      t_ms: logger.elapsedMs(),
      run: logger.runId,
      rev: 1,
      event: 'jev_task_decision',
      jevId: task.id,
      streamId: task.streamId,
      frameSeq: decision.frameSeq,
      frameTMs: decision.frameTMs,
      label: decision.label,
      reason: decision.reason,
      durationMs: decision.durationMs ?? 0,
      hit,
      ...error !== undefined ? { error } : {},
    })
  }

  private taskChanged(task: JevTask): void {
    try { this.options.onTaskChange?.(cloneTask(task)) } catch { /* ignore */ }
  }
}

/** Build the HTTP visual judge from plugin config (or direct baseline). */
export function createVisualJevJudge(options: VisualJevJudgeOptions): JevJudge {
  return new VisualJevJudge(options)
}
