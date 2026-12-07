// SourceService hierarchy lookups (sources.ts, Jira epic grouping): what the roll-up walk reads from the jira.issue
// cache (HierarchyData), and which keys the service fetches for it. Only an entry with `hierarchyKnown` answers: an
// older build's entry, or a page reading with no API answer before it (putPage keeps one's parent data, #327), has no
// parent data and counts as no answer (spec "Unknown is not 'no parent'").
import type { ConnectionStatus } from '../../core/connections/types';
import { hierarchyView, type Hierarchy, type Lookup } from '../../core/sources/hierarchy';
import type { JiraIssue } from '../../core/sources/types';
import { hasData, type CacheEntry, type SourceCache } from '../source-cache';
import { askable, cacheKey, heldAfterError, issueId, KEY_RE } from './helpers';

/** What one call reads, as of `now`: the service's cache, the Jira connection's site (none: not set up) and status. */
export interface HierarchyHooks {
  cache: SourceCache;
  site: string | undefined;
  status: ConnectionStatus | undefined;
  now: number;
  /** Whether an answer at `at` is still young (the service's freshness window for jira.issue). */
  young(e: CacheEntry, at: number): boolean;
}

const FAILED: Lookup<JiraIssue> = { state: 'failed' };
const PENDING: Lookup<JiraIssue> = { state: 'pending' };

/** The entry's issue when it carries hierarchy data, stale or not. */
const hierarchyOf = (e: CacheEntry | undefined): JiraIssue | undefined =>
  hasData(e) && (e!.data as JiraIssue).hierarchyKnown ? (e!.data as JiraIssue) : undefined;

/** The connection can be asked now: `askable`, and not held right after a network error (as `due()`). */
const canAsk = (h: HierarchyHooks) => askable(h.status?.state) && !heldAfterError(h.status, h.now);
/** `e` is not asked yet: its retryAt is ahead, or it backs off after an answer without its data (#190). */
const waiting = (h: HierarchyHooks, e: CacheEntry) =>
  (e.retryAt ?? 0) > h.now || (e.triedAt !== undefined && h.young(e, e.triedAt));
const keyOf = (site: string, k: string) => cacheKey('jira', 'jira.issue', issueId(site, k));

/**
 * Per key: `answered` (an entry with hierarchy data, a stale one too; flagged `refresh` when it is due a refetch, as
 * fetchHierarchy judges it, and can be asked now: R3-REPARENT, so a ticket moved to another epic moves). A ticket Jira
 * says it doesn't have or the user can't see (`not-found`, a key a search answered without too, once /myself proved
 * the session: EG-R88) is answered with no parent: Root(K) = K. `failed` only
 * when it can never be answered: no site, a key the service cannot look up (fails KEY_RE, R10-KEYRE), the connection
 * not set up. Else `pending` (Revision 4): not asked yet, in flight, or failed for a passing reason (network, timeout,
 * server, rate limit, the #297 hold, an expired session, a back-off); fetchHierarchy asks it once it can, and each
 * answer or connection change re-plans. Reads the cache when asked. The roll-up walks it (hierarchyView).
 */
export function hierarchyData(h: HierarchyHooks): Hierarchy {
  const { site } = h;
  const ask = canAsk(h);
  return hierarchyView(
    {
      jiraIssue(key) {
        if (!site || !KEY_RE.test(key)) return FAILED;
        const e = h.cache.get(keyOf(site, key));
        const data =
          hierarchyOf(e) ??
          (e?.error === 'not-found' ? { key, url: `https://${site}/browse/${key}`, hierarchyKnown: true } : undefined);
        if (data) {
          const due = ask && !waiting(h, e!) && (e!.via !== 'api' || e!.stale || !h.young(e!, e!.fetchedAt));
          return due ? { state: 'answered', data, refresh: true } : { state: 'answered', data };
        }
        return !h.status || h.status.state === 'not-configured' ? FAILED : PENDING;
      },
      // EG-R93: an entry with hierarchy data is Jira's answer for that key (never a not-found or a page reading).
      *answeredPrefixes() {
        if (!site) return;
        const from = keyOf(site, '');
        for (const [k, e] of h.cache.startingWith(from))
          if (hierarchyOf(e)) yield k.slice(from.length, k.lastIndexOf('-'));
      },
    },
    site,
  );
}

/**
 * Fetches (`fetch`: the service's batched jira.issue lookup) the valid keys whose entry has no hierarchy data (none,
 * an older build's, a page reading, even a fresh one) or is no longer fresh, unless waiting; nothing without a site
 * or while the connection cannot be asked.
 */
export async function fetchHierarchy(
  keys: readonly string[],
  h: HierarchyHooks,
  fetch: (site: string, keys: string[]) => Promise<void>,
): Promise<void> {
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
