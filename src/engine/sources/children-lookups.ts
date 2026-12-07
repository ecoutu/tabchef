// SourceService epic tree lookups (sources.ts epicTree, Jira epic grouping follow-up #324): an epic's children
// (`key = EPIC OR parent = EPIC`: the epic too, EG-R82) and their children (`parent in (stories)`,
// SOURCE_QUERIES['jira.children'].batch parents a query), every page, cached per epic for the jira.children TTL
// (15 min). Same retry rules as a listing's jira.issue lookups: an entry before its retryAt, or backing off after a
// failed answer (#190, jira.issue's window, EG-R82), is not asked again; nothing is asked while the connection cannot
// be (not askable, or held right after a network error, #297). An answer without a single issue (not even the epic) is
// untrusted, as jira.issue's (M3-R100): see epicTree.
import type { ApiRequest, ApiResult, ConnErrorKind } from '../../core/connections/types';
import { buildChildrenSearch, parseChildrenSearch } from '../../core/sources/jira';
import { SOURCE_QUERIES } from '../../core/sources/registry';
import type { JiraIssue } from '../../core/sources/types';
import { hasData } from '../source-cache';
import { askable, cacheKey, chunks, detailOf, heldAfterError, issueId, KEY_RE } from './helpers';
import type { HierarchyHooks } from './hierarchy-lookups';

/**
 * The most search pages one tree fetch reads (CHILDREN_PAGE issues each): a backstop against a huge epic, or a server
 * that never ends its paging. The tree is fetched at most once per epic per TTL, and only for an epic's card (EG-R12),
 * so a normal epic costs one or two pages per 15 minutes. Past it, the tree is what was read (no subtask when the
 * epic's own children use every page), cached as a complete one for the TTL: the card's count may then be low.
 */
export const TREE_PAGE_CAP = 10;

type Read =
  | { ok: true; issues: JiraIssue[] }
  | { ok: false; kind: ConnErrorKind; retryAt?: number; sso?: { org: string; url: string }; untrusted?: true };

/** Every page of the children of `parents` (`withSelf`: the parent too), within `pages` (decremented per request). */
async function children(
  parents: string[],
  site: string,
  send: (req: ApiRequest) => Promise<ApiResult | undefined>,
  pages: { left: number },
  withSelf = false,
): Promise<Read> {
  const issues: JiraIssue[] = [];
  let token: string | undefined;
  do {
    if (pages.left-- <= 0) break;
    const res = await send(buildChildrenSearch(parents, token, withSelf));
    if (!res) return { ok: false, kind: 'rate-limited' };
    if (!res.ok) return { ok: false, kind: res.kind, ...detailOf(res) };
    const page = parseChildrenSearch(res.data, site);
    issues.push(...page.issues);
    token = page.next;
  } while (token !== undefined);
  return { ok: true, issues };
}

/** The tree under `epic`: its children, then their children; each issue once, the epic left out. */
async function readTree(
  epic: string,
  site: string,
  send: (req: ApiRequest) => Promise<ApiResult | undefined>,
): Promise<Read> {
  const pages = { left: TREE_PAGE_CAP };
  const top = await children([epic], site, send, pages, true);
  if (!top.ok) return top;
  // EG-R82 (M3-R100): the epic itself is asked too, so an answer without a single issue is an anonymous / expired
  // session (or no browse permission), never "no children".
  if (top.issues.length === 0) return { ok: false, kind: 'unauthorized', untrusted: true };
  const out = new Map(top.issues.filter((i) => i.key !== epic).map((i) => [i.key, i]));
  for (const batch of chunks(
    [...out.keys()].filter((k) => KEY_RE.test(k)),
    SOURCE_QUERIES['jira.children'].batch,
  )) {
    if (pages.left <= 0) break;
    const sub = await children(batch, site, send, pages);
    if (!sub.ok) return sub;
    for (const i of sub.issues) if (i.key !== epic && !out.has(i.key)) out.set(i.key, i);
  }
  return { ok: true, issues: [...out.values()] };
}

/**
 * The cached tree under `epic` on the connection's site (`h.site`), fetched first when it is due (none yet, not from
 * the API, stale, or older than the jira.children TTL) and may be asked (`send`: the service's request, through the
 * connection). Kept small in the cache: key, url and status category. A failed fetch keeps the last tree (marked
 * stale) and backs off for jira.issue's window (`h.young`). An untrusted answer (EG-R82: not even the epic) is a failed
 * `unauthorized` fetch that also sends one GET /myself, whose 401 flags the connection needs-reauth (as fetchIssues).
 * Undefined without a site, for a key the service cannot look up, or with no tree known yet.
 */
export async function epicTree(
  epic: string,
  h: HierarchyHooks,
  send: (req: ApiRequest) => Promise<ApiResult | undefined>,
): Promise<JiraIssue[] | undefined> {
  const { site, now } = h;
  if (!site || !KEY_RE.test(epic)) return undefined;
  const key = cacheKey('jira', 'jira.children', issueId(site, epic));
  const e = h.cache.touch(key, now);
  const known = hasData(e) ? (e!.data as JiraIssue[]) : undefined;
  const young = (at: number) => now - at < SOURCE_QUERIES['jira.children'].ttlMs;
  // EG-R82: a failed fetch backs off for jira.issue's window (spec: "same retry and rate limits"); a tree keeps the TTL.
  const waiting = e !== undefined && ((e.retryAt ?? 0) > now || (e.triedAt !== undefined && h.young(e, e.triedAt)));
  const fresh = e !== undefined && e.via === 'api' && !e.stale && young(e.fetchedAt);
  if (fresh || waiting || !askable(h.status?.state) || heldAfterError(h.status, now)) return known;
  const r = await readTree(epic, site, send);
  if (!r.ok) {
    if (r.untrusted) await send({ method: 'GET', path: '/rest/api/3/myself' }); // a 401 there flags needs-reauth
    h.cache.fail(key, r.kind, detailOf(r), now, undefined, true);
    return known;
  }
  const tree = r.issues.map((i): JiraIssue => ({
    key: i.key,
    url: i.url,
    ...(i.statusCategory && { statusCategory: i.statusCategory }),
  }));
  h.cache.put(key, { data: tree, via: 'api', fetchedAt: now, final: false, stale: false }, now);
  return tree;
}
