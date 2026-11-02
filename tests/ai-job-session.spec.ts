import { describe, expect, it, vi } from 'vitest';
import type { VerifiedActor } from '@privos_ai/app-server';

import { acquireRoomAiLease } from '../src/onboarding/ai/room-ai-lease';
import { AI_GENERATION_LIMITS } from '../src/onboarding/ai/limits';
import {
  SESSION_ENFORCED_ACTIONS,
  SESSION_TAKEN,
  SESSION_TAKEN_MESSAGE,
  createAiSessionService,
} from '../src/onboarding/ai/job-session';
import { createOnboardingToolHandler, type OnboardingServiceBundle } from '../src/onboarding/tools';
import { MemoryOnboardingStore } from './helpers/onboarding-memory-store';

const admin = { userId: 'admin-1', roomId: 'room-a', access: 'admin' as const };

/** The live PrivOS host ignores expectedUpdatedAt and keeps a soft-deleted record's unique key. */
function liveLikeStore() {
  return new MemoryOnboardingStore(undefined, { liveHost: true });
}

async function seedJob(store: MemoryOnboardingStore, jobId = 'job-1') {
  await store.create(admin.roomId, 'onboarding_ai_jobs', {
    jobId, kind: 'template', status: 'running', sourceIds: ['source-1'], promptVersion: 'test', calls: [], stageOutputs: {},
    operationId: 'op-' + jobId, createdBy: admin.userId, createdAt: '2026-10-31T01:00:00.000Z', updatedAt: '2026-10-31T01:00:00.000Z',
  });
}

async function setup() {
  const store = liveLikeStore();
  await seedJob(store);
  let time = Date.parse('2026-10-31T02:00:00.000Z');
  const sessions = createAiSessionService(store, { now: () => new Date(time).toISOString() });
  return { store, sessions, advance: (ms: number) => { time += ms; } };
}

describe('memory store matches the live PrivOS host', () => {
  it('ignores expectedUpdatedAt in live-host mode, like mcpapp.db.update', async () => {
    const store = liveLikeStore();
    const row = await store.create(admin.roomId, 'onboarding_ai_room_leases', { leaseKey: 'x', jobId: 'j', callId: 'c', holderId: 'h', expiresAt: 'e', updatedAt: 'u' });
    await expect(store.update(admin.roomId, 'onboarding_ai_room_leases', row.id, { holderId: 'other' }, { expectedUpdatedAt: 'garbage' }))
      .resolves.toMatchObject({ holderId: 'other' });
  });

  it('keeps the unique key of a soft-deleted record occupied in live-host mode', async () => {
    const store = liveLikeStore();
    const row = await store.create(admin.roomId, 'onboarding_ai_room_leases', { leaseKey: 'x', jobId: 'j', callId: 'c', holderId: 'h', expiresAt: 'e', updatedAt: 'u' });
    await store.softDelete(admin.roomId, 'onboarding_ai_room_leases', row.id);
    expect((await store.query(admin.roomId, 'onboarding_ai_room_leases')).records).toHaveLength(0);
    await expect(store.create(admin.roomId, 'onboarding_ai_room_leases', { leaseKey: 'x', jobId: 'j', callId: 'c', holderId: 'h', expiresAt: 'e', updatedAt: 'u' }))
      .rejects.toThrow(/unique index/);
  });
});

