// SourceService jira.issue searches (sources.ts fetchIssues): one batch of keys, bad requests bisected (M3-R31), and
// what an answer without some of the keys means (M3-R100, EG-R88).
import type { ApiRequest, ApiResult } from '../../core/connections/types';
import { buildIssueSearch, parseIssueSearch, resolveInHalves, type ResolveResult } from '../../core/sources/jira';
import { detailOf } from './helpers';

/** One fetchIssues call's /myself verdict (M3-R100): asked at most once per call. */
export interface JiraSession {
  signedIn?: boolean;
}

/** EG-R88: a proven session's search left these keys out: they are not-found, not unauthorized. */
function absentAreNotFound(batch: readonly string[], r: ResolveResult): void {
  for (const k of batch) if (!r.issues.has(k) && r.errors.get(k) === 'unauthorized') r.errors.set(k, 'not-found');
}

/**
 * Searches `batch` on `site` through `send`; undefined when the background budget is spent (`send` answered nothing).
 * M3-R100: an answer without one requested key may be an anonymous / expired session; /myself tells (a 401 there
 * flags needs-reauth), once per `session`. EG-R88: a 200 proves the session: the absent keys are not-found, else pending.
 */
export async function searchIssues(
  batch: string[],
  site: string,
  send: (req: ApiRequest) => Promise<ApiResult | undefined>,
  session: JiraSession,
): Promise<ResolveResult | undefined> {
  let spent = false;
  const r = await resolveInHalves(batch, async (ks) => {
    const res = await send(buildIssueSearch(ks));
    if (!res) {
      spent = true;
      return { ok: true, issues: new Map() };
    }
    return res.ok
      ? { ok: true, issues: parseIssueSearch(res.data, site) }
      : { ok: false, kind: res.kind, ...detailOf(res) };
  });
  if (spent) return undefined;
  if (r.untrusted) {
    session.signedIn ??= (await send({ method: 'GET', path: '/rest/api/3/myself' }))?.ok === true;
    if (session.signedIn) absentAreNotFound(batch, r);
  }
  return r;
}
