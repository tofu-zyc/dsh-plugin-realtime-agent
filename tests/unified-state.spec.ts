import { describe, expect, it } from 'vitest'
import {
  UnifiedStateError,
  UnifiedStateStore,
  type NotebookEntry,
  type UnifiedTask,
  type WorldEventEntry,
} from '../src/unified-state.ts'

function makeStore(options: ConstructorParameters<typeof UnifiedStateStore>[0] = {}): {
  store: UnifiedStateStore
  setNow: (value: number) => void
  tick: (step?: number) => number
} {
  let now = 1_000
  const store = new UnifiedStateStore({
    ...options,
    nowMs: () => now,
  })
  return {
    store,
    setNow: (value: number) => {
      now = value
    },
    tick: (step = 10) => {
      now += step
      return now
    },
  }
}

describe('UnifiedStateStore tasks', () => {
  it('selects nextTask by priority descending with createdAtMs and id stable tie-breaks', () => {
    const { store, setNow, tick } = makeStore()

    setNow(100)
    store.addTask({ id: 'b', title: 'same time b', priority: 50, createdBy: 'user' })
    store.addTask({ id: 'a', title: 'same time a', priority: 50, createdBy: 'user' })

    tick()
    store.addTask({ id: 'early', title: 'earlier lower', priority: 50, createdBy: 'model' })

    tick()
    store.addTask({ id: 'top', title: 'highest priority', priority: 90, createdBy: 'runtime' })

    expect(store.nextTask()?.id).toBe('top')
    store.completeTask('top')
    expect(store.nextTask()?.id).toBe('a')

    store.completeTask('a')
    expect(store.nextTask()?.id).toBe('b')

    store.completeTask('b')
    expect(store.nextTask()?.id).toBe('early')
  })

  it('only selects queued tasks whose dependencies are all done', () => {
    const { store } = makeStore()
    store.addTask({ id: 'dep', title: 'dependency', priority: 10, createdBy: 'user' })
    store.addTask({ id: 'follower', title: 'follower', priority: 95, createdBy: 'model', dependsOn: ['dep'] })
    store.addTask({ id: 'orphan', title: 'unknown dep', priority: 99, createdBy: 'model', dependsOn: ['missing'] })

    expect(store.nextTask()?.id).toBe('dep')
    store.completeTask('dep')
    expect(store.nextTask()?.id).toBe('follower')

    store.completeTask('follower')
    expect(store.nextTask()).toBeUndefined()
  })

  it('keeps a single active task and requeues the previous active task', () => {
    const { store, tick } = makeStore()
    store.addTask({ id: 'one', title: 'one', priority: 20, createdBy: 'user' })
    store.addTask({ id: 'two', title: 'two', priority: 30, createdBy: 'user' })

    store.activateTask('one')
    expect(store.snapshot().activeTaskId).toBe('one')

    tick()
    const switched = store.activateTask('two')
    expect(switched.status).toBe('active')
    expect(store.snapshot().activeTaskId).toBe('two')
    const old = store.getTask('one')
    expect(old?.status).toBe('queued')
    expect(old?.revision).toBe(3)
    expect(old?.updatedAtMs).toBe(1_010)

    const activeTasks = store.listTasks().filter(task => task.status === 'active')
    expect(activeTasks).toHaveLength(1)

    store.completeTask('two', 'verified on screen')
    expect(store.snapshot().activeTaskId).toBeUndefined()
    expect(store.getTask('two')?.evidence).toBe('verified on screen')
  })

  it('clears active on block and cancel, and activating blocked clears the reason', () => {
    const { store } = makeStore()
    store.addTask({ id: 'task', title: 'task', priority: 50, createdBy: 'model' })
    store.activateTask('task')
    store.blockTask('task', 'waiting for dialog')
    expect(store.snapshot().activeTaskId).toBeUndefined()
    expect(store.getTask('task')?.blockedReason).toBe('waiting for dialog')

    const reactivated = store.activateTask('task')
    expect(reactivated.status).toBe('active')
    expect(reactivated.blockedReason).toBeUndefined()

    store.cancelTask('task')
    expect(store.snapshot().activeTaskId).toBeUndefined()
    expect(store.getTask('task')?.status).toBe('cancelled')
  })

  it('increments global and task revisions monotonically on accepted mutations only', () => {
    const { store } = makeStore()
    expect(store.snapshot().revision).toBe(0)

    const added = store.addTask({ id: 't1', title: 'task one', priority: 40, createdBy: 'user' })
    expect(added.revision).toBe(1)
    expect(store.snapshot().revision).toBe(1)

    const afterNote = store.setNote({ key: 'k', value: 'v', kind: 'fact', source: 'user' })
    expect(afterNote.key).toBe('k')
    expect(store.snapshot().revision).toBe(2)

    const afterEvent = store.appendEvent({ actor: 'environment', kind: 'screen', summary: 'changed' })
    expect(afterEvent.id).toBe('event-1')
    expect(store.snapshot().revision).toBe(3)

    const beforeReads = store.snapshot().revision
    store.nextTask()
    store.getTask('t1')
    store.listTasks()
    store.listNotes()
    store.listEvents()
    store.snapshot()
    expect(store.snapshot().revision).toBe(beforeReads)

    const beforeFailure = store.snapshot().revision
    expect(() => store.addTask({ id: 't1', title: 'dup', priority: 1, createdBy: 'user' })).toThrow(UnifiedStateError)
    expect(() => store.setNote({ key: ' ', value: 'v' })).toThrow(/must not be empty/)
    expect(() => store.deleteNote('missing')).not.toThrow()
    expect(store.snapshot().revision).toBe(beforeFailure)

    store.activateTask('t1')
    expect(store.getTask('t1')?.revision).toBe(2)
    expect(store.snapshot().revision).toBe(beforeFailure + 1)

    expect(store.deleteNote('k')).toBe(true)
    expect(store.snapshot().revision).toBe(beforeFailure + 2)
    expect(store.deleteNote('k')).toBe(false)
    expect(store.snapshot().revision).toBe(beforeFailure + 2)
  })

  it('rejects invalid task inputs with readable errors', () => {
    const { store } = makeStore({ maxTaskTitleLength: 5, maxTaskIdLength: 4 })
    expect(() => store.addTask({ id: '', title: 'ok', priority: 1, createdBy: 'user' })).toThrow(/Task id must not be empty/)
    expect(() => store.addTask({ id: 'longer', title: 'ok', priority: 1, createdBy: 'user' })).toThrow(/exceeds maximum length 4/)
    expect(() => store.addTask({ id: 'a', title: '   ', priority: 1, createdBy: 'user' })).toThrow(/must not be empty/)
    expect(() => store.addTask({ id: 'a', title: 'toolong', priority: 1, createdBy: 'user' })).toThrow(/exceeds maximum length 5/)
    expect(() => store.addTask({ id: 'a', title: 'ok', priority: -1, createdBy: 'user' })).toThrow(/between 0 and 100/)
    expect(() => store.addTask({ id: 'a', title: 'ok', priority: 101, createdBy: 'user' })).toThrow(/between 0 and 100/)
    expect(() => store.addTask({ id: 'a', title: 'ok', priority: Number.NaN, createdBy: 'user' })).toThrow(/finite number/)
    expect(() => store.addTask({ id: 'a', title: 'ok', priority: 1, createdBy: 'bogus' as never })).toThrow(/createdBy must be one of/)
    expect(() => store.addTask({ id: 'a', title: 'ok', priority: 1, createdBy: 'user', dependsOn: ['a'] })).toThrow(/cannot depend on itself/)
    expect(() => store.addTask({ id: 'a', title: 'ok', priority: 1, createdBy: 'user', dependsOn: 'b' as never })).toThrow(/must be an array/)
    expect(() => store.addTask(null as never)).toThrow(/must be an object/)

    store.addTask({ id: 'a', title: 'ok', priority: 1, createdBy: 'user' })
    expect(() => store.activateTask('miss')).toThrow(/Unknown task "miss"/)
    expect(() => store.completeTask('miss')).toThrow(/Unknown task "miss"/)
    expect(() => store.blockTask('a', ' ')).toThrow(/must not be empty/)

    store.cancelTask('a')
    expect(() => store.activateTask('a')).toThrow(/cannot be activated/)
    expect(() => store.completeTask('a')).toThrow(/cannot be completed/)
    expect(() => store.blockTask('a', 'reason')).toThrow(/cannot be blocked/)
  })

  it('enforces task capacity without silent loss', () => {
    const { store } = makeStore({ maxTasks: 2 })
    store.addTask({ id: 'a', title: 'a', priority: 1, createdBy: 'user' })
    store.addTask({ id: 'b', title: 'b', priority: 1, createdBy: 'user' })
    expect(() => store.addTask({ id: 'c', title: 'c', priority: 1, createdBy: 'user' })).toThrow(/maxTasks=2/)
    expect(store.listTasks()).toHaveLength(2)
  })
})

