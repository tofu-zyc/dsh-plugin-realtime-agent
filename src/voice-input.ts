/**
 * Offline Windows dictation bridge for the unified realtime session.
 *
 * Spawns a hidden PowerShell process that drives System.Speech (SAPI) continuous dictation
 * against the default microphone and streams JSON lines back: ready, speech_start, interim,
 * speech (final), speech_end, error.
 *
 * @module @deepseek-ai/dsh-realtime-agent/voice-input
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { Buffer } from 'node:buffer'

/** Parsed event emitted by the Windows speech bridge process. */
export type VoiceBridgeEvent =
  | { readonly type: 'ready'; readonly culture: string }
  | { readonly type: 'speech_start' }
  | { readonly type: 'interim'; readonly text: string }
  | { readonly type: 'speech'; readonly text: string; readonly confidence?: number }
  | { readonly type: 'speech_end' }
  | { readonly type: 'error'; readonly message: string }

/** Callbacks consumed by the realtime session. */
export interface VoiceBridgeHandlers {
  readonly onReady?: (culture: string) => void
  readonly onSpeechStart?: () => void
  readonly onInterim?: (text: string) => void
  readonly onSpeech: (text: string, confidence?: number) => void
  readonly onSpeechEnd?: () => void
  readonly onError?: (message: string) => void
}

/** Replaceable voice input source (tests inject a deterministic fake). */
export interface VoiceInputSource {
  start(handlers: VoiceBridgeHandlers): void
  stop(): void
}

/** Windows speech bridge options. */
export interface WindowsVoiceInputOptions {
  /** Recognizer culture name from Windows InstalledRecognizers, e.g. zh-CN or en-US. */
  readonly culture: string
  /** Optional spawn function for tests. */
  readonly spawnProcess?: typeof spawn
}

