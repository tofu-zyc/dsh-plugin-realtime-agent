/**
 * Runtime mounting helpers for the realtime visual desktop agent (Cordis type-only imports so
 * standalone desktop bundles contain zero duplicate `@deepseek-ai/cordis` or `@deepseek-ai/dsh-llm` code).
 *
 * Unified architecture: one model context owns planning, observation, waiting, tasks, notes,
 * and actions. Legacy Planner/Jev/Executor components remain available for comparison.
 *
 * @module @deepseek-ai/dsh-realtime-agent/runtime
 */
import { Buffer } from 'node:buffer'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ContentBlock, GenerateOptions, RequestMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  DirectActJevRouter,
  OpenAiCompatVisualJevRouter,
  SafeVisualJevRouter,
  SystemOneVisualJevRouter,
} from './jev.ts'
import { createDshLlmJevJudge, createVisualJevJudge, type DshLlmJudgeAttachments, type JevJudge } from './jev-runner.ts'
import { readCuaAnimationsBlocked } from './cua-executor.ts'
import { RealtimeTrajectoryLogger } from './logger.ts'
import { getMonitorRegistry, getRealtimeModelSettingsOverride, registerMonitorLauncher, setRealtimeModelDefaults, type MonitorLauncher, type RealtimeModelSettings } from './monitor-registry.ts'
import { emptyMonitorSnapshot, type MonitorSnapshot } from './monitor-types.ts'
import { installPlannerToolAllowlist, isPlannerToolAllowed, type PlannerToolAllowlistHandle, type PlannerToolsContextLike } from './planner-tools.ts'
import { startMockReportServer } from './mock-report-page.ts'
import { RealtimeV2Coordinator, type RealtimeSession } from './v2-coordinator.ts'
import { UnifiedRealtimeSession } from './unified-session.ts'
import { buildUnifiedProtocolPrompt } from './unified-protocol.ts'
import type { StreamBackendFactory } from './stream-manager.ts'
import type { V2AttachmentsService } from './v2-session.ts'
import { DEFAULT_STREAM_CONFIG, NativeVisionBackend } from './vision-backend.ts'
import {
  DEFAULT_BUNDLE_CONFIG,
  RealtimeError,
  type RealtimeAgentConfig,
  type RealtimeAgentInputConfig,
  type RealtimeLookOptions,
  type RealtimeLookResult,
  type VisionBackend,
  type VisionFrame,
  type VisualJevRouter,
} from './types.ts'

/** Default configuration for `@deepseek-ai/dsh-realtime-agent`. */
export const DEFAULT_REALTIME_CONFIG: RealtimeAgentConfig = {
  enabled: true,
  enableTestPage: false,
  defaultTimeoutS: 0,
  maxEscalatedTurns: 100,
  stream: {
    ...DEFAULT_STREAM_CONFIG,
    thumbWidth: 320,
    thumbQuality: 45,
    thumbIntervalMs: 250,
    jevMaxWidth: 512,
    jevJpegQuality: 50,
    executorJpegQuality: 65,
  },
  bundle: { ...DEFAULT_BUNDLE_CONFIG },
  jev: {
    mode: 'openai-compat',
    endpoint: '',
    model: '',
    apiKeyEnv: 'REALTIME_JEV_API_KEY',
    timeoutMs: 4500,
    disableThinking: true,
    useThumbFrame: true,
  },
  trajectory: {
    enabled: true,
  },
  executor: {
    mode: 'auto',
    fallbackToMain: true,
    maxOutputTokens: 512,
    maxActionsPerTurn: 12,
    maxWaitMs: 250,
    maxWaitTotalPerTurnMs: 500,
    historyTurns: 4,
    historyImages: 0,
  },
  trigger: {
    mergeWindowMs: 100,
    frameWindowMs: 1000,
    maxPacketFrames: 6,
    maxQueuedPackets: 4,
    jevConcurrency: 4,
    maxStreams: 5,
    plannerHeartbeatMs: 0,
  },
  loop: {
    settleMs: 120,
    minSettleMs: 50,
    idlePollMs: 350,
    maxIdlePollMs: 600,
    maxLoopTurns: 80,
    maxWatchLooks: 2,
    noChangeTurns: 4,
    noChangeThreshold: 0.008,
  },
  architecture: { mode: 'unified' },
  unified: {
    heartbeatMs: 5000,
    streamMergeMs: 100,
    minObservationGapMs: 800,
    maxFrames: 2,
    humanIdleMs: 800,
    observeAccessibility: true,
    microTurnMaxTokens: 0,
    idleHeartbeatMs: 0,
  },
  voice: {
    enabled: false,
    provider: 'dsh-speech',
    culture: 'zh-CN',
    wsUrl: 'ws://127.0.0.1:8765/asr',
    wsReconnectMs: 1000,
    interimWakeMs: 250,
    bargeInKeywords: [],
    ignoreBackchannels: ['嗯', '哦', '啊', '好的', '对', '行'],
  },
}

/** Focused instructions injected into the `realtime` preset system prompt (planner role). */
export const REALTIME_SYSTEM_SECTION = `Realtime Agent v2 — Planner + single Executor:
You are the PLANNER (DSH main Agent). You reason, talk to the user, and manage observation streams, Jev watchdogs, directives and the executor model. The executor is a separate, single-flight, tool-less vision model stream that turns chronological frame packets into actions. NEVER emit <action:...> blocks yourself, and NEVER call cua / cua_run_code (they are filtered from your tools; the executor uses CUA internally for background window input).

1. Starting
   - Call \`realtime_start({ goal, windows?: ["window title substring", ...], desktop?: boolean, timeoutS? })\`. Window streams use WGC (visible even when occluded; actions go through CUA background input without stealing the mouse — CUA itself decides whether it can drive a window and only falls back to foreground-checked native input when CUA fails). The desktop stream uses whole-screen DXGI + native SendInput and OWNS THE MOUSE — add it only when a task truly needs cross-window dragging, system dialogs, or CUA explicitly fails on that window. If you do not know exact titles, call \`realtime_windows\` first; it returns hwnd, title, process, pid, exePath and bounds, so never use a terminal to look up windows or processes.
2. Watchdogs (Jev tasks)
   - \`realtime_jev_set({ name, streamId, criterion, labels?, deliver?, sampleFps?, cooldownMs?, maxTriggers?, directive?, enabled? })\` creates one watchdog per criterion. Write ONE concrete visual criterion per Jev (e.g. "the ADVENTURE button is visible and unobstructed", "a modal error dialog is showing", "the Ready button is visible"). labels default ["IGNORE","ACT"]; only non-IGNORE/WAIT labels trigger.
   - deliver: "executor" (default) sends the hit to the executor; "planner" wakes YOU with the trigger frame(s) for semantic watchdogs (loading finished / goal state reached / error / blocked); "both" delivers to both. Set cooldownMs (default 1500) to avoid spam; maxTriggers auto-disables after N hits.
   - Keep the Jev list small and readable; remove obsolete Jevs with \`realtime_jev_remove\`.
3. Directive (the executor's task prompt) and modes
   - \`realtime_directive({ targetStreamId, text, mode?, settleMs?, maxFrames?, maxLoopTurns?, allowedOps?, constraints?, stopWhen?, ttlMs? })\` is the prompt for the executor and the primary target stream. Setting it immediately aborts any stale executor turn and (unless manually paused) dispatches a fresh wake. Updating the directive also auto-resumes a pause caused by user input.
   - Choose \`mode: 'loop'\` for continuous interaction tasks (games, drawing, multi-step GUI flows): the executor acts, waits settleMs (default 120; raise to 200-300 for drags/animations), then automatically receives the next latest frame without LOOK. Use \`mode: 'watch'\` (default) for mostly static waiting (report ready, compilation finished, dialog appeared). For high-dynamics games or animation-heavy scenes prefer \`mode: 'loop', maxFrames: 2, settleMs: 120\` so the two attached frames (about 250ms apart) let the executor judge motion direction and speed.
   - For loop tasks do NOT create a pile of deliver:'executor' Jevs for routine actions (collecting sun, planting, drawing the next stroke). Keep at most 1-3 critical-state watchdogs per window (level end / pause / error dialog), deliver:'planner', sampleFps 0.5-1.
   - Write high-level strategy in text: goal, priority rules, key regions/references and stop conditions. Explicitly list the app's standard compound actions when known (for example: "planting must emit CLICK card + WAIT 80 + CLICK lawn cell in the SAME named action block, never split across turns"). Let the executor self-correct with its short-term memory; only update the directive on phase changes, completion or when it is stuck.
4. Executor reports and wakeups
   - You are woken (via realtime-report) only when needed: executor errors, DONE, CUA degraded, action failures, foreground denial (need_scope: add a desktop stream), repeated/no-progress turns, closed windows, expired directives. You are also woken by planner-directed Jev hits. When woken, inspect with \`realtime_look\` / \`realtime_status\`, then adjust streams, Jevs or directive. Do not micromanage each frame.
5. User input, pause and resume
   - When the user sends a message, the executor and Jevs are automatically paused (paused(user_input)) so nothing steals the mouse/typing. Answer the user; to continue, update the directive with \`realtime_directive\` (this auto-resumes a user-input pause) or call \`realtime_resume\`. Manual pause: \`realtime_pause\`; resume: \`realtime_resume\`. User input always has priority.
6. Executor model
   - \`realtime_set_executor_model({ provider, model })\` switches the executor model for this session (must support image input); call it with no arguments to follow the main conversation model again. The Realtime panel dropdown in DSH offers the same choice.
7. Useful tools
   - \`realtime_look({ streamId?, count?, spanMs?, fresh?, afterSeq? })\` returns a chronological frame sequence (oldest -> newest; LAST image is current) with seq/frameTMs labels.
   - \`realtime_stream_list\` / \`realtime_status\` show streams, Jevs, directive, executor state and stats.
   - \`realtime_stream_add({ window? | hwnd? | desktop? })\` / \`realtime_stream_remove({ streamId })\`.
   - \`realtime_wait({ ms })\` waits up to 10 seconds inside this planner turn; use it to pace between \`realtime_look\` calls instead of spawning a terminal sleep.
   - \`realtime_stop({ reason? })\` stops the session and frees all streams/Jevs.
   - The DSH right-sidebar "Realtime" panel shows live window cards, Jev conditions, executor action log, directive and pause/resume controls. Mention it when helpful.`

