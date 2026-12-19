/**
 * Bounded, instance-owned unified state for the single-model realtime desktop agent:
 * prioritized tasks, a persistent notebook, and a safety-preserving world-event ring.
 *
 * @module @deepseek-ai/dsh-realtime-agent/unified-state
 */

/** Who created a task or note: user, model, or runtime. */
export type StateOrigin = 'user' | 'model' | 'runtime'

/** Lifecycle state of one unified task. */
export type TaskStatus = 'queued' | 'active' | 'blocked' | 'done' | 'cancelled'

/** Kind of notebook entry. */
export type NoteKind = 'fact' | 'hypothesis' | 'constraint' | 'checkpoint' | 'skill'

/** Source of a notebook entry. */
export type NoteSource = StateOrigin

/** Actor attributed to a world event. */
export type EventActor = 'human' | 'user' | 'model' | 'runtime' | 'environment'

/** One prioritized task tracked by the unified state store. */
export interface UnifiedTask {
  /** Unique task id. */
  readonly id: string
  /** Short task description shown to the model. */
  readonly title: string
  /** Scheduling priority in the inclusive range 0..100; higher runs first. */
  readonly priority: number
  /** Current lifecycle status. */
  readonly status: TaskStatus
  /** Optional stream id this task observes or controls. */
  readonly streamId?: string
  /** Ids of tasks that must be done before this queued task is eligible. */
  readonly dependsOn?: readonly string[]
  /** Reason shown while the task is blocked. */
  readonly blockedReason?: string
  /** Supporting evidence recorded on completion. */
  readonly evidence?: string
  /** Who created the task. */
  readonly createdBy: StateOrigin
  /** Creation timestamp in milliseconds. */
  readonly createdAtMs: number
  /** Last mutation timestamp in milliseconds. */
  readonly updatedAtMs: number
  /** Per-task revision, starting at 1 and incremented on each task mutation. */
  readonly revision: number
}

/** Input accepted by `UnifiedStateStore.addTask`; new tasks always start queued. */
export interface AddTaskInput {
  /** Unique non-empty task id. */
  readonly id: string
  /** Non-empty task title. */
  readonly title: string
  /** Priority in the inclusive range 0..100. */
  readonly priority: number
  /** Who created the task. */
  readonly createdBy: StateOrigin
  /** Optional stream id. */
  readonly streamId?: string
  /** Optional dependency task ids; unknown dependencies keep the task ineligible until they exist and are done. */
  readonly dependsOn?: readonly string[]
  /** Optional initial evidence text. */
  readonly evidence?: string
}

/** One keyed notebook entry persisted across pause/resume. */
export interface NotebookEntry {
  /** Non-empty note key. */
  readonly key: string
  /** Non-empty note value. */
  readonly value: string
  /** Fact, unverified hypothesis, constraint, checkpoint, or skill note. */
  readonly kind: NoteKind
  /** Who wrote the note. */
  readonly source: NoteSource
  /** Last write timestamp in milliseconds. */
  readonly updatedAtMs: number
}

/** Input accepted by `UnifiedStateStore.setNote`. */
export interface SetNoteInput {
  /** Non-empty note key. */
  readonly key: string
  /** Non-empty note value. */
  readonly value: string
  /** Note kind; defaults to `fact`. */
  readonly kind?: NoteKind
  /** Note source; defaults to `model`. */
  readonly source?: NoteSource
}

/** Input accepted by `UnifiedStateStore.appendNote`. */
export interface AppendNoteInput {
  /** Non-empty note key. */
  readonly key: string
  /** Non-empty text appended after a newline; defaults create the entry when absent. */
  readonly text: string
  /** Note kind for a new entry or update; defaults to the existing kind or `fact`. */
  readonly kind?: NoteKind
  /** Note source for a new entry or update; defaults to the existing source or `model`. */
  readonly source?: NoteSource
}

/** One chronological world event visible to the model. */
export interface WorldEventEntry {
  /** Event id. */
  readonly id: string
  /** Event timestamp in milliseconds. */
  readonly tMs: number
  /** Actor that produced or observed the event. */
  readonly actor: EventActor
  /** Event kind; kinds containing `emergency` are retained in the safety ring. */
  readonly kind: string
  /** One-line event summary. */
  readonly summary: string
  /** Optional related task id. */
  readonly taskId?: string
  /** Optional environment or timeline epoch number. */
  readonly epoch?: number
  /** Optional observed outcome. */
  readonly outcome?: string
}

