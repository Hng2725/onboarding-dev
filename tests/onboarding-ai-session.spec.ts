import { createElement } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AiJobRecord, AiModuleDraftRun, TemplateOutlineModule } from '../src/onboarding/contracts';
import type { AdminTemplateDetail } from '../src/onboarding/templates';
import { SESSION_ENFORCED_ACTIONS, createAiSessionService } from '../src/onboarding/ai/job-session';
import { MemoryOnboardingStore } from './helpers/onboarding-memory-store';

const host = vi.hoisted(() => ({
  app: { rest: vi.fn(), uploadFile: vi.fn() },
  context: {
    userId: 'admin-1', username: 'admin', theme: 'dark', roomId: 'room-1', roomName: 'AI room', userRoles: ['admin'],
    effectiveScopes: ['sandbox:generate'], roomSlug: 'ai-room', appId: 'onboarding', appUrl: 'about:srcdoc', themeTokens: {},
  },
}));

vi.mock('@privos_ai/app-react', () => ({
  usePrivosApp: () => host.app,
  usePrivosContext: () => host.context,
}));

import { AiGeneratorPage } from '../src/ui/onboarding/ai/ai-generator';
import { SESSION_TAKEN_OVER_TEXT, SESSION_VIEW_ONLY_TEXT, withSessionToken } from '../src/ui/onboarding/ai/ai-session';

const admin = { userId: 'admin-1', roomId: 'room-1', access: 'admin' as const };
const FRAMES = ['t1-overview', 't1-access'];

function moduleAt(index: number): TemplateOutlineModule {
  return {
    moduleLocalId: 'm' + String(index), frameKey: FRAMES[index], order: index, title: 'Module ' + String(index), description: '',
    estimatedMinutes: 10, objectives: [], featureIds: [], sourceSectionIds: ['handbook#s' + String(index + 1)],
    responsibilityIndexes: [], coverage: 'sufficient',
  };
}

const questions = Array.from({ length: 4 }, (_, index) => ({
  localId: 'q' + String(index), level: 'recall' as const, prompt: 'Câu ' + String(index), correctOptionId: 'a', explanation: '',
  options: ['a', 'b', 'c', 'd'].map((id) => ({ id, label: id })), blockIds: [], sourceRefs: [],
}));

function run(index: number, done: boolean): AiModuleDraftRun {
  return done
    ? {
      outline: moduleAt(index), outlineRevision: 3, lessonState: 'approved', lessonVersion: 1, approvedLessonVersion: 1, lessonProvenance: 'ai',
      lessonDraft: { localId: 'm' + String(index), frameKey: FRAMES[index], title: 'Module ' + String(index), description: '', objectives: ['Học'], estimatedMinutes: 10, featureIds: [], blocks: [{ localId: 'b1', kind: 'summary', body: 'Bài học', sourceRefs: [] }], questions: [] },
      questionState: 'approved', questionVersion: 1, approvedQuestionVersion: 1, questionLessonVersion: 1, questionProvenance: 'ai', questionDraft: questions,
    } as unknown as AiModuleDraftRun
    : { outline: moduleAt(index), outlineRevision: 3, lessonState: 'queued', lessonVersion: 0, questionState: 'blocked', questionVersion: 0 };
}

function templateJob(patch: Partial<AiJobRecord> = {}): AiJobRecord {
  const runs = [run(0, true), run(1, false)];
  return {
    id: 'template-row', roomId: 'room-1', jobId: 'template-1', kind: 'template', status: 'running', templateKind: 'normal',
    inventoryJobId: 'inventory-1', sourceIds: ['handbook'], promptVersion: 'test', stageOutputs: {}, operationId: 'template-op',
    pipelineVersion: 'module_v2', planPending: false, autoApprove: true,
    outline: { revision: 3, modules: runs.map((item) => item.outline), flags: [], taskCoverage: [] }, outlineApprovedRevision: 3,
    moduleRuns: runs, calls: [{ callId: 'plan-1', stage: 'P', operationId: 'template-1:plan-1', status: 'completed', planTarget: 'plan' }],
    createdBy: 'admin-1', createdAt: '2026-10-31T08:00:00.000Z', updatedAt: '2026-10-31T08:01:00.000Z',
    ...patch,
  } as AiJobRecord;
}