/** Bootstrap instructions for the native single-agent realtime runtime. */
export const UNIFIED_REALTIME_SYSTEM_SECTION = `Realtime Agent — native single-model runtime:
You are the single realtime model for this DSH conversation. There is no separate planner, executor, Jev, or hidden second model. When a user message arrives in the realtime preset, the runtime automatically attaches whole-desktop capture and injects observations; no tools are available and no tool calls are permitted. All actions are plain-text command lines parsed from your own assistant output.

- Observation messages labelled [REALTIME OBSERVATION ...] arrive as user-role context. They carry the latest frame(s), CONTROL, USER ACTIVITY, [VOICE STREAM], a full state snapshot on the first turn and [STATE DIFF] changes afterwards, and RECENT EVENTS. The LAST image is current; coordinates are pixels in that attached image. Read the actual image=WxH from the frame label: the runtime automatically resizes the user's screen/capture region while preserving its aspect ratio (e.g. 3200x2000 → 1600x1000, 1920x1080 → 1600x900), so never assume a fixed image size, and the runtime maps those pixels proportionally to the physical screen. Never convert to screen resolution yourself.
- Reply to the user in plain text and write each action or state command as an uppercase keyword with space-separated arguments using the exact protocol below. Whitespace (newlines or spaces) separates commands, and each command executes as soon as its required arguments are complete; keep each micro-turn to 1-2 atomic commands, never wrap commands in code fences, and never emit tool calls, DSML, or JSON function arguments: commands are ordinary assistant text.
- Voice input arrives as the [VOICE STREAM] section inside observations, not as separate user turns: new_committed is finalized text, live_unfinalized is what the user is still saying, and recent_history is consumed context. Transcripts can contain homophones, filler words, or fragmented phrasing. Treat typed and spoken input as a live changing stream: you do not need to wait for a sentence to finish. As soon as part of the goal is clear, create or update a speculative plan (PLAN/PLAN_UPDATE) and store concrete reusable preparation results with PREPARE key "value"; when the current information is still too incomplete for any useful preparation or action, emit AWAIT_MORE_CONTEXT, AWAIT_INPUT, or AWAIT_USER_CONFIRMATION instead of NOOP so the runtime does not re-request the same context. Speaking never pauses or stops the session (including phrases containing "stop"/"停"); only double-Esc stops the session.
- Human activity: moving the mouse alone is not a takeover; keep working unless the task or USER ACTIVITY calls for waiting. Typing or clicking/scrolling outside the agent UI pauses GUI actions for humanIdleMs of quiet, advances the control epoch, and auto-resumes with a fresh observation. Typing or clicking inside the agent UI is chat input and does not pause you. A new user message is explicit direction: it clears the pause and includes a fresh frame. Use USER ACTIVITY, CONTROL, and the latest frame to judge what the user is doing and whether to wait, yield, or act.
- Every dispatched action returns an outcome in RECENT EVENTS: SUCCEEDED, HUMAN_YIELD (human took control for this action), STALE_CONTROL_EPOCH (control changed after your observation; re-observe before retrying), UNCERTAIN, or an error. Never claim success or failure before you see the outcome; if no action was dispatched, say so.
- For small text or ambiguous targets, batch up to four ZOOM x y width height (overview pixels) or ZOOM_CURSOR commands in one reply. This does not move the pointer. Wait for the crops and use only the final full overview for actions.
- [TYPED INPUT] in observations carries text typed in the floating input box: live is the in-progress draft, recent lists submitted text. Start useful planning from a stable part of the draft before Enter: PLAN the candidate goal, ASSUME unverified guesses, MISSING what you still need, and PREPARE concrete reusable artifacts (query strings, paths, window ids, parameters) that you can reuse when the user refines or confirms the instruction. Never emit NOOP merely because the draft looks unfinished; use AWAIT_MORE_CONTEXT / AWAIT_INPUT / AWAIT_USER_CONFIRMATION when there is no valuable preparation or execution left to do. The floating ball and input box are overlay UI; ignore them and never click them.
- Speculative planning commands (PLAN, PLAN_UPDATE, PLAN_CANCEL, ASSUME, MISSING, NEXT, PREPARE key "value") are internal state, not chat replies. Store concise reusable artifacts and decisions, never raw chain-of-thought; keep assumptions separate from confirmed facts; update the existing plan when the user adds details instead of re-planning from scratch; abandon conflicting steps when the goal changes. PREPARED does not mean dispatched or verified, and a dispatched action is only verified by an observed outcome. Avoid long prose before actions; keep micro-turns concise.
- Put WAIT 200 between consecutive KEY/CLICK/DRAG/STROKE inputs in one turn so the UI or game processes each discrete input instead of dropping rapid ones. WAIT ms pauses before the next command/observation; do not loop WAIT or NOOP without a reason. For small toolbar icons, click the visual center; if unsure, hover with MOVE, WAIT 400, then read the tooltip in the next observation before clicking. Use DRAG for straight lines/shape drags and STROKE for smooth freehand curves; both accept optional durationMs.
- Scroll semantics: SCROLL_DOWN x y amount reveals lower page content; SCROLL_UP x y amount scrolls back toward the top; legacy SCROLL x y dy keeps the raw wheel sign (positive dy scrolls up, negative dy scrolls down). Never escalate the same scroll amount blindly after reaching a boundary.
- WAIT_UNTIL "frame_change" waits relative to the observation frame you saw or the last GUI action you dispatched in this turn, returns immediately if a meaningful change already happened, and rejects repeated waiting without a new action. Use it only after an action whose result you need to see, or for an explicitly expected external event. Use OPEN_APP and FOCUS_WINDOW for app/window management instead of hunting for desktop icons. DONE completes the active task and ends only this micro-turn; the realtime session keeps watching and listening. Only double-Esc or the panel Stop button ends the session.`

interface OptionalCredentialsService {
  resolve(ref: string): Promise<{ readonly value: string } | undefined>
}

function isCredentialsService(value: unknown): value is OptionalCredentialsService {
  return value !== null && typeof value === 'object' && 'resolve' in value && typeof value.resolve === 'function'
}

/** Safely read an API key from explicit config, DSH's optional `credentials` service (`ctx.get`), or `process.env`. */
export async function resolveOptionalApiKey(
  ctx: Context,
  directKey: string | undefined,
  envName: string,
): Promise<string | undefined> {
  if (directKey !== undefined && directKey.length > 0) return directKey
  const creds: unknown = ctx.get('credentials')
  if (isCredentialsService(creds)) {
    let resolved: { readonly value: string } | undefined
    try {
      resolved = await creds.resolve(envName)
    } catch {
      // Missing/unreadable credential record falls through to ambient environment variable.
    }
    if (resolved !== undefined && resolved.value.length > 0) return resolved.value
  }
  const fromEnv = process.env[envName]
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined
}

/** Legacy v1 visual Jev router builder (kept for API compatibility and ablation tooling). */
export async function buildVisualJevRouter(
  ctx: Context,
  config: RealtimeAgentConfig['jev'],
): Promise<VisualJevRouter> {
  if (config.mode === 'direct') {
    return new DirectActJevRouter()
  }
  const apiKey = await resolveOptionalApiKey(ctx, config.apiKey, config.apiKeyEnv)
  if (config.mode === 'openai-compat') {
    const inner = new OpenAiCompatVisualJevRouter({
      baseUrl: config.endpoint,
      model: config.model,
      ...apiKey !== undefined ? { apiKey } : {},
      timeoutMs: config.timeoutMs,
      disableThinking: config.disableThinking,
    })
    return new SafeVisualJevRouter(inner, config.timeoutMs)
  }
  const inner = new SystemOneVisualJevRouter({
    endpoint: config.endpoint,
    model: config.model,
    ...apiKey !== undefined ? { apiKey } : {},
    timeoutMs: config.timeoutMs,
    disableThinking: config.disableThinking,
  })
  return new SafeVisualJevRouter(inner, config.timeoutMs)
}

function resolveJevAttachments(ctx: Context): DshLlmJudgeAttachments | undefined {
  let value: unknown
  try {
    value = ctx.get('attachments') as unknown
  } catch {
    value = undefined
  }
  if (value !== null && typeof value === 'object' && 'saveImage' in value && typeof (value as { saveImage?: unknown }).saveImage === 'function') {
    return value as DshLlmJudgeAttachments
  }
  return undefined
}