describe('AI template session ballot lock', () => {
  it('lets the first claim own the session and the same token refresh it', async () => {
    const { sessions, advance } = await setup();
    const first = await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    expect(first).toMatchObject({ owner: true });
    expect(Date.parse(first.expiresAt) - Date.parse('2026-10-31T02:00:00.000Z')).toBe(AI_GENERATION_LIMITS.sessionLeaseMs);
    advance(20_000);
    const refreshed = await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    expect(refreshed.owner).toBe(true);
    expect(Date.parse(refreshed.expiresAt)).toBe(Date.parse(first.expiresAt) + 20_000);
    expect(refreshed.ownerSince).toBe(first.ownerSince);
  });

  it('refuses a second token while the owner is live, without leaking its token', async () => {
    const { sessions } = await setup();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    const second = await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b' });
    expect(second.owner).toBe(false);
    expect(JSON.stringify(second)).not.toContain('tab-a');
  });

  it('gives the session to a second token once the owner expired', async () => {
    const { sessions, advance } = await setup();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    advance(AI_GENERATION_LIMITS.sessionLeaseMs + 1);
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b' })).owner).toBe(true);
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' })).owner).toBe(false);
  });

  it('hands the session over on an explicit takeover and then refuses the old token', async () => {
    const { store, sessions } = await setup();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b', takeover: true })).owner).toBe(true);
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' })).owner).toBe(false);
    await expect(sessions.assertOwner(admin, { jobId: 'job-1', sessionToken: 'tab-a' })).rejects.toMatchObject({ code: SESSION_TAKEN, message: SESSION_TAKEN_MESSAGE });
    await expect(sessions.assertOwner(admin, { jobId: 'job-1', sessionToken: 'tab-b' })).resolves.toBeUndefined();
    // Ownership moved by a new ballot, never by rewriting the old record.
    const keys = (await store.query<{ leaseKey: string }>(admin.roomId, 'onboarding_ai_room_leases')).records.map((row) => row.leaseKey).sort();
    expect(keys).toEqual(['session:job-1:0000000001', 'session:job-1:0000000002']);
  });

  it('lets exactly one of two concurrent claims own the session', async () => {
    const { sessions } = await setup();
    const results = await Promise.all([
      sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' }),
      sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b' }),
    ]);
    expect(results.filter((result) => result.owner)).toHaveLength(1);
  });

  it('lets exactly one of two concurrent takeovers own the session', async () => {
    const { sessions } = await setup();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    const results = await Promise.all([
      sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b', takeover: true }),
      sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-c', takeover: true }),
    ]);
    expect(results.filter((result) => result.owner)).toHaveLength(1);
    const winner = results[0].owner ? 'tab-b' : 'tab-c';
    await expect(sessions.assertOwner(admin, { jobId: 'job-1', sessionToken: winner })).resolves.toBeUndefined();
    await expect(sessions.assertOwner(admin, { jobId: 'job-1', sessionToken: 'tab-a' })).rejects.toMatchObject({ code: SESSION_TAKEN });
  });

  it('frees the session on release so another tab may claim it', async () => {
    const { sessions } = await setup();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    // Releasing someone else's session changes nothing.
    await sessions.release(admin, { jobId: 'job-1', sessionToken: 'tab-b' });
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b' })).owner).toBe(false);
    await sessions.release(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    await expect(sessions.assertOwner(admin, { jobId: 'job-1' })).resolves.toBeUndefined();
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-b' })).owner).toBe(true);
  });

  it('allows any caller on a job without a session and keeps sessions per job', async () => {
    const { store, sessions } = await setup();
    await seedJob(store, 'job-2');
    await expect(sessions.assertOwner(admin, { jobId: 'job-1' })).resolves.toBeUndefined();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    await expect(sessions.assertOwner(admin, { jobId: 'job-2', sessionToken: 'tab-b' })).resolves.toBeUndefined();
    expect((await sessions.claim(admin, { jobId: 'job-2', sessionToken: 'tab-b' })).owner).toBe(true);
  });

  it('refuses an unknown job and a non-Admin caller', async () => {
    const { sessions } = await setup();
    await expect(sessions.claim(admin, { jobId: 'missing', sessionToken: 'tab-a' })).rejects.toMatchObject({ code: 'JOB_NOT_FOUND' });
    await expect(sessions.claim({ ...admin, access: 'member' as never }, { jobId: 'job-1', sessionToken: 'tab-a' })).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
  });

  it('leaves the room AI generation lease untouched', async () => {
    const { store, sessions } = await setup();
    await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' });
    const lease = await acquireRoomAiLease(store, admin, { jobId: 'job-1', callId: 'call-1', holderId: 'worker-1', now: '2026-10-31T02:00:00.000Z' });
    expect(lease).toMatchObject({ acquired: true, lease: { leaseKey: 'generation', holderId: 'worker-1' } });
    expect((await sessions.claim(admin, { jobId: 'job-1', sessionToken: 'tab-a' })).owner).toBe(true);
  });
});

function verifiedAdmin(): VerifiedActor {
  return { userId: 'admin-1', username: 'admin.lan', roomId: 'room-a', claims: Object.freeze({ room_roles: ['owner'] }), provenance: 'user-token' };
}

describe('onboarding_admin_ai session enforcement', () => {
  async function handler() {
    const store = liveLikeStore();
    await seedJob(store);
    const aiSessions = createAiSessionService(store);
    const jobResult = { jobId: 'job-1', status: 'running' };
    const aiJobs = new Proxy({}, { get: () => vi.fn().mockResolvedValue(jobResult) }) as OnboardingServiceBundle['aiJobs'];
    const bundle = {
      prepare: vi.fn().mockResolvedValue(undefined),
      listRoomMembers: vi.fn().mockResolvedValue([]),
      aiJobs,
      aiSessions,
    } as unknown as OnboardingServiceBundle;
    return { handle: createOnboardingToolHandler(() => bundle), aiJobs };
  }

  it('claims and releases through the tool', async () => {
    const { handle } = await handler();
    await expect(handle('onboarding_admin_ai', { action: 'claim_session', jobId: 'job-1', sessionToken: 'tab-a' }, verifiedAdmin()))
      .resolves.toMatchObject({ owner: true });
    await expect(handle('onboarding_admin_ai', { action: 'claim_session', jobId: 'job-1', sessionToken: 'tab-b' }, verifiedAdmin()))
      .resolves.toMatchObject({ owner: false });
    await expect(handle('onboarding_admin_ai', { action: 'release_session', jobId: 'job-1', sessionToken: 'tab-a' }, verifiedAdmin()))
      .resolves.toMatchObject({ released: true });
    await expect(handle('onboarding_admin_ai', { action: 'claim_session', jobId: 'job-1', sessionToken: 'tab-b' }, verifiedAdmin()))
      .resolves.toMatchObject({ owner: true });
  });

  it.each([...SESSION_ENFORCED_ACTIONS])('%s is refused with a stale or missing token while another tab owns the job', async (action) => {
    const { handle } = await handler();
    await handle('onboarding_admin_ai', { action: 'claim_session', jobId: 'job-1', sessionToken: 'tab-a' }, verifiedAdmin());
    for (const sessionToken of ['tab-b', undefined]) {
      await expect(handle('onboarding_admin_ai', { action, jobId: 'job-1', ...(sessionToken ? { sessionToken } : {}) }, verifiedAdmin()))
        .rejects.toMatchObject({ message: SESSION_TAKEN_MESSAGE, data: { code: SESSION_TAKEN } });
    }
  });

  it('lets the owner pump and edit, and anyone act on a job without a session', async () => {
    const { handle } = await handler();
    await expect(handle('onboarding_admin_ai', { action: 'next_step', jobId: 'job-1', workerId: 'w' }, verifiedAdmin()))
      .resolves.toMatchObject({ jobId: 'job-1' });
    await handle('onboarding_admin_ai', { action: 'claim_session', jobId: 'job-1', sessionToken: 'tab-a' }, verifiedAdmin());
    await expect(handle('onboarding_admin_ai', { action: 'next_step', jobId: 'job-1', workerId: 'w', sessionToken: 'tab-a' }, verifiedAdmin()))
      .resolves.toMatchObject({ jobId: 'job-1' });
    await expect(handle('onboarding_admin_ai', { action: 'pause_autopilot', jobId: 'job-1', sessionToken: 'tab-a' }, verifiedAdmin()))
      .resolves.toMatchObject({ job: { jobId: 'job-1' } });
  });

  it('never enforces reads', async () => {
    const { handle } = await handler();
    await handle('onboarding_admin_ai', { action: 'claim_session', jobId: 'job-1', sessionToken: 'tab-a' }, verifiedAdmin());
    await expect(handle('onboarding_admin_ai', { action: 'get_job', jobId: 'job-1', sessionToken: 'tab-b' }, verifiedAdmin()))
      .resolves.toMatchObject({ job: { jobId: 'job-1' } });
    expect(SESSION_ENFORCED_ACTIONS.has('get_job')).toBe(false);
    expect(SESSION_ENFORCED_ACTIONS.has('list_jobs')).toBe(false);
    expect(SESSION_ENFORCED_ACTIONS.has('list_module_sources')).toBe(false);
  });

  it('enforces every job-scoped mutating action of the tool', () => {
    expect([...SESSION_ENFORCED_ACTIONS].sort()).toEqual([
      'add_outline_module', 'approve_module_lesson', 'approve_module_questions', 'approve_outline', 'cancel_job',
      'enable_autopilot', 'next_step', 'pause_autopilot', 'record_attempt_cleanup', 'record_dispatch', 'report_ai_failure',
      'retry_job', 'retry_module', 'set_coverage_override', 'submit_ai_output', 'supplement_module_document',
      'supplement_module_sources', 'update_module_lesson', 'update_module_questions', 'update_outline',
      'use_question_fallback', 'use_source_fallback',
    ]);
  });
});