const source = {
  id: 'source-row', roomId: 'room-1', sourceId: 'handbook', kind: 'document' as const, fileName: 'Sổ tay.pdf', mimeType: 'application/pdf',
  checksum: 'c', systemName: 'PrivOS', status: 'ready' as const, textLength: 2000, createdBy: 'admin-1',
  createdAt: '2026-10-31T00:00:00.000Z', updatedAt: '2026-10-31T00:00:00.000Z',
};
const inventory = {
  id: 'inventory-row', roomId: 'room-1', jobId: 'inventory-1', kind: 'inventory', status: 'completed', sourceIds: ['handbook'],
  promptVersion: 'test', calls: [], stageOutputs: {}, result: { features: [], glossary: [], conflicts: [] }, operationId: 'inv',
  planPending: false, createdBy: 'admin-1', createdAt: '2026-10-31T07:00:00.000Z', updatedAt: '2026-10-31T07:01:00.000Z',
} as unknown as AiJobRecord;
const review = {
  id: 'draft-1', version: 1, employeeType: 'normal', title: 'Hội nhập', description: '', source: 'ai_generated', status: 'draft',
  locked: false, maxAttempts: 2, modules: [], flags: [], updatedAt: 'now', passingScore: 70,
} as unknown as AdminTemplateDetail;

/**
 * A fake server that keeps the real session service: claims and releases go through it, and every
 * enforced action is refused for a non-owner exactly as the tool does.
 */
async function serverFor(job: AiJobRecord, handlers: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const store = new MemoryOnboardingStore(undefined, { liveHost: true });
  await store.create(admin.roomId, 'onboarding_ai_jobs', { ...job });
  const sessions = createAiSessionService(store);
  const adminAi = vi.fn(async (action: string, args: Record<string, unknown> = {}) => {
    if (SESSION_ENFORCED_ACTIONS.has(action)) {
      await sessions.assertOwner(admin, { jobId: String(args.jobId), sessionToken: args.sessionToken as string | undefined });
    }
    if (action === 'claim_session') return sessions.claim(admin, { jobId: String(args.jobId), sessionToken: String(args.sessionToken), takeover: args.takeover === true });
    if (action === 'release_session') return sessions.release(admin, { jobId: String(args.jobId), sessionToken: String(args.sessionToken) });
    if (handlers[action]) return handlers[action](args);
    if (action === 'list_sources') return { sources: [source] };
    if (action === 'list_jobs') return { jobs: [inventory, job] };
    if (action === 'get_job') return { job };
    if (action === 'get_review') return { review };
    throw new Error('Unexpected action: ' + action);
  });
  return { api: { adminAi, adminTemplates: vi.fn() }, adminAi, sessions };
}

function stubStorage() {
  const storage = new Map<string, string>([['onboarding:ai:template:room-1', 'template-1']]);
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => typeof child === 'string' ? child : text(child)).join('');
}

function buttons(root: ReactTestInstance, label: string): ReactTestInstance[] {
  return root.findAll((node) => node.type === 'button' && text(node).trim() === label);
}

function sessionBanner(view: TestRenderer.ReactTestRenderer): ReactTestInstance | undefined {
  return view.root.findAll((node) => node.type === 'div' && String(node.props.className ?? '').includes('ai-session-banner'))[0];
}