/** Overlay the models saved from the DSH Realtime settings page onto a preset configuration. */
function applyModelSettingsOverride(config: RealtimeAgentConfig): RealtimeAgentConfig {
  const settings: RealtimeModelSettings | undefined = getRealtimeModelSettingsOverride()
  if (settings === undefined) return config
  let executor = config.executor
  if (settings.executor !== undefined) {
    if (settings.executor.provider.length > 0 && settings.executor.model.length > 0) {
      executor = { ...config.executor, model: { provider: settings.executor.provider, model: settings.executor.model } }
    } else {
      const { model: _model, ...rest } = config.executor
      executor = rest
    }
  }
  let jev = config.jev
  if (settings.jev !== undefined) {
    jev = {
      ...config.jev,
      mode: settings.jev.mode,
      ...(settings.jev.model.length > 0 ? { model: settings.jev.model } : {}),
      ...(settings.jev.endpoint.length > 0 ? { endpoint: settings.jev.endpoint } : {}),
    }
    if (settings.jev.provider.length > 0) jev = { ...jev, provider: settings.jev.provider }
    else {
      const { provider: _provider, ...rest } = jev
      jev = rest
    }
  }
  return { ...config, executor, jev }
}

/** Build the v2 per-Jev visual judge from plugin configuration. */
export async function buildJevJudge(ctx: Context, config: RealtimeAgentConfig['jev']): Promise<JevJudge> {
  if (config.mode === 'direct') {
    return createVisualJevJudge({ mode: 'direct', endpoint: config.endpoint, model: config.model })
  }
  if (config.mode === 'llm') {
    const provider = (config.provider ?? '').trim()
    const model = config.model.trim()
    if (provider.length === 0) throw new RealtimeError('Jev judge configuration requires jev.provider when jev.mode is "llm".', 'INVALID_ARGUMENTS')
    if (model.length === 0) throw new RealtimeError('Jev judge configuration requires jev.model when jev.mode is "llm".', 'INVALID_ARGUMENTS')
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
        throw new RealtimeError(`Jev model "${provider}/${model}" does not declare image input; the Jev judge needs a vision-capable model.`, 'VISION_MODEL_REQUIRED')
      }
    } catch (error: unknown) {
      if (error instanceof RealtimeError) throw error
      throw new RealtimeError(`Jev model "${provider}/${model}" is unavailable: ${error instanceof Error ? error.message : String(error)}`, 'INVALID_ARGUMENTS')
    }
    const attachments = resolveJevAttachments(ctx)
    return createDshLlmJevJudge({
      llm: ctx.llm as unknown as Parameters<typeof createDshLlmJevJudge>[0]['llm'],
      ...(attachments !== undefined ? { attachments } : {}),
      provider,
      model,
      maxOutputTokens: 128,
    })
  }
  const apiKey = await resolveOptionalApiKey(ctx, config.apiKey, config.apiKeyEnv)
  return createVisualJevJudge({
    mode: config.mode,
    endpoint: config.endpoint,
    model: config.model,
    ...apiKey !== undefined ? { apiKey } : {},
    disableThinking: config.disableThinking,
  })
}

/** Merge user input config with defaults cleanly. */
export function resolveRealtimeConfig(input: RealtimeAgentInputConfig = {}): RealtimeAgentConfig {
  return {
    ...DEFAULT_REALTIME_CONFIG,
    ...input,
    stream: { ...DEFAULT_REALTIME_CONFIG.stream, ...input.stream },
    bundle: { ...DEFAULT_REALTIME_CONFIG.bundle, ...input.bundle },
    jev: { ...DEFAULT_REALTIME_CONFIG.jev, ...input.jev },
    trajectory: { ...DEFAULT_REALTIME_CONFIG.trajectory, ...input.trajectory },
    executor: {
      ...DEFAULT_REALTIME_CONFIG.executor,
      ...input.executor,
      ...input.executor?.model !== undefined ? { model: input.executor.model } : {},
    },
    trigger: { ...DEFAULT_REALTIME_CONFIG.trigger, ...input.trigger },
    loop: { ...DEFAULT_REALTIME_CONFIG.loop, ...input.loop },
    architecture: { ...DEFAULT_REALTIME_CONFIG.architecture, ...input.architecture },
    unified: { ...DEFAULT_REALTIME_CONFIG.unified, ...input.unified },
    voice: { ...DEFAULT_REALTIME_CONFIG.voice, ...input.voice },
  }
}

