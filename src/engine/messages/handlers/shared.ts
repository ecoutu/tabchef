import type { Snapshot, TabSnap } from '../../../core/types';
import type { NeverCloseReason } from '../../../core/safety/never-close';
import type { PendingAsk } from '../../ask';
import type { BadgeDeps } from '../badge';
import type { DupeSetView, Response } from '../protocol';
import type { HandlerDeps } from './deps';

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

/** Thrown inside a store update to abort it when the config changed since the UI read it. */
export class Conflict extends Error {}

export const fail = (error: string, errors?: string[]): Response =>
  errors ? { ok: false, error, errors } : { ok: false, error };
export const ok = <T>(data: T): Response<T> => ({ ok: true, data });

/** What createHandler sets up once and passes to its domain handlers. */
export interface HandlerShared {
  deps: HandlerDeps;
  now: () => number;
  /** Why a tab is never closed from the popup (pinned, locked or anchor), if it is not. */
  never: (t: TabSnap) => NeverCloseReason | undefined;
  /** Badge deps for refreshes after an action. */
  badgeDeps: BadgeDeps;
  /** `of`: the snapshot the caller already has, so its other counts and the duplicates describe the same tabs. */
  dupesData: (of?: Snapshot) => Promise<{ sets: DupeSetView[]; pending: PendingAsk[] }>;
}
