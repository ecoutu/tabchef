// SourceService epic tree lookups (sources.ts epicTree, Jira epic grouping follow-up #324): an epic's children
// (`parent = EPIC`) and their children (`parent in (stories)`, SOURCE_QUERIES['jira.children'].batch parents a query),
// every page, cached per epic for the jira.children TTL (15 min). Same retry rules as a listing's jira.issue lookups: an
// entry before its retryAt, or backing off after a failed answer (#190), is not asked again; nothing is asked while the
// connection cannot be (not askable, or held right after a network error, #297).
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

type Read = { ok: true; issues: JiraIssue[] } | { ok: false; kind: ConnErrorKind; retryAt?: number; sso?: { org: string; url: string } };

/** Every page of the children of `parents`, within `pages` (decremented per request). */
async function children(parents: string[], site: string, send: (req: ApiRequest) => Promise<ApiResult | undefined>, pages: { left: number }): Promise<Read> {
  const issues: JiraIssue[] = [];
  let token: string | undefined;
  do {
    if (pages.left-- <= 0) break;
    const res = await send(buildChildrenSearch(parents, token));
    if (!res) return { ok: false, kind: 'rate-limited' };
    if (!res.ok) return { ok: false, kind: res.kind, ...detailOf(res) };
    const page = parseChildrenSearch(res.data, site);
    issues.push(...page.issues);
    token = page.next;
  } while (token !== undefined);
  return { ok: true, issues };
}

/** The tree under `epic`: its children, then their children; each issue once, the epic left out. */
async function readTree(epic: string, site: string, send: (req: ApiRequest) => Promise<ApiResult | undefined>): Promise<Read> {
  const pages = { left: TREE_PAGE_CAP };
  const top = await children([epic], site, send, pages);
  if (!top.ok) return top;
  const out = new Map(top.issues.filter((i) => i.key !== epic).map((i) => [i.key, i]));
  for (const batch of chunks([...out.keys()].filter((k) => KEY_RE.test(k)), SOURCE_QUERIES['jira.children'].batch)) {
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
 * stale) and backs off. Undefined without a site, for a key the service cannot look up, or with no tree known yet.
 */
export async function epicTree(epic: string, h: Omit<HierarchyHooks, 'young'>, send: (req: ApiRequest) => Promise<ApiResult | undefined>): Promise<JiraIssue[] | undefined> {
  const { site, now } = h;
  if (!site || !KEY_RE.test(epic)) return undefined;
  const key = cacheKey('jira', 'jira.children', issueId(site, epic));
  const e = h.cache.touch(key, now);
  const known = hasData(e) ? (e!.data as JiraIssue[]) : undefined;
  const young = (at: number) => now - at < SOURCE_QUERIES['jira.children'].ttlMs;
  const waiting = e !== undefined && ((e.retryAt ?? 0) > now || (e.triedAt !== undefined && young(e.triedAt)));
  const fresh = e !== undefined && e.via === 'api' && !e.stale && young(e.fetchedAt);
  if (fresh || waiting || !askable(h.status?.state) || heldAfterError(h.status, now)) return known;
  const r = await readTree(epic, site, send);
  if (!r.ok) {
    h.cache.fail(key, r.kind, detailOf(r), now, undefined, true);
    return known;
  }
  const tree = r.issues.map((i): JiraIssue => ({ key: i.key, url: i.url, ...(i.statusCategory && { statusCategory: i.statusCategory }) }));
  h.cache.put(key, { data: tree, via: 'api', fetchedAt: now, final: false, stale: false }, now);
  return tree;
}