describe('UnifiedStateStore snapshots', () => {
  it('isolates internal state from snapshot, list, and get copies', () => {
    const { store } = makeStore()
    store.addTask({ id: 'dep', title: 'dep', priority: 10, createdBy: 'user' })
    store.addTask({ id: 'main', title: 'main', priority: 20, createdBy: 'user', dependsOn: ['dep'] })
    store.setNote({ key: 'fact', value: 'value', kind: 'fact', source: 'user' })
    store.appendEvent({ actor: 'human', kind: 'emergency', summary: 'stop' })

    const snap = store.snapshot()
    const mutableSnap = snap as {
      revision: number
      activeTaskId: string | undefined
      tasks: UnifiedTask[]
      notes: NotebookEntry[]
      events: WorldEventEntry[]
    }
    mutableSnap.revision = 999
    mutableSnap.activeTaskId = 'main'
    const task = mutableSnap.tasks[0]
    if (task === undefined) throw new Error('missing task')
    ;(task as { title: string }).title = 'hacked'
    ;(task.dependsOn! as string[]).push('extra')
    mutableSnap.tasks.push({ ...task, id: 'injected' })
    ;(mutableSnap.notes[0] as { value: string }).value = 'hacked'
    mutableSnap.notes.length = 0
    ;(mutableSnap.events[0] as { summary: string }).summary = 'hacked'
    mutableSnap.events.length = 0

    const fresh = store.snapshot()
    expect(fresh.revision).toBe(4)
    expect(fresh.activeTaskId).toBeUndefined()
    expect(fresh.tasks.map(item => item.id)).toEqual(['main', 'dep'])
    expect(store.getTask('main')?.title).toBe('main')
    expect(store.getTask('main')?.dependsOn).toEqual(['dep'])
    expect(fresh.notes).toHaveLength(1)
    expect(fresh.notes[0]?.value).toBe('value')
    expect(fresh.events).toHaveLength(1)
    expect(fresh.events[0]?.summary).toBe('stop')

    const got = store.getTask('main')
    if (got === undefined) throw new Error('missing task')
    ;(got as { title: string }).title = 'hacked'
    ;(got.dependsOn as string[]).push('extra')
    expect(store.getTask('main')?.title).toBe('main')
    expect(store.getTask('main')?.dependsOn).toEqual(['dep'])

    const listed = store.listTasks()
    ;(listed[0] as { title: string }).title = 'hacked'
    expect(store.getTask('main')?.title).toBe('main')

    store.deleteNote('fact')
    const note = store.setNote({ key: 'n', value: 'v' })
    ;(note as { value: string }).value = 'hacked'
    expect(store.listNotes()[0]?.value).toBe('v')
  })

  it('keeps separate store instances isolated and exposes no clear operation', () => {
    const first = makeStore()
    const second = makeStore()
    first.store.addTask({ id: 'a', title: 'a', priority: 1, createdBy: 'user' })
    first.store.setNote({ key: 'k', value: 'v' })
    expect(second.store.listTasks()).toHaveLength(0)
    expect(second.store.listNotes()).toHaveLength(0)
    expect(second.store.snapshot().revision).toBe(0)
    expect('clear' in first.store).toBe(false)
  })
})

