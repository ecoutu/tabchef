// Mock GitHub API for the M3 end-to-end tests: one local HTTP server that is both the GitHub API
// (`apiBaseUrl` http://localhost:<port>), the Jira REST API (a classic-token style site at the same origin), and the
// pull request / Jira issue pages the tabs open. The tokens are dummies; nothing here logs request headers.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  MOCK_JIRA_EMAIL,
  MOCK_JIRA_TOKEN,
  MOCK_LOGIN,
  MOCK_TOKEN,
  type MockGhIssue,
  type MockIssue,
  type MockPr,
} from '../helpers/demo';

// The data shapes, builders and dummy credentials are shared with the store images: tests/helpers/demo.ts.
export { MOCK_JIRA_EMAIL, MOCK_JIRA_TOKEN, MOCK_TOKEN, type MockGhIssue, type MockIssue, type MockPr };
const JIRA_BASIC = `Basic ${Buffer.from(`${MOCK_JIRA_EMAIL}:${MOCK_JIRA_TOKEN}`).toString('base64')}`;
/** Answered by /_edge/tenant_info. */
export const MOCK_CLOUD_ID = '11111111-2222-3333-4444-555555555555';

export interface MockServices {
  port: number;
  /** http://localhost:<port>: the github connection's apiBaseUrl and the origin of the PR pages. */
  origin: string;
  github: {
    /** `key` is 'owner/repo#number'. */
    setPr(key: string, info: MockPr): void;
    /** `key` is 'owner/repo#number': the issue query answers it and /owner/repo/issues/<n> is titled like GitHub. */
    setIssue(key: string, info: MockGhIssue): void;
    /** The next API request (any endpoint) answers `status` with `headers` instead. One-shot. */
    failNext(status: number, headers?: Record<string, string>): void;
    /** While set, every API request (any endpoint) answers `status`, after failNext's one-shot failures; undefined stops it. */
    failAll(status: number | undefined): void;
    /** While on, the linked PR search answers from the PRs set (off: its aliases are absent, a failed search). Off at start. */
    answerSearch(on: boolean): void;
    /** API requests received so far (/graphql and /user; page loads are not counted). */
    readonly requests: number;
  };
  jira: {
    /**
     * Defines issue `key` (e.g. 'ABC-1'): the search answers it (by key, and as a child of its `parent`) and /browse/<key>
     * (or /jira/browse/<key>) is titled `[KEY] <summary> - Jira`.
     */
    setIssue(key: string, issue: MockIssue): void;
    /** While set, every Jira API request (/rest/*) answers `status`; undefined stops it. */
    failAll(status: number | undefined): void;
    /** Jira API requests received so far (/rest/* and /_edge/*). */
    readonly requests: number;
  };
  close(): Promise<void>;
}

const esc = (s: string) => s.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The PR state query of src/core/sources/github.ts (buildPrStateQuery): `r<i>: repository(owner: $o<i>, name: $n<i>)`
 * blocks of `p<j>: pullRequest(number: $k<j>)`. Answers each alias from the PRs set with setPr (null when unknown).
 * Also the issue query of src/core/sources/github-issue.ts (buildIssueQuery): `i<j>: issue(number: $k<j>)` aliases,
 * from the issues set with github.setIssue. A PR's `closes` answers both its closingIssuesReferences and, from the
 * issue's side, closedByPullRequestsReferences. And the linked PR search (buildKeySearchQuery), from the PRs set.
 */
/** 'owner/repo#n' as GraphQL's { number, repository { owner { login } name } }. */
function ref(key: string): { number: number; repository: { owner: { login: string }; name: string } } {
  const [, owner = '', name = '', n = '0'] = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key) ?? [];
  return { number: Number(n), repository: { owner: { login: owner }, name } };
}

/** A pull request node: the fields both queries ask for (extra fields are harmless to the parsers). */
function prNode(key: string, pr: MockPr): Record<string, unknown> {
  const r = ref(key);
  return {
    ...r,
    title: pr.title,
    url: `https://github.com/${r.repository.owner.login}/${r.repository.name}/pull/${r.number}`,
    state: pr.state,
    isDraft: false,
    merged: pr.state === 'MERGED',
    mergedAt: pr.mergedAt ?? null,
    headRefName: pr.headRefName ?? null,
    closingIssuesReferences: { nodes: (pr.closes ?? []).map(ref) },
  };
}

