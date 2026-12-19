/**
 * Generic speculative-plan state for the duplex realtime agent.
 *
 * While the user is still typing or speaking, the model can create a plan, record
 * assumptions and missing information, and store concrete reusable preparation
 * results (queries, paths, window ids, parameters). The runtime owns plan lifecycle,
 * revisions, invalidation on intent changes, bounded history and prompt projection.
 * Nothing here is task-specific: plan contents are model-authored artifacts.
 *
 * @module @deepseek-ai/dsh-realtime-agent/speculative-plan
 */

/** Lifecycle status of one speculative plan. */
export type SpeculativePlanStatus = 'hypothesis' | 'preparing' | 'prepared' | 'dispatched' | 'verified' | 'cancelled' | 'failed'

/** One prepared step with its reusable artifact and dependency metadata. */
export interface PreparedStep {
  readonly id: string
  /** Short identifier / goal of this prepared step. */
  readonly goal: string
  /** Concrete reusable result (query, path, window id, parameter value). */
  readonly artifact: string
  /** Inputs this artifact depends on; a parameter revision invalidates it. */
  readonly dependsOnInputs: readonly string[]
  /** Environment facts this artifact depends on. */
  readonly dependsOnEnvironment: readonly string[]
  readonly preconditions: readonly string[]
  /** Expected observable result once executed. */
  readonly expectedResult: string
  /** True when executing the step would change external state. */
  readonly externalSideEffect: boolean
  /** Whether deterministic execution may run this step without confirmation. */
  readonly executableAllowed: boolean
  /** Whether the artifact may be reused after the user revises parameters. */
  readonly reusableAfterChange: boolean
  readonly createdAtMs: number
  readonly revision: number
}

/** One bounded speculative plan owned by the runtime. */
export interface SpeculativePlan {
  readonly planId: string
  readonly intentEpoch: number
  readonly revision: number
  readonly goal: string
  readonly assumptions: readonly string[]
  readonly confirmedFacts: readonly string[]
  readonly missingInformation: readonly string[]
  readonly preparedSteps: readonly PreparedStep[]
  readonly reusableContext: readonly string[]
  readonly nextStep?: string
  readonly status: SpeculativePlanStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly expiresAt: number
  readonly cancelReason?: string
}

/** Construction options for {@link SpeculativePlanStore}. */
export interface SpeculativePlanStoreOptions {
  readonly nowMs?: () => number
  /** Maximum retained plans including archived ones. Default 6. */
  readonly maxRetained?: number
  /** Maximum steps per plan. Default 12. */
  readonly maxSteps?: number
  /** Maximum assumptions/facts/missing/context entries per list. Default 12. */
  readonly maxItems?: number
  /** Plan lifetime in ms; expired plans are discarded. Default 180000. */
  readonly ttlMs?: number
}

interface MutablePlan {
  planId: string
  intentEpoch: number
  revision: number
  goal: string
  assumptions: string[]
  confirmedFacts: string[]
  missingInformation: string[]
  preparedSteps: PreparedStep[]
  reusableContext: string[]
  nextStep?: string
  status: SpeculativePlanStatus
  createdAt: number
  updatedAt: number
  expiresAt: number
  cancelReason?: string
}

/** Result of applying a parameter revision to the active plan. */
export interface RevisionApplyResult {
  readonly changed: boolean
  readonly retained: number
  readonly invalidated: number
}

function tokenizeForMatch(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens = new Set<string>()
  for (const match of lower.matchAll(/[a-z0-9]{2,}/g)) tokens.add(match[0])
  const cjk = lower.replace(/[^\u4e00-\u9fff]/g, '')
  for (let index = 0; index + 1 < cjk.length; index += 1) tokens.add(cjk.slice(index, index + 2))
  return [...tokens]
}

function detachPlan(plan: MutablePlan): SpeculativePlan {
  return {
    planId: plan.planId,
    intentEpoch: plan.intentEpoch,
    revision: plan.revision,
    goal: plan.goal,
    assumptions: [...plan.assumptions],
    confirmedFacts: [...plan.confirmedFacts],
    missingInformation: [...plan.missingInformation],
    preparedSteps: plan.preparedSteps.map(step => ({ ...step, dependsOnInputs: [...step.dependsOnInputs], dependsOnEnvironment: [...step.dependsOnEnvironment], preconditions: [...step.preconditions] })),
    reusableContext: [...plan.reusableContext],
    ...plan.nextStep !== undefined ? { nextStep: plan.nextStep } : {},
    status: plan.status,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    expiresAt: plan.expiresAt,
    ...plan.cancelReason !== undefined ? { cancelReason: plan.cancelReason } : {},
  }
}