const VOICE_BRIDGE_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
function Emit($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
try {
  Add-Type -AssemblyName System.Speech
  $cultureName = $env:DSH_VOICE_CULTURE
  $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  $rec = $null
  if ($cultureName) { $rec = $installed | Where-Object { $_.Culture.Name -eq $cultureName } | Select-Object -First 1 }
  if (-not $rec) { $rec = $installed | Where-Object { $_.Culture.Name -like 'zh-*' } | Select-Object -First 1 }
  if (-not $rec) { $rec = $installed | Select-Object -First 1 }
  if (-not $rec) { throw 'no Windows speech recognizer is installed' }
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($rec)
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $engine.SetInputToDefaultAudioDevice()
  $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(60)
  $engine.BabbleTimeout = [TimeSpan]::FromSeconds(0)
  $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(150)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(300)
  Register-ObjectEvent -InputObject $engine -EventName SpeechDetected -SourceIdentifier 'dsh.voice.detected' | Out-Null
  Register-ObjectEvent -InputObject $engine -EventName SpeechHypothesized -SourceIdentifier 'dsh.voice.hypothesized' | Out-Null
  Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier 'dsh.voice.recognized' | Out-Null
  Register-ObjectEvent -InputObject $engine -EventName RecognizeCompleted -SourceIdentifier 'dsh.voice.completed' | Out-Null
  $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
  Emit @{ type = 'ready'; culture = $rec.Culture.Name }
  while ($true) {
    $ev = Wait-Event -Timeout 0
    if ($ev) {
      if ($ev.SourceIdentifier -eq 'dsh.voice.detected') {
        Emit @{ type = 'speech_start' }
      } elseif ($ev.SourceIdentifier -eq 'dsh.voice.hypothesized') {
        $r = $ev.SourceEventArgs.Result
        if ($r -and $r.Text) {
          Emit @{ type = 'interim'; text = $r.Text }
        }
      } elseif ($ev.SourceIdentifier -eq 'dsh.voice.recognized') {
        $r = $ev.SourceEventArgs.Result
        if ($r -and $r.Text) {
          Emit @{ type = 'speech'; text = $r.Text; confidence = [Math]::Round($r.Confidence, 2) }
        }
        Emit @{ type = 'speech_end' }
      } elseif ($ev.SourceIdentifier -eq 'dsh.voice.completed') {
        $c = $ev.SourceEventArgs
        if ($c.Error) { Emit @{ type = 'error'; message = [string]$c.Error } }
        if ($c.Cancelled -or $c.Error) { break }
      }
      Remove-Event -EventIdentifier $ev.EventIdentifier
    } else {
      Start-Sleep -Milliseconds 40
    }
  }
} catch {
  Emit @{ type = 'error'; message = [string]$_.Exception.Message }
  exit 1
}
`.trim()

/** Parse one JSON line from the speech bridge; malformed or unknown lines yield undefined. */
export function parseVoiceBridgeLine(line: string): VoiceBridgeEvent | undefined {
  const trimmed = line.trim()
  if (trimmed.length === 0) return undefined
  let raw: unknown
  try { raw = JSON.parse(trimmed) } catch { return undefined }
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (record.type === 'ready' && typeof record.culture === 'string') return { type: 'ready', culture: record.culture }
  if (record.type === 'speech_start') return { type: 'speech_start' }
  if (record.type === 'interim' && typeof record.text === 'string') return { type: 'interim', text: record.text }
  if (record.type === 'speech' && typeof record.text === 'string') {
    return {
      type: 'speech',
      text: record.text,
      ...typeof record.confidence === 'number' ? { confidence: record.confidence } : {},
    }
  }
  if (record.type === 'speech_end') return { type: 'speech_end' }
  if (record.type === 'error' && typeof record.message === 'string') return { type: 'error', message: record.message }
  return undefined
}

/** Join consecutive recognized phrase fragments without inserting spaces inside CJK text. */
export function joinVoiceChunks(previous: string, next: string): string {
  const left = previous.trimEnd()
  const right = next.trimStart()
  if (left.length === 0) return right
  if (right.length === 0) return left
  const asciiBoundary = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)
  return asciiBoundary ? `${left} ${right}` : `${left}${right}`
}

/** Offline Windows dictation source backed by System.Speech continuous recognition. */
export class WindowsVoiceInput implements VoiceInputSource {
  private readonly options: WindowsVoiceInputOptions
  private child: ChildProcess | null = null
  private stopping = false
  private buffer = ''

  constructor(options: WindowsVoiceInputOptions) {
    this.options = options
  }

  start(handlers: VoiceBridgeHandlers): void {
    if (this.child !== null) return
    if (process.platform !== 'win32') {
      handlers.onError?.('Windows voice input is only available on win32')
      return
    }
    this.stopping = false
    this.buffer = ''
    const encoded = Buffer.from(VOICE_BRIDGE_SCRIPT, 'utf16le').toString('base64')
    const spawnProcess = this.options.spawnProcess ?? spawn
    const child = spawnProcess('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DSH_VOICE_CULTURE: this.options.culture },
    })
    this.child = child
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      let newline = this.buffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        const event = parseVoiceBridgeLine(line)
        if (event?.type === 'ready') handlers.onReady?.(event.culture)
        else if (event?.type === 'speech_start') handlers.onSpeechStart?.()
        else if (event?.type === 'interim') handlers.onInterim?.(event.text)
        else if (event?.type === 'speech') handlers.onSpeech(event.text, event.confidence)
        else if (event?.type === 'speech_end') handlers.onSpeechEnd?.()
        else if (event?.type === 'error') handlers.onError?.(event.message)
        newline = this.buffer.indexOf('\n')
      }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-2000) })
    child.on('error', (error) => {
      if (this.child === child) this.child = null
      if (!this.stopping) handlers.onError?.(error.message)
    })
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null
      if (!this.stopping && code !== 0 && code !== null) {
        const detail = stderr.trim()
        handlers.onError?.(detail.length > 0 ? detail : `voice bridge exited with code ${code}${signal !== null ? ` (${signal})` : ''}`)
      }
    })
  }

  stop(): void {
    this.stopping = true
    const child = this.child
    this.child = null
    this.buffer = ''
    if (child === null) return
    try { child.kill() } catch { /* process already exited */ }
  }
}