function answerPrQuery(
  query: string,
  variables: Record<string, unknown>,
  prs: Map<string, MockPr>,
  ghIssues: Map<string, MockGhIssue>,
  search: boolean,
): unknown {
  const data: Record<string, unknown> = {};
  let repo: { alias: string; key: string } | undefined;
  for (const m of query.matchAll(
    /(r\d+): repository\(owner: \$(o\d+), name: \$(n\d+)\)|(p\d+): pullRequest\(number: \$(k\d+)\)|(i\d+): issue\(number: \$(k\d+)\)/g,
  )) {
    if (m[1]) {
      repo = { alias: m[1], key: `${String(variables[m[2]!])}/${String(variables[m[3]!])}` };
      data[repo.alias] = {};
      continue;
    }
    if (!repo) continue;
    if (m[6]) {
      const n = Number(variables[m[7]!]);
      const issue = ghIssues.get(`${repo.key}#${n}`.toLowerCase());
      const key = `${repo.key}#${n}`.toLowerCase();
      const closedBy = [...prs]
        .filter(([, pr]) => pr.closes?.some((c) => c.toLowerCase() === key))
        .map(([k, pr]) => prNode(k, pr));
      (data[repo.alias] as Record<string, unknown>)[m[6]] = issue
        ? {
            title: issue.title,
            state: issue.state,
            stateReason: null,
            url: `https://github.com/${repo.key}/issues/${n}`,
            closedByPullRequestsReferences: { nodes: closedBy },
          }
        : null;
      continue;
    }
    const n = Number(variables[m[5]!]);
    const pr = prs.get(`${repo.key}#${n}`);
    (data[repo.alias] as Record<string, unknown>)[m[4]!] = pr ? prNode(`${repo.key}#${n}`, pr) : null;
  }
  // The linked PR search of buildKeySearchQuery: `s<i>: search(type: ISSUE, …, query: $q<i>)`, one alias for a key in
  // the title ("KEY" in:title) and one for it in the branch (head:KEY); the scope (org:/involves:) is not checked.
  if (search)
    for (const m of query.matchAll(/(s\d+): search\(type: ISSUE, first: \d+, query: \$(q\d+)\)/g)) {
      const q = String(variables[m[2]!] ?? '');
      const title = /^"([^"]+)" in:title /.exec(q)?.[1];
      const head = /^head:(\S+) /.exec(q)?.[1];
      const hits = [...prs].filter(
        ([, pr]) =>
          (title !== undefined && pr.title.includes(title)) ||
          (head !== undefined && (pr.headRefName ?? '').includes(head)),
      );
      data[m[1]!] = { nodes: hits.map(([k, pr]) => prNode(k, pr)) };
    }
  data.rateLimit = { cost: 1, remaining: 4999, limit: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() };
  return { data };
}

