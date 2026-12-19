/**
 * Visual Jev decision routers (Stage 2 of the Skydive-style realtime pipeline).
 *
 * Primary production router: `SystemOneVisualJevRouter` targeting `POST /v1/systemone`
 * (`Qwen4-35B-A3B`) using its native `images: ["data:image/jpeg;base64,..."]` field and
 * single-token structured 3-way choice (`IGNORE` | `WAIT` | `ACT`).
 *
 * Also provides `OpenAiCompatVisualJevRouter`, `DirectActJevRouter` (ablation baseline),
 * and `SafeVisualJevRouter` (timeout + single fallback escalation per frame).
 *
 * @module @deepseek-ai/dsh-realtime-agent/jev
 */

import {
  RealtimeError,
  type JevDecision,
  type JevVisualInput,
  type JevVisualResult,
  type VisualJevRouter,
} from './types.ts'

/** Structured 3-way visual decision criteria for SystemOne `/v1/systemone`. */
export const SYSTEMONE_VISUAL_JEV_CRITERIA: Readonly<Record<JevDecision, string>> = {
  IGNORE: 'The visual change is irrelevant noise, background movement, cursor/clock jitter, or unrelated to the user goal; do not wake the main LLM.',
  WAIT: 'The screen shows the task is still loading, generating, animating, or waiting for the user-specified trigger condition; do not act yet.',
  ACT: 'The user goal condition is ready to act on now, an interactive click/input step is needed now, an unexpected popup/error blocks progress, OR the goal already looks visibly finished and needs DONE confirmation.',
}

const SYSTEMONE_VISUAL_INSTRUCTIONS = [
  'You are the fast visual gate (Jev) for a realtime desktop agent.',
  'Inspect the attached current screen image and the user goal.',
  'Decide strictly whether to IGNORE, WAIT, or ACT right now.',
].join(' ')

function normalizeJevDecision(raw: string): JevDecision | null {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .toUpperCase()
  if (cleaned === 'IGNORE' || cleaned === 'WAIT' || cleaned === 'ACT') return cleaned
  if (cleaned === 'ESCALATE') return 'ACT'
  const match = /\b(IGNORE|WAIT|ACT|ESCALATE)\b/.exec(cleaned)
  if (match === null) return null
  const token = match[1]
  if (token === 'ESCALATE') return 'ACT'
  if (token === 'IGNORE' || token === 'WAIT' || token === 'ACT') return token
  return null
}

function buildSystemOneState(input: JevVisualInput): Record<string, unknown> {
  return {
    goal: input.goal,
    elapsed_s: Math.round(input.elapsedS * 10) / 10,
    frame_seq: input.frame.seq,
    frame_reason: input.frame.reason,
    changed_block_ratio: Math.round(input.frame.changedBlockRatio * 1000) / 1000,
    dirty_ratio: Math.round(input.frame.dirtyRatio * 1000) / 1000,
    escalated_turns_so_far: input.escalatedTurns,
    recent_actions: input.recentActions.slice(-5),
  }
}

/** Options for {@link SystemOneVisualJevRouter}. */
export interface SystemOneVisualJevOptions {
  /** Full `/v1/systemone` URL or host base URL. */
  readonly endpoint: string
  /** Model id hosted on SystemOne (e.g. `Qwen4-35B-A3B`). */
  readonly model: string
  /** Optional Bearer API key. */
  readonly apiKey?: string
  /** Per-decision timeout in ms (default 3000). */
  readonly timeoutMs?: number
  /** Disable thinking tokens via `chat_template_kwargs.enable_thinking=false` (default true). */
  readonly disableThinking?: boolean
  /** Optional custom fetch implementation for unit testing. */
  readonly fetchImpl?: typeof fetch
}

interface SystemOneApiResponse {
  readonly answers?: {
    readonly route?: {
      readonly choice?: string
      readonly confidence?: number
      readonly probabilities?: Record<string, number>
    }
  }
  readonly diagnostics?: {
    readonly route?: {
      readonly label_mass?: number
    }
  }
}