function pushBounded(list: string[], value: string, maxItems: number): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  const existing = list.indexOf(trimmed)
  if (existing >= 0) {
    list.splice(existing, 1)
    list.push(trimmed)
    return false
  }
  list.push(trimmed)
  while (list.length > maxItems) list.shift()
  return true
}

/**
 * Bounded in-memory store for one active speculative plan plus a short archive.
 */
export class SpeculativePlanStore {
  private readonly nowMs: () => number
  private readonly maxRetained: number
  private readonly maxSteps: number
  private readonly maxItems: number
  private readonly ttlMs: number
  private readonly plans: MutablePlan[] = []
  private planSeq = 0
  private stepSeq = 0
  private activePlanId: string | undefined
  private lastChangeSeq = 0

  constructor(options: SpeculativePlanStoreOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.maxRetained = options.maxRetained ?? 6
    this.maxSteps = options.maxSteps ?? 12
    this.maxItems = options.maxItems ?? 12
    this.ttlMs = options.ttlMs ?? 180_000
  }

  private expire(): void {
    const now = this.nowMs()
    for (const plan of this.plans) {
      if (plan.status !== 'cancelled' && plan.status !== 'failed' && plan.expiresAt <= now) {
        plan.status = 'cancelled'
        plan.cancelReason = 'expired'
        plan.updatedAt = now
        if (this.activePlanId === plan.planId) this.activePlanId = undefined
      }
    }
  }

  private activeMutable(): MutablePlan | undefined {
    this.expire()
    if (this.activePlanId === undefined) return undefined
    return this.plans.find(plan => plan.planId === this.activePlanId)
  }

  private touch(plan: MutablePlan): void {
    plan.updatedAt = this.nowMs()
    plan.expiresAt = plan.updatedAt + this.ttlMs
    this.lastChangeSeq += 1
  }

  private trimArchived(): void {
    while (this.plans.length > this.maxRetained) {
      const index = this.plans.findIndex(plan => plan.planId !== this.activePlanId)
      if (index < 0) break
      this.plans.splice(index, 1)
    }
  }

  /** Create a new active plan, cancelling any previous active plan. */
  create(goal: string, context: { readonly intentEpoch: number; readonly revision: number }): SpeculativePlan {
    const previous = this.activeMutable()
    if (previous !== undefined) this.cancel('replaced')
    this.planSeq += 1
    const now = this.nowMs()
    const plan: MutablePlan = {
      planId: `plan-${this.planSeq}`,
      intentEpoch: context.intentEpoch,
      revision: context.revision,
      goal: goal.trim(),
      assumptions: [],
      confirmedFacts: [],
      missingInformation: [],
      preparedSteps: [],
      reusableContext: [],
      status: 'hypothesis',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
    }
    this.plans.push(plan)
    this.activePlanId = plan.planId
    this.lastChangeSeq += 1
    this.trimArchived()
    return detachPlan(plan)
  }

  /** Update the active plan's goal, creating one when absent. */
  updateGoal(goal: string, context: { readonly intentEpoch: number; readonly revision: number }): SpeculativePlan {
    let plan = this.activeMutable()
    if (plan === undefined) return this.create(goal, context)
    plan.goal = goal.trim()
    plan.intentEpoch = context.intentEpoch
    plan.revision = context.revision
    if (plan.status === 'hypothesis') plan.status = 'preparing'
    this.touch(plan)
    return detachPlan(plan)
  }

  /** Add a not-yet-verified assumption to the active plan (creating one implicitly). */
  addAssumption(text: string, context: { readonly intentEpoch: number; readonly revision: number }): SpeculativePlan {
    const plan = this.activeMutable() ?? this.ensureMutable(text, context)
    pushBounded(plan.assumptions, text, this.maxItems)
    this.touch(plan)
    return detachPlan(plan)
  }

  /** Add confirmed information (truth supported by observation or user text). */
  addConfirmedFact(text: string, context: { readonly intentEpoch: number; readonly revision: number }): SpeculativePlan {
    const plan = this.activeMutable() ?? this.ensureMutable(text, context)
    pushBounded(plan.confirmedFacts, text, this.maxItems)
    this.touch(plan)
    return detachPlan(plan)
  }

  /** Record missing information needed before execution can proceed. */
  addMissing(text: string, context: { readonly intentEpoch: number; readonly revision: number }): SpeculativePlan {
    const plan = this.activeMutable() ?? this.ensureMutable(text, context)
    pushBounded(plan.missingInformation, text, this.maxItems)
    this.touch(plan)
    return detachPlan(plan)
  }