describe('UnifiedStateStore notebook', () => {
  it('validates keys and values and rejects capacity or length overflow explicitly', () => {
    const { store } = makeStore({ maxNotes: 2, maxNoteKeyLength: 4, maxNoteValueLength: 10 })
    expect(() => store.setNote({ key: '', value: 'v' })).toThrow(/Note key must not be empty/)
    expect(() => store.setNote({ key: '12345', value: 'v' })).toThrow(/exceeds maximum length 4/)
    expect(() => store.setNote({ key: 'k', value: '  ' })).toThrow(/must not be empty/)
    expect(() => store.setNote({ key: 'k', value: '12345678901' })).toThrow(/exceeds maximum length 10/)
    expect(() => store.setNote({ key: 'k', value: 'v', kind: 'rumor' as never })).toThrow(/kind must be one of/)
    expect(() => store.setNote({ key: 'k', value: 'v', source: 'robot' as never })).toThrow(/source must be one of/)

    store.setNote({ key: 'a', value: 'one', kind: 'fact', source: 'user' })
    store.setNote({ key: 'b', value: 'two', kind: 'constraint', source: 'model' })
    expect(() => store.setNote({ key: 'c', value: 'three' })).toThrow(/Notebook is at capacity \(maxNotes=2\)/)
    expect(store.listNotes()).toHaveLength(2)

    const updated = store.setNote({ key: 'a', value: 'updated', kind: 'checkpoint', source: 'runtime' })
    expect(updated).toEqual({ key: 'a', value: 'updated', kind: 'checkpoint', source: 'runtime', updatedAtMs: 1_000 })
    expect(() => store.appendNote({ key: 'c', text: 'new' })).toThrow(/Notebook is at capacity/)

    store.appendNote({ key: 'b', text: 'more', kind: 'skill', source: 'user' })
    expect(store.listNotes().find(note => note.key === 'b')).toMatchObject({
      value: 'two\nmore',
      kind: 'skill',
      source: 'user',
    })

    const before = store.listNotes().find(note => note.key === 'a')?.value
    expect(() => store.appendNote({ key: 'a', text: '123456' })).toThrow(/would exceed maximum length 10/)
    expect(store.listNotes().find(note => note.key === 'a')?.value).toBe(before)

    store.deleteNote('a')
    expect(() => store.setNote({ key: 'c', value: 'now fits' })).not.toThrow()
    expect(store.listNotes().map(note => note.key)).toEqual(['b', 'c'])
  })

  it('appends to a missing key by creating a fact entry and validates append text', () => {
    const { store } = makeStore()
    const entry = store.appendNote({ key: 'log', text: 'step one' })
    expect(entry).toMatchObject({ key: 'log', value: 'step one', kind: 'fact', source: 'model' })
    expect(() => store.appendNote({ key: 'log', text: ' ' })).toThrow(/must not be empty/)
  })
})