/** Input accepted by `UnifiedStateStore.appendEvent`. */
export interface AppendEventInput {
  /** Optional event id; generated when omitted. */
  readonly id?: string
  /** Optional event timestamp; defaults to the store clock. */
  readonly tMs?: number
  /** Actor that produced or observed the event. */
  readonly actor: EventActor
  /** Non-empty event kind. */
  readonly kind: string
  /** Non-empty one-line event summary. */
  readonly summary: string
  /** Optional related task id. */
  readonly taskId?: string
  /** Optional epoch number. */
  readonly epoch?: number
  /** Optional outcome text. */
  readonly outcome?: string
}

/** Detached copy of the complete unified state at one revision. */
export interface UnifiedStateSnapshot {
  /** Global revision; starts at 0 and increases after every accepted mutation. */
  readonly revision: number
  /** Id of the single active task, or undefined when no task is active. */
  readonly activeTaskId: string | undefined
  /** All tasks sorted by priority descending, then createdAtMs and id ascending. */
  readonly tasks: readonly UnifiedTask[]
  /** All notes sorted by key ascending. */
  readonly notes: readonly NotebookEntry[]
  /** All retained events in chronological order. */
  readonly events: readonly WorldEventEntry[]
}

/** Construction options for `UnifiedStateStore`; every field has a default except `nowMs` (default `Date.now`). */
export interface UnifiedStateStoreOptions {
  /** Clock returning milliseconds; defaults to `Date.now`. */
  readonly nowMs?: () => number
  /** Maximum retained tasks; adding beyond it is rejected. Default 100. */
  readonly maxTasks?: number
  /** Maximum retained notebook entries; adding a new key beyond it is rejected. Default 128. */
  readonly maxNotes?: number
  /** Maximum retained normal (non-safety) events. Default 200. */
  readonly maxEvents?: number
  /** Maximum retained safety events (human/user actor or emergency kind). Default 64. */
  readonly maxSafeEvents?: number
  /** Maximum note key length. Default 128. */
  readonly maxNoteKeyLength?: number
  /** Maximum note value length. Default 8192. */
  readonly maxNoteValueLength?: number
  /** Maximum task id length. Default 128. */
  readonly maxTaskIdLength?: number
  /** Maximum task title length. Default 256. */
  readonly maxTaskTitleLength?: number
  /** Maximum dependencies per task. Default 32. */
  readonly maxTaskDependencies?: number
  /** Maximum task evidence length. Default 2048. */
  readonly maxTaskEvidenceLength?: number
  /** Maximum blocked reason length. Default 512. */
  readonly maxBlockedReasonLength?: number
  /** Maximum event id length. Default 128. */
  readonly maxEventIdLength?: number
  /** Maximum event kind length. Default 128. */
  readonly maxEventKindLength?: number
  /** Maximum event summary length. Default 512. */
  readonly maxEventSummaryLength?: number
  /** Maximum event outcome length. Default 256. */
  readonly maxEventOutcomeLength?: number
  /** Maximum events included by `formatForPrompt`; most recent are kept. Default 20. */
  readonly maxPromptEvents?: number
}

/** Error thrown for invalid unified state input, unknown task ids, or capacity limits. */
export class UnifiedStateError extends Error {
  /** Create an error with a readable message. */
  constructor(message: string) {
    super(message)
    this.name = 'UnifiedStateError'
  }
}

const ORIGINS: readonly StateOrigin[] = ['user', 'model', 'runtime']
const NOTE_KINDS: readonly NoteKind[] = ['fact', 'hypothesis', 'constraint', 'checkpoint', 'skill']
const EVENT_ACTORS: readonly EventActor[] = ['human', 'user', 'model', 'runtime', 'environment']

interface StoredEvent {
  readonly entry: WorldEventEntry
  readonly seq: number
}