  /** Resolve missing items whose meaningful tokens now appear in new user text. */
  resolveMissing(newText: string): number {
    const plan = this.activeMutable()
    if (plan === undefined || plan.missingInformation.length === 0) return 0
    const tokens = new Set(tokenizeForMatch(newText))
    if (tokens.size === 0) return 0
    const remaining: string[] = []
    let resolved = 0
    for (const item of plan.missingInformation) {
      const itemTokens = tokenizeForMatch(item)
      if (itemTokens.some(token => tokens.has(token))) resolved += 1
      else remaining.push(item)
    }
    if (resolved > 0) {
      plan.missingInformation.splice(0, plan.missingInformation.length, ...remaining)
      this.touch(plan)
    }
    return resolved
  }

  /** Set the next planned step summary. */
  setNext(text: string, context: { readonly intentEpoch: number; readonly revision: number }): SpeculativePlan {
    const plan = this.activeMutable() ?? this.ensureMutable(text, context)
    plan.nextStep = text.trim()
    this.touch(plan)
    return detachPlan(plan)
  }

  /**
   * Store one concrete reusable preparation result. Re-preparing the same key updates the
   * artifact and marks the plan preparing/prepared without recording raw text in logs.
   */
  prepare(key: string, artifact: string, context: { readonly intentEpoch: number; readonly revision: number; readonly reusableAfterChange?: boolean; readonly dependsOnInputs?: readonly string[] }): SpeculativePlan {
    const plan = this.activeMutable() ?? this.ensureMutable(key, context)
    const trimmedKey = key.trim()
    const existingIndex = plan.preparedSteps.findIndex(step => step.goal === trimmedKey)
    this.stepSeq += 1
    const existing = existingIndex >= 0 ? plan.preparedSteps[existingIndex] : undefined
    const step: PreparedStep = {
      id: existing?.id ?? `step-${this.stepSeq}`,
      goal: trimmedKey,
      artifact: artifact.trim(),
      dependsOnInputs: [...(context.dependsOnInputs ?? existing?.dependsOnInputs ?? [])],
      dependsOnEnvironment: existing?.dependsOnEnvironment ?? [],
      preconditions: existing?.preconditions ?? [],
      expectedResult: existing?.expectedResult ?? '',
      externalSideEffect: existing?.externalSideEffect ?? false,
      executableAllowed: existing?.executableAllowed ?? false,
      reusableAfterChange: context.reusableAfterChange ?? existing?.reusableAfterChange ?? true,
      createdAtMs: existing?.createdAtMs ?? this.nowMs(),
      revision: context.revision,
    }
    if (existingIndex >= 0) plan.preparedSteps[existingIndex] = step
    else {
      plan.preparedSteps.push(step)
      while (plan.preparedSteps.length > this.maxSteps) plan.preparedSteps.shift()
    }
    plan.revision = Math.max(plan.revision, context.revision)
    plan.intentEpoch = context.intentEpoch
    if (plan.status === 'hypothesis' || plan.status === 'preparing') plan.status = 'prepared'
    this.touch(plan)
    return detachPlan(plan)
  }

  /** Look up one reusable artifact by exact key. */
  getArtifact(key: string): string | undefined {
    const plan = this.activeMutable()
    return plan?.preparedSteps.find(step => step.goal === key)?.artifact
  }

  /** Find the first reusable artifact whose key matches a predicate. */
  findArtifact(predicate: (key: string) => boolean): { readonly key: string; readonly value: string } | undefined {
    const plan = this.activeMutable()
    const step = plan?.preparedSteps.find(entry => predicate(entry.goal))
    return step === undefined ? undefined : { key: step.goal, value: step.artifact }
  }

  /**
   * Apply a parameter revision: steps that depend on inputs and are not marked reusable are
   * dropped; environment/window preparations survive and are reported for reuse logging.
   */
  applyRevision(revision: number): RevisionApplyResult {
    const plan = this.activeMutable()
    if (plan === undefined) return { changed: false, retained: 0, invalidated: 0 }
    if (plan.revision === revision) return { changed: false, retained: plan.preparedSteps.length, invalidated: 0 }
    const before = plan.preparedSteps.length
    const kept = plan.preparedSteps.filter(step => step.reusableAfterChange || step.dependsOnInputs.length === 0)
    const invalidated = before - kept.length
    if (invalidated > 0) plan.preparedSteps.splice(0, plan.preparedSteps.length, ...kept)
    plan.revision = revision
    if (invalidated > 0 && plan.status === 'prepared' && kept.length === 0) plan.status = 'preparing'
    this.touch(plan)
    return { changed: true, retained: kept.length, invalidated }
  }

