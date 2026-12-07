// SourceService helpers (sources.ts): lookup targets and cache keys, the optimistic condition used to find what a
// rule asks for, and how connection states and errors decide asking, page fallback and listing holds (#297).
import type { ConnErrorKind, ConnectionDef, ConnectionState, ConnectionStatus } from '../../core/connections/types';
import { issueKey, type IssueRef } from '../../core/keys/github-issue';
import { DEFAULT_KEY_PATTERN } from '../../core/keys/jira-key';
import type { Cond, Rule, SourceQueryKind } from '../../core/lang/types';
import { prKey, type PrRef } from '../../core/sources/github';
import { type IssueFailureDetail } from '../../core/sources/jira';

/**
 * A Jira issue names its site (the tab's host, M3-R110): only the connected site's issues are looked up through the
 * API. A GitHub issue (`ghIssue`) is lower-cased like a PR (M3-R61).
 */
export type Target = { pr: PrRef } | { ghIssue: IssueRef } | { issue: string; site: string };

export const KEY_RE = new RegExp(`^${DEFAULT_KEY_PATTERN}$`);
export const NAME_RE = /^[A-Za-z0-9_.-]+$/;
export const TRUE: Cond = { all: [] };
export const NO_DATA = '[]';

export function hasField(c: Cond): boolean {
  if ('field' in c) return true;
  if ('all' in c) return c.all.some(hasField);
  if ('any' in c) return c.any.some(hasField);
  if ('not' in c) return hasField(c.not);
  return false;
}
/** `c` with every `field` condition (and every `not` over one) true: the captures of a match the data may still allow. */
export function optimistic(c: Cond): Cond {
  if ('field' in c) return TRUE;
  if ('all' in c) return { all: c.all.map(optimistic) };
  if ('any' in c) return { any: c.any.map(optimistic) };
  if ('not' in c) return hasField(c.not) ? TRUE : c;
  return c;
}
export const optimisticOf = new WeakMap<Rule, Cond>();

/** The Jira site a connection talks to (its `jira.site`, else its base host), or undefined (an unset template). */
export function siteOf(def: ConnectionDef | undefined): string | undefined {
  if (!def) return undefined;
  if (def.jira?.site) return def.jira.site;
  try {
    return new URL(def.baseUrl).host;
  } catch {
    return undefined;
  }
}
export const issueId = (site: string, key: string) => `${site}/${key}`;

/**
 * The lookup target of rendered `args` on a tab at `url`, or undefined (missing / malformed args, or a query rules
 * cannot name). A jira.issue target is keyed by the tab's host too: the same key on two sites is two issues (M3-R110).
 */
export function targetOf(
  query: SourceQueryKind,
  a: Record<string, string>,
  url: string,
): { target: Target; id: string } | undefined {
  if (query === 'github.pull_request') {
    const [owner, repo, n] = [a.owner?.toLowerCase(), a.repo?.toLowerCase(), a.number]; // M3-R61
    if (!owner || !repo || !NAME_RE.test(owner) || !NAME_RE.test(repo) || !n || !/^[1-9]\d{0,9}$/.test(n))
      return undefined;
    const pr = { owner, repo, number: Number(n) };
    return { target: { pr }, id: prKey(pr) };
  }
  if (query === 'github.issue') {
    const [owner, repo, n] = [a.owner?.toLowerCase(), a.repo?.toLowerCase(), a.number]; // M3-R61
    if (!owner || !repo || !NAME_RE.test(owner) || !NAME_RE.test(repo) || !n || !/^[1-9]\d{0,9}$/.test(n))
      return undefined;
    const ghIssue = { owner, repo, number: Number(n) };
    return { target: { ghIssue }, id: issueKey(ghIssue) };
  }
  if (query === 'jira.issue' && a.key && KEY_RE.test(a.key)) {
    let site: string;
    try {
      site = new URL(url).host;
    } catch {
      return undefined;
    }
    return { target: { issue: a.key, site }, id: issueId(site, a.key) };
  }
  return undefined;
}
export const cacheKey = (connection: string, query: SourceQueryKind, id: string) => `${connection}|${query}|${id}`;

/** The error of an entry whose connection is not `ok`, or not usable at its rules' level ('ok' → not-configured; M3-R62: stale and none entries always carry one). */
export function stateError(s: ConnectionState | undefined): ConnErrorKind {
  if (s === 'needs-reauth') return 'unauthorized';
  if (s === 'rate-limited') return 'rate-limited';
  if (s === 'error') return 'server';
  return 'not-configured';
}
/**
 * #297: a connection the API can be asked through. `error` (the last request failed with a network error, a timeout or
 * a 5xx) is not terminal: the next request is the retry, and only a success clears the error. Not `needs-reauth`,
 * `rate-limited` or `not-configured`: those need the user, or wait for their retryAt.
 */
export const askable = (s: ConnectionState | undefined) => s === 'ok' || s === 'error';
/** #297: answers that say the connection is down, not that it refused: the lookups read their page where they may. */
export const DOWN = new Set<ConnErrorKind>(['network', 'timeout', 'server']);
/**
 * #297: those of DOWN after which the rest of the serialized task asks that connection no more: each try can take the
 * 15 s request timeout. A timeout counts even when one heavy query alone was slow: the next refresh asks again. Not a
 * 5xx: it comes back fast, and may be one heavy query's alone.
 */
export const UNREACHABLE = new Set<ConnErrorKind>(['network', 'timeout']);
/**
 * #297: how long after a network or timeout error (ConnectionStatus.lastErrorAt) listings (popup and project views),
 * popup refreshes and tab refreshes answer from the cache instead of asking: each would wait out the request timeout,
 * and the Projects list waits behind every refresh on the chain (tab refreshes follow each tab change). The sources
 * alarm and the retry alarm (both `alarm`) keep asking. A 5xx answers fast and sets no hold.
 */
export const LISTING_ERROR_HOLD_MS = 2 * 60_000;
/** #297: whether LISTING_ERROR_HOLD_MS holds for this connection now (listings, popup and tab refreshes). */
export const heldAfterError = (st: ConnectionStatus | undefined, now: number): boolean =>
  st?.state === 'error' && st.lastErrorAt !== undefined && now - st.lastErrorAt < LISTING_ERROR_HOLD_MS;
/**
 * #297: how long after a 5xx tab refreshes do not ask that connection again (it is still `error`). A 5xx answers fast,
 * so nothing waits on it (listings and the popup keep asking; listings back off per key), but tab refreshes follow
 * every tab change: without this an outage is asked every few seconds while the user browses. The alarms keep asking.
 */
export const SERVER_ERROR_HOLD_MS = 30_000;
export const detailOf = (r: { retryAt?: number; sso?: { org: string; url: string } }): IssueFailureDetail => ({
  ...(r.retryAt !== undefined && { retryAt: r.retryAt }),
  ...(r.sso && { sso: r.sso }),
});
export const chunks = <T>(xs: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
