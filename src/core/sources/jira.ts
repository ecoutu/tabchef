// Jira REST query builders and response parsers (M3 T9). Pure: no fetch, no chrome.*.
import type { ApiRequest, ConnErrorKind } from '../connections/types';
import { DEFAULT_KEY_PATTERN } from '../keys/jira-key';
import { SOURCE_QUERIES } from './registry';
import type { JiraIssue } from './types';

const KEY_RE = new RegExp(`^${DEFAULT_KEY_PATTERN}$`);
const CATEGORIES: ReadonlySet<string> = new Set(['new', 'indeterminate', 'done']);
const PROJECT_PAGE = 100;
const CHILDREN_PAGE = 100;

/** `key in (A-1,B-2)`. Keys must fully match the default key pattern (no JQL injection); throws over the batch size. */
export function buildIssueSearch(keys: string[]): ApiRequest {
  const max = SOURCE_QUERIES['jira.issue'].batch;
  if (keys.length > max) throw new Error(`too many keys in one query: ${keys.length} > ${max}`);
  for (const k of keys) if (!KEY_RE.test(k)) throw new Error(`not a Jira issue key: ${JSON.stringify(k)}`);
  return {
    method: 'GET',
    path: '/rest/api/3/search/jql',
    query: {
      jql: `key in (${keys.join(',')})`,
      fields: 'summary,status,parent,issuetype',
      maxResults: String(keys.length),
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const level = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined);

/** `status` and `statusCategory` of a `fields.status` object (an unknown category key is dropped, M3-R32). */
function readStatus(v: unknown): { status?: string; statusCategory?: JiraIssue['statusCategory'] } {
  const out: { status?: string; statusCategory?: JiraIssue['statusCategory'] } = {};
  if (!isObj(v)) return out;
  const status = str(v.name);
  if (status !== undefined) out.status = status;
  const cat = isObj(v.statusCategory) ? str(v.statusCategory.key) : undefined;
  if (cat !== undefined && CATEGORIES.has(cat)) out.statusCategory = cat as JiraIssue['statusCategory'];
  return out;
}

function readParent(v: unknown): JiraIssue['parent'] {
  if (!isObj(v)) return undefined;
  const key = str(v.key);
  if (!key) return undefined;
  const pf = isObj(v.fields) ? v.fields : {};
  const parent: NonNullable<JiraIssue['parent']> = { key };
  const lvl = isObj(pf.issuetype) ? level(pf.issuetype.hierarchyLevel) : undefined;
  if (lvl !== undefined) parent.level = lvl;
  const summary = str(pf.summary);
  if (summary !== undefined) parent.summary = summary;
  return Object.assign(parent, readStatus(pf.status));
}

/** One `/search/jql` issue: key, browse url, summary, status and level; undefined without a key. */
function readIssue(n: unknown, site: string): { issue: JiraIssue; fields: Record<string, unknown> } | undefined {
  if (!isObj(n)) return undefined;
  const key = str(n.key);
  if (!key) return undefined;
  const f = isObj(n.fields) ? n.fields : {};
  const issue: JiraIssue = { key, url: `https://${site}/browse/${key}` };
  const summary = str(f.summary);
  if (summary !== undefined) issue.summary = summary;
  Object.assign(issue, readStatus(f.status));
  const lvl = isObj(f.issuetype) ? level(f.issuetype.hierarchyLevel) : undefined;
  if (lvl !== undefined) issue.level = lvl;
  return { issue, fields: f };
}

/** `site` is a hostname ('acme.atlassian.net'). An unknown statusCategory key leaves statusCategory unset (M3-R32). */
export function parseIssueSearch(body: unknown, site: string): Map<string, JiraIssue> {
  const out = new Map<string, JiraIssue>();
  const issues = isObj(body) && Array.isArray(body.issues) ? body.issues : [];
  for (const n of issues) {
    const r = readIssue(n, site);
    if (!r) continue;
    r.issue.hierarchyKnown = true;
    const parent = readParent(r.fields.parent);
    if (parent) r.issue.parent = parent;
    out.set(r.issue.key, r.issue);
  }
  return out;
}

/**
 * The children of `parents` (jira.children): `parent = A` for one, `parent in (A,B)` for several, one page of
 * CHILDREN_PAGE from `nextPageToken`. `withSelf` (one parent): the parent itself too (`key = A OR parent = A`), so an
 * answer without a single issue is untrusted (EG-R82). Keys must fully match the default key pattern (no JQL
 * injection); throws over the batch size.
 */
export function buildChildrenSearch(parents: string[], nextPageToken?: string, withSelf = false): ApiRequest {
  const max = SOURCE_QUERIES['jira.children'].batch;
  if (parents.length === 0) throw new Error('no parent keys');
  if (parents.length > max) throw new Error(`too many parent keys in one query: ${parents.length} > ${max}`);
  for (const k of parents) if (!KEY_RE.test(k)) throw new Error(`not a Jira issue key: ${JSON.stringify(k)}`);
  const jql =
    parents.length === 1
      ? `${withSelf ? `key = ${parents[0]} OR ` : ''}parent = ${parents[0]}`
      : `parent in (${parents.join(',')})`;
  const query: Record<string, string> = { jql, fields: 'summary,status,issuetype', maxResults: String(CHILDREN_PAGE) };
  if (nextPageToken !== undefined) query.nextPageToken = nextPageToken;
  return { method: 'GET', path: '/rest/api/3/search/jql', query };
}

/**
 * One page of a children search. The fields asked hold no `parent`, so an issue here never says it has none
 * (no `hierarchyKnown`). `next`: the page's `nextPageToken`, absent on the last page (`isLast`, or no token).
 */
export function parseChildrenSearch(body: unknown, site: string): { issues: JiraIssue[]; next?: string } {
  const root = isObj(body) ? body : {};
  const issues: JiraIssue[] = [];
  for (const n of Array.isArray(root.issues) ? root.issues : []) {
    const r = readIssue(n, site);
    if (r) issues.push(r.issue);
  }
  const next = str(root.nextPageToken);
  return root.isLast !== true && next ? { issues, next } : { issues };
}

/** Halves of a key list, the first being the larger. */
export function splitOnBadRequest(keys: string[]): [string[], string[]] {
  const mid = Math.ceil(keys.length / 2);
  return [keys.slice(0, mid), keys.slice(mid)];
}

/** What a failed call may carry besides its kind (ApiResult's retryAt / sso, M3-R60). */
export interface IssueFailureDetail {
  retryAt?: number;
  sso?: { org: string; url: string };
}
export type IssueExec = (
  keys: string[],
) => Promise<{ ok: true; issues: Map<string, JiraIssue> } | ({ ok: false; kind: ConnErrorKind } & IssueFailureDetail)>;
/**
 * `details`: per failed key, the retryAt / sso of its failed call, when it had any. `untrusted`: successful calls
 * came back without a single requested key (M3-R100); their keys are `unauthorized`, and the caller re-validates.
 */
export interface ResolveResult {
  issues: Map<string, JiraIssue>;
  errors: Map<string, ConnErrorKind>;
  details: Map<string, IssueFailureDetail>;
  untrusted: boolean;
}

/**
 * Run `exec` on the keys; on `bad-request` bisect until the offending key stands alone and mark it `not-found` (M3-R31).
 * Keys absent from a successful response are `not-found` too, unless no successful response of the run returned any
 * requested key: an anonymous or expired session (and a token without browse permission) gets exactly that 200, so
 * those keys are `unauthorized` instead and the result `untrusted` (M3-R100). Any other failure applies to every key
 * of that call, with its retryAt / sso in `details`.
 */
export async function resolveInHalves(keys: string[], exec: IssueExec): Promise<ResolveResult> {
  const out: ResolveResult = { issues: new Map(), errors: new Map(), details: new Map(), untrusted: false };
  const absent: string[] = [];
  const run = async (ks: string[]): Promise<void> => {
    if (ks.length === 0) return;
    const r = await exec(ks);
    if (r.ok) {
      for (const k of ks) {
        const i = r.issues.get(k);
        if (i) out.issues.set(k, i);
        else {
          out.errors.set(k, 'not-found');
          absent.push(k);
        }
      }
    } else if (r.kind === 'bad-request') {
      if (ks.length === 1) {
        out.errors.set(ks[0]!, 'not-found');
        return;
      }
      const [a, b] = splitOnBadRequest(ks);
      await run(a);
      await run(b);
    } else {
      const detail: IssueFailureDetail = {
        ...(r.retryAt !== undefined && { retryAt: r.retryAt }),
        ...(r.sso && { sso: r.sso }),
      };
      for (const k of ks) {
        out.errors.set(k, r.kind);
        if (detail.retryAt !== undefined || detail.sso) out.details.set(k, detail);
      }
    }
  };
  await run(keys);
  if (absent.length && out.issues.size === 0) {
    out.untrusted = true;
    for (const k of absent) out.errors.set(k, 'unauthorized');
  }
  return out;
}

export function buildProjectKeysRequest(startAt = 0): ApiRequest {
  return {
    method: 'GET',
    path: '/rest/api/3/project/search',
    query: { maxResults: String(PROJECT_PAGE), startAt: String(startAt) },
  };
}

/** `next` is the startAt of the following page, absent on the last (or an empty) page. */
export function parseProjectKeys(body: unknown): { keys: string[]; next?: number } {
  const root = isObj(body) ? body : {};
  const keys: string[] = [];
  for (const v of Array.isArray(root.values) ? root.values : []) {
    const k = isObj(v) ? str(v.key) : undefined;
    if (k) keys.push(k);
  }
  const count = Array.isArray(root.values) ? root.values.length : 0;
  const startAt = typeof root.startAt === 'number' ? root.startAt : 0;
  return root.isLast === false && count > 0 ? { keys, next: startAt + count } : { keys };
}
