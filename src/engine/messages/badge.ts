import type { Config, Snapshot } from '../../core/types';
import { neverCloseReason } from '../../core/safety/never-close';
import { findDuplicateSets } from '../../core/dedupe/find';
import type { PendingAsk } from '../ask';
import { dedupeDecision, openerOf } from '../dedupe-handler';
import { readViews } from '../views';
import type { DupeSet, DupeSetView } from './protocol';
import type { HandlerDeps } from './handlers/deps';

export type BadgeDeps = Pick<HandlerDeps, 'port' | 'getSettings' | 'getProgram' | 'ask' | 'views' | 'now'> & {
  isLocked: (tabId: number) => boolean;
  /** The stored config: which views are shown (R58 / R60). */
  getConfig?: () => Promise<Config>;
};

/**
 * Duplicate sets of the open tabs: each tab's winning dedupe override applied when the Program is known (R25).
 * `of`: the snapshot the caller already has, so that its other counts and the duplicates describe the same tabs.
 */
export async function duplicateSets(
  deps: Pick<HandlerDeps, 'port' | 'getSettings' | 'getProgram' | 'now'>,
  of?: Snapshot,
): Promise<DupeSet[]> {
  const snap = of ?? (await deps.port.snapshot());
  if (!deps.getProgram) return findDuplicateSets(snap.tabs, await deps.getSettings());
  const p = await deps.getProgram();
  const at = (deps.now ?? Date.now)();
  // The same facts DedupeHandler decides a candidate with: the tab and its opener (dry-run rules fall through, R48).
  return findDuplicateSets(snap.tabs, p.dedupe, (t) => dedupeDecision(p, { tab: t, ...openerOf(snap, t) }, at).o);
}

/** Duplicate sets with their closable extras (pinned and `isLocked` tabs are never closed) and the pending asks. */
export async function dupesDataOf(
  deps: BadgeDeps,
  of?: Snapshot,
): Promise<{ sets: DupeSetView[]; pending: PendingAsk[] }> {
  const [sets, pending] = await Promise.all([duplicateSets(deps, of), deps.ask.listPending()]);
  return {
    sets: sets.map((s) => ({ ...s, closable: s.tabs.slice(1).filter((t) => !neverCloseReason(t, deps)).length })),
    pending,
  };
}

/** Closable duplicate extras (tabs after the oldest, excluding pinned and locked) plus pending asks. */
export async function badgeCount(deps: BadgeDeps): Promise<number> {
  const { sets, pending } = await dupesDataOf(deps);
  return sets.reduce((n, s) => n + s.closable, 0) + pending.length;
}

/**
 * Toolbar badge (R20, R60): the sum of the counts of the views the popup shows, i.e. the popup header total. With the
 * built-in recipes that is M1 badgeCount (the Duplicates view, counted only while shown, R58) plus the Finished
 * suggestions (counted only while Finished is shown, R59). Each view counts a tab once. Without `views` (M1 wiring):
 * badgeCount alone.
 */
export async function refreshBadge(deps: BadgeDeps): Promise<void> {
  let n: number;
  if (!deps.views) n = await badgeCount(deps);
  else {
    const [snap, config] = await Promise.all([deps.port.snapshot(), deps.getConfig?.()]);
    const views = await readViews(deps.views, {
      snap,
      now: (deps.now ?? Date.now)(),
      dupes: () => dupesDataOf(deps, snap),
      noStatus: true,
      ...(config && { config }),
    });
    n = views.reduce((sum, v) => sum + (v.summary.kind === 'projects' ? 0 : v.summary.count), 0); // projects: not items to act on
  }
  await deps.port.setBadge(n > 0 ? String(n) : '');
}