describe('UnifiedStateStore events', () => {
  it('preserves human and user safety events when normal environment events overflow', () => {
    const { store } = makeStore({ maxEvents: 2, maxSafeEvents: 2 })
    store.appendEvent({ id: 'human-1', tMs: 100, actor: 'human', kind: 'safety', summary: 'user pressed stop' })
    store.appendEvent({ id: 'user-1', tMs: 200, actor: 'user', kind: 'instruction', summary: 'do not close editor' })

    for (let index = 0; index < 10; index += 1) {
      store.appendEvent({
        id: `env-${index}`,
        tMs: 300 + index,
        actor: 'environment',
        kind: 'screen',
        summary: `change ${index}`,
      })
    }

    const events = store.listEvents()
    expect(events).toHaveLength(4)
    expect(events.map(event => event.id)).toEqual(['human-1', 'user-1', 'env-8', 'env-9'])
    expect(events.some(event => event.id === 'human-1')).toBe(true)
    expect(events.some(event => event.id === 'user-1')).toBe(true)
  })

  it('treats emergency kinds as safe events with their own capacity', () => {
    const { store } = makeStore({ maxEvents: 1, maxSafeEvents: 2 })
    store.appendEvent({ id: 'human', tMs: 10, actor: 'human', kind: 'note', summary: 'human note' })
    store.appendEvent({ id: 'stop', tMs: 20, actor: 'model', kind: 'EMERGENCY-stop', summary: 'halt action' })
    store.appendEvent({ id: 'env-1', tMs: 30, actor: 'environment', kind: 'window', summary: 'opened' })
    store.appendEvent({ id: 'env-2', tMs: 40, actor: 'environment', kind: 'window', summary: 'closed' })

    expect(store.listEvents().map(event => event.id)).toEqual(['human', 'stop', 'env-2'])

    store.appendEvent({ id: 'stop-2', tMs: 50, actor: 'model', kind: 'emergency', summary: 'second halt' })
    expect(store.listEvents().map(event => event.id)).toEqual(['stop', 'env-2', 'stop-2'])
  })

  it('returns events in chronological order and rejects invalid event input', () => {
    const { store } = makeStore()
    store.appendEvent({ id: 'late', tMs: 500, actor: 'runtime', kind: 'tick', summary: 'late' })
    store.appendEvent({ id: 'early', tMs: 100, actor: 'runtime', kind: 'tick', summary: 'early' })
    store.appendEvent({ id: 'middle', tMs: 300, actor: 'runtime', kind: 'tick', summary: 'middle' })

    expect(store.listEvents().map(event => event.id)).toEqual(['early', 'middle', 'late'])

    expect(() => store.appendEvent({ actor: 'alien' as never, kind: 'x', summary: 's' })).toThrow(/actor must be one of/)
    expect(() => store.appendEvent({ actor: 'runtime', kind: '', summary: 's' })).toThrow(/must not be empty/)
    expect(() => store.appendEvent({ actor: 'runtime', kind: 'k', summary: ' ' })).toThrow(/must not be empty/)
    expect(() => store.appendEvent({ actor: 'runtime', kind: 'k', summary: 's', tMs: -1 })).toThrow(/non-negative/)
    expect(() => store.appendEvent({ actor: 'runtime', kind: 'k', summary: 's', epoch: Number.POSITIVE_INFINITY })).toThrow(/finite number/)
  })
})

