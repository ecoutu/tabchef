// SourceService hierarchy lookups (sources.ts, Jira epic grouping): what the roll-up walk reads from the jira.issue
// cache (HierarchyData), and which keys the service fetches for it. Only an entry with `hierarchyKnown` answers: an
// older build's entry, or a page reading, has no parent data and counts as no answer (spec "Unknown is not 'no parent'").
import type { ConnectionStatus } from '../../core/connections/types';
import type { HierarchyData, Lookup } from '../../core/sources/hierarchy';
import type { JiraIssue } from '../../core/sources/types';
import { hasData, type CacheEntry, type SourceCache } from '../source-cache';
import { askable, cacheKey, heldAfterError, issueId, KEY_RE } from './helpers';

/** What one call reads, as of `now`: the service's cache, the Jira connection's site (none: not set up) and status. */
export interface HierarchyHooks {
  cache: SourceCache; site: string | undefined; status: ConnectionStatus | undefined; now: number;
  /** Whether an answer at `at` is still young (the service's freshness window for jira.issue). */
  young(e: CacheEntry, at: number): boolean;
}

const FAILED: Lookup<JiraIssue> = { state: 'failed' };
const PENDING: Lookup<JiraIssue> = { state: 'pending' };
const RETRY: Lookup<JiraIssue> = { state: 'failed', retry: true };

/** The entry's issue when it carries hierarchy data, stale or not. */
const hierarchyOf = (e: CacheEntry | undefined): JiraIssue | undefined =>
  (hasData(e) && (e!.data as JiraIssue).hierarchyKnown ? e!.data as JiraIssue : undefined);

/** The connection can be asked now: `askable`, and not held right after a network error (as `due()`). */
const canAsk = (h: HierarchyHooks) => askable(h.status?.state) && !heldAfterError(h.status, h.now);
/** `e` is not asked yet: its retryAt is ahead, or it backs off after an answer without its data (#190). */
const waiting = (h: HierarchyHooks, e: CacheEntry) =>
  (e.retryAt ?? 0) > h.now || (e.triedAt !== undefined && h.young(e, e.triedAt));
const keyOf = (site: string, k: string) => cacheKey('jira', 'jira.issue', issueId(site, k));

/**
 * Per key: `answered` (an entry with hierarchy data, a stale one too; flagged `refresh` when it is due a refetch, as
 * fetchHierarchy judges it, and can be asked now: R3-REPARENT, so a ticket moved to another epic moves); `pending` (none yet, the connection can be
 * asked and the key is not waiting: fetchHierarchy fetches it); `failed` with `retry` (EG-R24: the last answer an
 * error, but askable and not waiting, so fetchHierarchy fetches it again); else `failed` (no site, a key the service
 * cannot look up (fails KEY_RE, R10-KEYRE), the connection down or not set up, a retryAt or back-off ahead). Reads the cache when asked.
 */
export function hierarchyData(h: HierarchyHooks): HierarchyData {
  const { site } = h;
  const ask = canAsk(h);
  return {
    jiraIssue(key) {
      if (!site) return FAILED;
      if (!KEY_RE.test(key)) return FAILED; // never fetched (fetchHierarchy, afterPass): unknown, not pending forever
      const e = h.cache.get(keyOf(site, key));
      const data = hierarchyOf(e);
      if (data) {
        const due = ask && !waiting(h, e!) && (e!.via !== 'api' || e!.stale || !h.young(e!, e!.fetchedAt));
        return due ? { state: 'answered', data, refresh: true } : { state: 'answered', data };
      }
      if (!ask || (e && waiting(h, e))) return FAILED;
      return e?.error !== undefined ? RETRY : PENDING;
    },
  };
}

/**
 * Fetches (`fetch`: the service's batched jira.issue lookup) the valid keys whose entry has no hierarchy data (none,
 * an older build's, a page reading, even a fresh one) or is no longer fresh, unless waiting; nothing without a site
 * or while the connection cannot be asked.
 */
export async function fetchHierarchy(keys: readonly string[], h: HierarchyHooks,
  fetch: (site: string, keys: string[]) => Promise<void>): Promise<void> {
  const { site } = h;
  if (!site || !canAsk(h)) return;
  const due = [...new Set(keys)].filter((k) => {
    if (!KEY_RE.test(k)) return false;
    const e = h.cache.touch(keyOf(site, k), h.now);
    if (!e) return true;
    if (waiting(h, e)) return false;
    return !hierarchyOf(e) || e.via !== 'api' || e.stale || !h.young(e, e.fetchedAt);
  });
  if (due.length) await fetch(site, due);
}