/**
 * Native SystemOne (`POST /v1/systemone`) multimodal visual Jev gate.
 * Sends the filtered JPEG keyframe directly via the native `images` array and
 * receives a 1-token `IGNORE` | `WAIT` | `ACT` choice with probability diagnostics.
 */
export class SystemOneVisualJevRouter implements VisualJevRouter {
  readonly name = 'systemone-visual-jev'
  private readonly endpoint: string
  private readonly model: string
  private readonly apiKey: string | undefined
  private readonly timeoutMs: number
  private readonly disableThinking: boolean
  private readonly fetchImpl: typeof fetch

  constructor(options: SystemOneVisualJevOptions) {
    const trimmed = options.endpoint.replace(/\/+$/, '')
    if (trimmed.endsWith('/v1/systemone') || trimmed.endsWith('/systemone')) {
      this.endpoint = trimmed
    } else if (trimmed.endsWith('/v1')) {
      this.endpoint = `${trimmed}/systemone`
    } else {
      this.endpoint = `${trimmed}/v1/systemone`
    }
    this.model = options.model
    this.apiKey = options.apiKey
    this.timeoutMs = options.timeoutMs ?? 3000
    this.disableThinking = options.disableThinking ?? true
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async decide(input: JevVisualInput, signal: AbortSignal): Promise<JevVisualResult> {
    const startedAt = Date.now()
    const body: Record<string, unknown> = {
      model: this.model,
      instructions: SYSTEMONE_VISUAL_INSTRUCTIONS,
      state: buildSystemOneState(input),
      images: [`data:image/jpeg;base64,${input.frame.jpegBase64}`],
      questions: {
        route: {
          type: 'choice',
          criteria: SYSTEMONE_VISUAL_JEV_CRITERIA,
        },
      },
      ...this.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {},
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.apiKey !== undefined && this.apiKey.length > 0 ? { authorization: `Bearer ${this.apiKey}` } : {},
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => { timeoutController.abort(new RealtimeError('SystemOne Jev request timed out', 'JEV_TIMEOUT')) }, this.timeoutMs)
    const mergedSignal = AbortSignal.any([signal, timeoutController.signal])

    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: mergedSignal,
      })
      if (!res.ok) {
        const errText = await res.text()
        throw new RealtimeError(
          `SystemOne Jev HTTP ${res.status}: ${errText.slice(0, 200)}`,
          'JEV_UNAVAILABLE',
        )
      }
      const data = (await res.json()) as SystemOneApiResponse
      const rawChoice = data.answers?.route?.choice ?? ''
      const decision = normalizeJevDecision(rawChoice)
      if (decision === null) {
        throw new RealtimeError(`Ambiguous SystemOne Jev choice: "${rawChoice}"`, 'JEV_UNAVAILABLE')
      }
      const confidence = data.answers?.route?.confidence
      const probabilities = data.answers?.route?.probabilities
      const labelMass = data.diagnostics?.route?.label_mass
      return {
        decision,
        reason: 'systemone_visual_choice',
        durationMs: Math.max(0, Date.now() - startedAt),
        rawOutput: rawChoice,
        ...confidence !== undefined ? { confidence } : {},
        ...labelMass !== undefined ? { labelMass } : {},
        ...probabilities !== undefined ? { probabilities } : {},
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Options for {@link OpenAiCompatVisualJevRouter}. */
export interface OpenAiCompatVisualJevOptions {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey?: string
  readonly timeoutMs?: number
  readonly disableThinking?: boolean
  readonly fetchImpl?: typeof fetch
}

/** OpenAI-compatible multimodal chat-completions visual Jev router (fallback for non-SystemOne hosts). */
export class OpenAiCompatVisualJevRouter implements VisualJevRouter {
  readonly name = 'openai-compat-visual-jev'
  private readonly endpoint: string
  private readonly model: string
  private readonly apiKey: string | undefined
  private readonly timeoutMs: number
  private readonly disableThinking: boolean
  private readonly fetchImpl: typeof fetch

  constructor(options: OpenAiCompatVisualJevOptions) {
    const trimmed = options.baseUrl.replace(/\/+$/, '')
    this.endpoint = trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
    this.model = options.model
    this.apiKey = options.apiKey
    this.timeoutMs = options.timeoutMs ?? 3000
    this.disableThinking = options.disableThinking ?? true
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async decide(input: JevVisualInput, signal: AbortSignal): Promise<JevVisualResult> {
    const startedAt = Date.now()
    const body: Record<string, unknown> = {
      model: this.model,
      temperature: 0,
      max_tokens: 16,
      messages: [
        {
          role: 'system',
          content: `${SYSTEMONE_VISUAL_INSTRUCTIONS} Reply with ONLY ONE word: IGNORE, WAIT, or ACT.`,
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: JSON.stringify(buildSystemOneState(input)) },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${input.frame.jpegBase64}` } },
          ],
        },
      ],
      ...this.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {},
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.apiKey !== undefined && this.apiKey.length > 0 ? { authorization: `Bearer ${this.apiKey}` } : {},
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => { timeoutController.abort(new RealtimeError('OpenAI-compat Jev timed out', 'JEV_TIMEOUT')) }, this.timeoutMs)
    const mergedSignal = AbortSignal.any([signal, timeoutController.signal])

    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: mergedSignal,
      })
      if (!res.ok) {
        const errText = await res.text()
        throw new RealtimeError(`Visual Jev HTTP ${res.status}: ${errText.slice(0, 200)}`, 'JEV_UNAVAILABLE')
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      const raw = data.choices?.[0]?.message?.content ?? ''
      const decision = normalizeJevDecision(raw)
      if (decision === null) {
        throw new RealtimeError(`Ambiguous visual Jev output: "${raw.slice(0, 60)}"`, 'JEV_UNAVAILABLE')
      }
      return {
        decision,
        reason: 'openai_compat_visual_choice',
        durationMs: Math.max(0, Date.now() - startedAt),
        rawOutput: raw.trim(),
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Direct ablation router: escalates every filtered keyframe straight to the main DSH LLM. */
export class DirectActJevRouter implements VisualJevRouter {
  readonly name = 'direct-act'

  async decide(_input: JevVisualInput, _signal: AbortSignal): Promise<JevVisualResult> {
    return { decision: 'ACT', reason: 'direct_ablation', durationMs: 0 }
  }
}

/**
 * Wraps any VisualJevRouter with timeout & single-fallback escalation semantics:
 * if Jev fails or times out on a frame, escalate at most once for that frame sequence
 * instead of silently dropping events or spamming the main LLM.
 */
export class SafeVisualJevRouter implements VisualJevRouter {
  readonly name: string
  private readonly inner: VisualJevRouter
  private readonly timeoutMs: number
  private readonly fallbackEscalatedSeqs = new Set<number>()

  constructor(inner: VisualJevRouter, timeoutMs: number = 3000) {
    this.inner = inner
    this.name = inner.name
    this.timeoutMs = timeoutMs
  }

  async decide(input: JevVisualInput, signal: AbortSignal): Promise<JevVisualResult> {
    const startedAt = Date.now()
    const timeoutController = new AbortController()
    const timer = setTimeout(() => { timeoutController.abort(new RealtimeError('Jev wrapper timeout', 'JEV_TIMEOUT')) }, this.timeoutMs)
    const mergedSignal = AbortSignal.any([signal, timeoutController.signal])
    try {
      return await this.inner.decide(input, mergedSignal)
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const detail = error instanceof Error ? error.message : String(error)
      const durationMs = Math.max(0, Date.now() - startedAt)
      if (this.fallbackEscalatedSeqs.has(input.frame.seq)) {
        return { decision: 'IGNORE', reason: `jev_fallback_deduped:${detail}`, durationMs, fallback: true }
      }
      this.fallbackEscalatedSeqs.add(input.frame.seq)
      return { decision: 'ACT', reason: `jev_fallback_once:${detail}`, durationMs, fallback: true }
    } finally {
      clearTimeout(timer)
    }
  }
}