function fail(message: string): never {
  throw new UnifiedStateError(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label} must be an object`)
  return value
}

function isStateOrigin(value: unknown): value is StateOrigin {
  return typeof value === 'string' && (ORIGINS as readonly string[]).includes(value)
}

function isNoteKind(value: unknown): value is NoteKind {
  return typeof value === 'string' && (NOTE_KINDS as readonly string[]).includes(value)
}

function isEventActor(value: unknown): value is EventActor {
  return typeof value === 'string' && (EVENT_ACTORS as readonly string[]).includes(value)
}

function isClock(value: unknown): value is () => number {
  return typeof value === 'function'
}

function requireString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (value.trim().length === 0) fail(`${field} must not be empty`)
  if (value.length > maxLength) fail(`${field} exceeds maximum length ${maxLength} (got ${value.length})`)
  return value
}

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, field, maxLength)
}

function requirePriority(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${field} must be a finite number between 0 and 100`)
  }
  if (value < 0 || value > 100) fail(`${field} must be between 0 and 100 (got ${value})`)
  return value
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${field} must be a finite number`)
  return value
}

function requireOrigin(value: unknown, field: string): StateOrigin {
  if (!isStateOrigin(value)) fail(`${field} must be one of ${ORIGINS.join(', ')}`)
  return value
}

function requireNoteKind(value: unknown, field: string): NoteKind {
  if (!isNoteKind(value)) fail(`${field} must be one of ${NOTE_KINDS.join(', ')}`)
  return value
}

function optionalNoteKind(value: unknown, field: string): NoteKind | undefined {
  if (value === undefined) return undefined
  return requireNoteKind(value, field)
}

function optionalNoteSource(value: unknown, field: string): NoteSource | undefined {
  if (value === undefined) return undefined
  return requireOrigin(value, field)
}

function requireEventActor(value: unknown, field: string): EventActor {
  if (!isEventActor(value)) fail(`${field} must be one of ${EVENT_ACTORS.join(', ')}`)
  return value
}

function positiveIntegerOption(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    fail(`UnifiedStateStore option ${name} must be a positive integer (got ${value})`)
  }
  return value
}

function compareTaskIds(a: string, b: string): number {
  const aMatch = /^task-(\d+)$/.exec(a)
  const bMatch = /^task-(\d+)$/.exec(b)
  if (aMatch !== null && bMatch !== null) {
    const numeric = Number(aMatch[1]) - Number(bMatch[1])
    if (numeric !== 0) return numeric
  }
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function compareTasks(a: UnifiedTask, b: UnifiedTask): number {
  if (a.priority !== b.priority) return b.priority - a.priority
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs
  return compareTaskIds(a.id, b.id)
}

function copyTask(task: UnifiedTask): UnifiedTask {
  if (task.dependsOn === undefined) return { ...task }
  return { ...task, dependsOn: [...task.dependsOn] }
}

function copyNote(note: NotebookEntry): NotebookEntry {
  return { ...note }
}

function copyEvent(event: WorldEventEntry): WorldEventEntry {
  return { ...event }
}

function omitBlockedReason(task: UnifiedTask): Omit<UnifiedTask, 'blockedReason'> {
  const { blockedReason: _dropped, ...rest } = task
  return rest
}

function inlineText(text: string): string {
  return text.replace(/\r?\n/g, '\\n')
}

function formatTaskLine(task: UnifiedTask): string {
  const parts = [
    `- [${inlineText(task.id)}] ${inlineText(task.title)}`,
    `status=${task.status}`,
    `priority=${task.priority}`,
    `createdBy=${task.createdBy}`,
  ]
  if (task.streamId !== undefined) parts.push(`stream=${inlineText(task.streamId)}`)
  if (task.dependsOn !== undefined && task.dependsOn.length > 0) {
    parts.push(`dependsOn=${task.dependsOn.map(inlineText).join(',')}`)
  }
  if (task.blockedReason !== undefined) parts.push(`blockedReason=${inlineText(task.blockedReason)}`)
  if (task.evidence !== undefined) parts.push(`evidence=${inlineText(task.evidence)}`)
  return parts.join(' | ')
}

function formatNoteLine(note: NotebookEntry): string {
  const label = note.kind === 'hypothesis' ? 'UNVERIFIED hypothesis' : note.kind
  return `- [${label}] ${inlineText(note.key)}: ${inlineText(note.value)} | source=${note.source}`
}

function formatEventLine(event: WorldEventEntry): string {
  const parts = [
    `- t=${event.tMs}ms`,
    `actor=${event.actor}`,
    `kind=${inlineText(event.kind)}`,
    event.summary.trim().length > 0 ? inlineText(event.summary) : '',
  ].filter(part => part.length > 0)
  if (event.taskId !== undefined) parts.push(`task=${inlineText(event.taskId)}`)
  if (event.epoch !== undefined) parts.push(`epoch=${event.epoch}`)
  if (event.outcome !== undefined) parts.push(`outcome=${inlineText(event.outcome)}`)
  return parts.join(' | ')
}

function isSafetyEvent(actor: EventActor, kind: string): boolean {
  if (actor === 'human' || actor === 'user') return true
  return kind.toLowerCase().includes('emergency')
}

/**
 * Bounded, instance-owned unified state store with no global singleton.
 *
 * State persists across caller pause/resume and the store exposes no clear operation.
 * Every accepted mutation increments the global snapshot revision; rejected inputs leave state unchanged.
 */
export class UnifiedStateStore {
  private readonly nowMs: () => number
  private readonly maxTasks: number
  private readonly maxNotes: number
  private readonly maxEvents: number
  private readonly maxSafeEvents: number
  private readonly maxNoteKeyLength: number
  private readonly maxNoteValueLength: number
  private readonly maxTaskIdLength: number
  private readonly maxTaskTitleLength: number
  private readonly maxTaskDependencies: number
  private readonly maxTaskEvidenceLength: number
  private readonly maxBlockedReasonLength: number
  private readonly maxEventIdLength: number
  private readonly maxEventKindLength: number
  private readonly maxEventSummaryLength: number
  private readonly maxEventOutcomeLength: number
  private readonly maxPromptEvents: number
  private readonly tasks = new Map<string, UnifiedTask>()
  private readonly notes = new Map<string, NotebookEntry>()
  private normalEvents: StoredEvent[] = []
  private safeEvents: StoredEvent[] = []
  private activeTaskId: string | undefined
  private revision = 0
  private eventCounter = 0
  private eventSeq = 0
  private stateDiffPrimed = false
  private previousActiveTaskId: string | undefined
  private readonly previousTaskLines = new Map<string, string>()
  private readonly previousNoteLines = new Map<string, string>()
  private readonly previousEventLines = new Map<string, string>()

  /** Create an empty store; options validate capacity limits and inject the clock. */
  constructor(options: UnifiedStateStoreOptions = {}) {
    const raw = requireRecord(options, 'UnifiedStateStore options')
    if (raw.nowMs === undefined) {
      this.nowMs = () => Date.now()
    } else if (isClock(raw.nowMs)) {
      this.nowMs = raw.nowMs
    } else {
      fail('UnifiedStateStore option nowMs must be a function')
    }
    this.maxTasks = positiveIntegerOption(options.maxTasks, 100, 'maxTasks')
    this.maxNotes = positiveIntegerOption(options.maxNotes, 128, 'maxNotes')
    this.maxEvents = positiveIntegerOption(options.maxEvents, 200, 'maxEvents')
    this.maxSafeEvents = positiveIntegerOption(options.maxSafeEvents, 64, 'maxSafeEvents')
    this.maxNoteKeyLength = positiveIntegerOption(options.maxNoteKeyLength, 128, 'maxNoteKeyLength')
    this.maxNoteValueLength = positiveIntegerOption(options.maxNoteValueLength, 8192, 'maxNoteValueLength')
    this.maxTaskIdLength = positiveIntegerOption(options.maxTaskIdLength, 128, 'maxTaskIdLength')
    this.maxTaskTitleLength = positiveIntegerOption(options.maxTaskTitleLength, 256, 'maxTaskTitleLength')
    this.maxTaskDependencies = positiveIntegerOption(options.maxTaskDependencies, 32, 'maxTaskDependencies')
    this.maxTaskEvidenceLength = positiveIntegerOption(options.maxTaskEvidenceLength, 2048, 'maxTaskEvidenceLength')
    this.maxBlockedReasonLength = positiveIntegerOption(options.maxBlockedReasonLength, 512, 'maxBlockedReasonLength')
    this.maxEventIdLength = positiveIntegerOption(options.maxEventIdLength, 128, 'maxEventIdLength')
    this.maxEventKindLength = positiveIntegerOption(options.maxEventKindLength, 128, 'maxEventKindLength')
    this.maxEventSummaryLength = positiveIntegerOption(options.maxEventSummaryLength, 512, 'maxEventSummaryLength')
    this.maxEventOutcomeLength = positiveIntegerOption(options.maxEventOutcomeLength, 256, 'maxEventOutcomeLength')
    this.maxPromptEvents = positiveIntegerOption(options.maxPromptEvents, 20, 'maxPromptEvents')
  }

  /** Return the current time from the injected clock, rejecting non-finite values. */
  private currentTime(): number {
    const now = this.nowMs()
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      fail('UnifiedStateStore nowMs returned a non-finite value')
    }
    return now
  }

  /** Validate a task id for lookup, then return the stored task or throw a readable error. */
  private requireTask(rawId: unknown, operation: string): UnifiedTask {
    const id = requireString(rawId, `${operation} task id`, this.maxTaskIdLength)
    const task = this.tasks.get(id)
    if (task === undefined) fail(`Unknown task "${id}" in ${operation}`)
    return task
  }

  /** Whether every dependency of `task` currently exists and has status `done`. */
  private dependenciesDone(task: UnifiedTask): boolean {
    if (task.dependsOn === undefined) return true
    for (const dependencyId of task.dependsOn) {
      const dependency = this.tasks.get(dependencyId)
      if (dependency === undefined || dependency.status !== 'done') return false
    }
    return true
  }

  /**
   * Add a queued task after validating every field and the task capacity.
   * @param input - task fields to validate and store.
   * @returns a detached copy of the queued task.
   */
  addTask(input: AddTaskInput): UnifiedTask {
    const raw = requireRecord(input, 'addTask input')
    const id = requireString(raw.id, 'Task id', this.maxTaskIdLength)
    if (this.tasks.has(id)) fail(`Task "${id}" already exists`)
    if (this.tasks.size >= this.maxTasks) {
      fail(`Task store is at capacity (maxTasks=${this.maxTasks}); cancel or finish existing tasks before adding "${id}"`)
    }
    const title = requireString(raw.title, `Task "${id}" title`, this.maxTaskTitleLength)
    const priority = requirePriority(raw.priority, `Task "${id}" priority`)
    const createdBy = requireOrigin(raw.createdBy, `Task "${id}" createdBy`)
    const streamId = optionalString(raw.streamId, `Task "${id}" streamId`, this.maxTaskIdLength)
    const evidence = optionalString(raw.evidence, `Task "${id}" evidence`, this.maxTaskEvidenceLength)

    let dependsOn: readonly string[] | undefined
    if (raw.dependsOn !== undefined) {
      if (!Array.isArray(raw.dependsOn)) fail(`Task "${id}" dependsOn must be an array of task ids`)
      if (raw.dependsOn.length > this.maxTaskDependencies) {
        fail(`Task "${id}" dependsOn exceeds maximum count ${this.maxTaskDependencies} (got ${raw.dependsOn.length})`)
      }
      const seen = new Set<string>()
      const dependencies: string[] = []
      for (const dependency of raw.dependsOn) {
        const dependencyId = requireString(dependency, `Task "${id}" dependency id`, this.maxTaskIdLength)
        if (dependencyId === id) fail(`Task "${id}" cannot depend on itself`)
        if (seen.has(dependencyId)) fail(`Task "${id}" lists duplicate dependency "${dependencyId}"`)
        seen.add(dependencyId)
        dependencies.push(dependencyId)
      }
      dependsOn = dependencies
    }

    const now = this.currentTime()
    const task: UnifiedTask = {
      id,
      title,
      priority,
      status: 'queued',
      createdBy,
      ...(streamId !== undefined ? { streamId } : {}),
      ...(dependsOn !== undefined ? { dependsOn } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      createdAtMs: now,
      updatedAtMs: now,
      revision: 1,
    }
    this.tasks.set(id, task)
    this.revision += 1
    return copyTask(task)
  }

  /**
   * Make `id` the single active task; a previously active task returns to queued.
   * @param id - id of the task to activate.
   * @returns a detached copy of the active task.
   */
  activateTask(id: string): UnifiedTask {
    const task = this.requireTask(id, 'activateTask')
    if (task.status === 'done' || task.status === 'cancelled') {
      fail(`Task "${task.id}" is ${task.status} and cannot be activated`)
    }
    const now = this.currentTime()
    if (this.activeTaskId !== undefined && this.activeTaskId !== task.id) {
      const previous = this.tasks.get(this.activeTaskId)
      if (previous !== undefined && previous.status === 'active') {
        const queued: UnifiedTask = {
          ...previous,
          status: 'queued',
          updatedAtMs: now,
          revision: previous.revision + 1,
        }
        this.tasks.set(previous.id, queued)
      }
    }
    const base: UnifiedTask = task.status === 'blocked' ? omitBlockedReason(task) : task
    const active: UnifiedTask = {
      ...base,
      status: 'active',
      updatedAtMs: now,
      revision: task.revision + 1,
    }
    this.tasks.set(task.id, active)
    this.activeTaskId = task.id
    this.revision += 1
    return copyTask(active)
  }

  /**
   * Mark a non-terminal task done, optionally recording evidence, and clear it from active.
   * @param id - id of the task to complete.
   * @param evidence - optional verification evidence stored on the task.
   * @returns a detached copy of the completed task.
   */
  completeTask(id: string, evidence?: string): UnifiedTask {
    const task = this.requireTask(id, 'completeTask')
    if (task.status === 'done') fail(`Task "${task.id}" is already done`)
    if (task.status === 'cancelled') fail(`Task "${task.id}" was cancelled and cannot be completed`)
    const checkedEvidence = optionalString(evidence, `Task "${task.id}" evidence`, this.maxTaskEvidenceLength)
    const now = this.currentTime()
    const next: UnifiedTask = {
      ...omitBlockedReason(task),
      status: 'done',
      ...(checkedEvidence !== undefined ? { evidence: checkedEvidence } : {}),
      updatedAtMs: now,
      revision: task.revision + 1,
    }
    this.tasks.set(task.id, next)
    if (this.activeTaskId === task.id) this.activeTaskId = undefined
    this.revision += 1
    return copyTask(next)
  }

  /**
   * Mark a non-terminal task blocked with a readable reason and clear it from active.
   * @param id - id of the task to block.
   * @param reason - non-empty reason shown to the model.
   * @returns a detached copy of the blocked task.
   */
  blockTask(id: string, reason: string): UnifiedTask {
    const task = this.requireTask(id, 'blockTask')
    if (task.status === 'done' || task.status === 'cancelled') {
      fail(`Task "${task.id}" is ${task.status} and cannot be blocked`)
    }
    const blockedReason = requireString(reason, `Task "${task.id}" blockedReason`, this.maxBlockedReasonLength)
    const now = this.currentTime()
    const next: UnifiedTask = {
      ...omitBlockedReason(task),
      status: 'blocked',
      blockedReason,
      updatedAtMs: now,
      revision: task.revision + 1,
    }
    this.tasks.set(task.id, next)
    if (this.activeTaskId === task.id) this.activeTaskId = undefined
    this.revision += 1
    return copyTask(next)
  }

  /**
   * Cancel a non-terminal task and clear it from active.
   * @param id - id of the task to cancel.
   * @returns a detached copy of the cancelled task.
   */
  cancelTask(id: string): UnifiedTask {
    const task = this.requireTask(id, 'cancelTask')
    if (task.status === 'done') fail(`Task "${task.id}" is done and cannot be cancelled`)
    if (task.status === 'cancelled') fail(`Task "${task.id}" is already cancelled`)
    const now = this.currentTime()
    const next: UnifiedTask = {
      ...omitBlockedReason(task),
      status: 'cancelled',
      updatedAtMs: now,
      revision: task.revision + 1,
    }
    this.tasks.set(task.id, next)
    if (this.activeTaskId === task.id) this.activeTaskId = undefined
    this.revision += 1
    return copyTask(next)
  }

  /**
   * Select the highest-priority eligible queued task whose dependencies are all done, without mutating state.
   * @returns a detached copy of the next task, or undefined when none is eligible.
   */
  nextTask(): UnifiedTask | undefined {
    const candidates = [...this.tasks.values()]
      .filter(task => task.status === 'queued' && this.dependenciesDone(task))
      .sort(compareTasks)
    const best = candidates[0]
    if (best === undefined) return undefined
    return copyTask(best)
  }

  /**
   * Return a detached copy of one task, or undefined when the id is unknown.
   * @param id - id of the task to read.
   * @returns a detached task copy, or undefined when no task has that id.
   */
  getTask(id: string): UnifiedTask | undefined {
    const checkedId = requireString(id, 'getTask task id', this.maxTaskIdLength)
    const task = this.tasks.get(checkedId)
    if (task === undefined) return undefined
    return copyTask(task)
  }

  /**
   * Return detached copies of all tasks ordered by priority descending, then createdAtMs and id ascending.
   * @returns detached task copies in stable order.
   */
  listTasks(): readonly UnifiedTask[] {
    return [...this.tasks.values()].sort(compareTasks).map(copyTask)
  }

  /**
   * Insert or replace one notebook entry after validating key, value, kind, source, lengths, and capacity.
   * @param input - note fields to validate and store.
   * @returns a detached copy of the stored note.
   */
  setNote(input: SetNoteInput): NotebookEntry {
    const raw = requireRecord(input, 'setNote input')
    const key = requireString(raw.key, 'Note key', this.maxNoteKeyLength)
    const value = requireString(raw.value, `Note "${key}" value`, this.maxNoteValueLength)
    const kind = optionalNoteKind(raw.kind, `Note "${key}" kind`) ?? 'fact'
    const source = optionalNoteSource(raw.source, `Note "${key}" source`) ?? 'model'
    if (!this.notes.has(key) && this.notes.size >= this.maxNotes) {
      fail(`Notebook is at capacity (maxNotes=${this.maxNotes}); delete a note before adding "${key}"`)
    }
    const entry: NotebookEntry = {
      key,
      value,
      kind,
      source,
      updatedAtMs: this.currentTime(),
    }
    this.notes.set(key, entry)
    this.revision += 1
    return copyNote(entry)
  }

  /**
   * Append text to a note separated by a newline, creating the note when absent; overflow is rejected.
   * @param input - note key, appended text, and optional kind or source override.
   * @returns a detached copy of the updated note.
   */
  appendNote(input: AppendNoteInput): NotebookEntry {
    const raw = requireRecord(input, 'appendNote input')
    const key = requireString(raw.key, 'Note key', this.maxNoteKeyLength)
    const text = requireString(raw.text, `Note "${key}" text`, this.maxNoteValueLength)
    const requestedKind = optionalNoteKind(raw.kind, `Note "${key}" kind`)
    const requestedSource = optionalNoteSource(raw.source, `Note "${key}" source`)
    const existing = this.notes.get(key)
    if (existing === undefined && this.notes.size >= this.maxNotes) {
      fail(`Notebook is at capacity (maxNotes=${this.maxNotes}); delete a note before adding "${key}"`)
    }
    if (existing === undefined) {
      const entry: NotebookEntry = {
        key,
        value: text,
        kind: requestedKind ?? 'fact',
        source: requestedSource ?? 'model',
        updatedAtMs: this.currentTime(),
      }
      this.notes.set(key, entry)
      this.revision += 1
      return copyNote(entry)
    }
    const combined = `${existing.value}\n${text}`
    if (combined.length > this.maxNoteValueLength) {
      fail(`Note "${key}" would exceed maximum length ${this.maxNoteValueLength} (got ${combined.length})`)
    }
    const entry: NotebookEntry = {
      key,
      value: combined,
      kind: requestedKind ?? existing.kind,
      source: requestedSource ?? existing.source,
      updatedAtMs: this.currentTime(),
    }
    this.notes.set(key, entry)
    this.revision += 1
    return copyNote(entry)
  }

  /**
   * Delete a note by key; returns true when an entry existed and state changed.
   * @param key - non-empty note key.
   * @returns true when an entry was removed, false when the key was absent.
   */
  deleteNote(key: string): boolean {
    const checkedKey = requireString(key, 'Note key', this.maxNoteKeyLength)
    const deleted = this.notes.delete(checkedKey)
    if (deleted) this.revision += 1
    return deleted
  }

  /**
   * Return detached copies of all notebook entries sorted by key ascending.
   * @returns detached note copies.
   */
  listNotes(): readonly NotebookEntry[] {
    return [...this.notes.values()]
      .sort((a, b) => compareTaskIds(a.key, b.key))
      .map(copyNote)
  }

  /**
   * Append one event to either the safety or normal ring; safety events are never evicted by normal events.
   * @param input - event fields to validate and retain.
   * @returns a detached copy of the stored event.
   */
  appendEvent(input: AppendEventInput): WorldEventEntry {
    const raw = requireRecord(input, 'appendEvent input')
    const actor = requireEventActor(raw.actor, 'Event actor')
    const kind = requireString(raw.kind, 'Event kind', this.maxEventKindLength)
    const summary = requireString(raw.summary, 'Event summary', this.maxEventSummaryLength)
    let id: string
    if (raw.id === undefined) {
      do {
        this.eventCounter += 1
        id = `event-${this.eventCounter}`
      } while (this.hasEventId(id))
    } else {
      id = requireString(raw.id, 'Event id', this.maxEventIdLength)
    }
    let tMs: number
    if (raw.tMs === undefined) {
      tMs = this.currentTime()
    } else {
      tMs = requireFiniteNumber(raw.tMs, 'Event tMs')
      if (tMs < 0) fail(`Event tMs must be non-negative (got ${tMs})`)
    }
    const taskId = optionalString(raw.taskId, 'Event taskId', this.maxTaskIdLength)
    let epoch: number | undefined
    if (raw.epoch !== undefined) epoch = requireFiniteNumber(raw.epoch, 'Event epoch')
    const outcome = optionalString(raw.outcome, 'Event outcome', this.maxEventOutcomeLength)

    const entry: WorldEventEntry = {
      id,
      tMs,
      actor,
      kind,
      summary,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(epoch !== undefined ? { epoch } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
    }
    const stored: StoredEvent = { entry, seq: this.eventSeq }
    this.eventSeq += 1
    if (isSafetyEvent(actor, kind)) {
      this.safeEvents.push(stored)
      while (this.safeEvents.length > this.maxSafeEvents) this.safeEvents.shift()
    } else {
      this.normalEvents.push(stored)
      while (this.normalEvents.length > this.maxEvents) this.normalEvents.shift()
    }
    this.revision += 1
    return copyEvent(entry)
  }

  /** Whether a generated id is currently retained so generated ids stay unique. */
  private hasEventId(id: string): boolean {
    return this.normalEvents.some(item => item.entry.id === id)
      || this.safeEvents.some(item => item.entry.id === id)
  }

  /**
   * Return detached copies of all retained events ordered by tMs ascending, then insertion order.
   * @returns detached event copies in chronological order.
   */
  listEvents(): readonly WorldEventEntry[] {
    const all = [...this.normalEvents, ...this.safeEvents]
    all.sort((a, b) => {
      if (a.entry.tMs !== b.entry.tMs) return a.entry.tMs - b.entry.tMs
      return a.seq - b.seq
    })
    return all.map(item => copyEvent(item.entry))
  }

  /**
   * Return a fully detached snapshot of revision, active task id, tasks, notes, and events.
   * @returns a copied snapshot that cannot mutate internal state.
   */
  snapshot(): UnifiedStateSnapshot {
    return {
      revision: this.revision,
      activeTaskId: this.activeTaskId,
      tasks: this.listTasks(),
      notes: this.listNotes(),
      events: this.listEvents(),
    }
  }

  /**
   * Return the next incremental prompt state delta and advance the diff cursor.
   * The first call (and any call with `full: true`) returns the complete snapshot via
   * {@link formatForPrompt}; later calls return only task, notebook, active-task, and event
   * changes since the previous call, or `[STATE DIFF]\n(none)` when nothing changed.
   * @param options - `full: true` forces a complete snapshot and resets the diff baseline;
   *   omitted or `full: false` returns the incremental delta.
   * @returns model-readable state text for the next observation.
   */
  consumeStateDiff(options: { readonly full?: boolean } = {}): string {
    if (!this.stateDiffPrimed || options.full === true) {
      this.recordStateBaseline()
      return this.formatForPrompt()
    }
    const lines: string[] = ['[STATE DIFF]']
    if (this.activeTaskId !== this.previousActiveTaskId) {
      lines.push(`active_task: ${this.activeTaskId === undefined ? 'none' : inlineText(this.activeTaskId)}`)
    }
    const addedTasks: string[] = []
    const changedTasks: string[] = []
    for (const task of this.listTasks()) {
      const line = formatTaskLine(task)
      const previous = this.previousTaskLines.get(task.id)
      if (previous === undefined) addedTasks.push(line)
      else if (previous !== line) changedTasks.push(line)
    }
    if (addedTasks.length > 0) {
      lines.push('tasks_added')
      lines.push(...addedTasks)
    }
    if (changedTasks.length > 0) {
      lines.push('tasks_changed')
      lines.push(...changedTasks)
    }
    const currentTaskIds = new Set(this.tasks.keys())
    const removedTasks = [...this.previousTaskLines.keys()].filter(id => !currentTaskIds.has(id))
    if (removedTasks.length > 0) lines.push(`tasks_removed: ${removedTasks.map(inlineText).join(', ')}`)

    const setNotes: string[] = []
    for (const note of this.listNotes()) {
      const line = formatNoteLine(note)
      if (this.previousNoteLines.get(note.key) !== line) setNotes.push(line)
    }
    if (setNotes.length > 0) {
      lines.push('notes_set')
      lines.push(...setNotes)
    }
    const currentNoteKeys = new Set(this.notes.keys())
    const deletedNotes = [...this.previousNoteLines.keys()].filter(key => !currentNoteKeys.has(key))
    if (deletedNotes.length > 0) lines.push(`notes_deleted: ${deletedNotes.map(inlineText).join(', ')}`)

    const events = this.listEvents()
    const recentEvents = events.length > this.maxPromptEvents ? events.slice(events.length - this.maxPromptEvents) : events
    const newEvents: string[] = []
    for (const event of recentEvents) {
      if (!this.previousEventLines.has(event.id)) newEvents.push(formatEventLine(event))
    }
    if (newEvents.length > 0) {
      lines.push('events')
      lines.push(...newEvents)
    }
    this.recordStateBaseline()
    if (lines.length === 1) lines.push('(none)')
    return lines.join('\n')
  }

  private recordStateBaseline(): void {
    this.stateDiffPrimed = true
    this.previousActiveTaskId = this.activeTaskId
    this.previousTaskLines.clear()
    for (const task of this.listTasks()) this.previousTaskLines.set(task.id, formatTaskLine(task))
    this.previousNoteLines.clear()
    for (const note of this.listNotes()) this.previousNoteLines.set(note.key, formatNoteLine(note))
    this.previousEventLines.clear()
    for (const event of this.listEvents()) this.previousEventLines.set(event.id, formatEventLine(event))
  }

  /**
   * Render compact, stable, model-readable state sections with unverified hypotheses and event actors marked.
   * @returns prompt text containing ACTIVE TASK, TASKS, NOTEBOOK, and RECENT EVENTS.
   */
  formatForPrompt(): string {
    const lines: string[] = []
    lines.push('ACTIVE TASK')
    const active = this.activeTaskId === undefined ? undefined : this.tasks.get(this.activeTaskId)
    if (active === undefined) {
      lines.push('- none')
    } else {
      lines.push(formatTaskLine(active))
    }
    lines.push('TASKS')
    const tasks = this.listTasks()
    if (tasks.length === 0) {
      lines.push('- none')
    } else {
      for (const task of tasks) lines.push(formatTaskLine(task))
    }
    lines.push('NOTEBOOK')
    const notes = this.listNotes()
    if (notes.length === 0) {
      lines.push('- none')
    } else {
      for (const note of notes) lines.push(formatNoteLine(note))
    }
    lines.push('RECENT EVENTS')
    const events = this.listEvents()
    const recent = events.length > this.maxPromptEvents ? events.slice(events.length - this.maxPromptEvents) : events
    if (recent.length === 0) {
      lines.push('- none')
    } else {
      for (const event of recent) lines.push(formatEventLine(event))
    }
    return lines.join('\n')
  }
}