/** Shared Schemastery config schema for both workspace and standalone desktop plugins. */
export const REALTIME_CONFIG_SCHEMA: z<RealtimeAgentInputConfig> = z.object({
  enabled: z.boolean().default(true).description('Enable realtime visual streaming tools & executor.'),
  enableTestPage: z.boolean().default(false).description('Expose optional local HTML test page tool (disabled by default).'),
  defaultTimeoutS: z.number().default(0).description('Default automatic session timeout in seconds (0 disables automatic stopping).'),
  maxEscalatedTurns: z.number().default(100).description('Legacy v1 escalation cap (unused by v2).'),
  nativeBinaryPath: z.string().description('Optional explicit path to realtime-vision.exe.'),
  stream: z.object({
    target: z.union(['screen', 'window']).default('screen').description('Legacy default capture target.'),
    windowTitle: z.string().description('Legacy default window title substring.'),
    minIntervalMs: z.number().default(66).description('Fast adaptive sampling interval in ms during motion/boost (~15 fps).'),
    maxIntervalMs: z.number().default(500).description('Idle sampling interval in ms (up to ~2 fps when static).'),
    minEmitGapMs: z.number().default(100).description('Minimum gap in ms between consecutive emitted keyframes.'),
    diffThreshold: z.number().default(0.012).description('Fraction of 32x18 blocks required to emit a keyframe.'),
    blockDiffThreshold: z.number().default(14).description('Per-block luma delta (0..255) to count a block as changed.'),
    jpegQuality: z.number().default(80).description('JPEG encoding quality (30..95).'),
    maxWidth: z.number().default(1600).description('Max JPEG width in pixels preserving aspect ratio.'),
    keepaliveMs: z.number().default(0).description('Optional keepalive emit interval in ms (0 = disabled).'),
    forceInitial: z.boolean().default(true).description('Emit an initial frame right after stream start.'),
    thumbWidth: z.number().default(320).description('Monitor panel thumbnail width in px (0 disables thumbnails).'),
    thumbQuality: z.number().default(45).description('Monitor panel thumbnail JPEG quality.'),
    thumbIntervalMs: z.number().default(250).description('Minimum spacing between emitted thumbnails in ms.'),
    jevMaxWidth: z.number().default(512).description('Max width in px of the low-bitrate Jev input frame.'),
    jevJpegQuality: z.number().default(50).description('JPEG quality of the low-bitrate Jev input frame.'),
    executorJpegQuality: z.number().default(65).description('JPEG quality of the executor frame payload.'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.stream }),
  bundle: z.object({
    maxFrames: z.number().default(6).description('Maximum chronological frames attached to one look/utterance/packet turn.'),
    windowMs: z.number().default(1000).description('Time window in ms before the trigger used to select frames.'),
    includeLatestIfOld: z.boolean().default(true).description('Include the latest buffered frame even when older than the window.'),
  }).default({ ...DEFAULT_BUNDLE_CONFIG }),
  jev: z.object({
    mode: z.union(['systemone', 'openai-compat', 'llm', 'direct']).default('openai-compat').description('Visual Jev judge backend (legacy mode): systemone/openai-compat use the HTTP endpoint below; llm uses a DSH provider/model; direct triggers every sample without a model.'),
    provider: z.string().description('DSH llm provider route used when jev.mode is "llm".'),
    endpoint: z.string().default('').description('SystemOne or OpenAI-compat endpoint URL (legacy mode).'),
    model: z.string().default('').description('Visual judge model id (legacy mode).'),
    apiKey: z.string().description('Optional explicit Bearer API key (prefer apiKeyEnv).'),
    apiKeyEnv: z.string().default('REALTIME_JEV_API_KEY').description('DSH credential / env var name for the judge API key.'),
    timeoutMs: z.number().default(4500).description('Per-batch Jev timeout in ms.'),
    disableThinking: z.boolean().default(true).description('Send chat_template_kwargs.enable_thinking=false.'),
    useThumbFrame: z.boolean().default(true).description('Use the low-bitrate thumbnail frame for Jev judging when available.'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.jev }),
  trajectory: z.object({
    enabled: z.boolean().default(true).description('Write JSONL trajectory logs.'),
    directory: z.string().description('Directory for trajectory JSONL logs.'),
  }).default({ enabled: true }),
  executor: z.object({
    mode: z.union(['auto', 'cua', 'native']).default('auto').description('Action routing: auto = CUA background input for window streams with guarded native fallback; cua/native force one route.'),
    model: z.object({
      provider: z.string().description('DSH llm provider route for the executor.'),
      model: z.string().description('DSH llm model id for the executor (must support image input).'),
    }).description('Executor model override; omit to follow the main conversation model.'),
    fallbackToMain: z.boolean().default(true).description('Fall back to the main conversation model when the configured executor model fails validation or a request.'),
    maxOutputTokens: z.number().default(512).description('Max output tokens for one executor turn.'),
    maxActionsPerTurn: z.number().default(12).description('Hard cap on executed actions per executor turn.'),
    maxWaitMs: z.number().default(250).description('Maximum duration of one block-internal WAIT action in ms.'),
    maxWaitTotalPerTurnMs: z.number().default(500).description('Maximum total WAIT time per executor turn in ms.'),
    historyTurns: z.number().default(4).description('Short-term sliding history turns sent to the executor (0 disables).'),
    historyImages: z.number().default(0).description('Images retained in historical turns (default 0; current turn always carries fresh frames).'),
  }).default({
    mode: DEFAULT_REALTIME_CONFIG.executor.mode,
    fallbackToMain: true,
    maxOutputTokens: 512,
    maxActionsPerTurn: 12,
    maxWaitMs: 250,
    maxWaitTotalPerTurnMs: 500,
    historyTurns: 4,
    historyImages: 0,
  }),
  trigger: z.object({
    mergeWindowMs: z.number().default(100).description('TriggerIngress coalescing window in ms.'),
    frameWindowMs: z.number().default(1000).description('Frame history window before the trigger anchor included in one packet.'),
    maxPacketFrames: z.number().default(6).description('Maximum frames attached to one executor packet.'),
    maxQueuedPackets: z.number().default(4).description('Maximum packets queued behind the running executor turn.'),
    jevConcurrency: z.number().default(4).description('Global Jev judge concurrency per session.'),
    maxStreams: z.number().default(5).description('Maximum simultaneous streams per session.'),
    plannerHeartbeatMs: z.number().default(0).description('Optional planner heartbeat interval in ms (0 = disabled).'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.trigger }),
  loop: z.object({
    settleMs: z.number().default(120).description('Default settle wait after actions in loop mode (ms).'),
    minSettleMs: z.number().default(50).description('Minimum wait before an early motion frame may wake the next loop turn (ms).'),
    idlePollMs: z.number().default(350).description('Idle poll interval after a SKIP turn in loop mode (ms).'),
    maxIdlePollMs: z.number().default(600).description('Maximum adaptive idle poll interval after repeated SKIP turns (ms).'),
    maxLoopTurns: z.number().default(80).description('Maximum consecutive loop turns before pausing the loop and waking the planner.'),
    maxWatchLooks: z.number().default(2).description('Maximum consecutive watch LOOK requests or unified zoom batches.'),
    noChangeTurns: z.number().default(4).description('Consecutive action turns with almost no visual change before waking the planner.'),
    noChangeThreshold: z.number().default(0.008).description('changedBlockRatio below which a frame counts as visually unchanged.'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.loop }),
  architecture: z.object({
    mode: z.union(['unified', 'legacy']).default('unified').description('Use one unified model context or the legacy planner/Jev/executor pipeline.'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.architecture }),
  unified: z.object({
    heartbeatMs: z.number().min(0).max(60000).default(5000).description('Periodic unified-model observation interval while a task is active or someone is speaking, in ms (0 disables).'),
    streamMergeMs: z.number().default(100).description('Minimum spacing between ordinary frame-triggered model wakes in ms.'),
    minObservationGapMs: z.number().min(0).max(10000).default(800).description('Minimum spacing between non-urgent stream/voice/heartbeat observation deliveries in ms (0 disables).'),
    maxFrames: z.number().default(2).description('Maximum chronological frames attached to one unified turn.'),
    humanIdleMs: z.number().default(800).description('Minimum quiet period before the unified model may resume GUI input after human activity.'),
    observeAccessibility: z.boolean().default(true).description('Include fresh CUA accessibility elements in unified observations when available.'),
    microTurnMaxTokens: z.number().min(0).max(4096).default(0).description('Optional output-token cap for one unified micro-turn; 0 disables the request cap (reasoning tokens count toward a positive cap).'),
    idleHeartbeatMs: z.number().min(0).max(60000).default(0).description('Heartbeat interval when no task is active and nobody is speaking, in ms (0 disables idle heartbeats).'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.unified }),
  voice: z.object({
    enabled: z.boolean().default(false).description('Start the local voice input bridge while a unified session is active.'),
    provider: z.union(['dsh-speech', 'system-speech', 'ws-asr']).default('dsh-speech').description('Streaming voice provider: DSH speech service (SenseVoice/cloud ASR), local System.Speech bridge, or external WebSocket ASR service.'),
    culture: z.string().default('zh-CN').description('Preferred speech recognizer culture (falls back to zh-* then any installed recognizer).'),
    wsUrl: z.string().default('ws://127.0.0.1:8765/asr').description('WebSocket ASR endpoint used when provider is ws-asr.'),
    wsReconnectMs: z.number().min(0).max(60000).default(1000).description('Reconnect delay after a ws-asr disconnect, in ms (0 disables reconnecting).'),
    interimWakeMs: z.number().min(0).max(5000).default(250).description('Minimum interval between interim-triggered voice wakes in ms.'),
    bargeInKeywords: z.array(z.string()).default([...DEFAULT_REALTIME_CONFIG.voice.bargeInKeywords]).description('Deprecated: voice hard barge-in is disabled; only double-Esc stops the session.'),
    ignoreBackchannels: z.array(z.string()).default([...DEFAULT_REALTIME_CONFIG.voice.ignoreBackchannels]).description('Short acknowledgements and filler words ignored locally without waking the model.'),
  }).default({ ...DEFAULT_REALTIME_CONFIG.voice }),
})

function asJson(value: unknown): JsonValue {
  return value as unknown as JsonValue
}

function isAttachmentsService(value: unknown): value is V2AttachmentsService {
  return value !== null && typeof value === 'object' && 'saveImage' in value && typeof (value as { saveImage?: unknown }).saveImage === 'function'
}

function captureStandaloneFrame(backend: VisionBackend, timeoutMs = 1800): Promise<VisionFrame | null> {
  return new Promise<VisionFrame | null>((resolvePromise) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let off: (() => void) | null = null
    const finish = (frame: VisionFrame | null) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      off?.()
      resolvePromise(frame)
    }
    off = backend.onFrame((frame) => {
      if (frame.reason === 'snapshot') finish(frame)
    })
    timer = setTimeout(() => finish(null), timeoutMs)
    try {
      void backend.snapshot().catch(() => finish(null))
    } catch {
      finish(null)
    }
  })
}

/**
 * Mount realtime host tools, the architecture-specific bootstrap prompt, DSH hooks, and coordinator.
 */
export function mountRealtimePresetRuntime(
  ctx: Context,
  config: RealtimeAgentConfig,
  overrides: {
    readonly getBackend?: () => VisionBackend | null
    readonly getJevRouter?: () => VisualJevRouter | null
    readonly getAttachments?: () => V2AttachmentsService | undefined
    readonly getJudge?: () => JevJudge | null
    readonly getStreamBackendFactory?: () => StreamBackendFactory | undefined
  } = {},
): { readonly coordinator: RealtimeV2Coordinator } {
  const coordinator = new RealtimeV2Coordinator()
  let plannerToolHandle: PlannerToolAllowlistHandle | undefined
  const resolveInternalTool = (name: string, scope?: unknown): ToolDefinition | undefined => {
    const fromAllowlist = plannerToolHandle?.resolveInternalTool(name, scope)
    if (fromAllowlist !== undefined) return fromAllowlist
    try {
      return ctx.tools.get(name, scope as object | undefined)
    } catch {
      return undefined
    }
  }
  let standaloneBackend: VisionBackend | null = null
  let runCounter = 0
  let testPageServer: { readonly url: string; readonly close: () => Promise<void> } | null = null

  if (!config.enabled) {
    return { coordinator }
  }

  // Expose the preset's baseline model configuration as the DSH settings-page default.
  setRealtimeModelDefaults({
    executor: config.executor.model !== undefined && config.executor.model.provider !== undefined && config.executor.model.model !== undefined
      ? { provider: config.executor.model.provider, model: config.executor.model.model }
      : { provider: '', model: '' },
    jev: {
      mode: config.jev.mode,
      provider: config.jev.provider ?? '',
      model: config.jev.model,
      endpoint: config.jev.endpoint,
    },
  })

  const realtimeSessionIds = new Set<string>()
  const realtimeAgents = new Map<string, import('@deepseek-ai/dsh-agent').Agent>()
  const rewrittenRequests = new WeakSet<object>()
  const rememberAgent = (agent: import('@deepseek-ai/dsh-agent').Agent): void => {
    realtimeSessionIds.add(agent.id)
    realtimeAgents.set(agent.id, agent)
  }
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => { rememberAgent(agent); return undefined }), 'realtime.track-created')
  ctx.effect(() => ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') rememberAgent(agent)
  }), 'realtime.track-running')
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
    realtimeSessionIds.delete(agent.id)
    realtimeAgents.delete(agent.id)
  }), 'realtime.track-disposed')

  const isCuaReminderMessage = (msg: RequestMessage): boolean => {
    if (msg.role !== 'user') return false
    const srcKind = 'source' in msg && msg.source !== undefined ? String(msg.source.kind) : ''
    return srcKind === 'ptc-mode' || srcKind === 'cua-activity'
  }

  // Unified mode never exposes tools: the model is a pure text-protocol vision loop, so tool-call
  // history and the provider EMPTY_RESPONSE / DSML-tool-call failure modes cannot occur. Legacy
  // planner mode keeps realtime_* plus standard file/terminal tools (host-plugins filtered).
  // Executor streams omit sessionId and are never rewritten here.
  ctx.effect(() => ctx.on('llm/stream', (options: GenerateOptions, next) => {
    if (rewrittenRequests.has(options)) return next()
    const sid = options.sessionId
    if (sid === undefined || !realtimeSessionIds.has(sid)) return next()
    const filteredMessages = options.messages.filter(msg => !isCuaReminderMessage(msg))
    const messagesChanged = filteredMessages.length !== options.messages.length
    let nextTools = options.tools
    let toolsChanged = false
    let omitTools = false
    if (options.tools !== undefined) {
      const cleaned = config.architecture.mode === 'unified'
        ? []
        : options.tools.filter(t => isPlannerToolAllowed(t.name))
      if (cleaned.length !== options.tools.length) {
        toolsChanged = true
        if (cleaned.length === 0) omitTools = true
        else nextTools = cleaned
      }
    }
    const tokenCap = config.architecture.mode === 'unified' && config.unified.microTurnMaxTokens > 0
      ? config.unified.microTurnMaxTokens
      : undefined
    const nextMaxTokens = tokenCap === undefined
      ? options.maxTokens
      : options.maxTokens === undefined
        ? tokenCap
        : Math.min(options.maxTokens, tokenCap)
    const maxTokensChanged = nextMaxTokens !== options.maxTokens
    if (!messagesChanged && !toolsChanged && !maxTokensChanged) return next()
    const { tools: _droppedTools, ...rest } = options
    const rewritten: GenerateOptions = {
      ...rest,
      messages: messagesChanged ? filteredMessages : options.messages,
      ...!omitTools && nextTools !== undefined ? { tools: nextTools } : {},
      ...nextMaxTokens !== undefined ? { maxTokens: nextMaxTokens } : {},
    }
    rewrittenRequests.add(rewritten)
    return ctx.llm.stream(rewritten)
  }), 'realtime.llm-stream-guard')

  ctx.effect(() => async () => {
    if (standaloneBackend !== null) {
      const backend = standaloneBackend
      standaloneBackend = null
      try { await backend.dispose() } catch { /* ignore */ }
    }
    if (testPageServer !== null) {
      const srv = testPageServer
      testPageServer = null
      try { await srv.close() } catch { /* ignore */ }
    }
  }, 'realtime.cleanup')

  ctx.effect(
    () => ctx.systemPrompt.section({
      name: 'realtime-agent',
      text: config.architecture.mode === 'unified'
        ? `${UNIFIED_REALTIME_SYSTEM_SECTION}\n\n${buildUnifiedProtocolPrompt()}`
        : REALTIME_SYSTEM_SECTION,
      order: 40,
    }),
    'realtime.system-prompt',
  )

  const resolveStandaloneBackend = (): VisionBackend => {
    const custom = overrides.getBackend?.()
    if (custom !== null && custom !== undefined) return custom
    if (standaloneBackend === null) {
      standaloneBackend = new NativeVisionBackend(config.nativeBinaryPath)
    }
    return standaloneBackend
  }

  const resolveAttachments = (): V2AttachmentsService | undefined => {
    const custom = overrides.getAttachments?.()
    if (custom !== undefined) return custom
    const value: unknown = ctx.get('attachments')
    return isAttachmentsService(value) ? value : undefined
  }

  const startUnifiedSessionForAgent = async (agent: import('@deepseek-ai/dsh-agent').Agent, goal: string): Promise<UnifiedRealtimeSession> => {
    rememberAgent(agent)
    runCounter += 1
    const runId = `rt2-${Date.now()}-${runCounter}`
    const logDir = config.trajectory.directory ?? join(tmpdir(), 'dsh-realtime-trajectories')
    const logger = new RealtimeTrajectoryLogger({
      enabled: config.trajectory.enabled,
      directory: logDir,
      runId,
    })
    const sessionConfig = applyModelSettingsOverride(config)
    const attachments = resolveAttachments()
    const backendFactory = overrides.getStreamBackendFactory?.()
    const session = await coordinator.startSession({
      ctx,
      runId,
      agent,
      goal,
      config: sessionConfig,
      logger,
      ...backendFactory !== undefined ? { streamBackendFactory: backendFactory } : {},
      ...attachments !== undefined ? { attachments } : {},
      resolveInternalTool,
      timeoutS: config.defaultTimeoutS,
    })
    if (!(session instanceof UnifiedRealtimeSession)) {
      throw new RealtimeError('Unified auto-start requires unified architecture', 'REALTIME_DISABLED')
    }
    try {
      await session.addDesktopStream()
    } catch (error) {
      await coordinator.stopSession(agent.id, 'no_streams_started')
      throw error
    }
    session.begin()
    return session
  }

  if (config.architecture.mode === 'unified') {
    const launcher: MonitorLauncher = {
      start: async (sessionId, goal) => {
        const registry = getMonitorRegistry()
        const agentsService = ctx.get('agents') as
          | {
            get?: (id: string) => import('@deepseek-ai/dsh-agent').Agent | undefined
            list?: () => import('@deepseek-ai/dsh-agent').Agent[]
          }
          | undefined
        const presetRegistry = ctx.get('agentPresets') as { composedPreset?: (agentCtx: Context) => string | undefined } | undefined
        const serviceAgents = typeof agentsService?.list === 'function' ? agentsService.list() : []
        const liveAgents = new Map<string, import('@deepseek-ai/dsh-agent').Agent>()
        for (const agent of serviceAgents) liveAgents.set(agent.id, agent)
        for (const agent of realtimeAgents.values()) liveAgents.set(agent.id, agent)
        let lastStopped: MonitorSnapshot | undefined
        for (const snapshot of registry.lastSnapshots.values()) {
          if (lastStopped === undefined || snapshot.startedAtWallMs > lastStopped.startedAtWallMs) lastStopped = snapshot
        }
        const preferredId = sessionId !== undefined && sessionId.length > 0 ? sessionId : lastStopped?.sessionId
        const isRealtimeAgent = (agent: import('@deepseek-ai/dsh-agent').Agent): boolean => {
          if (presetRegistry === undefined || typeof presetRegistry.composedPreset !== 'function') return true
          return presetRegistry.composedPreset(agent.ctx) === 'realtime'
        }
        const candidates = [...liveAgents.values()].filter(agent => isRealtimeAgent(agent))
        let target = preferredId !== undefined && preferredId.length > 0
          ? candidates.find(agent => agent.id === preferredId)
          : undefined
        if (target === undefined && preferredId !== undefined && preferredId.length > 0) {
          const direct = agentsService?.get?.(preferredId)
          if (direct !== undefined && isRealtimeAgent(direct)) target = direct
        }
        if (target === undefined) target = candidates[candidates.length - 1]
        if (target === undefined) {
          return {
            ok: false,
            error: '没有可启动的 Realtime Agent 会话：请在 DSH 中打开 Realtime Agent 预设的会话后再点击悬浮球',
            snapshot: lastStopped ?? emptyMonitorSnapshot(''),
          }
        }
        const existing = coordinator.getSession(target.id)
        if (existing !== undefined) return { ok: true, snapshot: existing.getSnapshot() }
        const goalText = (goal ?? (lastStopped?.sessionId === target.id ? lastStopped.goal : '')).trim()
        try {
          const session = await startUnifiedSessionForAgent(target, goalText.length > 0 ? goalText : '实时桌面协助')
          return { ok: true, snapshot: session.getSnapshot() }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            ok: false,
            error: `启动实时会话失败：${message}`,
            snapshot: registry.lastSnapshots.get(target.id) ?? emptyMonitorSnapshot(target.id),
          }
        }
      },
    }
    ctx.effect(() => registerMonitorLauncher(launcher), 'realtime.monitor-launcher')
  }

  const autoStartUnified = async (agent: import('@deepseek-ai/dsh-agent').Agent, messages: readonly UserMessage[]): Promise<void> => {
    if (config.architecture.mode !== 'unified') return
    if (coordinator.getSession(agent.id) !== undefined) return
    const user = messages.find(message => message.role === 'user' && message.source?.kind === 'user')
    if (user === undefined) return
    const goal = user.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ').trim()
    if (goal.length === 0) return
    await startUnifiedSessionForAgent(agent, goal)
  }

  ctx.effect(
    () => coordinator.attach(ctx, config.architecture.mode === 'unified' ? { ensureSession: autoStartUnified } : {}),
    'realtime.coordinator',
  )

  const renderJsonOutput = (_args: unknown, value: unknown) => [
    { type: 'text' as const, text: JSON.stringify(value, null, 2) },
  ]

  const requireAgent = (exec: ToolRunContext): import('@deepseek-ai/dsh-agent').Agent => {
    if (exec.agent === undefined) {
      throw new RealtimeError('This realtime tool requires an active DSH Agent context', 'REALTIME_DISABLED')
    }
    rememberAgent(exec.agent)
    return exec.agent
  }

  const requireSession = (exec: ToolRunContext): RealtimeSession => {
    const agent = requireAgent(exec)
    const session = coordinator.getSession(agent.id)
    if (session === undefined) {
      throw new RealtimeError('No active realtime session. Call realtime_start first.', 'REALTIME_DISABLED')
    }
    return session
  }

  const startTool = defineTool({
    name: 'realtime_start',
    description:
      config.architecture.mode === 'unified'
        ? 'Attach the native single-model realtime runtime to this DSH conversation: starts whole-desktop (DXGI) recording and human-input monitoring, then feeds realtime observations into this same Agent model. No second model or window streams are created.'
        : 'Start a legacy realtime session with planner-managed Jev watchdogs and a separate executor.',
    parameters: {
      goal: { type: 'string', required: true, description: 'Clear high-level goal for the session (shown on the Realtime panel).' },
      windows: { type: 'array', items: { type: 'string' }, description: 'Legacy window-stream selection; ignored by the unified desktop-only runtime.' },
      window: { type: 'string', description: 'Legacy single window selector; ignored by the unified desktop-only runtime.' },
      desktop: { type: 'boolean', description: 'Legacy flag; unified runtime always records the whole desktop stream only.' },
      timeoutS: { type: 'number', description: 'Optional session timeout in seconds (0 or omitted = no automatic timeout).' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const agent = requireAgent(exec)
      const goal = args.goal.trim()
      if (goal.length === 0) throw new RealtimeError('goal must not be empty', 'INVALID_ARGUMENTS')
      const windowQueries: string[] = []
      for (const item of [...(args.windows ?? []), ...(args.window !== undefined ? [args.window] : [])]) {
        const trimmed = item.trim()
        if (trimmed.length > 0 && !windowQueries.includes(trimmed)) windowQueries.push(trimmed)
      }
      runCounter += 1
      const runId = `rt2-${Date.now()}-${runCounter}`
      const logDir = config.trajectory.directory ?? join(tmpdir(), 'dsh-realtime-trajectories')
      const logger = new RealtimeTrajectoryLogger({
        enabled: config.trajectory.enabled,
        directory: logDir,
        runId,
      })
      const sessionConfig = applyModelSettingsOverride(config)
      const judge = sessionConfig.architecture.mode === 'legacy'
        ? overrides.getJudge?.() ?? await buildJevJudge(ctx, sessionConfig.jev)
        : undefined
      const attachments = resolveAttachments()
      const backendFactory = overrides.getStreamBackendFactory?.()
      const session = await coordinator.startSession({
        ctx,
        runId,
        agent,
        goal,
        config: sessionConfig,
        logger,
        ...judge !== undefined ? { judge } : {},
        ...backendFactory !== undefined ? { streamBackendFactory: backendFactory } : {},
        ...attachments !== undefined ? { attachments } : {},
        resolveInternalTool,
        timeoutS: args.timeoutS ?? config.defaultTimeoutS,
      })
      const streams: unknown[] = []
      const errors: string[] = []
      const unified = sessionConfig.architecture.mode === 'unified'
      if (!unified) {
        for (const query of windowQueries) {
          try {
            const stream = query.toLowerCase().startsWith('hwnd:')
              ? await session.addWindowStream({ hwnd: query.slice(5).trim() })
              : await session.addWindowStream({ title: query })
            streams.push(stream)
          } catch (error: unknown) {
            errors.push(error instanceof Error ? error.message : String(error))
          }
        }
      }
      const wantDesktop = unified || args.desktop === true || (windowQueries.length === 0 && args.desktop !== false)
      if (wantDesktop) {
        try {
          streams.push(await session.addDesktopStream())
        } catch (error: unknown) {
          errors.push(error instanceof Error ? error.message : String(error))
        }
      }
      if (streams.length === 0) {
        await coordinator.stopSession(agent.id, 'no_streams_started')
        throw new RealtimeError(`Failed to start any realtime stream: ${errors.join('; ') || 'no streams requested'}`, 'INVALID_ARGUMENTS')
      }
      if (sessionConfig.architecture.mode === 'unified') (session as UnifiedRealtimeSession).begin()
      const executorState = session.getModelState()
      const rawCuaAvailable = resolveInternalTool('cua', agent) !== undefined
      const programCuaAvailable = resolveInternalTool('cua_run_code', agent) !== undefined
      const animationsBlocked = readCuaAnimationsBlocked(ctx)
      const cuaMode: 'raw' | 'program' | 'none' = rawCuaAvailable ? 'raw' : programCuaAvailable ? 'program' : 'none'
      let cuaOnAgentCtx: 'raw' | 'program' | 'none' = 'none'
      let composedPreset: string | null = null
      try {
        if (agent.ctx.tools.get('cua') !== undefined) cuaOnAgentCtx = 'raw'
        else if (agent.ctx.tools.get('cua_run_code') !== undefined) cuaOnAgentCtx = 'program'
        const registries = ctx.get('agentPresets') as { composedPreset?: (agentCtx: Context) => string | undefined } | undefined
        composedPreset = registries?.composedPreset?.(agent.ctx) ?? null
      } catch { /* diagnostic only */ }
      const cuaHints: string[] = []
      if (!rawCuaAvailable) {
        cuaHints.push('Raw cua tool was not found. Check that cua-windows/cua-macos in the active DSH profile keep agentPreset: realtime and that the ui-cua plugin is enabled.')
      }
      if (animationsBlocked === false) {
        cuaHints.push('CUA 操作动画当前开启，每次移动点击会增加 200~600ms 延迟；实时操作建议在 CUA 偏好设置中关闭「显示操作动画」')
      }
      const cuaDiagnostic = {
        rawCuaAvailable,
        programCuaAvailable,
        composedPreset,
        ...animationsBlocked !== undefined ? { animationsBlocked } : {},
        ...cuaHints.length > 0 ? { hint: cuaHints.join(' ') } : {},
      }
      ctx.logger.info(
        `[realtime-agent] ${sessionConfig.architecture.mode} started run=${runId} session=${agent.id} streams=${streams.length} errors=${errors.length} cuaMode=${cuaMode} rawCua=${rawCuaAvailable} programCua=${programCuaAvailable} animationsBlocked=${String(animationsBlocked)} agentCtxCua=${cuaOnAgentCtx} preset=${String(composedPreset)} log=${logger.filePath ?? 'memory'}`,
      )
      return asJson({
        ok: true,
        sessionId: agent.id,
        runId,
        goal,
        streams,
        warnings: errors,
        cuaMode,
        cuaOnAgentCtx,
        cuaDiagnostic,
        composedPreset,
        executorModel: executorState?.effective ?? null,
        architecture: sessionConfig.architecture.mode,
        desktopOnly: unified,
        nextSteps: sessionConfig.architecture.mode === 'unified'
          ? 'Desktop capture, human-input monitoring, and user-activity tracking are attached to this conversation. You are the single realtime model: a fresh observation follows in your next step; reply normally and emit protocol command lines for actions. Coordinates are pixels of the latest attached image; no Jev or second model exists.'
          : 'Call realtime_jev_set for each watchdog criterion, then realtime_directive to give the legacy executor its task prompt.',
      })
    },
  })

  const stopTool = defineTool({
    name: 'realtime_stop',
    description: 'Stop the active realtime session: aborts the executor, clears packets, stops all streams and disables all Jev tasks.',
    parameters: {
      reason: { type: 'string', description: 'Optional reason for stopping.' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const agent = requireAgent(exec)
      const snapshot = await coordinator.stopSession(agent.id, args.reason ?? 'user_requested_stop')
      if (snapshot === null) return asJson({ ok: true, active: false, message: 'No realtime session has run in this conversation yet.' })
      return asJson({ ok: true, active: false, sessionId: agent.id, reason: args.reason ?? 'user_requested_stop', stats: snapshot.stats })
    },
  })

  const statusTool = defineTool({
    name: 'realtime_status',
    description: 'Return live telemetry for the current or most recent realtime session: streams, Jev tasks, directive, executor state/model, packets, actions, and log path.',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(_args, exec: ToolRunContext) {
      if (exec.agent === undefined) return asJson({ active: false })
      rememberAgent(exec.agent)
      const report = coordinator.getStatusReport(exec.agent.id)
      return asJson(report ?? { active: false, message: 'No realtime session has run in this conversation yet.' })
    },
  })

  const windowsTool = defineTool({
    name: 'realtime_windows',
    description: 'List current top-level windows (hwnd, title, process, pid, exePath, bounds, minimized) so you can pick window title substrings for realtime_start / realtime_stream_add and locate the target process without a terminal.',
    parameters: {
      filter: { type: 'string', description: 'Optional case-insensitive substring matched against window title or process.' },
      includeMinimized: { type: 'boolean', description: 'Include minimized windows (default false).' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const agent = requireAgent(exec)
      const active = coordinator.getSession(agent.id)
      let windows
      if (active !== undefined) {
        windows = await active.listWindows()
      } else {
        const backend = overrides.getStreamBackendFactory?.()?.createCatalogBackend?.() ?? new NativeVisionBackend(config.nativeBinaryPath, { mode: 'wgc-window' })
        try {
          windows = typeof (backend as NativeVisionBackend).listWindows === 'function'
            ? await (backend as NativeVisionBackend).listWindows()
            : []
        } finally {
          try { await backend.dispose() } catch { /* ignore */ }
        }
      }
      const filter = args.filter?.trim().toLowerCase() ?? ''
      const includeMinimized = args.includeMinimized === true
      const result = windows
        .filter(win => includeMinimized || !win.minimized)
        .filter(win => filter.length === 0 || win.title.toLowerCase().includes(filter) || win.process.toLowerCase().includes(filter))
        .slice(0, 40)
        .map(win => ({
          hwnd: win.hwnd,
          title: win.title,
          process: win.process,
          ...win.pid !== undefined ? { pid: win.pid } : {},
          ...win.exePath !== undefined && win.exePath.length > 0 ? { exePath: win.exePath } : {},
          bounds: { x: win.x, y: win.y, width: win.width, height: win.height },
          minimized: win.minimized,
        }))
      return asJson({ ok: true, count: result.length, windows: result })
    },
  })

  const streamAddTool = defineTool({
    name: 'realtime_stream_add',
    description: config.architecture.mode === 'unified'
      ? 'Ensure the whole-desktop DXGI stream exists. The unified runtime records only the desktop; window streams are rejected.'
      : 'Add one monitored stream to the active realtime session: a WGC window stream (window title substring or hwnd) or the whole-screen desktop stream (native SendInput, owns the mouse).',
    parameters: {
      window: { type: 'string', description: 'Window title substring (case-insensitive).' },
      hwnd: { type: 'string', description: 'Exact window handle (preferred when titles duplicate).' },
      desktop: { type: 'boolean', description: 'Add the whole-screen DXGI desktop stream instead of a window stream.' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      if (args.desktop === true) {
        const stream = await session.addDesktopStream()
        return asJson({ ok: true, stream, streams: session.streams.listStreams() })
      }
      const title = args.window?.trim() ?? ''
      const hwnd = args.hwnd?.trim() ?? ''
      if (title.length === 0 && hwnd.length === 0) {
        throw new RealtimeError('Provide window, hwnd, or desktop:true.', 'INVALID_ARGUMENTS')
      }
      const stream = await session.addWindowStream({
        ...title.length > 0 ? { title } : {},
        ...hwnd.length > 0 ? { hwnd } : {},
      })
      return asJson({ ok: true, stream, streams: session.streams.listStreams() })
    },
  })

  const streamRemoveTool = defineTool({
    name: 'realtime_stream_remove',
    description: 'Remove one monitored stream and disable Jev tasks bound to it.',
    parameters: {
      streamId: { type: 'string', required: true, description: 'Stream id returned by realtime_start / realtime_stream_add.' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      const removed = await session.removeStream(args.streamId, 'planner_removed')
      return asJson({ ok: removed, streamId: args.streamId, streams: session.streams.listStreams() })
    },
  })

  const streamListTool = defineTool({
    name: 'realtime_stream_list',
    description: 'List monitored streams with state, fps, last seq, bounds, primary flag, Jev count and CUA degradation state.',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(_args, exec: ToolRunContext) {
      const agent = requireAgent(exec)
      const session = coordinator.getSession(agent.id)
      if (session === undefined) return asJson({ active: false, streams: [] })
      const jevs = session.listJevs()
      const primary = session.primaryStreamId() ?? null
      return asJson({
        active: true,
        primaryStreamId: primary,
        streams: session.streams.listStreams().map(desc => ({
          ...desc,
          primary: desc.streamId === primary,
          jevCount: jevs.filter(task => task.streamId === desc.streamId).length,
          ...(session.router.degradedReason(desc.streamId) !== undefined ? { cuaDegraded: session.router.degradedReason(desc.streamId) } : {}),
        })),
      })
    },
  })

  const jevSetTool = defineTool({
    name: 'realtime_jev_set',
    description: 'Create or update one visual Jev watchdog task (one criterion per task) bound to a stream. Non-IGNORE/WAIT labels produce TriggerEvents after cooldown; deliver controls whether the executor, the planner, or both receive the hit.',
    parameters: {
      id: { type: 'string', description: 'Existing Jev task id to update; omit to create a new task.' },
      name: { type: 'string', description: 'Short human-readable name shown on the Realtime panel.' },
      streamId: { type: 'string', required: true, description: 'Stream id this watchdog watches.' },
      criterion: { type: 'string', required: true, description: 'One concrete visual criterion/question the judge decides on every sampled frame (shown verbatim on the panel).' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Decision labels; default ["IGNORE","ACT"]. Only labels other than IGNORE/WAIT trigger.' },
      deliver: { type: 'string', enum: ['executor', 'planner', 'both'] as const, description: 'Where a hit goes: executor (default, actions), planner (wakes you with frames), or both.' },
      sampleFps: { type: 'number', description: 'Optional sampling cap in frames per second (e.g. 2-5); omit to judge every emitted frame.' },
      cooldownMs: { type: 'number', description: 'Minimum ms between triggers for this task (default 1500).' },
      maxTriggers: { type: 'number', description: 'Optional maximum hits before the task auto-disables.' },
      directive: { type: 'string', description: 'Optional short instruction attached to each TriggerEvent.' },
      enabled: { type: 'boolean', description: 'Whether the task is active (default true).' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      const task = session.upsertJev({
        ...args.id !== undefined ? { id: args.id } : {},
        ...args.name !== undefined ? { name: args.name } : {},
        streamId: args.streamId,
        criterion: args.criterion,
        ...args.labels !== undefined ? { labels: args.labels } : {},
        ...args.deliver !== undefined ? { deliver: args.deliver } : {},
        ...args.sampleFps !== undefined ? { sampleFps: args.sampleFps } : {},
        ...args.cooldownMs !== undefined ? { cooldownMs: args.cooldownMs } : {},
        ...args.maxTriggers !== undefined ? { maxTriggers: args.maxTriggers } : {},
        ...args.directive !== undefined ? { directive: args.directive } : {},
        ...args.enabled !== undefined ? { enabled: args.enabled } : {},
      })
      return asJson({ ok: true, jev: task })
    },
  })

  const jevListTool = defineTool({
    name: 'realtime_jev_list',
    description: 'List Jev watchdog tasks of the active realtime session with criterion text, labels, deliver target, trigger counts and last decisions.',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(_args, exec: ToolRunContext) {
      const agent = requireAgent(exec)
      const session = coordinator.getSession(agent.id)
      return asJson({ active: session !== undefined, jevs: session?.listJevs() ?? [] })
    },
  })

  const jevRemoveTool = defineTool({
    name: 'realtime_jev_remove',
    description: 'Remove one Jev watchdog task from the active realtime session.',
    parameters: {
      id: { type: 'string', required: true, description: 'Jev task id (e.g. jev-1).' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      const removed = session.removeJev(args.id)
      return asJson({ ok: removed, id: args.id, jevs: session.listJevs() })
    },
  })

  const directiveTool = defineTool({
    name: 'realtime_directive',
    description: 'Set/update the directive: the executor task prompt plus primary target stream. mode "watch" (default) runs only on triggers; mode "loop" runs a continuous control loop (settle after actions, then auto-fetch the latest frame without LOOK) for games, drawing and multi-step GUI flows. For high-dynamics games use mode "loop", maxFrames: 2, settleMs: 120 and list standard compound actions in text. Immediately aborts stale executor work and (unless manually paused) dispatches a fresh wake on the target stream. Updating the directive also auto-resumes a pause caused by user input.',
    parameters: {
      targetStreamId: { type: 'string', required: true, description: 'Primary stream id the executor should act on.' },
      text: { type: 'string', required: true, description: 'High-level task prompt for the executor: goal, priorities, key regions/references, constraints, and stop condition.' },
      mode: { type: 'string', enum: ['watch', 'loop'] as const, description: 'watch (default): triggered by Jev/directive only; loop: continuous closed control loop with automatic next frames.' },
      settleMs: { type: 'number', description: 'Loop mode wait in ms after actions before the next frame (default 120, range 30..2000).' },
      maxFrames: { type: 'number', description: 'Max frames per turn: 1 or 2 (default 1 in loop, 2 in watch). Use 2 for high-dynamics games to compare motion between ~250ms apart frames.' },
      maxLoopTurns: { type: 'number', description: 'Loop mode max consecutive turns before waking the planner (default 80).' },
      allowedOps: { type: 'array', items: { type: 'string' }, description: 'Optional whitelist of action ops (click, double_click, right_click, move, drag, scroll, type, key, wait, look, skip, done).' },
      constraints: { type: 'string', description: 'Optional extra constraints, e.g. "do not click ads".' },
      stopWhen: { type: 'string', description: 'Optional semantic stop/report condition.' },
      ttlMs: { type: 'number', description: 'Optional directive expiry in ms; on expiry the executor stops and you are notified.' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      const directive = await session.setDirective({
        targetStreamId: args.targetStreamId,
        text: args.text,
        ...args.mode !== undefined ? { mode: args.mode } : {},
        ...args.settleMs !== undefined ? { settleMs: args.settleMs } : {},
        ...args.maxFrames !== undefined ? { maxFrames: args.maxFrames } : {},
        ...args.maxLoopTurns !== undefined ? { maxLoopTurns: args.maxLoopTurns } : {},
        ...args.allowedOps !== undefined ? { allowedOps: args.allowedOps } : {},
        ...args.constraints !== undefined ? { constraints: args.constraints } : {},
        ...args.stopWhen !== undefined ? { stopWhen: args.stopWhen } : {},
        ...args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : {},
      })
      return asJson({
        ok: true,
        directive,
        state: session.stateLabel(),
        note: session.stateLabel() === 'paused'
          ? 'Session is manually paused; directive stored but not dispatched until realtime_resume.'
          : 'Fresh packet dispatched to the executor.',
      })
    },
  })

  const setExecutorModelTool = defineTool({
    name: 'realtime_set_executor_model',
    description: 'Switch the vision model used by this session\'s executor (must declare image input). Omit both provider and model to follow the main conversation model again.',
    parameters: {
      provider: { type: 'string', description: 'DSH llm provider route (e.g. lab).' },
      model: { type: 'string', description: 'Model id (e.g. deepseek-v4.1-flash). Must support image input.' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      const provider = args.provider?.trim() ?? ''
      const model = args.model?.trim() ?? ''
      if (provider.length === 0 && model.length === 0) {
        const state = await session.setExecutorModel(undefined)
        return asJson({ ok: true, effective: state.effective, warning: state.warning ?? null, message: 'Executor model now follows the main conversation model.' })
      }
      if (provider.length === 0 || model.length === 0) {
        throw new RealtimeError('Provide both provider and model, or omit both to follow the main model.', 'INVALID_ARGUMENTS')
      }
      const state = await session.setExecutorModel({ provider, model })
      return asJson({ ok: true, effective: state.effective, warning: state.warning ?? null, source: state.effective.source })
    },
  })

  const pauseTool = defineTool({
    name: 'realtime_pause',
    description: 'Manually pause the active realtime session: aborts the executor, clears queued packets, pauses Jev judging and throttles capture. Streams stay visible on the panel. Use realtime_resume to continue.',
    parameters: {
      reason: { type: 'string', description: 'Optional human-readable reason shown on the panel/timeline.' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const session = requireSession(exec)
      session.pause('manual', args.reason)
      return asJson({ ok: true, state: session.stateLabel(), pauseReason: session.getSnapshot().pauseReason ?? null })
    },
  })

  const resumeTool = defineTool({
    name: 'realtime_resume',
    description: 'Resume a paused realtime session: restores Jev judging and stream rates, drops stale packets and dispatches a fresh packet from the latest directive/frames.',
    parameters: {},
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(_args, exec: ToolRunContext) {
      const session = requireSession(exec)
      const result = await session.resume('planner')
      return asJson({
        ok: result.ok,
        state: session.stateLabel(),
        message: result.error ?? 'Resumed.',
        executor: session.getSnapshot().executor.state,
        queuedPackets: session.getSnapshot().executor.queuedPackets,
      })
    },
  })

  const waitTool = defineTool({
    name: 'realtime_wait',
    description: 'Wait inside the planner turn for up to 10 seconds without spawning a terminal sleep. Use it to pace between realtime_look / realtime_status calls after issuing a directive. Returns early when the turn is cancelled.',
    parameters: {
      ms: { type: 'number', required: true, description: 'Milliseconds to wait (1..10000).' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args, exec: ToolRunContext) {
      const ms = Math.max(1, Math.min(10_000, Math.round(args.ms)))
      const startedAt = Date.now()
      await new Promise<void>((resolve) => {
        const signal = (exec as unknown as { signal?: AbortSignal }).signal
        if (signal === undefined) {
          setTimeout(resolve, ms)
          return
        }
        if (signal.aborted) {
          resolve()
          return
        }
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return asJson({ ok: true, waitedMs: Date.now() - startedAt })
    },
  })

  const renderLookOutput = (_args: unknown, value: unknown): ContentBlock[] => {
    const result = value as RealtimeLookResult
    const metadata = {
      ...result,
      frames: result.frames.map(frame => {
        const { attachment: _attachment, ...rest } = frame
        return rest
      }),
    }
    const blocks: ContentBlock[] = [{ type: 'text', text: JSON.stringify(metadata, null, 2) }]
    if (result.frames.length > 0) {
      blocks.push({
        type: 'text',
        text: `Chronological look frames (oldest -> newest); the LAST image is the current screen. Use EXACT IMAGE PIXEL coordinates of that ${result.latestWidth}x${result.latestHeight} image.`,
      })
      result.frames.forEach((frame, idx) => {
        blocks.push({
          type: 'text',
          text: `[look frame ${idx + 1}/${result.frames.length} stream=${frame.streamId ?? result.streamId ?? '?'} seq=${frame.seq} t=${frame.tOffsetMs}ms${frame.frameTMs !== undefined ? ` frameTMs=${frame.frameTMs}` : ''} changed=${Math.round(frame.changedBlockRatio * 100)}% reason=${frame.reason} image=${frame.width}x${frame.height}]`,
        })
        if (frame.attachment !== undefined) blocks.push({ type: 'image', attachment: frame.attachment })
      })
    }
    if (result.message !== undefined) blocks.push({ type: 'text', text: result.message })
    return blocks
  }

  const failedLookResult = (source: RealtimeLookResult['source'], fresh: boolean, message: string): JsonValue => ({
    ok: false,
    source,
    fresh,
    frameCount: 0,
    spanMs: 0,
    latestWidth: 0,
    latestHeight: 0,
    frames: [],
    message,
  }) as unknown as JsonValue

  const lookTool = defineTool({
    name: 'realtime_look',
    description:
      'Capture a fresh chronological frame sequence right now (oldest -> newest; LAST image is current) with stream/seq/frameTMs labels. Uses the active session stream (streamId optional; defaults to the primary stream) or takes a one-shot desktop snapshot when no session is active. Use it to inspect the screen before planning or verifying.',
    parameters: {
      streamId: { type: 'string', description: 'Stream id to look at (defaults to the directive primary stream or first stream).' },
      count: { type: 'number', description: 'Maximum frames to return (1..12, default 6).' },
      spanMs: { type: 'number', description: 'Time window in ms before now to cover (50..10000, default 1000).' },
      fresh: { type: 'boolean', description: 'Wait for a fresh snapshot frame before selecting (default true).' },
      afterSeq: { type: 'number', description: 'Only return frames with seq strictly greater than this value.' },
    },
    output: { schema: { type: 'json' }, render: renderLookOutput },
    async execute(args, exec: ToolRunContext): Promise<JsonValue> {
      if (exec.agent === undefined) {
        return failedLookResult('standalone', true, 'realtime_look requires an active DSH Agent context.')
      }
      rememberAgent(exec.agent)
      const options: RealtimeLookOptions = {
        ...args.count !== undefined ? { count: args.count } : {},
        ...args.spanMs !== undefined ? { spanMs: args.spanMs } : {},
        ...args.fresh !== undefined ? { fresh: args.fresh } : {},
        ...args.afterSeq !== undefined ? { afterSeq: args.afterSeq } : {},
      }
      const session = coordinator.getSession(exec.agent.id)
      if (session !== undefined) {
        const result = await session.look(args.streamId, options)
        if (result !== null) return { ...result } as unknown as JsonValue
      } else if (args.streamId !== undefined) {
        return failedLookResult('session', true, 'No active realtime session; omit streamId to take a standalone desktop snapshot.')
      }
      const attachments = resolveAttachments()
      if (attachments === undefined) {
        return failedLookResult('standalone', true, 'DSH attachments service is unavailable; cannot attach frame images.')
      }
      let backend: VisionBackend
      try {
        backend = resolveStandaloneBackend()
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        return failedLookResult('standalone', true, `Native capture backend unavailable: ${msg}`)
      }
      const frame = await captureStandaloneFrame(backend)
      if (frame === null) {
        return failedLookResult('standalone', true, 'No snapshot frame captured within timeout.')
      }
      try {
        const attachment = await attachments.saveImage({
          data: Buffer.from(frame.jpegBase64, 'base64'),
          mediaType: 'image/jpeg',
          name: `realtime-look-f${frame.seq}.jpg`,
        })
        return {
          ok: true,
          source: 'standalone',
          fresh: true,
          frameCount: 1,
          spanMs: 0,
          latestWidth: frame.width,
          latestHeight: frame.height,
          streamId: 'desktop',
          frames: [{
            seq: frame.seq,
            tOffsetMs: 0,
            width: frame.width,
            height: frame.height,
            changedBlockRatio: frame.changedBlockRatio,
            reason: frame.reason,
            streamId: 'desktop',
            attachment,
          }],
        } as unknown as JsonValue
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        return failedLookResult('standalone', true, `Failed to save snapshot attachment: ${msg}`)
      }
    },
  })

  const testPageTool = defineTool({
    name: 'realtime_test_page',
    description: 'Start or stop an optional local controllable HTML Report App test page in a browser for visual real-machine testing.',
    parameters: {
      action: { type: 'string', enum: ['start', 'stop', 'status'] as const, description: 'start, stop, or status (default start).' },
      subjectId: { type: 'string', description: 'Report subject id (default R17).' },
    },
    output: { schema: { type: 'json' }, render: renderJsonOutput },
    async execute(args) {
      const action = args.action ?? 'start'
      if (action === 'status') {
        return asJson({ running: testPageServer !== null, url: testPageServer?.url ?? null })
      }
      if (action === 'stop') {
        if (testPageServer !== null) {
          const srv = testPageServer
          testPageServer = null
          await srv.close()
        }
        return asJson({ running: false, url: null })
      }
      if (testPageServer !== null) {
        await testPageServer.close()
        testPageServer = null
      }
      const started = await startMockReportServer({ subjectId: args.subjectId ?? 'R17' })
      testPageServer = started
      return asJson({
        running: true,
        url: started.url,
        hint: 'Open this URL in Edge/Chrome, then start realtime_start with your goal and click "Mark Ready Now" on the page.',
      })
    },
  })

  ctx.effect(() => ctx.tools.register(startTool), 'realtime.tool-start')
  ctx.effect(() => ctx.tools.register(stopTool), 'realtime.tool-stop')
  ctx.effect(() => ctx.tools.register(statusTool), 'realtime.tool-status')
  ctx.effect(() => ctx.tools.register(windowsTool), 'realtime.tool-windows')
  ctx.effect(() => ctx.tools.register(streamAddTool), 'realtime.tool-stream-add')
  ctx.effect(() => ctx.tools.register(streamRemoveTool), 'realtime.tool-stream-remove')
  ctx.effect(() => ctx.tools.register(streamListTool), 'realtime.tool-stream-list')
  if (config.architecture.mode === 'legacy') {
    ctx.effect(() => ctx.tools.register(jevSetTool), 'realtime.tool-jev-set')
    ctx.effect(() => ctx.tools.register(jevListTool), 'realtime.tool-jev-list')
    ctx.effect(() => ctx.tools.register(jevRemoveTool), 'realtime.tool-jev-remove')
  }
  ctx.effect(() => ctx.tools.register(directiveTool), 'realtime.tool-directive')
  ctx.effect(() => ctx.tools.register(setExecutorModelTool), 'realtime.tool-set-executor-model')
  ctx.effect(() => ctx.tools.register(pauseTool), 'realtime.tool-pause')
  ctx.effect(() => ctx.tools.register(resumeTool), 'realtime.tool-resume')
  ctx.effect(() => ctx.tools.register(waitTool), 'realtime.tool-wait')
  ctx.effect(() => ctx.tools.register(lookTool), 'realtime.tool-look')
  if (config.enableTestPage) {
    ctx.effect(() => ctx.tools.register(testPageTool), 'realtime.tool-test-page')
  }

  // Preset-scoped allowlist: hide host-plugin tools (cua, pvz_*, timeline_*, ...) from the planner
  // in the way the PvZ player preset does; keep realtime_* plus standard file/terminal tools.
  ctx.effect(
    () => {
      const handle = installPlannerToolAllowlist(ctx as unknown as PlannerToolsContextLike)
      plannerToolHandle = handle
      return () => {
        handle.dispose()
        if (plannerToolHandle === handle) plannerToolHandle = undefined
      }
    },
    'realtime.planner-tool-allowlist',
  )

  return { coordinator }
}