  /** Update plan status (prepared/dispatched/verified/failed). */
  setStatus(status: SpeculativePlanStatus): SpeculativePlan | undefined {
    const plan = this.activeMutable()
    if (plan === undefined) return undefined
    plan.status = status
    this.touch(plan)
    return detachPlan(plan)
  }

  /** Cancel the active plan and detach it from the prompt. */
  cancel(reason: string): SpeculativePlan | undefined {
    const plan = this.activeMutable()
    if (plan === undefined) return undefined
    plan.status = 'cancelled'
    plan.cancelReason = reason
    this.touch(plan)
    this.activePlanId = undefined
    this.lastChangeSeq += 1
    return detachPlan(plan)
  }

  /** Cancel the active plan when the intent epoch changed. */
  invalidateForIntent(newIntentEpoch: number, reason: string): SpeculativePlan | undefined {
    const plan = this.activeMutable()
    if (plan === undefined) return undefined
    if (plan.intentEpoch === newIntentEpoch) return undefined
    return this.cancel(reason)
  }

  /** Return a detached copy of the active plan, or undefined when none is active. */
  snapshot(): SpeculativePlan | undefined {
    const plan = this.activeMutable()
    return plan === undefined ? undefined : detachPlan(plan)
  }

  /** Bounded summary used by monitoring/status reports. */
  stats(): { readonly activePlanId?: string; readonly status?: SpeculativePlanStatus; readonly preparedSteps: number; readonly missing: number; readonly retainedPlans: number } {
    const plan = this.activeMutable()
    return {
      ...plan !== undefined ? { activePlanId: plan.planId, status: plan.status } : {},
      preparedSteps: plan?.preparedSteps.length ?? 0,
      missing: plan?.missingInformation.length ?? 0,
      retainedPlans: this.plans.length,
    }
  }

  /** Sequence incremented on every plan mutation (used to inject only changed plan state). */
  changeSeq(): number {
    return this.lastChangeSeq
  }

  /**
   * Concise prompt projection of the active plan. Archived/cancelled plans are never included,
   * values are truncated, and total output stays within `maxChars`.
   */
  promptBlock(maxChars = 900): string | undefined {
    const plan = this.activeMutable()
    if (plan === undefined) return undefined
    const lines: string[] = [
      '[SPECULATIVE PLAN]',
      `plan: ${plan.planId} status=${plan.status} intentEpoch=${plan.intentEpoch} revision=${plan.revision} goal=${JSON.stringify(plan.goal)}`,
    ]
    const clip = (value: string, limit: number): string => value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
    if (plan.assumptions.length > 0) lines.push(`assumptions: ${plan.assumptions.map(item => clip(item, 120)).join(' | ')}`)
    if (plan.confirmedFacts.length > 0) lines.push(`confirmed: ${plan.confirmedFacts.map(item => clip(item, 120)).join(' | ')}`)
    if (plan.missingInformation.length > 0) lines.push(`missing: ${plan.missingInformation.map(item => clip(item, 120)).join(' | ')}`)
    if (plan.nextStep !== undefined) lines.push(`next: ${clip(plan.nextStep, 160)}`)
    if (plan.preparedSteps.length > 0) {
      lines.push(`prepared: ${plan.preparedSteps.map(step => `${step.goal}=${JSON.stringify(clip(step.artifact, 160))}`).join(' | ')}`)
    }
    let block = lines.join('\n')
    if (block.length > maxChars) block = `${block.slice(0, maxChars - 1)}…`
    return block
  }

  private ensureMutable(seed: string, context: { readonly intentEpoch: number; readonly revision: number }): MutablePlan {
    const existing = this.activeMutable()
    if (existing !== undefined) return existing
    const trimmed = seed.trim()
    const goal = trimmed.length > 0 ? trimmed : 'working plan'
    this.planSeq += 1
    const now = this.nowMs()
    const plan: MutablePlan = {
      planId: `plan-${this.planSeq}`,
      intentEpoch: context.intentEpoch,
      revision: context.revision,
      goal,
      assumptions: [],
      confirmedFacts: [],
      missingInformation: [],
      preparedSteps: [],
      reusableContext: [],
      status: 'hypothesis',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
    }
    this.plans.push(plan)
    this.activePlanId = plan.planId
    this.lastChangeSeq += 1
    this.trimArchived()
    return plan
  }
}
