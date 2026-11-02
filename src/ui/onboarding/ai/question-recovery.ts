import type { AiJobRecord, AiModuleDraftRun, AiProvider } from '../../../onboarding/contracts';

type RecoveryTarget = 'lesson' | 'questions';

/** The module lesson or question set one Native recovery pass retries. */
export interface ModuleRecoveryScope {
  readonly moduleLocalId: string;
  readonly target: RecoveryTarget;
}

export type ModuleRecoveryDecision =
  | ({ readonly kind: 'retry_native'; readonly expectedVersion: number } & ModuleRecoveryScope)
  | ({ readonly kind: 'use_fallback'; readonly expectedVersion: number } & ModuleRecoveryScope)
  | null;

type RecoveryAction = 'retry_module' | 'use_question_fallback' | 'use_source_fallback';

interface ModuleRecoveryOptions {
  readonly initialJob: AiJobRecord;
  /**
   * A function is read at each decision: a Native attempt that still awaited cleanup proof when
   * the pump started may be free once the Sandbox pass has failed minutes later.
   */
  readonly nativeAvailable: boolean | (() => boolean);
  readonly initialPreferNative: boolean;
  /** `recovering`: the module lesson or questions this Native pass retries, if any. */
  readonly pumpOnce: (job: AiJobRecord, preferNative: boolean, recovering?: ModuleRecoveryScope) => Promise<AiJobRecord>;
  readonly runAction: (
    action: RecoveryAction,
    args: Record<string, unknown>,
  ) => Promise<{ readonly job: AiJobRecord }>;
}

export function shouldUseNativeForPump(
  job: AiJobRecord,
  explicitlyPreferred: boolean,
  persistedPreference: boolean,
): boolean {
  if (explicitlyPreferred) return true;
  return !(job.kind === 'template' && job.pipelineVersion === 'module_v2')
    && persistedPreference;
}

/**
 * The provider of the next pump pass. Native only when the host grants it, it is chosen, and no
 * Native attempt still awaits cleanup proof; a blocked Native pass runs on Sandbox instead of failing.
 */
export function choosePumpProvider(input: {
  readonly job: AiJobRecord;
  readonly explicitlyPreferred: boolean;
  readonly persistedPreference: boolean;
  readonly nativeAvailable: boolean;
  readonly nativeBlocked: boolean;
}): AiProvider {
  if (!input.nativeAvailable || input.nativeBlocked) return 'sandbox';
  return shouldUseNativeForPump(input.job, input.explicitlyPreferred, input.persistedPreference) ? 'native_chat' : 'sandbox';
}

export function shouldBoundNativeQuestionPoll(
  job: AiJobRecord,
  useNative: boolean,
  explicitlyPreferred: boolean,
): boolean {
  const activeQuestions = (job.moduleRuns ?? []).filter(
    (run) => run.questionState === 'queued' || run.questionState === 'drafting',
  );
  if (activeQuestions.length === 0) return false;
  if (useNative && explicitlyPreferred) return true;
  return activeQuestions.some((run) => job.calls.some((call) =>
    call.provider === 'native_chat'
    && call.moduleTarget === 'questions'
    && call.moduleLocalId === run.outline.moduleLocalId
    && call.moduleVersion === run.questionVersion
    && (call.status === 'pending' || call.status === 'dispatched')));
}

function hasGroundedLesson(run: AiModuleDraftRun): boolean {
  return run.lessonDraft?.blocks.some(
    (block) => block.kind !== 'summary' && block.sourceRefs.length > 0,
  ) ?? false;
}

function failedCalls(job: AiJobRecord, run: AiModuleDraftRun, target: RecoveryTarget) {
  const version = target === 'lesson' ? run.lessonVersion : run.questionVersion;
  return job.calls.filter((call) =>
    (call.status === 'failed' || call.status === 'invalid')
    && call.moduleLocalId === run.outline.moduleLocalId
    && call.moduleTarget === target
    && call.moduleVersion === version);
}

/** The module part whose current version failed and that recovery may still fix, if any. */
function failedTarget(run: AiModuleDraftRun): RecoveryTarget | null {
  // Only Sandbox lesson failures are left `failed` by the server; Native ones fall back there.
  if (run.lessonState === 'failed') return 'lesson';
  if (run.lessonState === 'approved' && run.questionState === 'failed' && hasGroundedLesson(run)) return 'questions';
  return null;
}

export function planModuleRecovery(
  job: AiJobRecord,
  nativeAvailable: boolean,
): ModuleRecoveryDecision {
  if (job.kind !== 'template' || job.pipelineVersion !== 'module_v2' || job.status !== 'running') {
    return null;
  }

  for (const run of job.moduleRuns ?? []) {
    const target = failedTarget(run);
    if (!target) continue;
    const calls = failedCalls(job, run, target);
    if (calls.length === 0) continue;
    const decision = {
      moduleLocalId: run.outline.moduleLocalId,
      target,
      expectedVersion: target === 'lesson' ? run.lessonVersion : run.questionVersion,
    };
    if (calls.some((call) => call.provider === 'native_chat')) {
      return { kind: 'use_fallback', ...decision };
    }
    if (calls.some((call) => call.provider === 'sandbox')) {
      return nativeAvailable
        ? { kind: 'retry_native', ...decision }
        : { kind: 'use_fallback', ...decision };
    }
    // The prompt could not even be built: another provider would fail the same way.
    if (calls.every((call) => !call.provider)) return { kind: 'use_fallback', ...decision };
  }
  return null;
}

function hasCurrentNativeFailure(job: AiJobRecord): boolean {
  return (job.moduleRuns ?? []).some((run) => {
    const target = failedTarget(run);
    return target !== null && failedCalls(job, run, target).some((call) => call.provider === 'native_chat');
  });
}

async function applyRecovery(
  options: ModuleRecoveryOptions,
  decision: Exclude<ModuleRecoveryDecision, null>,
): Promise<AiJobRecord> {
  if (decision.kind === 'retry_native') {
    return (await options.runAction('retry_module', {
      moduleLocalId: decision.moduleLocalId,
      target: decision.target,
      expectedVersion: decision.expectedVersion,
    })).job;
  }
  return (await options.runAction(decision.target === 'lesson' ? 'use_source_fallback' : 'use_question_fallback', {
    moduleLocalId: decision.moduleLocalId,
    expectedVersion: decision.expectedVersion,
  })).job;
}

export async function pumpWithModuleRecovery(
  options: ModuleRecoveryOptions,
): Promise<AiJobRecord> {
  let current = options.initialJob;
  let preferNative = options.initialPreferNative;
  let recovering: ModuleRecoveryScope | undefined;
  const nativeAvailable = () => typeof options.nativeAvailable === 'function' ? options.nativeAvailable() : options.nativeAvailable;

  // A refreshed modal can already contain the completed Native failure. Recover it
  // before selecting a gateway so a stale cleanup fence cannot block the safe fallback.
  const persisted = planModuleRecovery(current, nativeAvailable());
  if (persisted?.kind === 'use_fallback' && hasCurrentNativeFailure(current)) {
    return applyRecovery(options, persisted);
  }

  // At most two provider passes are allowed: the current Sandbox pass and one Native pass.
  for (let pass = 0; pass < 2; pass += 1) {
    current = await options.pumpOnce(current, preferNative, recovering);
    const decision = planModuleRecovery(current, nativeAvailable());
    if (!decision) return current;
    current = await applyRecovery(options, decision);
    if (decision.kind === 'use_fallback') return current;
    preferNative = true;
    recovering = { moduleLocalId: decision.moduleLocalId, target: decision.target };
  }
  return current;
}