export async function startMockServices(): Promise<MockServices> {
  const prs = new Map<string, MockPr>();
  const ghIssues = new Map<string, MockGhIssue>();
  const failures: { status: number; headers: Record<string, string> }[] = [];
  let failing: number | undefined;
  let search = false;
  let requests = 0;
  const issues = new Map<string, MockIssue>();
  let jiraRequests = 0;
  let jiraFailing: number | undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/graphql' || url.pathname === '/user') {
      requests++;
      const fail = failures.shift() ?? (failing !== undefined ? { status: failing, headers: {} } : undefined);
      if (fail) {
        const message =
          fail.status === 401
            ? 'Bad credentials'
            : fail.status === 403
              ? 'You have exceeded a secondary rate limit.'
              : 'Error';
        json(fail.status, { message }, fail.headers);
        req.resume();
        return;
      }
      if (req.headers.authorization !== `Bearer ${MOCK_TOKEN}`) {
        json(401, { message: 'Bad credentials' });
        req.resume();
        return;
      }
      if (url.pathname === '/user') {
        json(200, { login: MOCK_LOGIN });
        req.resume();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => {
        raw += c;
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw) as { query?: unknown; variables?: unknown };
          json(
            200,
            answerPrQuery(
              String(body.query ?? ''),
              (body.variables ?? {}) as Record<string, unknown>,
              prs,
              ghIssues,
              search,
            ),
          );
        } catch {
          json(400, { message: 'Problems parsing JSON' });
        }
      });
      return;
    }
    if (url.pathname === '/_edge/tenant_info') {
      jiraRequests++;
      json(200, { cloudId: MOCK_CLOUD_ID });
      return;
    }
    if (url.pathname.startsWith('/rest/api/3/')) {
      jiraRequests++;
      if (jiraFailing !== undefined) {
        json(jiraFailing, { errorMessages: ['Service unavailable'] });
        return;
      }
      if (req.headers.authorization !== JIRA_BASIC) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        res.end('Client must be authenticated to access this resource.');
        return;
      }
      if (url.pathname === '/rest/api/3/myself') {
        json(200, { accountId: 'e2e-account', displayName: 'E2E User' });
        return;
      }
      if (url.pathname === '/rest/api/3/search/jql') {
        // `key in (A-1,B-2)`; keys not set with setIssue are simply absent (200), like the real API. Or a ticket's children.
        const issueTypeName = (level?: number): string =>
          level === -1 ? 'Subtask' : level === 1 ? 'Epic' : level === 2 ? 'Initiative' : 'Task';
        // The parent as Jira embeds it: its summary and status, and its hierarchyLevel only when the child sets `parentLevel`.
        const parentField = (child: MockIssue) => {
          const pk = child.parent!,
            p = issues.get(pk);
          return {
            id: String(10_000 + Number(pk.split('-')[1])),
            key: pk,
            fields: p && {
              summary: p.summary,
              status: { name: p.status, statusCategory: { key: p.category, name: p.status } },
              issuetype: {
                name: issueTypeName(p.level),
                ...(child.parentLevel === true && { hierarchyLevel: p.level }),
              },
            },
          };
        };
        const node = (k: string) => {
          const i = issues.get(k)!;
          return {
            id: String(10_000 + Number(k.split('-')[1])),
            key: k,
            self: `/rest/api/3/issue/${k}`,
            fields: {
              summary: i.summary,
              status: { name: i.status, statusCategory: { key: i.category, name: i.status } },
              issuetype: { name: issueTypeName(i.level), hierarchyLevel: i.level },
              ...(i.parent !== undefined && { parent: parentField(i) }),
            },
          };
        };
        const jql = url.searchParams.get('jql') ?? '';
        // A ticket's children (#324, jira.children): `parent = A` or `parent in (A,B)`, from the issues whose `parent` is
        // one of them, maxResults a page; a page with more after it carries a nextPageToken (here the next offset).
        // `key = A OR parent = A` (an epic's tree, EG-R82) answers A itself first, when it exists.
        const self = /^key = ([A-Z][A-Z0-9]*-\d+) OR /.exec(jql)?.[1];
        const one = /^(?:key = [A-Z][A-Z0-9]*-\d+ OR )?parent = ([A-Z][A-Z0-9]*-\d+)$/.exec(jql)?.[1];
        const parents = one !== undefined ? [one] : /^parent in \(([^)]*)\)$/.exec(jql)?.[1]?.split(',');
        if (parents) {
          const all = [
            ...(self !== undefined && issues.has(self) ? [self] : []),
            ...[...issues].filter(([, i]) => i.parent !== undefined && parents.includes(i.parent)).map(([k]) => k),
          ];
          const from = Number(url.searchParams.get('nextPageToken') ?? 0) || 0;
          const max = Math.max(1, Number(url.searchParams.get('maxResults') ?? 50) || 50);
          const more = from + max < all.length;
          json(200, {
            issues: all.slice(from, from + max).map(node),
            ...(more ? { nextPageToken: String(from + max), isLast: false } : { isLast: true }),
          });
          return;
        }
        const wanted = /key in \(([^)]*)\)/.exec(jql)?.[1]?.split(',') ?? [];
        json(200, { issues: wanted.filter((k) => issues.has(k)).map(node), isLast: true });
        return;
      }
      json(404, { errorMessages: ['Not found'] });
      return;
    }
    // A Jira board page: like Jira's SPA, it drops &atlOrigin= (a shared link's tracking param) from its URL with
    // history.replaceState, here 12 s after load: later than a new tab stays new for duplicate detection.
    if (/^\/jira\/software\/projects\/[^/]+\/boards\/\d+$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>SCRUM board - Agile Board - Jira</title><p>tabchef e2e mock board</p><script>
setTimeout(() => { const u = new URL(location.href); u.searchParams.delete('atlOrigin'); history.replaceState(history.state, '', u); }, 12000);
</script>`);
      return;
    }
    // Jira issue pages: /browse/<KEY> and Jira Cloud's /jira/browse/<KEY> (#300) are titled like a real one.
    const b = /^(?:\/jira)?\/browse\/([A-Z][A-Z0-9]*-\d+)/.exec(url.pathname);
    if (b) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><title>${esc(`[${b[1]}] ${issues.get(b[1]!)?.summary ?? 'Issue'} - Jira`)}</title><p>tabchef e2e mock</p>`,
      );
      return;
    }
    // GitHub issue pages: /<owner>/<repo>/issues/<n> is titled like a real one.
    const gi = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(url.pathname);
    if (gi) {
      const title = `${ghIssues.get(`${gi[1]}/${gi[2]}#${gi[3]}`.toLowerCase())?.title ?? 'Issue'} · Issue #${gi[3]} · ${gi[1]}/${gi[2]}`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>${esc(title)}</title><p>tabchef e2e mock</p>`);
      return;
    }
    // Pages: /<owner>/<repo>/pull/<n> is titled like a real PR page; anything else after its path.
    const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url.pathname);
    const pr = m ? prs.get(`${m[1]}/${m[2]}#${m[3]}`) : undefined;
    const title = m ? `${pr?.title ?? 'Pull request'} · Pull Request #${m[3]} · ${m[1]}/${m[2]}` : url.pathname;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${esc(title)}</title><p>tabchef e2e mock</p>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    jira: {
      setIssue: (key, info) => {
        issues.set(key, info);
      },
      failAll: (status) => {
        jiraFailing = status;
      },
      get requests() {
        return jiraRequests;
      },
    },
    port,
    origin: `http://localhost:${port}`,
    github: {
      setPr: (key, info) => {
        prs.set(key, info);
      },
      setIssue: (key, info) => {
        ghIssues.set(key.toLowerCase(), info);
      },
      failNext: (status, headers = {}) => {
        failures.push({ status, headers });
      },
      failAll: (status) => {
        failing = status;
      },
      answerSearch: (on) => {
        search = on;
      },
      get requests() {
        return requests;
      },
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