const views: TestRenderer.ReactTestRenderer[] = [];
afterEach(() => {
  for (const view of views.splice(0)) act(() => view.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderPage(api: unknown) {
  stubStorage();
  let view!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    view = TestRenderer.create(createElement(AiGeneratorPage, { api: api as never, canGenerateWithAi: true, onClose: () => undefined, onComplete: () => undefined }));
  });
  views.push(view);
  return view;
}

const calls = (adminAi: { mock: { calls: unknown[][] } }, action: string) =>
  adminAi.mock.calls.filter(([name]) => name === action).map(([, args]) => args as Record<string, unknown>);

describe('withSessionToken', () => {
  it('adds the token to every call that carries a jobId and leaves the rest untouched', async () => {
    const adminAi = vi.fn().mockResolvedValue({});
    const base = { adminAi, adminTemplates: vi.fn().mockResolvedValue('kept') };
    const api = withSessionToken(base, 'tab-a', vi.fn());
    await api.adminAi('next_step', { jobId: 'job-1', workerId: 'w' });
    await api.adminAi('list_sources');
    await api.adminAi('get_review', { templateId: 't', version: 1 });
    expect(adminAi.mock.calls).toEqual([
      ['next_step', { jobId: 'job-1', workerId: 'w', sessionToken: 'tab-a' }],
      ['list_sources'],
      ['get_review', { templateId: 't', version: 1 }],
    ]);
    await expect(api.adminTemplates()).resolves.toBe('kept');
  });

  it('reports the job of a SESSION_TAKEN answer and still rejects', async () => {
    const taken = Object.assign(new Error('taken'), { code: 'SESSION_TAKEN' });
    const onTaken = vi.fn();
    const api = withSessionToken({ adminAi: vi.fn().mockRejectedValue(taken) }, 'tab-a', onTaken);
    await expect(api.adminAi('next_step', { jobId: 'job-1' })).rejects.toBe(taken);
    expect(onTaken).toHaveBeenCalledWith('job-1');
  });
});

describe('one tab owns an AI template session', () => {
  it('claims the restored job and sends its token with every job call', async () => {
    const job = templateJob();
    const { api, adminAi } = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job }) });
    const view = await renderPage(api);
    const [claim] = calls(adminAi, 'claim_session');
    expect(claim).toMatchObject({ jobId: 'template-1', sessionToken: expect.any(String) });
    expect(claim.takeover).toBeUndefined();
    const jobCalls = adminAi.mock.calls.filter(([, args]) => (args as { jobId?: unknown } | undefined)?.jobId === 'template-1');
    expect(jobCalls.map(([action]) => action)).toContain('next_step');
    for (const [, args] of jobCalls) expect((args as { sessionToken?: unknown }).sessionToken).toBe(claim.sessionToken);
    expect(sessionBanner(view)).toBeUndefined();
  });

  it('opens view-only while another tab owns the job: banner, no writes, mutating controls disabled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setInterval', 'clearInterval'] });
    const job = templateJob();
    const { api, adminAi, sessions } = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job }) });
    await sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab' });
    const view = await renderPage(api);
    const banner = sessionBanner(view);
    expect(banner && text(banner)).toContain(SESSION_VIEW_ONLY_TEXT);
    const takeover = buttons(banner!, 'Tiếp quản')[0];
    expect(String(takeover.props.className)).toContain('button-primary');
    expect(takeover.props.disabled).toBe(false);
    expect(buttons(view.root.findByType('footer'), 'Tạm dừng & sửa lộ trình')[0].props.disabled).toBe(true);
    // A refused pump call is not retried, and nothing was written by this tab.
    expect(calls(adminAi, 'next_step').length).toBeLessThanOrEqual(1);
    expect(adminAi.mock.calls.some(([action]) => action === 'submit_ai_output' || action === 'record_dispatch')).toBe(false);
    // The viewer follows the owner's progress.
    const gets = calls(adminAi, 'get_job').length;
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(calls(adminAi, 'get_job').length).toBeGreaterThan(gets);
    expect(calls(adminAi, 'next_step').length).toBeLessThanOrEqual(1);
  });

  it('disables Chỉnh sửa, AI viết lại and Lưu template on Xem lại & xuất bản while view-only', async () => {
    const done = templateJob({ status: 'completed', result: { templateId: 'draft-1', version: 1 }, moduleRuns: [run(0, true), run(1, true)] });
    const { api, sessions } = await serverFor(done);
    await sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab' });
    const view = await renderPage(api);
    expect(sessionBanner(view)).toBeDefined();
    for (const label of ['Chỉnh sửa', 'AI viết lại']) {
      const found = buttons(view.root, label);
      expect(found.length).toBeGreaterThan(0);
      for (const button of found) expect(button.props.disabled).toBe(true);
    }
    expect(buttons(view.root.findByType('footer'), 'Lưu template')[0].props.disabled).toBe(true);
  });

  it('Tiếp quản takes the session over and resumes pumping the running job', async () => {
    const job = templateJob();
    const { api, adminAi, sessions } = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job }) });
    await sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab' });
    const view = await renderPage(api);
    const pumpsBefore = calls(adminAi, 'next_step').length;
    await act(async () => { buttons(sessionBanner(view)!, 'Tiếp quản')[0].props.onClick(); });
    const takeover = calls(adminAi, 'claim_session').at(-1)!;
    expect(takeover).toMatchObject({ jobId: 'template-1', takeover: true });
    expect(sessionBanner(view)).toBeUndefined();
    const pumped = calls(adminAi, 'next_step').slice(pumpsBefore);
    expect(pumped.length).toBeGreaterThan(0);
    expect(pumped.at(-1)!.sessionToken).toBe(takeover.sessionToken);
    // The other tab is now the one refused.
    await expect(sessions.assertOwner(admin, { jobId: 'template-1', sessionToken: 'other-tab' })).rejects.toMatchObject({ code: 'SESSION_TAKEN' });
    expect(buttons(view.root.findByType('footer'), 'Tạm dừng & sửa lộ trình')[0].props.disabled).toBe(false);
  });

  it('Tiếp quản while AI is still planning carries the planner on, without a Tiếp tục click', async () => {
    // Live 02/11/2026: the old owner stopped mid-plan and the new owner waited on Tiếp tục, so nobody pumped.
    const job = templateJob({ planPending: true, outlineApprovedRevision: 0, calls: [{ callId: 'plan-1', stage: 'P', operationId: 'template-1:plan-1', status: 'dispatched', planTarget: 'plan' }] } as Partial<AiJobRecord>);
    const { api, adminAi, sessions } = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job: { ...job, planPending: false } }) });
    await sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab' });
    const view = await renderPage(api);
    expect(calls(adminAi, 'next_step')).toHaveLength(0);
    await act(async () => { buttons(sessionBanner(view)!, 'Tiếp quản')[0].props.onClick(); });
    const takeover = calls(adminAi, 'claim_session').at(-1)!;
    const pumped = calls(adminAi, 'next_step');
    expect(pumped.length).toBeGreaterThan(0);
    expect(pumped[0].sessionToken).toBe(takeover.sessionToken);
  });

  it('switches to view-only without retrying when a pump call is refused because another tab took over', async () => {
    const job = templateJob();
    let claimed!: () => void;
    const ownClaim = new Promise<void>((resolve) => { claimed = resolve; });
    const server = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job }) });
    const { adminAi, sessions } = server;
    const inner = adminAi.getMockImplementation()!;
    adminAi.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'claim_session') { const result = await inner(action, args); claimed(); return result; }
      if (action === 'next_step') {
        await ownClaim;
        await sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab', takeover: true });
      }
      return inner(action, args);
    });
    const view = await renderPage(server.api);
    const banner = sessionBanner(view);
    expect(banner && text(banner)).toContain(SESSION_TAKEN_OVER_TEXT);
    expect(calls(adminAi, 'next_step')).toHaveLength(1);
    expect(view.root.findAll((node) => String(node.props.className ?? '') === 'ai-generating-banner error')).toHaveLength(0);
  });

  it('switches to view-only when a heartbeat finds the session taken', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const job = templateJob();
    const { api, adminAi, sessions } = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job }) });
    const view = await renderPage(api);
    expect(sessionBanner(view)).toBeUndefined();
    await sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab', takeover: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(calls(adminAi, 'claim_session').length).toBeGreaterThanOrEqual(2);
    const banner = sessionBanner(view);
    expect(banner && text(banner)).toContain(SESSION_TAKEN_OVER_TEXT);
    expect(buttons(view.root.findByType('footer'), 'Tạm dừng & sửa lộ trình')[0].props.disabled).toBe(true);
  });

  it('releases the session when the modal closes, so another tab can own it at once', async () => {
    const job = templateJob();
    const { api, adminAi, sessions } = await serverFor(job, { next_step: () => ({ kind: 'awaiting_admin', job }) });
    const view = await renderPage(api);
    await act(async () => { view.unmount(); });
    views.splice(views.indexOf(view), 1);
    expect(calls(adminAi, 'release_session')).toHaveLength(1);
    await expect(sessions.claim(admin, { jobId: 'template-1', sessionToken: 'other-tab' })).resolves.toMatchObject({ owner: true });
  });
});
