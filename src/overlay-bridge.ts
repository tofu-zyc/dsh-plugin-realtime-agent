/**
 * Desktop floating-ball status bridge.
 *
 * Polls the process-wide realtime monitor registry, writes a compact JSON status/log
 * document for the native `realtime-overlay.exe` process, and consumes click commands
 * written by that overlay to fully pause or resume the active realtime session.
 *
 * @module @deepseek-ai/dsh-realtime-agent/overlay-bridge
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getMonitorLauncher, getMonitorRegistry, type MonitorSessionEntry } from './monitor-registry.ts'
import type { MonitorSnapshot } from './monitor-types.ts'

interface OverlayLogEntry {
  readonly t: string
  readonly kind: string
  readonly text: string
}

interface OverlayStatusPayload {
  readonly v: number
  readonly updatedAt: number
  readonly hostPid: number
  readonly sessionId: string
  readonly active: boolean
  readonly state: string
  readonly label: string
  readonly detail: string
  readonly streaming: boolean
  readonly goal: string
  readonly model: string
  readonly voiceEnabled: boolean
  readonly voiceReady: boolean
  readonly voiceRunning: boolean
  readonly voiceSpeaking: boolean
  readonly voiceText: string
  readonly turns: number
  readonly actions: number
  readonly succeeded: number
  readonly failed: number
  readonly logs: readonly OverlayLogEntry[]
}

interface SelectedSession {
  readonly entry?: MonitorSessionEntry
  readonly snapshot: MonitorSnapshot
}

/** Resolve the bundled floating-ball executable across dist and source layouts. */
function resolveOverlayBinary(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, 'bin', 'realtime-overlay.exe'),
    join(here, 'bin', 'win32-x64', 'realtime-overlay.exe'),
    resolve(here, '..', 'bin', 'realtime-overlay.exe'),
    resolve(here, '..', 'bin', 'win32-x64', 'realtime-overlay.exe'),
    join(here, 'native', 'bin', 'win32-x64', 'realtime-overlay.exe'),
    resolve(here, '..', 'native', 'bin', 'win32-x64', 'realtime-overlay.exe'),
    resolve(here, '..', '..', 'native', 'bin', 'win32-x64', 'realtime-overlay.exe'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function formatClock(epochMs: number): string {
  const date = new Date(epochMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function eventKind(type: string): string {
  if (type === 'voice') return 'voice'
  if (type === 'error') return 'error'
  if (type === 'user' || type === 'say' || type === 'typed') return 'user'
  if (type === 'action') return 'action'
  return 'system'
}

function buildLogs(snapshot: MonitorSnapshot): OverlayLogEntry[] {
  const base = snapshot.startedAtWallMs
  const entries: Array<{ readonly at: number; readonly kind: string; readonly text: string }> = []
  for (const event of snapshot.events) {
    entries.push({ at: base + event.atMs, kind: eventKind(event.type), text: event.message })
  }
  for (const action of snapshot.executor.recentActions) {
    if (action.op === 'wait' || action.op === 'wait_until') continue
    const targetTitle = action.hitTitle ?? action.fgTitle
    const where = targetTitle !== undefined && targetTitle.length > 0 ? ` @ ${targetTitle}` : ''
    const outcome = action.outcome ?? (action.ok ? 'SUCCEEDED' : action.error ?? 'FAILED')
    entries.push({ at: base + action.atMs, kind: 'action', text: `${action.action} → ${outcome}${where}` })
  }
  for (const turn of snapshot.executor.turns.slice(-8)) {
    const output = (turn.output ?? '').trim()
    if (output.length === 0) continue
    const compact = output.replace(/\s+/g, ' ')
    entries.push({
      at: base + turn.startedAtMs + turn.durationMs,
      kind: 'model',
      text: compact.length > 180 ? `${compact.slice(0, 177)}…` : compact,
    })
  }
  entries.sort((left, right) => left.at - right.at)
  return entries.slice(-32).map(entry => ({
    t: formatClock(entry.at),
    kind: entry.kind,
    text: entry.text.slice(0, 260),
  }))
}

function chooseSession(): SelectedSession | undefined {
  const registry = getMonitorRegistry()
  let activeBest: { readonly entry: MonitorSessionEntry; readonly snapshot: MonitorSnapshot } | undefined
  for (const entry of registry.sessions.values()) {
    let snapshot: MonitorSnapshot
    try {
      snapshot = entry.snapshot()
    } catch {
      continue
    }
    if (!snapshot.active) continue
    if (activeBest === undefined || snapshot.startedAtWallMs > activeBest.snapshot.startedAtWallMs) {
      activeBest = { entry, snapshot }
    }
  }
  if (activeBest !== undefined) return activeBest
  let lastBest: MonitorSnapshot | undefined
  for (const snapshot of registry.lastSnapshots.values()) {
    if (lastBest === undefined || snapshot.startedAtWallMs > lastBest.startedAtWallMs) lastBest = snapshot
  }
  return lastBest === undefined ? undefined : { snapshot: lastBest }
}

function buildStatus(
  selected: SelectedSession | undefined,
  now: number,
  bridge: { readonly starting: boolean; readonly note: string },
): OverlayStatusPayload {
  const snapshot = selected?.snapshot
  if (snapshot === undefined) {
    return {
      v: 1,
      updatedAt: now,
      hostPid: process.pid,
      sessionId: '',
      active: false,
      state: bridge.starting ? 'starting' : 'stopped',
      label: bridge.starting ? '启动中' : '未开启',
      detail: bridge.starting ? '正在启动实时会话…' : bridge.note.length > 0 ? bridge.note : '单击悬浮球启动实时会话',
      streaming: bridge.starting,
      goal: '',
      model: '',
      voiceEnabled: false,
      voiceReady: false,
      voiceRunning: false,
      voiceSpeaking: false,
      voiceText: '',
      turns: 0,
      actions: 0,
      succeeded: 0,
      failed: 0,
      logs: [],
    }
  }
  const voice = snapshot.voice
  const active = snapshot.active
  let state = 'stopped'
  let label = '未开启'
  let detail = '实时模式未启动'
  let streaming = false
  if (!active && bridge.starting) {
    state = 'starting'
    label = '启动中'
    detail = '正在启动实时会话…'
    streaming = true
  } else if (!active && bridge.note.length > 0) {
    detail = bridge.note
  } else if (!active) {
    detail = '单击悬浮球启动实时会话'
  }
  if (active) {
    const pauseReason = snapshot.pauseReason
    const humanWaiting = snapshot.unified?.humanYield === true || pauseReason === 'human_input'
    if (snapshot.state === 'paused' && pauseReason === 'manual') {
      state = 'paused'
      label = '已暂停'
      detail = '实时流已停止 · 单击悬浮球继续'
    } else if (snapshot.state === 'paused' && pauseReason === 'voice_barge_in') {
      state = 'paused'
      label = '已暂停'
      detail = '语音急停 · 单击悬浮球或发送消息恢复'
    } else if (humanWaiting) {
      state = 'waiting'
      label = '等待中'
      detail = '检测到人工操作，已让出控制'
      streaming = true
    } else if (snapshot.state === 'paused') {
      state = 'paused'
      label = '已暂停'
      detail = '实时流已暂停 · 单击悬浮球继续'
    } else if (snapshot.state === 'acting' || snapshot.executor.state === 'running') {
      const current = snapshot.executor.currentTurn
      if (current !== undefined && current.actionCount > 0) {
        state = 'acting'
        label = '行动中'
        detail = `回合 ${current.turnId} · 已执行 ${current.actionCount} 个动作`
      } else {
        state = 'thinking'
        label = '思考中'
        detail = current !== undefined ? `回合 ${current.turnId} · 模型正在分析画面` : '模型正在分析画面'
      }
      streaming = true
    } else if (voice?.enabled === true) {
      if (voice.speaking) {
        state = 'listening'
        label = '在聆听'
        detail = voice.liveUtterance.length > 0 ? voice.liveUtterance : (voice.lastText ?? '正在识别语音')
        streaming = true
      } else if (voice.ready) {
        state = 'listening'
        label = '聆听中'
        detail = '语音已就绪，等待指令'
        streaming = true
      } else {
        state = 'waiting'
        label = '等待中'
        detail = voice.lastError !== undefined && voice.lastError.length > 0 ? `语音未就绪：${voice.lastError}` : '语音正在启动…'
        streaming = true
      }
    } else {
      state = 'watching'
      label = '观察中'
      detail = '持续监测桌面变化'
      streaming = true
    }
  }
  const voiceText = voice === undefined
    ? ''
    : voice.liveUtterance.length > 0
      ? voice.liveUtterance
      : voice.committedPending.length > 0
        ? voice.committedPending.join(' ')
        : (voice.lastText ?? '')
  return {
    v: 1,
    updatedAt: now,
    hostPid: process.pid,
    sessionId: snapshot.sessionId,
    active,
    state,
    label,
    detail,
    streaming,
    goal: snapshot.goal,
    model: snapshot.executorModel?.effective.label ?? snapshot.executor.model?.effective.label ?? '',
    voiceEnabled: voice?.enabled === true,
    voiceReady: voice?.ready === true,
    voiceRunning: voice?.running === true,
    voiceSpeaking: voice?.speaking === true,
    voiceText: voiceText.slice(0, 200),
    turns: snapshot.stats.executorTurns,
    actions: snapshot.stats.actionsDispatched,
    succeeded: snapshot.stats.actionsSucceeded,
    failed: snapshot.stats.actionFailures,
    logs: buildLogs(snapshot),
  }
}

/** Manages the native floating-ball process and its status/command files. */
export class OverlayBridge {
  private readonly statusPath = join(tmpdir(), 'dsh-realtime-agent-overlay-status.json')
  private readonly commandPath = join(tmpdir(), 'dsh-realtime-agent-overlay-command.json')
  private readonly positionPath = join(tmpdir(), 'dsh-realtime-agent-overlay-pos.txt')
  private readonly inputPath = join(tmpdir(), 'dsh-realtime-agent-overlay-input.json')
  private child: ChildProcess | undefined
  private timer: ReturnType<typeof setInterval> | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private disabled = false
  private disposed = false
  private lastWrittenKey = ''
  private lastWriteAt = 0
  private lastInputRaw = ''
  private forceWrite = false
  private startPending = false
  private startNote = ''

  /** Start polling and launch the native overlay process when its binary is present. */
  start(): void {
    if (this.timer !== null || this.disposed) return
    try { if (existsSync(this.inputPath)) unlinkSync(this.inputPath) } catch { /* cleanup is best effort */ }
    this.spawnOverlay()
    this.timer = setInterval(() => { this.tick() }, 100)
    this.timer.unref?.()
    this.tick()
  }

  /** Stop polling, terminate the overlay process, and remove its transient files. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = undefined
    if (child !== undefined) {
      try { child.kill() } catch { /* overlay exit is best effort */ }
    }
    for (const file of [this.statusPath, this.commandPath, this.inputPath]) {
      try { if (existsSync(file)) unlinkSync(file) } catch { /* cleanup is best effort */ }
    }
  }

  private spawnOverlay(): void {
    if (this.disposed || this.disabled || this.child !== undefined) return
    const binary = resolveOverlayBinary()
    if (binary === undefined) return
    try {
      const child = spawn(binary, [
        '--status', this.statusPath,
        '--command', this.commandPath,
        '--pos', this.positionPath,
        '--input', this.inputPath,
        '--pid', String(process.pid),
      ], { stdio: 'ignore', windowsHide: true })
      this.child = child
      child.once('exit', () => {
        if (this.child === child) this.child = undefined
        if (this.disposed || this.disabled) return
        if (this.restartTimer !== null) return
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          this.spawnOverlay()
        }, 1500)
        this.restartTimer.unref?.()
      })
      child.once('error', () => {
        if (this.child === child) this.child = undefined
      })
    } catch {
      // The floating ball is optional UI; failures must never break the realtime runtime.
    }
  }

  private tick(): void {
    if (this.disposed) return
    this.processCommands()
    this.processInputFile()
    this.publishStatus()
  }

  private publishStatus(): void {
    const now = Date.now()
    const status = buildStatus(chooseSession(), now, { starting: this.startPending, note: this.startNote })
    const key = JSON.stringify({ ...status, updatedAt: 0 })
    if (!this.forceWrite && key === this.lastWrittenKey && now - this.lastWriteAt < 1000) return
    this.forceWrite = false
    const json = JSON.stringify(status)
    const tmpPath = `${this.statusPath}.tmp`
    try {
      writeFileSync(tmpPath, json, 'utf8')
      renameSync(tmpPath, this.statusPath)
      this.lastWrittenKey = key
      this.lastWriteAt = now
    } catch {
      try { writeFileSync(this.statusPath, json, 'utf8') } catch { /* transient file errors are ignored */ }
    }
  }

  private processInputFile(): void {
    if (!existsSync(this.inputPath)) return
    let raw = ''
    try {
      raw = readFileSync(this.inputPath, 'utf8')
    } catch {
      return
    }
    if (raw.length === 0 || raw === this.lastInputRaw) return
    this.lastInputRaw = raw
    let text = ''
    let final = false
    let composing = false
    let seq: number | undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null) return
      const record = parsed as { text?: unknown; final?: unknown; composing?: unknown; seq?: unknown }
      if (typeof record.text !== 'string') return
      text = record.text
      final = record.final === true
      composing = record.composing === true
      seq = typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : undefined
    } catch {
      return
    }
    const selected = chooseSession()
    if (selected?.entry === undefined || !selected.snapshot.active) return
    try { selected.entry.typedInput?.(text, final, { composing, ...seq !== undefined ? { seq } : {} }) } catch { /* input injection is best effort */ }
    this.forceWrite = true
  }

  private processCommands(): void {
    if (!existsSync(this.commandPath)) return
    let raw = ''
    try {
      raw = readFileSync(this.commandPath, 'utf8')
      unlinkSync(this.commandPath)
    } catch {
      return
    }
    let action = ''
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { action?: unknown }).action === 'string') {
        action = (parsed as { action: string }).action
      }
    } catch {
      return
    }
    if (action === 'exit_overlay') {
      this.disabled = true
      const child = this.child
      this.child = undefined
      if (child !== undefined) {
        try { child.kill() } catch { /* ignore */ }
      }
      return
    }
    const selected = chooseSession()
    const entry = selected?.entry
    if (entry !== undefined && selected !== undefined && selected.snapshot.active) {
      const resumeSession = (): void => {
        void Promise.resolve(entry.resume('overlay_resume')).catch(() => undefined).then(() => { this.forceWrite = true })
      }
      const pauseSession = (): void => {
        try { entry.pause('manual', '悬浮球暂停') } catch { /* ignore */ }
        this.forceWrite = true
      }
      if (action === 'pause') pauseSession()
      else if (action === 'resume') resumeSession()
      else if (action === 'toggle_pause') {
        if (selected.snapshot.state === 'paused') resumeSession()
        else pauseSession()
      }
      return
    }
    if (action === 'resume' || action === 'toggle_pause' || action === 'start') {
      this.startSession(selected?.snapshot.sessionId)
    }
  }

  private startSession(sessionId: string | undefined): void {
    if (this.startPending) return
    const launcher = getMonitorLauncher()
    if (launcher === undefined) {
      this.startNote = '实时运行时未加载：请打开 Realtime Agent 会话后再试'
      this.forceWrite = true
      return
    }
    this.startPending = true
    this.startNote = ''
    this.forceWrite = true
    const preferred = sessionId !== undefined && sessionId.length > 0 ? sessionId : undefined
    void Promise.resolve()
      .then(() => launcher.start(preferred, undefined))
      .then(result => {
        if (!result.ok) this.startNote = result.error ?? '启动实时会话失败'
      })
      .catch((error: unknown) => {
        this.startNote = `启动实时会话失败：${error instanceof Error ? error.message : String(error)}`
      })
      .finally(() => {
        this.startPending = false
        this.forceWrite = true
      })
  }
}
