import { useCallback, useEffect, useRef, useState } from 'react';

import { AI_GENERATION_LIMITS } from '../../../onboarding/ai/limits';
import type { AiJobRecord } from '../../../onboarding/contracts';
import { errorCode } from './ai-labels';

/**
 * Single-owner session of an AI template job (see src/onboarding/ai/job-session.ts): the tab that
 * owns it pumps and edits the job; any other tab only views it until the Admin takes it over.
 */
export const SESSION_TAKEN = 'SESSION_TAKEN';
/** This tab opened a job another tab or machine already drives. */
export const SESSION_VIEW_ONLY_TEXT = 'Phiên này đang mở ở tab hoặc máy khác. Bạn chỉ xem được.';
/** This tab drove the job until another tab took it over. */
export const SESSION_TAKEN_OVER_TEXT = 'Phiên đã được tiếp quản ở tab khác.';
export const SESSION_TAKEOVER_LABEL = 'Tiếp quản';

export function isSessionTaken(error: unknown): boolean {
  return errorCode(error) === SESSION_TAKEN;
}

export interface SessionAwareApi {
  adminAi<T>(action: string, args?: Record<string, unknown>): Promise<T>;
}

/**
 * The one place the session token is added: every `adminAi` call that carries a `jobId` carries
 * this tab's token, and a SESSION_TAKEN answer reports that job before it is rethrown. Every other
 * method of `api` is inherited unchanged.
 */
export function withSessionToken<T extends SessionAwareApi>(
  api: T,
  sessionToken: string,
  onTaken: (jobId: string) => void,
): T {
  const wrapped = Object.create(api) as T;
  const adminAi = <R>(action: string, ...rest: [Record<string, unknown>?]): Promise<R> => {
    const args = rest[0];
    const jobId = args && typeof args.jobId === 'string' ? args.jobId : undefined;
    let pending: Promise<R>;
    try {
      pending = Promise.resolve(jobId ? api.adminAi<R>(action, { ...args, sessionToken }) : api.adminAi<R>(action, ...rest));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.catch((error: unknown) => {
      if (jobId && isSessionTaken(error)) onTaken(jobId);
      throw error;
    });
  };
  Object.defineProperty(wrapped, 'adminAi', { value: adminAi, writable: true, configurable: true });
  return wrapped;
}

/** `viewer`: another tab owned the job when this one opened it. `taken`: this tab lost it. */
export type AiSessionReadOnly = 'viewer' | 'taken';

interface ClaimResult {
  readonly owner?: boolean;
}

export interface AiJobSessionOptions {
  /** Sends claim_session / release_session / get_job; the session token is added here explicitly. */
  readonly api: SessionAwareApi;
  readonly sessionToken: string;
  /** The template job this modal holds, or null. */
  readonly jobId: string | null;
  /** This tab must stop driving the job at once (abort the pump, stop retries). */
  readonly onReadOnly: () => void;
  /** The job as read while viewing; the owner's progress. */
  readonly onViewerJob: (job: AiJobRecord) => void;
}

export interface AiJobSession {
  readonly readOnly: AiSessionReadOnly | null;
  readonly takingOver: boolean;
  /** Takes the session over; true once this tab owns it again. */
  readonly takeover: () => Promise<boolean>;
  /** A call for `jobId` was refused with SESSION_TAKEN. */
  readonly markTaken: (jobId: string) => void;
}

/**
 * Claims the session of the held job, renews it every `sessionHeartbeatMs` while this tab owns it,
 * and releases it (best effort) when the modal lets go of the job. While another tab owns it, the
 * job is re-read every `sessionViewerRefreshMs`; a viewer never claims by itself, only Tiếp quản does.
 * A claim that fails (network, older server) changes nothing: the server still enforces ownership.
 */
export function useAiJobSession(options: AiJobSessionOptions): AiJobSession {
  const { api, sessionToken, jobId } = options;
  const [state, setState] = useState<{ readonly jobId: string | null; readonly readOnly: AiSessionReadOnly | null }>({ jobId, readOnly: null });
  const [takingOver, setTakingOver] = useState(false);
  const callbacks = useRef(options);
  callbacks.current = options;
  /** The job and whether this tab has seen itself own it (then losing it is a takeover). */
  const sessionRef = useRef<{ jobId: string | null; owned: boolean; readOnly: AiSessionReadOnly | null }>({ jobId, owned: false, readOnly: null });

  const enterReadOnly = useCallback((forJob: string, mode: AiSessionReadOnly) => {
    const session = sessionRef.current;
    if (session.jobId !== forJob || session.readOnly) return;
    session.readOnly = mode;
    setState({ jobId: forJob, readOnly: mode });
    callbacks.current.onReadOnly();
  }, []);

  const markTaken = useCallback((forJob: string) => {
    enterReadOnly(forJob, sessionRef.current.owned ? 'taken' : 'viewer');
  }, [enterReadOnly]);

  const claim = useCallback(async (forJob: string, takeover: boolean): Promise<boolean | undefined> => {
    const result = await api.adminAi<ClaimResult | undefined>('claim_session', {
      jobId: forJob, sessionToken, ...(takeover ? { takeover: true } : {}),
    });
    if (sessionRef.current.jobId !== forJob) return undefined;
    // Only an explicit refusal makes this tab a viewer.
    if (result?.owner === false) return false;
    sessionRef.current.owned = true;
    return true;
  }, [api, sessionToken]);

  useEffect(() => {
    sessionRef.current = { jobId, owned: false, readOnly: null };
    setState({ jobId, readOnly: null });
    if (!jobId) return undefined;
    let active = true;
    const attempt = () => {
      if (!active || sessionRef.current.readOnly) return;
      void claim(jobId, false).then((owner) => {
        if (active && owner === false) markTaken(jobId);
      }, () => undefined);
    };
    attempt();
    const heartbeat = setInterval(attempt, AI_GENERATION_LIMITS.sessionHeartbeatMs);
    return () => {
      active = false;
      clearInterval(heartbeat);
      const session = sessionRef.current;
      // Best effort: closing never waits for it, and the lease expires by itself anyway.
      if (session.jobId === jobId && !session.readOnly) {
        try {
          void Promise.resolve(api.adminAi('release_session', { jobId, sessionToken })).catch(() => undefined);
        } catch {
          // Nothing to undo: the session simply expires.
        }
      }
    };
  }, [api, claim, jobId, markTaken, sessionToken]);

  const readOnly = state.jobId === jobId ? state.readOnly : null;
  useEffect(() => {
    if (!jobId || !readOnly) return undefined;
    let active = true;
    const refresh = setInterval(() => {
      void Promise.resolve(api.adminAi<{ job: AiJobRecord }>('get_job', { jobId }))
        .then((result) => { if (active && result?.job && sessionRef.current.readOnly) callbacks.current.onViewerJob(result.job); })
        .catch(() => undefined);
    }, AI_GENERATION_LIMITS.sessionViewerRefreshMs);
    return () => {
      active = false;
      clearInterval(refresh);
    };
  }, [api, jobId, readOnly]);

  const takeover = useCallback(async (): Promise<boolean> => {
    const forJob = sessionRef.current.jobId;
    if (!forJob) return false;
    setTakingOver(true);
    try {
      if (!(await claim(forJob, true))) return false;
      sessionRef.current.readOnly = null;
      setState({ jobId: forJob, readOnly: null });
      return true;
    } finally {
      setTakingOver(false);
    }
  }, [claim]);

  return { readOnly, takingOver, takeover, markTaken };
}