describe('UnifiedStateStore prompt formatting', () => {
  it('renders stable sections distinguishing facts from unverified hypotheses and naming event actors', () => {
    const { store } = makeStore()
    store.addTask({ id: 'inspect', title: 'Inspect dialog', priority: 70, createdBy: 'user', streamId: 'main' })
    store.activateTask('inspect')
    store.setNote({ key: 'os', value: 'Windows 11', kind: 'fact', source: 'user' })
    store.setNote({ key: 'dialog', value: 'maybe a save dialog', kind: 'hypothesis', source: 'model' })
    store.setNote({ key: 'risk', value: 'unsaved file', kind: 'constraint', source: 'runtime' })
    store.appendEvent({ tMs: 1200, actor: 'environment', kind: 'screen', summary: 'window changed', taskId: 'inspect' })
    store.appendEvent({ tMs: 1300, actor: 'human', kind: 'safety', summary: 'user said stop', outcome: 'acknowledged' })

    const prompt = store.formatForPrompt()
    expect(prompt).toContain('ACTIVE TASK')
    expect(prompt).toContain('TASKS')
    expect(prompt).toContain('NOTEBOOK')
    expect(prompt).toContain('RECENT EVENTS')
    expect(prompt).toContain('- [fact] os: Windows 11 | source=user')
    expect(prompt).toContain('- [UNVERIFIED hypothesis] dialog: maybe a save dialog | source=model')
    expect(prompt).not.toContain('- [fact] dialog:')
    expect(prompt).toContain('actor=environment')
    expect(prompt).toContain('actor=human')
    expect(prompt).toContain('task=inspect')
    expect(prompt).toContain('outcome=acknowledged')
    expect(prompt).toContain('status=active')
    expect(prompt).toContain('stream=main')

    const environmentIndex = prompt.indexOf('actor=environment')
    const humanIndex = prompt.indexOf('actor=human')
    expect(environmentIndex).toBeLessThan(humanIndex)
    expect(store.formatForPrompt()).toBe(prompt)
  })

  it('shows none placeholders for empty state and keeps only recent events in the prompt', () => {
    const empty = makeStore().store
    const emptyPrompt = empty.formatForPrompt()
    expect(emptyPrompt).toBe([
      'ACTIVE TASK',
      '- none',
      'TASKS',
      '- none',
      'NOTEBOOK',
      '- none',
      'RECENT EVENTS',
      '- none',
    ].join('\n'))

    const { store } = makeStore({ maxPromptEvents: 2 })
    for (let index = 0; index < 5; index += 1) {
      store.appendEvent({ id: `e${index}`, tMs: index, actor: 'runtime', kind: 'tick', summary: `event ${index}` })
    }
    const prompt = store.formatForPrompt()
    expect(prompt).not.toContain('event 2')
    expect(prompt).toContain('event 3')
    expect(prompt).toContain('event 4')
  })

  it('returns a full snapshot once and then only incremental state diffs', () => {
    const { store, tick } = makeStore()
    store.addTask({ id: 't1', title: 'Open report', priority: 50, createdBy: 'user' })
    const initial = store.consumeStateDiff()
    expect(initial).toContain('ACTIVE TASK')
    expect(initial).toContain('TASKS')
    expect(initial).toContain('Open report')
    expect(store.consumeStateDiff()).toBe('[STATE DIFF]\n(none)')

    tick()
    store.activateTask('t1')
    store.setNote({ key: 'goal', value: 'preview ready', kind: 'fact', source: 'model' })
    store.appendEvent({ actor: 'environment', kind: 'screen', summary: 'report ready' })
    const delta = store.consumeStateDiff()
    expect(delta).toContain('[STATE DIFF]')
    expect(delta).toContain('active_task: t1')
    expect(delta).toContain('tasks_changed')
    expect(delta).toContain('Open report')
    expect(delta).toContain('notes_set')
    expect(delta).toContain('preview ready')
    expect(delta).toContain('events')
    expect(delta).toContain('report ready')
    expect(delta).not.toContain('ACTIVE TASK')
    expect(store.consumeStateDiff()).toBe('[STATE DIFF]\n(none)')

    store.deleteNote('goal')
    expect(store.consumeStateDiff()).toContain('notes_deleted: goal')
    expect(store.consumeStateDiff({ full: true })).toContain('ACTIVE TASK')
  })

  it('rejects invalid option values', () => {
    expect(() => new UnifiedStateStore({ maxTasks: 0 })).toThrow(/maxTasks must be a positive integer/)
    expect(() => new UnifiedStateStore({ maxNotes: 1.5 })).toThrow(/maxNotes must be a positive integer/)
    expect(() => new UnifiedStateStore({ nowMs: 123 as never })).toThrow(/nowMs must be a function/)
  })
})
