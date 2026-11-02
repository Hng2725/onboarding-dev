import type { OnboardingActor } from '../auth';
import { isUniqueViolation, type OnboardingStore, type StoreRecord } from '../store';
import { AI_GENERATION_LIMITS } from './limits';

/**
 * Single-owner session of an AI template job: one browser tab drives (pumps and edits) a job,
 * any other tab only views it until it takes the session over.
 *
 * The live PrivOS store ignores `expectedUpdatedAt`, so an update can never decide ownership.
 * Unique indexes are enforced, so ownership is a ballot: each new owner creates the next
 * `session:<jobId>:<n>` record in `onboarding_ai_room_leases`, and only one tab can create a
 * given n. The record with the highest n is the owner. A record is never deleted or reused
 * (a soft-deleted record keeps its unique key); a release only expires it.
 */
export const SESSION_TAKEN = 'SESSION_TAKEN';
export const SESSION_TAKEN_MESSAGE = 'Phiên tạo template này đang được mở ở tab hoặc máy khác.';
const SESSION_CALL_ID = 'session';
const COLLECTION = 'onboarding_ai_room_leases';

/** Job-scoped `onboarding_admin_ai` actions that write: only the session owner (or anyone, when there is none) may send them. */
export const SESSION_ENFORCED_ACTIONS: ReadonlySet<string> = new Set([
  // Pump
  'next_step', 'record_dispatch', 'submit_ai_output', 'report_ai_failure', 'record_attempt_cleanup',
  // Outline and coverage
  'update_outline', 'approve_outline', 'supplement_module_sources', 'supplement_module_document',
  'add_outline_module', 'set_coverage_override',
  // Modules
  'update_module_lesson', 'approve_module_lesson', 'use_source_fallback', 'use_question_fallback',
  'update_module_questions', 'approve_module_questions', 'retry_module',
  // Job
  'pause_autopilot', 'enable_autopilot', 'retry_job', 'cancel_job',
]);

interface SessionRecord extends StoreRecord {
  readonly id: string;
  readonly leaseKey: string;
  readonly jobId: string;
  readonly callId: string;
  readonly holderId: string;
  readonly expiresAt: string;
  /** When this ballot was won; a refresh only moves `expiresAt`. */
  readonly updatedAt: string;
}

export interface AiSessionClaimInput {
  readonly jobId: string;
  readonly sessionToken: string;
  readonly takeover?: boolean;
}

export interface AiSessionRef {
  readonly jobId: string;
  readonly sessionToken?: string;
}

/** Never carries another holder's token. */
export interface AiSessionClaim {
  readonly owner: boolean;
  readonly expiresAt: string;
  readonly ownerSince?: string;
}

export interface AiSessionService {
  claim(actor: OnboardingActor, input: AiSessionClaimInput): Promise<AiSessionClaim>;
  release(actor: OnboardingActor, input: AiSessionRef): Promise<{ readonly released: boolean }>;
  /** Throws SESSION_TAKEN when a live owner other than `sessionToken` holds the job. */
  assertOwner(actor: OnboardingActor, input: AiSessionRef): Promise<void>;
}

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function ballotKey(jobId: string, ballot: number): string {
  return 'session:' + jobId + ':' + String(ballot).padStart(10, '0');
}

function ballotOf(record: SessionRecord): number {
  const match = /:(\d{10})$/.exec(record.leaseKey);
  return match ? Number(match[1]) : 0;
}

export function createAiSessionService(
  store: OnboardingStore,
  options: { readonly now?: () => string } = {},
): AiSessionService {
  const now = options.now ?? (() => new Date().toISOString());

  function assertAdmin(actor: OnboardingActor, values: readonly string[]): void {
    if (actor.access !== 'admin') throw coded('ADMIN_REQUIRED', 'Admin access is required.');
    if (!values.every((value) => typeof value === 'string' && value.trim())) {
      throw coded('ARGUMENT_INVALID', 'A job and a session token are required.');
    }
  }

  async function owner(roomId: string, jobId: string): Promise<SessionRecord | undefined> {
    return (await store.query<SessionRecord>(roomId, COLLECTION, {
      filter: { jobId, callId: SESSION_CALL_ID },
      orderBy: [{ field: 'leaseKey', direction: 'desc' }],
      limit: 1,
    })).records[0];
  }

  const live = (record: SessionRecord | undefined, at: string): record is SessionRecord =>
    Boolean(record) && Date.parse(record!.expiresAt) > Date.parse(at);

  const view = (record: SessionRecord, holder: boolean): AiSessionClaim => ({
    owner: holder, expiresAt: record.expiresAt, ownerSince: record.updatedAt,
  });

  return {
    async claim(actor, input) {
      assertAdmin(actor, [input.jobId, input.sessionToken]);
      const job = (await store.query(actor.roomId, 'onboarding_ai_jobs', { filter: { jobId: input.jobId }, limit: 1 })).records[0];
      if (!job) throw coded('JOB_NOT_FOUND', 'The AI job was not found.');
      const at = now();
      const expiresAt = new Date(Date.parse(at) + AI_GENERATION_LIMITS.sessionLeaseMs).toISOString();
      const current = await owner(actor.roomId, input.jobId);
      if (current?.holderId === input.sessionToken) {
        // The newest ballot is mine: no other tab won since, so renewing it is safe even
        // though the store cannot compare-and-set the update.
        await store.update(actor.roomId, COLLECTION, current.id, { expiresAt });
        return { owner: true, expiresAt, ownerSince: current.updatedAt };
      }
      if (live(current, at) && !input.takeover) return view(current, false);
      try {
        const created = await store.create<SessionRecord>(actor.roomId, COLLECTION, {
          leaseKey: ballotKey(input.jobId, current ? ballotOf(current) + 1 : 1),
          jobId: input.jobId,
          callId: SESSION_CALL_ID,
          holderId: input.sessionToken,
          expiresAt,
          updatedAt: at,
        });
        return view(created, true);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // Another tab created this ballot first: it won; that is an answer, not an error.
        const winner = await owner(actor.roomId, input.jobId);
        if (!winner) throw error;
        return view(winner, winner.holderId === input.sessionToken);
      }
    },

    async release(actor, input) {
      assertAdmin(actor, [input.jobId, input.sessionToken ?? '']);
      const current = await owner(actor.roomId, input.jobId);
      if (!current || current.holderId !== input.sessionToken || !live(current, now())) return { released: false };
      await store.update(actor.roomId, COLLECTION, current.id, { expiresAt: new Date(0).toISOString() });
      return { released: true };
    },

    async assertOwner(actor, input) {
      if (!input.jobId?.trim()) return;
      const current = await owner(actor.roomId, input.jobId);
      if (live(current, now()) && current.holderId !== input.sessionToken) {
        throw coded(SESSION_TAKEN, SESSION_TAKEN_MESSAGE);
      }
    },
  };
}
