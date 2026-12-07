// SourceService (M3 T11): a fake ConnectionManager (GraphQL / Jira responses from tables) and a fake clock.
import { describe, expect, it, vi } from 'vitest';
import {
  CACHE_MAX,
  freshnessMs,
  LISTING_ERROR_HOLD_MS,
  POPUP_THROTTLE_MS,
  SERVER_ERROR_HOLD_MS,
  SOURCE_CACHE_KEY,
  SourceService,
  type SourceServiceDeps,
} from '../../src/engine/sources';
import type { ApiRequest, ApiResult, ConnectionDef, ConnectionState } from '../../src/core/connections/types';
import type { CompiledRule, Program, Rule, SourceSpec, TabFacts } from '../../src/core/lang/types';
import type { Snapshot, TabSnap } from '../../src/core/types';
import type { NeedsKind } from '../../src/core/lang/needs';
import { walk } from '../../src/core/sources/hierarchy';
import { TREE_PAGE_CAP } from '../../src/engine/sources/children-lookups';

const MIN = 60_000;
const GITHUB: ConnectionDef = {
  id: 'github',
  kind: 'github',
  label: 'GitHub',
  baseUrl: 'https://github.com',
  apiBaseUrl: 'https://api.github.com',
  hosts: ['https://github.com/*', 'https://api.github.com/*'],
  auth: 'token',
  scopes: [],
};
const JIRA: ConnectionDef = {
  id: 'jira',
  kind: 'jira',
  label: 'Jira',
  baseUrl: 'https://acme.atlassian.net',
  apiBaseUrl: 'https://acme.atlassian.net',
  hosts: ['https://acme.atlassian.net/*'],
  auth: 'token',
  scopes: [],
  jira: { site: 'acme.atlassian.net', tokenKind: 'classic' },
};

const prSource: SourceSpec = {
  connection: 'github',
  query: 'github.pull_request',
  args: { owner: '{owner}', repo: '{repo}', number: '{num}' },
  fields: { state: 'state', mergedAt: 'mergedAt' },
  fallback: { adapter: 'github.prPage' },
};
const prRule: Rule = {
  id: 'pr',
  name: 'PR',
  enabled: true,
  source: prSource,
  // A field condition: requestsFor treats it as true to get the captures.
  match: {
    all: [
      { url: 'github.com/:owner/:repo/pull/:num' },
      { not: { field: { field: 'source.state', op: '==', value: 'merged' } } },
    ],
  },
  actions: [{ group: { title: 'PRs', color: 'blue' } }],
};
const issueRule: Rule = {
  id: 'issue',
  name: 'Issue',
  enabled: true,
  source: {
    connection: 'jira',
    query: 'jira.issue',
    args: { key: '{key}' },
    fields: { status: 'status', cat: 'statusCategory' },
    fallback: { adapter: 'jira.issuePage' },
  },
  match: { url: '*.atlassian.net/browse/:key' },
  actions: [{ group: { title: 'Issues', color: 'red' } }],
};
const program = (...rules: Rule[]): Program => ({
  rules: rules.map((rule, index): CompiledRule => ({
    key: `rec/${rule.id}`,
    rule,
    recipeId: 'rec',
    index,
    dryRun: false,
  })),
  views: [],
  tables: {},
  dedupe: {
    mode: 'exact',
    followFragment: false,
    keepFragment: false,
    matchTitle: false,
  } as unknown as Program['dedupe'],
  needs: {},
});

const tab = (id: number, url: string, o: Partial<TabSnap> = {}): TabSnap => ({
  id,
  windowId: 1,
  index: id,
  url,
  title: `t${id}`,
  pinned: false,
  groupId: -1,
  incognito: false,
  discarded: false,
  active: false,
  audible: false,
  ...o,
});
const prTab = (id: number, n = id, o: Partial<TabSnap> = {}, repo = 'acme/api') =>
  tab(id, `https://github.com/${repo}/pull/${n}`, o);

/** storage.local stand-in (KeyValueArea). */
function memLocal() {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: vi.fn(async (k: string | string[]) =>
      Object.fromEntries(
        (Array.isArray(k) ? k : [k]).filter((x) => x in data).map((x) => [x, structuredClone(data[x])]),
      ),
    ),
    set: vi.fn(async (o: Record<string, unknown>) => {
      Object.assign(data, structuredClone(o));
    }),
    remove: vi.fn(async () => {}),
  };
}

/** A GraphQL PR-state response for the query's aliases, states from `states` ('owner/repo#n' → GitHub state). */
function prResponse(req: ApiRequest, states: Map<string, string>): ApiResult {
  const { query, variables } = req.json as { query: string; variables: Record<string, unknown> };
  const data: Record<string, Record<string, unknown>> = {};
  let repo = '';
  for (const m of query.matchAll(
    /(r\d+): repository\(owner: \$(o\d+), name: \$(n\d+)\)|(p\d+): pullRequest\(number: \$(k\d+)\)/g,
  )) {
    if (m[1]) {
      repo = m[1];
      data[repo] = { _key: `${String(variables[m[2]!])}/${String(variables[m[3]!])}` };
    } else {
      const key = `${String(data[repo]!._key)}#${String(variables[m[5]!])}`;
      const state = states.get(key) ?? 'OPEN';
      data[repo]![m[4]!] = {
        state,
        merged: state === 'MERGED',
        mergedAt: state === 'MERGED' ? '2026-10-01T00:00:00Z' : null,
        isDraft: false,
        url: `https://github.com/${key.replace('#', '/pull/')}`,
      };
    }
  }
  for (const r of Object.values(data)) delete r._key;
  return { ok: true, status: 200, data: { data } };
}
const prsIn = (req: ApiRequest) => [...(req.json as { query: string }).query.matchAll(/pullRequest\(/g)].length;

interface Setup {
  tabs?: TabSnap[];
  rules?: Rule[];
  states?: Map<string, string>;
  conn?: Record<string, ConnectionState>;
  facts?: Record<number, NonNullable<TabFacts['page']>>;
  granted?: boolean;
  canSend?: boolean;
  local?: ReturnType<typeof memLocal>;
  fetch?: (id: string, req: ApiRequest) => Promise<ApiResult>;
  /** Per rule key, the kind of alternative it runs at (PermissionsManager.levelFor); default: every rule at its connection. */
  levels?: Record<string, NeedsKind | undefined>;
  /** Program.refreshEvery (the recipes' "check every" settings), by recipe id; none: the default period. */
  refreshEvery?: Record<string, string>;
}
function setup(o: Setup = {}) {
  let now = Date.parse('2026-11-02T10:00:00Z');
  const snap: Snapshot = { tabs: o.tabs ?? [], groups: [], windows: [{ id: 1, type: 'normal', focused: true }] };
  const states = o.states ?? new Map<string, string>();
  const conn = { github: 'ok', jira: 'ok', ...o.conn } as Record<string, ConnectionState>;
  /** Per connection, when its last network/timeout/5xx error was recorded (ConnectionStatus.lastErrorAt). */
  const errorAt: Record<string, number> = {};
  const fetch = vi.fn(o.fetch ?? (async (_id: string, req: ApiRequest) => prResponse(req, states)));
  const local = o.local ?? memLocal();
  const canSend = vi.fn(async () => ({ ok: o.canSend ?? true }));
  const facts = { get: vi.fn((id: number) => o.facts?.[id]) };
  const onUpdated = vi.fn();
  const deps: SourceServiceDeps = {
    conn: {
      fetch,
      status: vi.fn(async (id?: string) =>
        Object.entries(conn)
          .filter(([k]) => id === undefined || k === id)
          .map(([k, state]) => ({
            id: k,
            state,
            ssoRequired: [],
            scopes: [],
            ...(errorAt[k] !== undefined && { lastErrorAt: errorAt[k] }),
          })),
      ),
      defs: vi.fn(async () => [GITHUB, JIRA]),
    },
    limiter: { canSend },
    getProgram: async () => ({
      ...program(...(o.rules ?? [prRule])),
      ...(o.refreshEvery && { refreshEvery: o.refreshEvery }),
    }),
    levelFor: vi.fn(async (k: string) => (o.levels && Object.hasOwn(o.levels, k) ? o.levels[k] : 'connection')),
    port: { snapshot: vi.fn(async () => structuredClone(snap)), hasPermission: vi.fn(async () => o.granted ?? false) },
    facts,
    local,
    now: () => now,
    onUpdated,
  };
  const svc = new SourceService(deps);
  return {
    svc,
    deps,
    fetch,
    local,
    canSend,
    facts,
    onUpdated,
    snap,
    conn,
    states,
    errorAt,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    make: () => new SourceService(deps),
  };
}
const stateOf = (svc: SourceService, tabId: number, key = 'rec/pr') => svc.factsFor(tabId)?.[key];

describe('SourceService: batching', () => {
  it('120 open PR tabs → 3 GraphQL calls (50/50/20)', async () => {
    const t = setup({ tabs: Array.from({ length: 120 }, (_, i) => prTab(i + 1)) });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(3);
    expect(t.fetch.mock.calls.map(([, req]) => prsIn(req))).toEqual([50, 50, 20]);
    const [id, req] = t.fetch.mock.calls[0]!;
    expect(id).toBe('github');
    expect(req).toMatchObject({ method: 'POST', path: '/graphql', background: true });
    expect(stateOf(t.svc, 7)).toMatchObject({ via: 'api', data: { state: 'open' }, stale: false });
  });

  it('owner/repo are case-normalized: Acme/API and acme/api are one PR in one alias (M3-R61)', async () => {
    const t = setup({ tabs: [prTab(1, 7, {}, 'Acme/API'), prTab(2, 7)] });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(prsIn(t.fetch.mock.calls[0]![1])).toBe(1);
    expect((t.fetch.mock.calls[0]![1].json as { variables: Record<string, unknown> }).variables).toMatchObject({
      o0: 'acme',
      n0: 'api',
    });
    expect(stateOf(t.svc, 1)?.data).toEqual({ state: 'open' });
    expect(stateOf(t.svc, 2)?.data).toEqual({ state: 'open' });
  });

  it('requestsFor skips exempt URLs and includes discarded and frozen tabs; field conditions count as true', async () => {
    const t = setup();
    const snap: Snapshot = {
      ...t.snap,
      tabs: [
        prTab(1),
        prTab(2, 2, { discarded: true }),
        prTab(3, 3, { frozen: true }),
        tab(4, 'chrome://newtab/'),
        tab(5, 'https://example.com/'),
      ],
    };
    const reqs = t.svc.requestsFor(snap, program(prRule));
    expect(reqs.map((r) => r.tabId)).toEqual([1, 2, 3]);
    expect(reqs[0]).toMatchObject({ ruleKey: 'rec/pr', connection: 'github', query: 'github.pull_request' });
  });
});

describe('SourceService: cache and refresh', () => {
  it("#198: with 'check every' at 1 min, an open PR older than 1 min is refetched on the alarm refresh; a merged one never", async () => {
    const t = setup({
      tabs: [prTab(1), prTab(2)],
      states: new Map([['acme/api#1', 'MERGED']]),
      refreshEvery: { 'merged-prs': '1m' },
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(30_000);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1); // still fresh
    for (let i = 0; i < 10; i++) {
      t.advance(MIN);
      await t.svc.refresh('alarm');
    }
    expect(t.fetch).toHaveBeenCalledTimes(11);
    expect(
      t.fetch.mock.calls
        .slice(1)
        .every(
          ([, req]) => prsIn(req) === 1 && (req.json as { variables: Record<string, unknown> }).variables.k0 === 2,
        ),
    ).toBe(true);
  });

  it('#198: an alarm firing a moment early still refetches what the last one fetched (no skipped period)', async () => {
    const t = setup({ tabs: [prTab(1)], refreshEvery: { 'merged-prs': '1m' } });
    await t.svc.refresh('alarm');
    t.advance(MIN - 500);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });

  it('#198: without a "check every" setting, an open PR is still reused for 5 min', async () => {
    const t = setup({ tabs: [prTab(1)] });
    await t.svc.refresh('alarm');
    t.advance(MIN);
    await t.svc.refresh('alarm');
    t.advance(3 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });

  it("#198: freshnessMs caps the status lookups at the 'check every' period, not the key search or Jira projects", () => {
    const p = (refreshEvery?: Record<string, string>) => ({
      ...program(prRule),
      ...(refreshEvery && { refreshEvery }),
    });
    for (const q of ['github.pull_request', 'github.issue', 'jira.issue'] as const) {
      expect(freshnessMs(q, p())).toBe(5 * MIN);
      expect(freshnessMs(q, p({ a: '1m' }))).toBe(MIN);
      expect(freshnessMs(q, p({ a: '2m', b: '30m' }))).toBe(2 * MIN);
      expect(freshnessMs(q, p({ a: '30m' }))).toBe(5 * MIN); // never longer than the query's own TTL
    }
    expect(freshnessMs('github.search_prs_by_key', p({ a: '1m' }))).toBe(15 * MIN);
    expect(freshnessMs('jira.projects', p({ a: '1m' }))).toBe(24 * 60 * MIN);
  });

  it('a merged PR is fetched once and never refetched over 1 h of alarms; an open PR is refetched after 5 min', async () => {
    const t = setup({ tabs: [prTab(1), prTab(2)], states: new Map([['acme/api#1', 'MERGED']]) });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({
      data: { state: 'merged', mergedAt: '2026-10-01T00:00:00Z' },
      final: true,
    });
    t.advance(4 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1); // the open one is still fresh
    for (let i = 0; i < 12; i++) {
      t.advance(5 * MIN);
      await t.svc.refresh('alarm');
    }
    expect(t.fetch).toHaveBeenCalledTimes(13);
    expect(
      t.fetch.mock.calls
        .slice(1)
        .every(
          ([, req]) => prsIn(req) === 1 && (req.json as { variables: Record<string, unknown> }).variables.k0 === 2,
        ),
    ).toBe(true);
  });

  it('calls onUpdated with the tabs whose data changed, and not for an unchanged refetch', async () => {
    const t = setup({ tabs: [prTab(1), prTab(2)] });
    await t.svc.refresh('alarm');
    expect(t.onUpdated).toHaveBeenCalledWith([1, 2]);
    t.onUpdated.mockClear();
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(t.onUpdated).not.toHaveBeenCalled();
    t.states.set('acme/api#2', 'MERGED');
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.onUpdated).toHaveBeenCalledWith([2]);
  });

  it('Review Focus #1: needs-reauth keeps merged and open data with stale: true, never unknown; the flag flip is reported (M3-R92)', async () => {
    const t = setup({ tabs: [prTab(1), prTab(2)], states: new Map([['acme/api#1', 'MERGED']]) });
    await t.svc.refresh('alarm');
    t.onUpdated.mockClear();
    t.conn.github = 'needs-reauth';
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({
      data: { state: 'merged' },
      stale: true,
      error: 'unauthorized',
      via: 'api',
    });
    expect(stateOf(t.svc, 2)).toMatchObject({
      data: { state: 'open' },
      stale: true,
      error: 'unauthorized',
      via: 'api',
    });
    // fresh -> stale reaches onUpdated, so pending closes on that data are cancelled at evaluation (M3-R90 / M3-R92).
    expect(t.onUpdated).toHaveBeenCalledWith([1, 2]);
    t.onUpdated.mockClear();
    t.advance(6 * MIN);
    await t.svc.refresh('alarm'); // still stale (same error): no change
    expect(t.onUpdated).not.toHaveBeenCalled();
  });

  it('M3-R92: a stale entry turning fresh with the same data (a re-auth) is reported, so a skipped close re-arms', async () => {
    const t = setup({ tabs: [prTab(1)], states: new Map([['acme/api#1', 'MERGED']]) });
    await t.svc.refresh('alarm');
    t.conn.github = 'needs-reauth';
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ data: { state: 'merged' }, stale: true });
    t.onUpdated.mockClear();
    t.conn.github = 'ok';
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1); // final: not refetched, only unstaled
    expect(stateOf(t.svc, 1)).toMatchObject({ data: { state: 'merged' }, stale: false });
    expect(t.onUpdated).toHaveBeenCalledWith([1]);
  });

  it('M3-R89: a rule kept at its connection level while needs-reauth reads the page where granted; the final merged entry stays stale', async () => {
    const mergedPage = { texts: [], extracts: { 'adapter:github.prPage.state': 'Status: Merged' }, formEdited: false };
    const t = setup({
      tabs: [prTab(1), prTab(2)],
      states: new Map([['acme/api#1', 'MERGED']]),
      granted: true,
      facts: { 2: mergedPage },
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'api', data: { state: 'open' } });
    t.conn.github = 'needs-reauth'; // levelFor still answers 'connection' (PermissionsManager keeps the level)
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({
      data: { state: 'merged' },
      stale: true,
      error: 'unauthorized',
      via: 'api',
    });
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'page', data: { state: 'merged' }, stale: false });
  });

  it('an API error keeps the previous data with stale and error set', async () => {
    const t = setup({ tabs: [prTab(1)] });
    await t.svc.refresh('alarm');
    t.fetch.mockImplementation(async () => ({ ok: false, kind: 'server', status: 502, message: 'Bad gateway' }));
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ data: { state: 'open' }, stale: true, error: 'server' });
  });

  it('#297: a connection in error (a timeout after sleep) is retried on the next refresh, and its data recovers', async () => {
    const t = setup({ tabs: [prTab(1)] });
    await t.svc.refresh('alarm');
    t.fetch.mockImplementationOnce(async () => ({
      ok: false,
      kind: 'timeout',
      message: 'GitHub did not respond within 15 s',
    }));
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ stale: true, error: 'timeout' });
    t.conn.github = 'error'; // the manager reports the timeout as the connection's state
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(3);
    expect(stateOf(t.svc, 1)).toMatchObject({ data: { state: 'open' }, stale: false, via: 'api' });
  });

  it('Review Focus #2: with the background budget spent the alarm refresh makes no fetch; a popup refresh still fetches', async () => {
    const t = setup({ tabs: [prTab(1)], canSend: false });
    await t.svc.refresh('alarm');
    expect(t.canSend).toHaveBeenCalledWith('github', true, 'graphql');
    expect(t.fetch).not.toHaveBeenCalled();
    await t.svc.refresh('popup');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.fetch.mock.calls[0]![1].background).toBe(false);
  });

  it('popup refreshes are throttled to one per 30 s', async () => {
    const t = setup({ tabs: [prTab(1)], fetch: async () => ({ ok: false, kind: 'network', message: 'offline' }) });
    await t.svc.refresh('popup');
    t.advance(10_000);
    await t.svc.refresh('popup');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    await t.svc.refresh('manual'); // not throttled: the error entry is refetched
    expect(t.fetch).toHaveBeenCalledTimes(2);
    t.advance(POPUP_THROTTLE_MS);
    await t.svc.refresh('popup');
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });

  it('the cache survives a new SourceService (storage.local)', async () => {
    const t = setup({ tabs: [prTab(1)], states: new Map([['acme/api#1', 'MERGED']]) });
    await t.svc.refresh('alarm');
    const again = t.make();
    await again.ready;
    expect(stateOf(again, 1)).toMatchObject({ data: { state: 'merged' }, via: 'api' }); // indexed at load, before any refresh
    t.advance(60 * MIN);
    await again.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it(`evicts the least recently used entries above ${CACHE_MAX}`, async () => {
    const t = setup({ tabs: Array.from({ length: CACHE_MAX }, (_, i) => prTab(i + 1)) });
    await t.svc.refresh('alarm');
    t.snap.tabs = [prTab(1), prTab(CACHE_MAX + 1)];
    t.advance(MIN);
    await t.svc.refresh('alarm');
    const stored = t.local.data[SOURCE_CACHE_KEY] as [string, unknown][];
    expect(stored).toHaveLength(CACHE_MAX);
    const keys = stored.map(([k]) => k);
    expect(keys).toContain(`github|github.pull_request|acme/api#${CACHE_MAX + 1}`);
    expect(keys).toContain('github|github.pull_request|acme/api#1'); // used again: kept
    expect(keys).not.toContain('github|github.pull_request|acme/api#2'); // least recently used: evicted
  });
});

describe('SourceService: fallback', () => {
  const merged = { texts: [], extracts: { 'adapter:github.prPage.state': 'Status: Merged' }, formEdited: false };

  it('M3-R65: a rule at its page alternative never calls the API, even with the connection ok; it reads the page', async () => {
    const t = setup({ tabs: [prTab(1)], granted: true, facts: { 1: merged }, levels: { 'rec/pr': 'page' } });
    await t.svc.refresh('alarm');
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.deps.levelFor).toHaveBeenCalledWith('rec/pr');
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', data: { state: 'merged' } });
  });

  it('M3-R65: a rule at its titles alternative (or paused) neither calls the API nor reads the page', async () => {
    for (const level of ['titles', undefined] as const) {
      const t = setup({ tabs: [prTab(1)], granted: true, facts: { 1: merged }, levels: { 'rec/pr': level } });
      await t.svc.refresh('alarm');
      expect(t.fetch).not.toHaveBeenCalled();
      expect(t.deps.port.hasPermission).not.toHaveBeenCalled();
      expect(stateOf(t.svc, 1)).toMatchObject({ via: 'none' });
    }
  });

  it('M3-R65: a fresh API entry is marked stale once its rule drops below the connection alternative', async () => {
    const t = setup({ tabs: [prTab(1)], states: new Map([['acme/api#1', 'MERGED']]), levels: {} });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', stale: false });
    vi.mocked(t.deps.levelFor).mockResolvedValue('page');
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'merged' }, stale: true });
  });

  it('the connection is ok but cannot read the PR (repo not visible to the token) → the loaded page is read instead', async () => {
    const page = {
      texts: [],
      extracts: { 'adapter:github.prPage.state': 'Open', 'adapter:github.prPage.branch': 'feat/abc-12/parser' },
      formEdited: false,
    };
    const notVisible = async (): Promise<ApiResult> => ({
      ok: true,
      status: 200,
      data: {
        data: { r0: null },
        errors: [{ type: 'NOT_FOUND', path: ['r0'], message: 'Could not resolve to a Repository' }],
      },
    });
    const t = setup({
      tabs: [prTab(1)],
      granted: true,
      facts: { 1: page },
      fetch: notVisible,
      rules: [{ ...prRule, source: { ...prRule.source!, fields: { state: 'state', headRefName: 'headRefName' } } }],
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({
      via: 'page',
      data: { state: 'open', headRefName: 'feat/abc-12/parser' },
      stale: false,
    });
    // Without a readable page it stays a failed lookup.
    const u = setup({ tabs: [prTab(1)], granted: true, fetch: notVisible });
    await u.svc.refresh('alarm');
    expect(stateOf(u.svc, 1)).toMatchObject({ via: 'none', error: 'not-found' });
  });

  it('unreadableRepos: repos of open PR tabs the API answered without the PR, cleared once a PR there is read', async () => {
    let visible = false;
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> =>
      visible
        ? prResponse(req, new Map())
        : {
            ok: true,
            status: 200,
            data: {
              data: { r0: null },
              errors: [{ type: 'NOT_FOUND', path: ['r0'], message: 'Could not resolve to a Repository' }],
            },
          };
    const t = setup({ tabs: [prTab(1)], fetch });
    await t.svc.refresh('alarm');
    expect(t.svc.unreadableRepos()).toEqual([{ repo: 'acme/api', error: 'not-found' }]);
    visible = true;
    t.advance(10 * MIN);
    await t.svc.refresh('alarm');
    expect(t.svc.unreadableRepos()).toEqual([]);
  });

  it('no connection and a loaded tab with page facts → via page with the parsed state', async () => {
    const t = setup({ tabs: [prTab(1)], conn: { github: 'not-configured' }, granted: true, facts: { 1: merged } });
    await t.svc.refresh('alarm');
    expect(t.fetch).not.toHaveBeenCalled();
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', data: { state: 'merged' }, stale: false });
    expect(t.deps.port.hasPermission).toHaveBeenCalledWith({ origins: ['https://github.com/*'] });
    expect(t.onUpdated).toHaveBeenCalledWith([1]);
  });

  it('Review Focus #4: a discarded PR tab is in the API batch; with no connection it is via none, unknown, adapter not consulted', async () => {
    const ok = setup({ tabs: [prTab(1, 1, { discarded: true })] });
    await ok.svc.refresh('alarm');
    expect(prsIn(ok.fetch.mock.calls[0]![1])).toBe(1);

    const t = setup({
      tabs: [prTab(1, 1, { discarded: true })],
      conn: { github: 'not-configured' },
      granted: true,
      facts: { 1: merged },
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).not.toHaveBeenCalled();
    const e = stateOf(t.svc, 1);
    expect(e).toMatchObject({ via: 'none', stale: false });
    expect(e?.data).toEqual({}); // PrState 'unknown' is never a field value (M3-R45)
    expect(t.facts.get).not.toHaveBeenCalled();
    expect(t.onUpdated).not.toHaveBeenCalled(); // nothing known before or after: no change
    t.snap.tabs.push(prTab(2, 2, { discarded: true })); // also for a tab new since the last refresh
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'none' });
    expect(t.onUpdated).not.toHaveBeenCalled();
  });

  it('without the host granted the page is not read', async () => {
    const t = setup({ tabs: [prTab(1)], conn: { github: 'not-configured' }, granted: false, facts: { 1: merged } });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'none' });
  });
});

describe('SourceService: fix round 1', () => {
  const merged = { texts: [], extracts: { 'adapter:github.prPage.state': 'Status: Merged' }, formEdited: false };
  const issueBody = (keys: string[]) => ({
    issues: keys.map((key) => ({ key, fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } })),
  });

  it('a page-read merged PR is not final: once the connection is ok it is fetched once and gets mergedAt', async () => {
    const t = setup({
      tabs: [prTab(1)],
      conn: { github: 'not-configured' },
      granted: true,
      facts: { 1: merged },
      states: new Map([['acme/api#1', 'MERGED']]),
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', data: { state: 'merged' }, final: false });
    expect(stateOf(t.svc, 1)?.data).not.toHaveProperty('mergedAt');
    t.conn.github = 'ok';
    t.advance(MIN);
    await t.svc.refresh('alarm');
    t.advance(60 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({
      via: 'api',
      final: true,
      data: { state: 'merged', mergedAt: '2026-10-01T00:00:00Z' },
    });
  });

  it('issues() changing data a tab rule reads fires onUpdated with that tab', async () => {
    const t = setup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [issueRule],
      conn: { jira: 'not-configured' },
    });
    await t.svc.refresh('alarm');
    t.onUpdated.mockClear();
    t.conn.jira = 'ok';
    t.fetch.mockImplementation(async (_id, req) => ({
      ok: true,
      status: 200,
      data: issueBody(/key in \((.*)\)/.exec(req.query!.jql!)![1]!.split(',')),
    }));
    await t.svc.issues(['ABC-1']);
    expect(t.onUpdated).toHaveBeenCalledWith([1]);
    t.onUpdated.mockClear();
    await t.svc.refresh('manual'); // already reported: no second report
    expect(t.onUpdated).not.toHaveBeenCalled();
  });

  it('a run that throws midway still saves and reports what it changed', async () => {
    const t = setup({
      tabs: [prTab(1), tab(2, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [prRule, issueRule],
    });
    vi.mocked(t.deps.conn.defs).mockRejectedValue(new Error('storage gone'));
    await expect(t.svc.refresh('alarm')).rejects.toThrow('storage gone');
    expect(t.onUpdated).toHaveBeenCalledWith([1]);
    expect((t.local.data[SOURCE_CACHE_KEY] as [string, unknown][]).map(([k]) => k)).toContain(
      'github|github.pull_request|acme/api#1',
    );
  });

  it('stale and none entries always carry an error, not-configured included (M3-R62)', async () => {
    const t = setup({ tabs: [prTab(1), prTab(2)], states: new Map([['acme/api#1', 'MERGED']]) });
    await t.svc.refresh('alarm');
    t.conn.github = 'not-configured';
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ stale: true, error: 'not-configured' }); // final: fresh path
    expect(stateOf(t.svc, 2)).toMatchObject({ stale: true, error: 'not-configured' }); // expired: fallback path
    const n = setup({ tabs: [prTab(1)], conn: { github: 'not-configured' } });
    await n.svc.refresh('alarm');
    expect(stateOf(n.svc, 1)).toMatchObject({ via: 'none', error: 'not-configured' });
  });

  it('a refresh that changed nothing does not rewrite the cache', async () => {
    const t = setup({ tabs: [prTab(1)] });
    await t.svc.refresh('alarm');
    t.local.set.mockClear();
    t.advance(MIN);
    await t.svc.refresh('alarm');
    expect(t.local.set).not.toHaveBeenCalled();
    const n = setup({ tabs: [prTab(1)], conn: { github: 'not-configured' } });
    await n.svc.refresh('alarm');
    n.local.set.mockClear();
    n.advance(6 * MIN);
    await n.svc.refresh('alarm'); // still no connection: the none entry is unchanged
    expect(n.local.set).not.toHaveBeenCalled();
  });

  it('a failed cache load is retried before the next write and never overwritten by an empty cache', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const local = memLocal();
    local.data[SOURCE_CACHE_KEY] = [
      [
        'github|github.pull_request|acme/api#9',
        { data: { state: 'merged' }, fetchedAt: 1, via: 'api', final: true, stale: false, usedAt: 1 },
      ],
    ];
    local.get.mockRejectedValueOnce(new Error('busy'));
    const t = setup({ tabs: [prTab(1)], local });
    await t.svc.ready;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('source cache load failed'), expect.any(Error));
    await t.svc.refresh('alarm');
    const keys = (local.data[SOURCE_CACHE_KEY] as [string, unknown][]).map(([k]) => k);
    expect(keys).toEqual(
      expect.arrayContaining(['github|github.pull_request|acme/api#9', 'github|github.pull_request|acme/api#1']),
    );
    // Still failing: nothing is written.
    const l2 = memLocal();
    l2.data[SOURCE_CACHE_KEY] = local.data[SOURCE_CACHE_KEY];
    l2.get.mockRejectedValue(new Error('busy'));
    const t2 = setup({ tabs: [prTab(1)], local: l2 });
    await t2.svc.refresh('alarm').catch(() => {});
    expect(l2.set).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('SourceService: follow-up round', () => {
  const open = { texts: [], extracts: { 'adapter:github.prPage.state': 'Status: Open' }, formEdited: false };

  it('a page reading keeps a rate-limited retryAt: no API call until it passes', async () => {
    const retryAt = Date.parse('2026-11-02T10:10:00Z');
    const t = setup({
      tabs: [prTab(1)],
      conn: { github: 'not-configured' },
      granted: true,
      facts: { 1: open },
      fetch: async () => ({ ok: false, kind: 'rate-limited', message: 'slow down', retryAt }),
    });
    await t.svc.refresh('alarm'); // page entry
    t.conn.github = 'ok';
    t.advance(MIN);
    await t.svc.refresh('alarm'); // the API rate-limits: stale with retryAt
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', stale: true, retryAt });
    for (let i = 0; i < 4; i++) {
      t.advance(MIN);
      await t.svc.refresh('alarm'); // blocked: the page is read again, the retryAt kept
    }
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', stale: false, retryAt, data: { state: 'open' } });
    t.advance(5 * MIN); // past retryAt
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });

  it("a run's own error wins over a failing save in its finally", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({
      tabs: [prTab(1), tab(2, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [prRule, issueRule],
    });
    vi.mocked(t.deps.conn.defs).mockRejectedValue(new Error('storage gone'));
    t.local.set.mockRejectedValue(new Error('quota'));
    await expect(t.svc.refresh('alarm')).rejects.toThrow('storage gone');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('source save failed after a failed refresh'),
      expect.objectContaining({ message: 'quota' }),
    );
    warn.mockRestore();
    const ok = setup({ tabs: [prTab(1)] });
    ok.local.set.mockRejectedValue(new Error('quota'));
    await expect(ok.svc.refresh('alarm')).rejects.toThrow('quota'); // without a run error, the save error surfaces
  });
});

describe('SourceService: Jira', () => {
  const issues = (keys: string[]) => ({
    issues: keys.map((key) => ({
      key,
      fields: { summary: `S ${key}`, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
    })),
  });
  const jql = (req: ApiRequest) => /key in \((.*)\)/.exec(req.query!.jql!)![1]!.split(',');

  it('jira.issue tabs batch through resolveInHalves; a rate-limited batch records retryAt and is not retried before it (M3-R60)', async () => {
    let limited = true;
    const t = setup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1'), tab(2, 'https://acme.atlassian.net/browse/ABC-2')],
      rules: [issueRule],
      fetch: async (_id, req) =>
        limited
          ? { ok: false, kind: 'rate-limited', message: 'slow down', retryAt: Date.parse('2026-11-02T10:10:00Z') }
          : { ok: true, status: 200, data: issues(jql(req)) },
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.fetch.mock.calls[0]![1]).toMatchObject({
      method: 'GET',
      path: '/rest/api/3/search/jql',
      background: true,
    });
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({
      via: 'none',
      error: 'rate-limited',
      retryAt: Date.parse('2026-11-02T10:10:00Z'),
    });
    limited = false;
    t.advance(5 * MIN);
    await t.svc.refresh('alarm');
    t.advance(MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({
      error: 'rate-limited',
      retryAt: Date.parse('2026-11-02T10:10:00Z'),
    });
    t.advance(5 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 2, 'rec/issue')).toMatchObject({
      via: 'api',
      data: { status: 'In Progress', cat: 'indeterminate' },
      stale: false,
    });
  });

  it("#198: with 'check every' at 1 min, a ticket tab and issues() refetch a ticket older than 1 min", async () => {
    const t = setup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [issueRule],
      refreshEvery: { 'merged-prs': '1m' },
      fetch: async (_id, req) => ({ ok: true, status: 200, data: issues(jql(req)) }),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await t.svc.issues(['ABC-1']); // just fetched: fresh
    expect(t.fetch).toHaveBeenCalledTimes(2);
    t.advance(MIN);
    await t.svc.issues(['ABC-1']);
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });

  it('issues() returns entries per key and bisects a bad request', async () => {
    const t = setup({
      fetch: async (_id, req) =>
        jql(req).includes('BAD-1') && jql(req).length > 1
          ? { ok: false, kind: 'bad-request', status: 400, message: 'x' }
          : jql(req).includes('BAD-1')
            ? { ok: true, status: 200, data: { issues: [] } }
            : { ok: true, status: 200, data: issues(jql(req)) },
    });
    const r = await t.svc.issues(['ABC-1', 'BAD-1']);
    expect(r.get('ABC-1')).toMatchObject({
      via: 'api',
      data: { key: 'ABC-1', status: 'In Progress', url: 'https://acme.atlassian.net/browse/ABC-1' },
    });
    expect(r.get('BAD-1')).toMatchObject({ via: 'none', error: 'not-found' });
    const n = t.fetch.mock.calls.length;
    await t.svc.issues(['ABC-1']); // fresh: from the cache
    expect(t.fetch).toHaveBeenCalledTimes(n);
    expect(t.fetch.mock.calls[0]![1].background).toBe(false);
  });

  it('a 200 omitting every key (anonymous / expired) is not cached as not-found and re-validates GET /myself (M3-R100)', async () => {
    let anonymous = false;
    const t = setup({
      fetch: async (_id, req) =>
        req.path === '/rest/api/3/myself'
          ? { ok: false, kind: 'unauthorized', status: 401, message: 'Sign in to Jira again' }
          : { ok: true, status: 200, data: anonymous ? { issues: [], isLast: true } : issues(jql(req)) },
    });
    expect((await t.svc.issues(['ABC-1'])).get('ABC-1')).toMatchObject({ via: 'api', data: { status: 'In Progress' } });
    anonymous = true;
    t.advance(6 * MIN);
    const r = await t.svc.issues(['ABC-1', 'ABC-2']);
    expect(r.get('ABC-1')).toMatchObject({
      via: 'api',
      data: { status: 'In Progress' },
      stale: true,
      error: 'unauthorized',
    });
    expect(r.get('ABC-2')).toMatchObject({ via: 'none', error: 'unauthorized' });
    const paths = t.fetch.mock.calls.map(([, req]) => req.path);
    expect(paths.filter((p) => p === '/rest/api/3/myself')).toHaveLength(1);
    expect(t.fetch.mock.calls.find(([, req]) => req.path === '/rest/api/3/myself')![1]).toMatchObject({
      method: 'GET',
      background: false,
    });
  });

  it('M3-R110: a ticket tab on another Jira site is never looked up on the connected one, nor shares its cache entry', async () => {
    const done = (keys: string[]) => ({
      issues: keys.map((key) => ({
        key,
        fields: { summary: `Acme ${key}`, status: { name: 'Done', statusCategory: { key: 'done' } } },
      })),
    });
    const t = setup({
      tabs: [tab(1, 'https://other.atlassian.net/browse/SCRUM-1')],
      rules: [issueRule],
      fetch: async (_id, req) => ({ ok: true, status: 200, data: done(jql(req)) }),
    });
    await t.svc.refresh('manual');
    expect(t.fetch).not.toHaveBeenCalled();
    expect(stateOf(t.svc, 1, 'rec/issue')?.via).not.toBe('api');
    // The same key on the connected site is looked up; the other site's tab still does not see that answer.
    t.snap.tabs.push(tab(2, 'https://acme.atlassian.net/browse/SCRUM-1'));
    await t.svc.refresh('manual');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(jql(t.fetch.mock.calls[0]![1])).toEqual(['SCRUM-1']);
    expect(stateOf(t.svc, 2, 'rec/issue')).toMatchObject({ via: 'api', data: { status: 'Done', cat: 'done' } });
    expect(stateOf(t.svc, 1, 'rec/issue')?.via).not.toBe('api');
    expect(stateOf(t.svc, 1, 'rec/issue')?.data ?? {}).not.toHaveProperty('status');
    // issues() (the connected site) shares the on-site tab's entry, not the other site's.
    expect((await t.svc.issues(['SCRUM-1'])).get('SCRUM-1')).toMatchObject({
      via: 'api',
      data: { summary: 'Acme SCRUM-1' },
    });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(await t.svc.jiraSite()).toBe('acme.atlassian.net');
  });

  it('a 200 with some keys keeps the absent ones not-found and does not re-validate (M3-R100)', async () => {
    const t = setup({
      fetch: async (_id, req) => ({ ok: true, status: 200, data: issues(jql(req).filter((k) => k !== 'ABC-9')) }),
    });
    const r = await t.svc.issues(['ABC-1', 'ABC-9']);
    expect(r.get('ABC-9')).toMatchObject({ via: 'none', error: 'not-found' });
    expect(t.fetch.mock.calls.map(([, req]) => req.path)).toEqual(['/rest/api/3/search/jql']);
  });

  describe('a failed lookup backs off (#190)', () => {
    // A ticket that does not exist or that the user cannot browse is absent from the search answer.
    const search =
      (absent: string[]) =>
      async (_id: string, req: ApiRequest): Promise<ApiResult> =>
        req.path.includes('myself')
          ? { ok: true, status: 200, data: { accountId: 'me' } }
          : { ok: true, status: 200, data: issues(jql(req).filter((k) => !absent.includes(k))) };
    const minuteOfPolling = async (t: ReturnType<typeof setup>, keys: string[]) => {
      const before = t.fetch.mock.calls.length;
      for (let i = 0; i < 12; i++) {
        await t.svc.issues(keys);
        t.advance(5000);
      }
      return t.fetch.mock.calls.slice(before).map((c) => c[1].path);
    };

    it('a found ticket is asked once a minute of polling', async () => {
      const t = setup({ fetch: search([]) });
      expect(await minuteOfPolling(t, ['ABC-1'])).toHaveLength(1);
    });

    it('a missing or unbrowsable ticket costs one search and one /myself, not two requests every listing', async () => {
      const t = setup({ fetch: search(['ABC-404']) });
      expect(await minuteOfPolling(t, ['ABC-404'])).toEqual(['/rest/api/3/search/jql', '/rest/api/3/myself']);
      expect((await t.svc.issues(['ABC-404'])).get('ABC-404')).toMatchObject({ via: 'none' });
    });

    it('a missing ticket among found ones is not asked again on the next listing', async () => {
      const t = setup({ fetch: search(['ABC-404']) });
      await t.svc.issues(['ABC-1', 'ABC-404']);
      t.fetch.mockClear();
      t.advance(5000);
      await t.svc.issues(['ABC-1', 'ABC-404']);
      expect(t.fetch).not.toHaveBeenCalled();
    });

    it('a Jira connection change clears its back-off', async () => {
      const t = setup({ fetch: search(['ABC-404']) });
      await t.svc.issues(['ABC-404']);
      t.fetch.mockClear();
      await t.svc.connectionChanged('jira');
      t.advance(5000);
      await t.svc.issues(['ABC-404']);
      expect(t.fetch.mock.calls.map((c) => c[1].path)).toContain('/rest/api/3/search/jql');
    });
  });
});

describe('SourceService: linkedFor', () => {
  const searchResponse = (req: ApiRequest): ApiResult => {
    const { variables } = req.json as { variables: Record<string, string> };
    const data: Record<string, unknown> = {};
    for (const [k, q] of Object.entries(variables)) {
      const key = /"([A-Z]+-\d+)"/.exec(q)?.[1] ?? /head:(\S+)/.exec(q)![1]!;
      data[`s${k.slice(1)}`] = {
        nodes: q.startsWith('"')
          ? [
              {
                number: 3,
                title: `${key} fix`,
                url: 'u',
                state: 'MERGED',
                merged: true,
                headRefName: 'b',
                repository: { owner: { login: 'acme' }, name: 'api' },
              },
            ]
          : [],
      };
    }
    return { ok: true, status: 200, data: { data } };
  };

  it('searches by key with the orgs, batched by 10, cached for 15 min', async () => {
    const t = setup({ fetch: async (_id, req) => searchResponse(req) });
    const keys = Array.from({ length: 11 }, (_, i) => `ABC-${i + 1}`);
    const r = await t.svc.linkedFor(keys, ['Acme']);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(
      Object.values((t.fetch.mock.calls[0]![1].json as { variables: Record<string, string> }).variables)[0],
    ).toContain('org:acme');
    expect(r.get('ABC-1')).toEqual([
      expect.objectContaining({ owner: 'acme', repo: 'api', number: 3, state: 'merged' }),
    ]);
    t.advance(14 * MIN);
    await t.svc.linkedFor(['ABC-1'], ['acme']);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    t.advance(2 * MIN);
    await t.svc.linkedFor(['ABC-1'], ['acme']);
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });

  it("#198: the key search keeps its 15 min, whatever the 'check every' setting", async () => {
    const t = setup({ fetch: async (_id, req) => searchResponse(req), refreshEvery: { 'merged-prs': '1m' } });
    await t.svc.linkedFor(['ABC-1'], ['acme']);
    t.advance(14 * MIN);
    await t.svc.linkedFor(['ABC-1'], ['acme']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns cached results without a fetch while the connection is not ok', async () => {
    const t = setup({ conn: { github: 'needs-reauth' }, fetch: async (_id, req) => searchResponse(req) });
    expect((await t.svc.linkedFor(['ABC-1'], [])).size).toBe(0);
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('#297: a connection in error (network, timeout, server) is still asked: only a success clears the error', async () => {
    const t = setup({ conn: { github: 'error' }, fetch: async (_id, req) => searchResponse(req) });
    expect((await t.svc.linkedFor(['ABC-1'], [])).get('ABC-1')).toHaveLength(1);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('SourceService: same-document navigation', () => {
  // The built-in recipes match a PR's sub-pages too (`:num*`): Files changed, Commits, Checks.
  const subPageRule: Rule = { ...prRule, match: { url: 'github.com/:owner/:repo/pull/:num*' } };
  const at = async () => {
    const t = setup({ tabs: [prTab(1, 7)], rules: [subPageRule] });
    await t.svc.refresh('manual');
    return t;
  };

  it("keeps a PR's data when the tab moves to one of its sub-pages, before the next refresh re-indexes it", async () => {
    const t = await at();
    for (const sub of ['/files', '/commits', '/commits/abc123', '#issuecomment-1']) {
      expect(t.svc.factsFor(1, `https://github.com/acme/api/pull/7${sub}`)?.['rec/pr']).toMatchObject({
        data: { state: 'open' },
      });
    }
  });
  it('drops the data when the tab moves to another PR or off the PR', async () => {
    const t = await at();
    expect(t.svc.factsFor(1, 'https://github.com/acme/api/pull/8')).toBeUndefined();
    expect(t.svc.factsFor(1, 'https://github.com/acme/web/pull/7/files')).toBeUndefined();
    expect(t.svc.factsFor(1, 'https://github.com/acme/api')).toBeUndefined();
  });
});

describe('SourceService: GitHub issues', () => {
  const ghIssueRule: Rule = {
    id: 'ghissue',
    name: 'GitHub issue',
    enabled: true,
    source: {
      connection: 'github',
      query: 'github.issue',
      args: { owner: '{owner}', repo: '{repo}', number: '{num}' },
      fields: { status: 'status', statusCategory: 'statusCategory', summary: 'summary' },
    },
    match: { url: 'github.com/:owner/:repo/issues/:num' },
    actions: [{ group: { title: 'Issues', color: 'green' } }],
  };
  /** A GraphQL issue response for the query's aliases; issues in `missing` ('owner/repo#n') come back null and NOT_FOUND. */
  function issueResponse(req: ApiRequest, missing: string[] = []): ApiResult {
    const { query, variables } = req.json as { query: string; variables: Record<string, unknown> };
    const data: Record<string, Record<string, unknown>> = {};
    const errors: unknown[] = [];
    let repo = '';
    let repoKey = '';
    for (const m of query.matchAll(
      /(r\d+): repository\(owner: \$(o\d+), name: \$(n\d+)\)|(i\d+): issue\(number: \$(k\d+)\)/g,
    )) {
      if (m[1]) {
        repo = m[1];
        repoKey = `${String(variables[m[2]!])}/${String(variables[m[3]!])}`;
        data[repo] = {};
      } else {
        const key = `${repoKey}#${String(variables[m[5]!])}`;
        if (missing.includes(key)) {
          data[repo]![m[4]!] = null;
          errors.push({ type: 'NOT_FOUND', path: [repo, m[4]!], message: 'Could not resolve to an Issue' });
        } else {
          data[repo]![m[4]!] = {
            title: `T ${key}`,
            state: 'OPEN',
            stateReason: null,
            url: `https://github.com/${key.replace('#', '/issues/')}`,
            closedByPullRequestsReferences: { nodes: [] },
          };
        }
      }
    }
    return { ok: true, status: 200, data: { data, ...(errors.length && { errors }) } };
  }
  const issuesIn = (req: ApiRequest) => [...(req.json as { query: string }).query.matchAll(/issue\(/g)].length;
  const issueTab = (id: number, path: string) => tab(id, `https://github.com/${path}`);

  it('an issue tab on an ok connection sends one GraphQL POST and exposes status, statusCategory and summary', async () => {
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      fetch: async (_id, req) => issueResponse(req),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.fetch.mock.calls[0]).toEqual([
      'github',
      expect.objectContaining({ method: 'POST', path: '/graphql', background: true }),
    ]);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({
      via: 'api',
      stale: false,
      data: { status: 'Open', statusCategory: 'new', summary: 'T acme/web#5' },
    });
  });

  it('mixed-case owner/repo are lower-cased: Acme/Web and acme/web are one issue, and it is found', async () => {
    const t = setup({
      tabs: [issueTab(1, 'Acme/Web/issues/5'), issueTab(2, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      fetch: async (_id, req) => issueResponse(req),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(issuesIn(t.fetch.mock.calls[0]![1])).toBe(1);
    expect((t.fetch.mock.calls[0]![1].json as { variables: Record<string, unknown> }).variables).toMatchObject({
      o0: 'acme',
      n0: 'web',
      k0: 5,
    });
    for (const id of [1, 2])
      expect(stateOf(t.svc, id, 'rec/ghissue')).toMatchObject({ via: 'api', data: { status: 'Open' } });
  });

  it("githubIssues() reuses the tab lookup's cache entry (no second request)", async () => {
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      fetch: async (_id, req) => issueResponse(req),
    });
    await t.svc.refresh('alarm');
    const r = await t.svc.githubIssues(['acme/web#5']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(r.get('acme/web#5')).toMatchObject({
      via: 'api',
      data: { owner: 'acme', repo: 'web', number: 5, state: 'open', summary: 'T acme/web#5' },
    });
  });

  it('githubIssues() fetches due keys in the foreground, mixed case included, and a tab rule then reads that entry', async () => {
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      fetch: async (_id, req) => issueResponse(req, ['acme/web#9']),
    });
    const r = await t.svc.githubIssues(['Acme/Web#5', 'acme/web#9']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.fetch.mock.calls[0]![1].background).toBe(false);
    expect(issuesIn(t.fetch.mock.calls[0]![1])).toBe(2);
    expect(r.get('Acme/Web#5')).toMatchObject({ via: 'api', data: { state: 'open' } });
    expect(r.get('acme/web#9')).toMatchObject({
      via: 'none',
      error: 'not-found',
      data: { owner: 'acme', repo: 'web', number: 9, state: 'unknown' },
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'api', data: { summary: 'T acme/web#5' } });
  });

  it("#198: with 'check every' at 1 min, an issue tab and githubIssues() refetch an issue older than 1 min", async () => {
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      refreshEvery: { 'merged-prs': '1m' },
      fetch: async (_id, req) => issueResponse(req),
    });
    await t.svc.refresh('alarm');
    t.advance(MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await t.svc.githubIssues(['acme/web#5']);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    t.advance(MIN);
    await t.svc.githubIssues(['acme/web#5']);
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });

  it('githubIssues() skips malformed keys and sends nothing for them', async () => {
    const t = setup({ fetch: async (_id, req) => issueResponse(req) });
    const r = await t.svc.githubIssues(['not a key', 'acme/web#0', 'acme#5']);
    expect(t.fetch).not.toHaveBeenCalled();
    expect(r.size).toBe(0);
  });

  it('an issue the API cannot read, with no page adapter, is a failed lookup (not-found)', async () => {
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      granted: true,
      fetch: async (_id, req) => issueResponse(req, ['acme/web#5']),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'none', error: 'not-found' });
  });

  it('without the Issues permission: the issue is via none, its PR via api, the connection untouched, and missingIssuesPermission() says so until an issue is read', async () => {
    let allowed = false;
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      if (!issuesIn(req)) return prResponse(req, new Map());
      if (allowed) return issueResponse(req);
      return {
        ok: true,
        status: 200,
        data: {
          data: { r0: { i0: null } },
          errors: [{ type: 'FORBIDDEN', path: ['r0', 'i0'], message: 'Resource not accessible by integration' }],
        },
      };
    };
    const t = setup({ tabs: [issueTab(1, 'acme/web/issues/5'), prTab(2)], rules: [ghIssueRule, prRule], fetch });
    expect(t.svc.missingIssuesPermission()).toBe(false);
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'none', error: 'not-found' });
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'api', data: { state: 'open' } });
    expect(t.conn).toEqual({ github: 'ok', jira: 'ok' });
    expect(t.svc.unreadableRepos()).toEqual([]);
    expect(t.svc.missingIssuesPermission()).toBe(true);
    allowed = true;
    t.advance(10 * MIN);
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'api' });
    expect(t.svc.missingIssuesPermission()).toBe(false);
  });

  it('a PR lost to a refused closingIssuesReferences (the PR node or data null) is asked again once without it: read via api, flag set, 2 POSTs', async () => {
    const error = {
      type: 'FORBIDDEN',
      path: ['r0', 'p0', 'closingIssuesReferences'],
      message: 'Resource not accessible by integration',
    };
    for (const lost of [{ r0: { p0: null } }, null]) {
      const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
        if (!(req.json as { query: string }).query.includes('closingIssuesReferences'))
          return prResponse(req, new Map([['acme/api#1', 'MERGED']]));
        return { ok: true, status: 200, data: { data: lost, errors: [error] } };
      };
      const t = setup({ tabs: [prTab(1)], fetch });
      await t.svc.refresh('alarm');
      expect(t.fetch).toHaveBeenCalledTimes(2);
      expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', stale: false, data: { state: 'merged' } });
      expect(t.svc.missingIssuesPermission()).toBe(true);
      expect(t.svc.unreadableRepos()).toEqual([]);
    }
  });

  /** prResponse with `edit` applied to its data (PR alias -> node) and `errors` set, for closingIssuesReferences shapes. */
  const prResponseWith = (
    req: ApiRequest,
    states: Map<string, string>,
    edit: (r0: Record<string, unknown>) => void,
    errors: unknown[],
  ): ApiResult => {
    const res = prResponse(req, states) as ApiResult & {
      data: { data: { r0: Record<string, unknown> }; errors?: unknown[] };
    };
    edit(res.data.data.r0);
    res.data.errors = errors;
    return res;
  };
  const closingQuery = (req: ApiRequest) => (req.json as { query: string }).query.includes('closingIssuesReferences');
  const refusedAt = (alias: string) => ({
    type: 'FORBIDDEN',
    path: ['r0', alias, 'closingIssuesReferences'],
    message: 'Resource not accessible by integration',
  });

  it('only the PRs lost to a refused closingIssuesReferences are asked again: a PR read the first time keeps its closingIssues (and, merged, stays final with them)', async () => {
    const states = new Map([['acme/api#1', 'MERGED']]);
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      if (!closingQuery(req)) return prResponse(req, states);
      return prResponseWith(
        req,
        states,
        (r0) => {
          if (r0.p0)
            (r0.p0 as Record<string, unknown>).closingIssuesReferences = {
              nodes: [{ number: 5, repository: { owner: { login: 'acme' }, name: 'web' } }],
            };
          if ('p1' in r0) r0.p1 = null;
        },
        prsIn(req) > 1 ? [refusedAt('p1')] : [],
      );
    };
    const rule: Rule = {
      ...prRule,
      source: { ...prSource, fields: { state: 'state', closingIssues: 'closingIssues' } },
    };
    const t = setup({ tabs: [prTab(1), prTab(2)], rules: [rule], fetch });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    const retry = t.fetch.mock.calls[1]![1];
    expect(closingQuery(retry)).toBe(false);
    expect(prsIn(retry)).toBe(1);
    expect((retry.json as { variables: Record<string, unknown> }).variables).toMatchObject({ k0: 2 });
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'merged', closingIssues: ['acme/web#5'] } });
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'api', data: { state: 'open' } });
    t.advance(10 * MIN);
    await t.svc.refresh('alarm'); // #1 is final: only #2 is asked for
    expect(prsIn(t.fetch.mock.calls[2]![1])).toBe(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'merged', closingIssues: ['acme/web#5'] } });
  });

  it('with data null for a refused closingIssuesReferences, every PR of the batch is asked again', async () => {
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> =>
      closingQuery(req)
        ? { ok: true, status: 200, data: { data: null, errors: [refusedAt('p1')] } }
        : prResponse(req, new Map());
    const t = setup({ tabs: [prTab(1), prTab(2), prTab(3)], fetch });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(prsIn(t.fetch.mock.calls[1]![1])).toBe(3);
    for (const id of [1, 2, 3]) expect(stateOf(t.svc, id)).toMatchObject({ via: 'api', data: { state: 'open' } });
  });

  it("a refused retry keeps the first answer's PRs and goes on to the next batch", async () => {
    const tabs = Array.from({ length: 51 }, (_, i) => prTab(i + 1));
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      if (prsIn(req) === 1) return prResponse(req, new Map());
      return prResponseWith(
        req,
        new Map(),
        (r0) => {
          r0.p1 = null;
        },
        [refusedAt('p1')],
      );
    };
    const t = setup({ tabs, fetch });
    t.canSend.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false }); // the retry is refused
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(prsIn(t.fetch.mock.calls[0]![1])).toBe(50);
    expect(prsIn(t.fetch.mock.calls[1]![1])).toBe(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'open' } });
    expect(stateOf(t.svc, 51)).toMatchObject({ via: 'api', data: { state: 'open' } });
    expect(stateOf(t.svc, 2)?.via).not.toBe('api'); // left as it was
    expect(t.svc.unreadableRepos()).toEqual([]);
  });

  it('a failed retry fails only the PRs it asked for again', async () => {
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      if (!closingQuery(req)) return { ok: false, kind: 'server', message: 'boom' };
      return prResponseWith(
        req,
        new Map(),
        (r0) => {
          r0.p1 = null;
        },
        [refusedAt('p1')],
      );
    };
    const t = setup({ tabs: [prTab(1), prTab(2)], fetch });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'open' } });
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'none', error: 'server' });
  });

  it('a PR read with only its closingIssuesReferences null (as GitHub documents it) is 1 POST per refresh', async () => {
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> =>
      prResponseWith(
        req,
        new Map(),
        (r0) => {
          (r0.p0 as Record<string, unknown>).closingIssuesReferences = null;
        },
        [refusedAt('p0')],
      );
    const t = setup({ tabs: [prTab(1)], fetch });
    await t.svc.refresh('alarm');
    t.advance(10 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(t.fetch.mock.calls.every(([, req]) => closingQuery(req))).toBe(true);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'open' } });
  });

  it('a PR read with only its closingIssuesReferences refused is not asked again (1 POST)', async () => {
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      const res = prResponse(req, new Map()) as ApiResult & {
        data: { data: { r0: { p0: Record<string, unknown> } }; errors?: unknown[] };
      };
      res.data.data.r0.p0.closingIssuesReferences = null;
      res.data.errors = [
        {
          type: 'FORBIDDEN',
          path: ['r0', 'p0', 'closingIssuesReferences'],
          message: 'Resource not accessible by integration',
        },
      ];
      return res;
    };
    const t = setup({ tabs: [prTab(1)], fetch });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'open' } });
    expect(t.svc.missingIssuesPermission()).toBe(true);
  });

  it('a PR whose closingIssuesReferences is refused sets missingIssuesPermission(); one read clears it', async () => {
    let allowed = false;
    const fetch = async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      const res = prResponse(req, new Map()) as ApiResult & {
        data: { data: { r0: { p0: Record<string, unknown> } }; errors?: unknown[] };
      };
      const p0 = res.data.data.r0.p0;
      if (allowed) p0.closingIssuesReferences = { nodes: [] };
      else {
        p0.closingIssuesReferences = null;
        res.data.errors = [
          {
            type: 'FORBIDDEN',
            path: ['r0', 'p0', 'closingIssuesReferences'],
            message: 'Resource not accessible by integration',
          },
        ];
      }
      return res;
    };
    const t = setup({ tabs: [prTab(1)], fetch });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api' });
    expect(t.svc.missingIssuesPermission()).toBe(true);
    allowed = true;
    t.advance(10 * MIN);
    await t.svc.refresh('alarm');
    expect(t.svc.missingIssuesPermission()).toBe(false);
  });

  it('an issue the API cannot read reads its page; an unrecognized page is not a page result', async () => {
    const rule: Rule = {
      ...ghIssueRule,
      source: { ...ghIssueRule.source!, fallback: { adapter: 'github.issuePage' } },
    };
    const page = (state: string) => ({
      texts: [],
      extracts: { 'adapter:github.issuePage.state': state },
      formEdited: false,
    });
    const run = async (state: string) => {
      const t = setup({
        tabs: [issueTab(1, 'acme/web/issues/5')],
        rules: [rule],
        granted: true,
        facts: { 1: page(state) },
        fetch: async (_id, req) => issueResponse(req, ['acme/web#5']),
      });
      await t.svc.refresh('alarm');
      return stateOf(t.svc, 1, 'rec/ghissue');
    };
    expect(await run('Closed as not planned')).toMatchObject({
      via: 'page',
      data: { status: 'Closed', statusCategory: 'done' },
    });
    expect(await run('Merged')).toMatchObject({ via: 'none', error: 'not-found' });
  });

  it('#297: while the API is down an issue tab reads its granted page: an issue closed meanwhile is fresh page data', async () => {
    const rule: Rule = {
      ...ghIssueRule,
      source: { ...ghIssueRule.source!, fallback: { adapter: 'github.issuePage' } },
    };
    const facts = { 1: { texts: [], extracts: { 'adapter:github.issuePage.state': 'Open' }, formEdited: false } };
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [rule],
      granted: true,
      facts,
      fetch: async (_id, req) => issueResponse(req),
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'api' });
    facts[1] = { texts: [], extracts: { 'adapter:github.issuePage.state': 'Closed as completed' }, formEdited: false };
    t.conn.github = 'error';
    t.fetch.mockImplementation(async () => ({ ok: false, kind: 'server', status: 502, message: 'Bad gateway' }));
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({
      via: 'page',
      data: { statusCategory: 'done' },
      stale: false,
    });
  });

  it('#297: githubIssues() keeps a page reading (no stale flip) when the API is down', async () => {
    const rule: Rule = {
      ...ghIssueRule,
      source: { ...ghIssueRule.source!, fallback: { adapter: 'github.issuePage' } },
    };
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [rule],
      granted: true,
      levels: { 'rec/ghissue': 'page' },
      facts: {
        1: { texts: [], extracts: { 'adapter:github.issuePage.state': 'Closed as completed' }, formEdited: false },
      },
      fetch: async () => ({ ok: false, kind: 'network', message: 'Failed to fetch' }),
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'page', stale: false });
    t.conn.github = 'error';
    t.advance(6 * MIN); // past the page reading's freshness: the listing asks the API
    const r = await t.svc.githubIssues(['acme/web#5']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(r.get('acme/web#5')).toMatchObject({ via: 'page', stale: false });
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'page', stale: false });
  });

  it('githubIssues() leaves a fresh page reading alone when the API cannot read the issue: no stale flip, no update, no request', async () => {
    const rule: Rule = {
      ...ghIssueRule,
      source: { ...ghIssueRule.source!, fallback: { adapter: 'github.issuePage' } },
    };
    const forbidden = async (): Promise<ApiResult> => ({
      ok: true,
      status: 200,
      data: {
        data: { r0: { i0: null } },
        errors: [{ type: 'FORBIDDEN', path: ['r0', 'i0'], message: 'Resource not accessible by integration' }],
      },
    });
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [rule],
      granted: true,
      fetch: forbidden,
      facts: {
        1: { texts: [], extracts: { 'adapter:github.issuePage.state': 'Closed as completed' }, formEdited: false },
      },
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'page', stale: false });
    const sent = t.fetch.mock.calls.length;
    t.onUpdated.mockClear();
    expect((await t.svc.githubIssues(['acme/web#5'])).get('acme/web#5')).toMatchObject({
      via: 'page',
      stale: false,
      data: { statusCategory: 'done' },
    });
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'page', stale: false });
    expect(t.onUpdated).not.toHaveBeenCalled();
    expect(t.fetch).toHaveBeenCalledTimes(sent);
    await t.svc.refresh('tabs');
    expect(t.onUpdated).not.toHaveBeenCalled();
    // Past the TTL the API is asked again; its refusal still leaves the page reading as it is.
    t.advance(6 * MIN);
    const before = t.fetch.mock.calls.length;
    expect((await t.svc.githubIssues(['acme/web#5'])).get('acme/web#5')).toMatchObject({
      via: 'page',
      stale: false,
      data: { statusCategory: 'done' },
    });
    expect(t.fetch).toHaveBeenCalledTimes(before + 1);
    expect(t.onUpdated).not.toHaveBeenCalled();
  });

  describe('a failed lookup backs off (#190)', () => {
    const forbidden = async (): Promise<ApiResult> => ({
      ok: true,
      status: 200,
      data: {
        data: { r0: { i0: null } },
        errors: [{ type: 'FORBIDDEN', path: ['r0', 'i0'], message: 'Resource not accessible by integration' }],
      },
    });
    const pageRule: Rule = {
      ...ghIssueRule,
      source: { ...ghIssueRule.source!, fallback: { adapter: 'github.issuePage' } },
    };
    const openPage = { texts: [], extracts: { 'adapter:github.issuePage.state': 'Open' }, formEdited: false };
    /** A minute of a list view polling (LIVE_MS = 5 s): `list` once per tick; the requests sent. */
    async function minuteOfPolling(t: ReturnType<typeof setup>, list: () => Promise<unknown>) {
      const before = t.fetch.mock.calls.length;
      for (let i = 0; i < 12; i++) {
        await list();
        t.advance(5000);
      }
      return t.fetch.mock.calls.length - before;
    }

    it('a found issue is asked once a minute of polling', async () => {
      const t = setup({ fetch: async (_id, req) => issueResponse(req) });
      expect(await minuteOfPolling(t, () => t.svc.githubIssues(['acme/web#5']))).toBe(1);
    });

    it('an issue the API cannot find is asked once, not on every listing', async () => {
      const t = setup({ fetch: async (_id, req) => issueResponse(req, ['acme/web#9']) });
      expect(await minuteOfPolling(t, () => t.svc.githubIssues(['acme/web#9']))).toBe(1);
      const e = (await t.svc.githubIssues(['acme/web#9'])).get('acme/web#9');
      expect(e).toMatchObject({ via: 'none', error: 'not-found' });
      expect(e).not.toHaveProperty('triedAt');
    });

    it('an issue the API refuses (no Issues permission) is asked once, and again after the window', async () => {
      const t = setup({ fetch: forbidden });
      expect(await minuteOfPolling(t, () => t.svc.githubIssues(['acme/web#5']))).toBe(1);
      expect(t.svc.missingIssuesPermission()).toBe(true);
      t.advance(5 * MIN);
      expect(await minuteOfPolling(t, () => t.svc.githubIssues(['acme/web#5']))).toBe(1);
    });

    it('a refused issue with a page reading older than the window is asked once per window, and the reading does not flap', async () => {
      const t = setup({
        tabs: [issueTab(1, 'acme/web/issues/5')],
        rules: [pageRule],
        granted: true,
        fetch: forbidden,
        facts: { 1: openPage },
      });
      await t.svc.refresh('alarm');
      t.advance(6 * MIN);
      t.onUpdated.mockClear();
      expect(await minuteOfPolling(t, () => t.svc.githubIssues(['acme/web#5']))).toBe(1);
      expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'page', stale: false });
      expect(stateOf(t.svc, 1, 'rec/ghissue')).not.toHaveProperty('triedAt');
      expect(t.onUpdated).not.toHaveBeenCalled();
    });

    it("#198: with 'check every' at 1 min, the back-off follows that window", async () => {
      const t = setup({
        tabs: [issueTab(1, 'acme/web/issues/5')],
        rules: [pageRule],
        granted: true,
        fetch: forbidden,
        facts: { 1: openPage },
        refreshEvery: { 'merged-prs': '1m' },
      });
      await t.svc.refresh('alarm');
      t.advance(MIN);
      expect(await minuteOfPolling(t, () => t.svc.githubIssues(['acme/web#5']))).toBe(2); // 55 s apart
    });

    it('a connection change clears the back-off: the next listing asks at once', async () => {
      let missing = ['acme/web#9'];
      const t = setup({ fetch: async (_id, req) => issueResponse(req, missing) });
      await t.svc.githubIssues(['acme/web#9']);
      t.advance(5000);
      await t.svc.githubIssues(['acme/web#9']);
      expect(t.fetch).toHaveBeenCalledTimes(1);
      missing = [];
      await t.svc.connectionChanged('github');
      t.advance(5000);
      expect((await t.svc.githubIssues(['acme/web#9'])).get('acme/web#9')).toMatchObject({ via: 'api' });
      expect(t.fetch).toHaveBeenCalledTimes(2);
    });

    it("another connection's change leaves the back-off alone", async () => {
      const t = setup({ fetch: async (_id, req) => issueResponse(req, ['acme/web#9']) });
      await t.svc.githubIssues(['acme/web#9']);
      await t.svc.connectionChanged('jira');
      t.advance(5000);
      await t.svc.githubIssues(['acme/web#9']);
      expect(t.fetch).toHaveBeenCalledTimes(1);
    });

    // In the extension a worker start re-emits every connection, which clears the back-off (connectionChanged); this
    // pins only that the stamp itself is stored with the entry.
    it('the back-off is stored with the entry (a new SourceService reads it)', async () => {
      const t = setup({ fetch: async (_id, req) => issueResponse(req, ['acme/web#9']) });
      await t.svc.githubIssues(['acme/web#9']);
      t.advance(5000);
      await t.make().githubIssues(['acme/web#9']);
      expect(t.fetch).toHaveBeenCalledTimes(1);
    });

    it('the tab path still asks a failed issue on its own schedule, and the alarm does not rewrite an unchanged failure', async () => {
      const t = setup({
        tabs: [issueTab(1, 'acme/web/issues/5')],
        rules: [ghIssueRule],
        fetch: async (_id, req) => issueResponse(req, ['acme/web#5']),
      });
      await t.svc.githubIssues(['acme/web#5']);
      t.advance(MIN);
      await t.svc.refresh('alarm');
      expect(t.fetch).toHaveBeenCalledTimes(2);
      t.local.set.mockClear();
      t.advance(MIN);
      await t.svc.refresh('alarm');
      expect(t.fetch).toHaveBeenCalledTimes(3);
      expect(t.local.set).not.toHaveBeenCalled();
    });
  });

  it('with the connection not ok, an issue tab sends nothing and is via none', async () => {
    const t = setup({
      tabs: [issueTab(1, 'acme/web/issues/5')],
      rules: [ghIssueRule],
      conn: { github: 'not-configured' },
      fetch: async (_id, req) => issueResponse(req),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).not.toHaveBeenCalled();
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'none', error: 'not-configured' });
    expect((await t.svc.githubIssues(['acme/web#5'])).get('acme/web#5')).toMatchObject({ via: 'none' });
    expect(t.fetch).not.toHaveBeenCalled();
  });
});

describe('SourceService: a page showing a change refetches a fresh API entry', () => {
  const ISSUE: Rule = {
    id: 'ghissue',
    name: 'GitHub issue',
    enabled: true,
    source: {
      connection: 'github',
      query: 'github.issue',
      args: { owner: '{owner}', repo: '{repo}', number: '{num}' },
      fields: { status: 'status', statusCategory: 'statusCategory', summary: 'summary' },
      fallback: { adapter: 'github.issuePage' },
    },
    match: { url: 'github.com/:owner/:repo/issues/:num*' },
    actions: [{ group: { title: 'Issues', color: 'green' } }],
  };
  /** The issue on GitHub: OPEN until `closed.v` flips. */
  const ghIssueApi =
    (closed: { v: boolean }) =>
    async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      const { query } = req.json as { query: string };
      const data: Record<string, Record<string, unknown>> = {};
      for (const m of query.matchAll(/(r\d+): repository\(owner: \$o\d+, name: \$n\d+\) \{ (i\d+): issue/g)) {
        data[m[1]!] = {
          [m[2]!]: {
            title: 'Fix signup form',
            state: closed.v ? 'CLOSED' : 'OPEN',
            stateReason: closed.v ? 'COMPLETED' : null,
            url: 'https://github.com/acme/web/issues/3',
            closedByPullRequestsReferences: { nodes: [] },
          },
        };
      }
      return { ok: true, status: 200, data: { data } };
    };
  const issuePage = (state: string) => ({
    texts: [],
    extracts: { 'adapter:github.issuePage.state': state },
    formEdited: false,
  });
  const KEY = 'acme/web#3';
  const URL3 = 'https://github.com/acme/web/issues/3';

  async function opened(o: Partial<Setup> = {}) {
    const closed = { v: false };
    const facts: Record<number, NonNullable<TabFacts['page']>> = { 1: issuePage('Open') };
    const t = setup({ tabs: [tab(1, URL3)], rules: [ISSUE], granted: true, facts, fetch: ghIssueApi(closed), ...o });
    await t.svc.refresh('tabs');
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'api', data: { statusCategory: 'new' } });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(MIN);
    return { t, closed, facts };
  }

  it('closed in-page: the next refresh(tabs) asks the API again and the issue is Closed (one extra request)', async () => {
    const { t, closed, facts } = await opened();
    closed.v = true;
    facts[1] = issuePage('Closed');
    t.onUpdated.mockClear();
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({
      via: 'api',
      data: { status: 'Closed', statusCategory: 'done' },
    });
    expect((await t.svc.githubIssues([KEY])).get(KEY)).toMatchObject({ via: 'api', data: { statusCategory: 'done' } });
    expect(t.onUpdated).toHaveBeenCalledWith([1]);
    // The page keeps reporting Closed: it agrees now, nothing more is asked.
    await t.svc.refresh('tabs');
    await t.svc.refresh('popup');
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });

  it('reopened in-page: Open again at the next refresh(tabs)', async () => {
    const { t, closed, facts } = await opened();
    closed.v = true;
    facts[1] = issuePage('Closed');
    await t.svc.refresh('tabs');
    t.advance(MIN);
    closed.v = false;
    facts[1] = issuePage('Open');
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(3);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({
      via: 'api',
      data: { status: 'Open', statusCategory: 'new' },
    });
  });

  it('a page that agrees with the API asks nothing', async () => {
    const { t } = await opened();
    for (let i = 0; i < 3; i++) await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it('the API still answering as before (a page ahead or misread): one request per page reading, no loop', async () => {
    const { t, facts } = await opened();
    facts[1] = issuePage('Closed'); // GitHub's API still says OPEN
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ via: 'api', data: { statusCategory: 'new' } }); // the API stays the authority
    for (let i = 0; i < 3; i++) await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    // Past the TTL the entry is due as usual.
    t.advance(5 * MIN);
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });

  it('two tabs of the issue reporting the same change: one request', async () => {
    const closed = { v: false };
    const facts: Record<number, NonNullable<TabFacts['page']>> = { 1: issuePage('Open'), 2: issuePage('Open') };
    const t = setup({
      tabs: [tab(1, URL3), tab(2, URL3)],
      rules: [ISSUE],
      granted: true,
      facts,
      fetch: ghIssueApi(closed),
    });
    await t.svc.refresh('tabs');
    t.advance(MIN);
    closed.v = true;
    facts[1] = issuePage('Closed');
    facts[2] = issuePage('Closed');
    await t.svc.refresh('tabs');
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    for (const id of [1, 2])
      expect(stateOf(t.svc, id, 'rec/ghissue')).toMatchObject({ data: { statusCategory: 'done' } });
  });

  it('the background budget refusing: nothing sent and nothing changes; the next refresh asks once it allows', async () => {
    let allow = true;
    const { t, closed, facts } = await opened();
    t.canSend.mockImplementation(async () => ({ ok: allow }));
    closed.v = true;
    facts[1] = issuePage('Closed');
    allow = false;
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({
      via: 'api',
      stale: false,
      data: { statusCategory: 'new' },
    });
    allow = true;
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1, 'rec/ghissue')).toMatchObject({ data: { statusCategory: 'done' } });
  });

  it('without page access (github.com not granted) the page is not read and nothing is asked', async () => {
    const { t, closed, facts } = await opened({ granted: false });
    closed.v = true;
    facts[1] = issuePage('Closed');
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it('Jira: a ticket moved to Done in-page is Done at the next refresh(tabs)', async () => {
    const done = { v: false };
    const fetch = vi.fn(async (): Promise<ApiResult> => ({
      ok: true,
      status: 200,
      data: {
        issues: [
          {
            key: 'ABC-1',
            fields: {
              summary: 's',
              status: { name: done.v ? 'Done' : 'To Do', statusCategory: { key: done.v ? 'done' : 'new' } },
            },
          },
        ],
      },
    }));
    const jiraPage = (status: string) => ({
      texts: [],
      extracts: { 'adapter:jira.issuePage.status': status },
      formEdited: false,
    });
    const facts: Record<number, NonNullable<TabFacts['page']>> = { 1: jiraPage('To Do') };
    const t = setup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [issueRule],
      granted: true,
      facts,
      fetch,
    });
    await t.svc.refresh('tabs');
    t.advance(MIN);
    facts[1] = jiraPage('TO DO'); // the same status, as the page writes it: agrees
    await t.svc.refresh('tabs');
    expect(fetch).toHaveBeenCalledTimes(1);
    done.v = true;
    facts[1] = jiraPage('Done');
    await t.svc.refresh('tabs');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({ via: 'api', data: { status: 'Done', cat: 'done' } });
    expect((await t.svc.issues(['ABC-1'])).get('ABC-1')).toMatchObject({ data: { statusCategory: 'done' } });
  });

  it('PR: a PR closed in-page is closed at the next refresh(tabs); a merged (final) PR is never asked again', async () => {
    const states = new Map<string, string>();
    const prPage = (state: string) => ({
      texts: [],
      extracts: { 'adapter:github.prPage.state': state },
      formEdited: false,
    });
    const facts: Record<number, NonNullable<TabFacts['page']>> = { 1: prPage('Open') };
    const t = setup({ tabs: [prTab(1)], granted: true, facts, states });
    await t.svc.refresh('tabs');
    t.advance(MIN);
    states.set('acme/api#1', 'CLOSED');
    facts[1] = prPage('Closed');
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'closed' } });
    t.advance(MIN);
    states.set('acme/api#1', 'MERGED');
    facts[1] = prPage('Merged');
    await t.svc.refresh('tabs');
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', final: true, data: { state: 'merged' } });
    t.advance(MIN);
    facts[1] = prPage('Open'); // a final entry stays as it is
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('SourceService: #297, a connection in error', () => {
  const page = (k: string, v: string) => ({ texts: [], extracts: { [k]: v }, formEdited: false });
  const prPage = (s: string) => page('adapter:github.prPage.state', `Status: ${s}`);
  const ticketPage = (s: string) => page('adapter:jira.issuePage.status', s);
  const jql = (req: ApiRequest) => /key in \((.*)\)/.exec(req.query!.jql!)![1]!.split(',');
  const tickets = (keys: string[], status = 'To Do') =>
    ({
      ok: true,
      status: 200,
      data: {
        issues: keys.map((key) => ({
          key,
          fields: { summary: `S ${key}`, status: { name: status, statusCategory: { key: 'new' } } },
        })),
      },
    }) as ApiResult;
  const down: ApiResult = { ok: false, kind: 'server', status: 502, message: 'Bad gateway' };

  it('a final or fresh entry stays usable (not stale) and sends nothing: an error is not lost access, unlike needs-reauth', async () => {
    const t = setup({ tabs: [prTab(1), prTab(2)], states: new Map([['acme/api#1', 'MERGED']]) });
    await t.svc.refresh('alarm');
    t.conn.github = 'error';
    t.fetch.mockImplementation(async () => down);
    await t.svc.refresh('alarm'); // #2 is fresh (fetched just now), #1 final
    t.advance(6 * MIN);
    await t.svc.refresh('alarm'); // #1 still final; #2 due: asked, fails
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(prsIn(t.fetch.mock.calls[1]![1])).toBe(1);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', data: { state: 'merged' }, stale: false });
    expect(stateOf(t.svc, 2)).toMatchObject({ via: 'api', data: { state: 'open' }, stale: true, error: 'server' });
  });

  const downs: [string, ApiResult][] = [
    ['a network error (offline after sleep)', { ok: false, kind: 'network', message: 'Failed to fetch' }],
    ['a timeout', { ok: false, kind: 'timeout', message: 'GitHub did not respond within 15 s' }],
    ['a 5xx', down],
  ];

  it.each(downs)(
    'after %s, a failed API batch reads a granted page instead: a PR merged meanwhile is fresh page data',
    async (_what, failure) => {
      const facts = { 1: prPage('Open') };
      const t = setup({ tabs: [prTab(1)], granted: true, facts });
      await t.svc.refresh('alarm');
      facts[1] = prPage('Merged');
      t.conn.github = 'error';
      t.fetch.mockImplementation(async () => failure);
      t.advance(6 * MIN);
      await t.svc.refresh('alarm');
      expect(t.fetch).toHaveBeenCalledTimes(2);
      expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', data: { state: 'merged' }, stale: false });
    },
  );

  it('the same for a Jira ticket: its page supplies the status while the API fails', async () => {
    const facts = { 1: ticketPage('To Do') };
    const t = setup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [issueRule],
      granted: true,
      facts,
      fetch: async (_id, req) => tickets(jql(req)),
    });
    await t.svc.refresh('alarm');
    facts[1] = ticketPage('Done');
    t.conn.jira = 'error';
    t.fetch.mockImplementation(async () => down);
    t.advance(6 * MIN);
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({ via: 'page', data: { status: 'Done' }, stale: false });
  });

  it('a rate limit or a 401 still fails the batch (keeps retryAt), it does not read the page', async () => {
    const t = setup({
      tabs: [prTab(1)],
      granted: true,
      facts: { 1: prPage('Merged') },
      fetch: async () => ({
        ok: false,
        kind: 'rate-limited',
        message: 'slow down',
        retryAt: Date.parse('2026-11-02T10:10:00Z'),
      }),
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1)).toMatchObject({
      via: 'none',
      error: 'rate-limited',
      retryAt: Date.parse('2026-11-02T10:10:00Z'),
    });
  });

  it.each(downs.slice(0, 2))(
    'after %s, one refresh stops asking that connection; the next refresh asks again and recovers',
    async (_what, failure) => {
      const tabs = Array.from({ length: 120 }, (_, i) => prTab(i + 1));
      const t = setup({ tabs, fetch: async () => failure });
      await t.svc.refresh('alarm');
      expect(t.fetch).toHaveBeenCalledTimes(1); // not 3 batches of up to 15 s each
      expect(stateOf(t.svc, 120)).toMatchObject({ via: 'none', error: failure.ok ? undefined : failure.kind });
      t.conn.github = 'error';
      await t.svc.refresh('tabs');
      expect(t.fetch).toHaveBeenCalledTimes(2);
      t.fetch.mockImplementation(async (_id, req) => prResponse(req, t.states));
      await t.svc.refresh('tabs');
      expect(t.fetch).toHaveBeenCalledTimes(5);
      expect(stateOf(t.svc, 120)).toMatchObject({ via: 'api', data: { state: 'open' }, stale: false });
    },
  );

  it('a GitHub failure does not stop Jira lookups in the same refresh', async () => {
    const t = setup({
      tabs: [prTab(1), tab(2, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [prRule, issueRule],
      fetch: async (id, req) =>
        id === 'github' ? { ok: false, kind: 'network', message: 'offline' } : tickets(jql(req)),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch.mock.calls.map(([id]) => id).sort()).toEqual(['github', 'jira']);
    expect(stateOf(t.svc, 2, 'rec/issue')).toMatchObject({ via: 'api', data: { status: 'To Do' } });
  });

  it('a 5xx from one batch does not stop the others: it comes back fast, and may be that query alone (its PRs read their page)', async () => {
    const tabs = Array.from({ length: 120 }, (_, i) => prTab(i + 1));
    let n = 0;
    const t = setup({
      tabs,
      granted: true,
      facts: { 1: prPage('Merged') },
      fetch: async (_id, req) => (n++ === 0 ? down : prResponse(req, new Map())),
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(3);
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'page', data: { state: 'merged' } });
    expect(stateOf(t.svc, 120)).toMatchObject({ via: 'api', data: { state: 'open' } });
  });

  it('after a 5xx, tab refreshes ask again at most once per SERVER_ERROR_HOLD_MS; the popup and the alarms still ask', async () => {
    const t = setup({ tabs: [prTab(1)], fetch: async () => down });
    await t.svc.refresh('tabs'); // the 5xx
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.conn.github = 'error'; // the manager reports it as the connection's state
    for (let i = 0; i < 5; i++) {
      t.advance(5_000); // browsing: a debounced tab refresh every 5 s
      await t.svc.refresh('tabs');
    }
    expect(t.fetch).toHaveBeenCalledTimes(1);
    await t.svc.refresh('popup');
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await t.svc.refresh('alarm'); // the sources alarm or ErrorRetry's step
    expect(t.fetch).toHaveBeenCalledTimes(3);
    t.advance(SERVER_ERROR_HOLD_MS);
    await t.svc.refresh('tabs');
    expect(t.fetch).toHaveBeenCalledTimes(4);
  });

  it('a fetch that throws (a local bug, not the network) is logged, and fails its lookups as a network error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({
      tabs: [prTab(1)],
      fetch: async () => {
        throw new Error('storage read failed');
      },
    });
    await t.svc.refresh('alarm');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('github'), expect.any(Error));
    expect(stateOf(t.svc, 1)).toMatchObject({ via: 'none', error: 'network' });
    warn.mockRestore();
  });

  it('a fetch that throws does not stop the task asking that connection: the next batch is still sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tabs = Array.from({ length: 120 }, (_, i) => prTab(i + 1));
    let calls = 0;
    const t = setup({
      tabs,
      fetch: async (_id, req) => {
        if (calls++ === 0) throw new Error('storage read failed');
        return prResponse(req, new Map());
      },
    });
    await t.svc.refresh('alarm');
    expect(t.fetch).toHaveBeenCalledTimes(3);
    expect(stateOf(t.svc, 120)).toMatchObject({ via: 'api' });
    vi.mocked(console.warn).mockRestore();
  });

  describe('queued refreshes', () => {
    // The first refresh is running (held at its snapshot, its queue slot already cleared) before the others queue.
    async function holdFirst(t: ReturnType<typeof setup>) {
      await t.svc.ready;
      let release!: () => void;
      const gate = new Promise<void>((res) => {
        release = res;
      });
      const before = vi.mocked(t.deps.port.snapshot).mock.calls.length;
      vi.mocked(t.deps.port.snapshot).mockImplementationOnce(async () => {
        await gate;
        return structuredClone(t.snap);
      });
      const first = t.svc.refresh('manual', ['other/rule']); // looks up nothing
      await vi.waitFor(() => expect(t.deps.port.snapshot).toHaveBeenCalledTimes(before + 1));
      return { first, release };
    }
    const runs = (t: ReturnType<typeof setup>) => vi.mocked(t.deps.port.snapshot).mock.calls.length;

    it('wait in at most one refresh per slot, background, manual and popup: a hanging outage does not queue one per tab event', async () => {
      const t = setup({ tabs: [prTab(1)] });
      const h = await holdFirst(t);
      const ps = [
        t.svc.refresh('tabs'),
        t.svc.refresh('alarm'),
        t.svc.refresh('manual', ['x']),
        t.svc.refresh('tabs'),
        t.svc.refresh('popup'),
        t.svc.refresh('manual', ['y']),
        t.svc.refresh('alarm'),
      ];
      const n = runs(t);
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(runs(t) - n).toBe(3);
    });

    it('an unscoped refresh joining a scoped one widens it to every rule', async () => {
      const t = setup({ tabs: [prTab(1)] });
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('manual', ['other/rule']), t.svc.refresh('manual')];
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch).toHaveBeenCalledTimes(1);
      expect(t.fetch.mock.calls[0]![1].background).toBe(false);
    });

    it('a popup refresh waiting behind a queued tabs refresh still asks in the foreground (the user is waiting)', async () => {
      const t = setup({ tabs: [prTab(1)], canSend: false });
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('tabs'), t.svc.refresh('popup')];
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch).toHaveBeenCalledTimes(1);
      expect(t.fetch.mock.calls[0]![1].background).toBe(false);
    });

    it('a keyed refresh joining a keyed one adds its rules: a second kind change is looked up now, not at the next alarm', async () => {
      const t = setup({
        tabs: [prTab(1), tab(2, 'https://acme.atlassian.net/browse/ABC-1')],
        rules: [prRule, issueRule],
      });
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('manual', ['other/rule']), t.svc.refresh('manual', ['rec/pr'])];
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch.mock.calls.map((c) => c[0])).toEqual(['github']); // rec/pr only: the Jira rule was in neither call
    });

    it("a keyed manual refresh does not turn a queued background refresh foreground: other rules keep the user's reserve", async () => {
      const t = setup({
        tabs: [prTab(1), tab(2, 'https://acme.atlassian.net/browse/ABC-1')],
        rules: [prRule, issueRule],
        canSend: false,
      });
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('tabs'), t.svc.refresh('manual', ['rec/pr'])];
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch.mock.calls.map((c) => [c[0], c[1].background])).toEqual([['github', false]]); // Jira: background, refused
    });

    it('a popup refresh queued behind a manual one is still held right after an error: the popup does not wait out the timeout (#297)', async () => {
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error' } });
      t.errorAt.github = t.now() - 1000;
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('manual', ['other/rule']), t.svc.refresh('popup')]; // the manual one looks up nothing
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch).not.toHaveBeenCalled();
    });

    it('an alarm refresh joining a queued tabs refresh still asks right after an error: a retry step is not spent held (#297)', async () => {
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error' } });
      t.errorAt.github = t.now() - 1000;
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('tabs'), t.svc.refresh('alarm')]; // a tab changed, then ErrorRetry's step fired
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch.mock.calls.map((c) => [c[0], c[1].background])).toEqual([['github', true]]);
    });

    it('a manual refresh queued behind a popup one still asks right after an error: a changed level is looked up now (#297)', async () => {
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error' } });
      t.errorAt.github = t.now() - 1000;
      const h = await holdFirst(t);
      const ps = [t.svc.refresh('popup'), t.svc.refresh('manual', ['rec/pr'])];
      h.release();
      await Promise.all([h.first, ...ps]);
      expect(t.fetch.mock.calls.map((c) => [c[0], c[1].background])).toEqual([['github', false]]);
    });
  });

  describe('listings right after an error', () => {
    const linkedAnswer: ApiResult = { ok: true, status: 200, data: { data: { s0: { nodes: [] } } } };
    const fetchAll = async (id: string, req: ApiRequest): Promise<ApiResult> => {
      if (id === 'jira') return tickets(jql(req));
      return (req.json as { query: string }).query.includes('search(') ? linkedAnswer : prResponse(req, new Map());
    };
    const listAll = async (t: ReturnType<typeof setup>) => {
      await t.svc.linkedFor(['ABC-1'], []);
      await t.svc.issues(['ABC-1']);
      await t.svc.githubIssues(['acme/web#5']);
    };

    it('within 2 min of an error, popup and project listings answer from the cache without waiting on the API', async () => {
      const t = setup({ conn: { github: 'error', jira: 'error' }, fetch: fetchAll });
      t.errorAt.github = t.now() - 30_000;
      t.errorAt.jira = t.now() - 90_000;
      await listAll(t);
      expect(t.fetch).not.toHaveBeenCalled();
    });

    it('an older error is asked again by the next listing, so data no tab looks up recovers too', async () => {
      const t = setup({ conn: { github: 'error', jira: 'error' }, fetch: fetchAll });
      t.errorAt.github = t.now() - 3 * MIN;
      t.errorAt.jira = t.now() - 3 * MIN;
      await listAll(t);
      expect(t.fetch.mock.calls.map(([id]) => id).sort()).toEqual(['github', 'github', 'jira']);
    });

    it('right after a timeout, opening the popup does not wait out the request timeout: its refresh answers from the cache (#297)', async () => {
      let release!: (r: ApiResult) => void;
      const hung = new Promise<ApiResult>((res) => {
        release = res;
      });
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error', jira: 'error' }, fetch: () => hung });
      t.errorAt.github = t.now() - 1000;
      t.errorAt.jira = t.now() - 1000;
      let listed = false;
      const refreshed = t.svc.refresh('popup'); // sources.refresh, sent as the popup opens
      const listing = listAll(t).then(() => {
        listed = true;
      }); // projects.list, behind it on the chain
      await vi.waitFor(() => expect(listed).toBe(true));
      expect(t.fetch).not.toHaveBeenCalled();
      release({ ok: false, kind: 'timeout', message: 'GitHub did not respond within 15 s' });
      await Promise.all([refreshed, listing]);
    });

    it('a held popup refresh leaves a fresh API answer as it is (not stale)', async () => {
      const t = setup({ tabs: [prTab(1)] });
      await t.svc.refresh('alarm');
      expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', stale: false });
      t.conn.github = 'error';
      t.errorAt.github = t.now() - 1000;
      t.advance(POPUP_THROTTLE_MS + 1000);
      await t.svc.refresh('popup');
      expect(t.fetch).toHaveBeenCalledTimes(1);
      expect(stateOf(t.svc, 1)).toMatchObject({ via: 'api', stale: false });
    });

    it('a popup refresh asks again once the error is older than the hold', async () => {
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error' } });
      t.errorAt.github = t.now() - LISTING_ERROR_HOLD_MS - 1000;
      await t.svc.refresh('popup');
      expect(t.fetch).toHaveBeenCalledTimes(1);
    });

    it('right after a timeout, a tab refresh does not ask either: the Projects list does not wait behind one per tab change (#297)', async () => {
      let release!: (r: ApiResult) => void;
      const hung = new Promise<ApiResult>((res) => {
        release = res;
      });
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error', jira: 'error' }, fetch: () => hung });
      t.errorAt.github = t.now() - 1000;
      t.errorAt.jira = t.now() - 1000;
      let listed = false;
      const refreshed = t.svc.refresh('tabs'); // a tab changed (scheduleSources)
      const listing = listAll(t).then(() => {
        listed = true;
      }); // projects.list, behind it on the chain
      await vi.waitFor(() => expect(listed).toBe(true));
      expect(t.fetch).not.toHaveBeenCalled();
      release({ ok: false, kind: 'timeout', message: 'GitHub did not respond within 15 s' });
      await Promise.all([refreshed, listing]);
    });

    it('a tab refresh asks again once the error is older than the hold', async () => {
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error' } });
      t.errorAt.github = t.now() - LISTING_ERROR_HOLD_MS - 1000;
      await t.svc.refresh('tabs');
      expect(t.fetch).toHaveBeenCalledTimes(1);
    });

    it('the sources alarm and the retry alarm still ask right after an error (#297)', async () => {
      const t = setup({ tabs: [prTab(1)], conn: { github: 'error' } });
      t.errorAt.github = t.now() - 1000;
      await t.svc.refresh('alarm');
      expect(t.fetch).toHaveBeenCalledTimes(1);
    });
  });

  it('a Jira listing keeps a fresh page reading when the API batch fails (no stale flip, M3-R92)', async () => {
    const t = setup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1')],
      rules: [issueRule],
      granted: true,
      facts: { 1: ticketPage('Done') },
      levels: { 'rec/issue': 'page' },
      fetch: async () => down,
    });
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({ via: 'page', stale: false });
    t.conn.jira = 'error';
    const r = await t.svc.issues(['ABC-1']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(r.get('ABC-1')).toMatchObject({ via: 'page', stale: false });
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({ via: 'page', stale: false });
    await t.svc.issues(['ABC-1']); // backing off (#190): the failed ask counts as a try
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('SourceService: Jira hierarchy lookups (epic grouping)', () => {
  const T0 = Date.parse('2026-11-02T10:00:00Z');
  const body = (keys: string[]) => ({
    issues: keys.map((key) => ({
      key,
      fields: { summary: `S ${key}`, issuetype: { name: 'Story', hierarchyLevel: 0 }, parent: { key: 'EPIC-1' } },
    })),
  });
  const jql = (req: ApiRequest) => /key in \((.*)\)/.exec(req.query!.jql!)![1]!.split(',');
  const known = (key: string) => ({
    key,
    url: `https://acme.atlassian.net/browse/${key}`,
    status: 'To Do',
    level: 0,
    parent: { key: 'EPIC-1' },
    hierarchyKnown: true,
  });
  /** storage.local holding these jira.issue entries of the connection's site, before the service loads. */
  const seeded = (entries: Record<string, Record<string, unknown>>) => {
    const local = memLocal();
    local.data[SOURCE_CACHE_KEY] = Object.entries(entries).map(([k, e]) => [
      `jira|jira.issue|acme.atlassian.net/${k}`,
      { fetchedAt: T0, via: 'api', final: false, stale: false, usedAt: 0, ...e },
    ]);
    return local;
  };
  const jiraSetup = (o: Setup = {}) =>
    setup({ fetch: async (_id, req) => ({ ok: true, status: 200, data: body(jql(req)) }), ...o });

  it('answers from the cache only: a fresh entry with hierarchyKnown, and a stale one, are answered', async () => {
    const t = jiraSetup({
      local: seeded({
        'ABC-1': { data: known('ABC-1') },
        'ABC-2': { data: known('ABC-2'), fetchedAt: T0 - 60 * MIN },
        'ABC-3': { data: known('ABC-3'), stale: true, error: 'server' },
      }),
    });
    const h = await t.svc.hierarchy();
    expect(h.jiraIssue('ABC-1')).toMatchObject({
      state: 'answered',
      data: { key: 'ABC-1', parent: { key: 'EPIC-1' } },
    });
    expect(h.jiraIssue('ABC-2')).toMatchObject({ state: 'answered', data: { key: 'ABC-2' } });
    expect(h.jiraIssue('ABC-3')).toMatchObject({ state: 'answered', data: { key: 'ABC-3' } });
    // R3-REPARENT: the stale ones are flagged for a refetch, the fresh one is not.
    expect(h.jiraIssue('ABC-1')).not.toHaveProperty('refresh');
    expect(h.jiraIssue('ABC-2')).toHaveProperty('refresh', true);
    expect(h.jiraIssue('ABC-3')).toHaveProperty('refresh', true);
    expect(h.jiraIssue('ABC-9')).toEqual({ state: 'pending' }); // never asked
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it("EG-R93: answeredPrefixes are those of the keys answered with hierarchy data on the connection's site", async () => {
    const noHierarchy: Record<string, unknown> = known('OLD-1');
    delete noHierarchy.hierarchyKnown;
    const local = seeded({
      'WEB-12': { data: known('WEB-12') },
      'PLAT-5': { data: known('PLAT-5'), stale: true, error: 'server' },
      'OLD-1': { data: noHierarchy }, // an older build's entry: no answer
      'KAFKA-1234': { via: 'none', error: 'not-found' }, // Jira doesn't have it
    });
    (local.data[SOURCE_CACHE_KEY] as unknown[]).push([
      'jira|jira.issue|other.atlassian.net/OTHER-1',
      { data: known('OTHER-1'), fetchedAt: T0, via: 'api', final: false, stale: false, usedAt: 0 },
    ]);
    const t = jiraSetup({ local });
    expect(new Set((await t.svc.hierarchy()).answeredPrefixes())).toEqual(new Set(['WEB', 'PLAT']));
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('Review Focus 3: an api entry without hierarchyKnown and a fresh page reading are pending, and both are fetched in one request', async () => {
    const old: Record<string, unknown> = known('ABC-4');
    delete old.hierarchyKnown;
    const t = jiraSetup({
      local: seeded({
        'ABC-4': { data: old }, // an older build's answer, fresh
        'ABC-5': {
          data: { key: 'ABC-5', url: 'https://acme.atlassian.net/browse/ABC-5', status: 'To Do' },
          via: 'page',
        },
        'ABC-1': { data: known('ABC-1') }, // fresh with hierarchy: not fetched
      }),
    });
    const h = await t.svc.hierarchy();
    expect(h.jiraIssue('ABC-4')).toEqual({ state: 'pending' });
    expect(h.jiraIssue('ABC-5')).toEqual({ state: 'pending' });
    await t.svc.queueHierarchy(['ABC-4', 'ABC-5', 'ABC-1']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    const req = t.fetch.mock.calls[0]![1];
    expect(req.query!.fields!.split(',')).toContain('parent');
    expect(jql(req).sort()).toEqual(['ABC-4', 'ABC-5']);
    const after = await t.svc.hierarchy();
    expect(after.jiraIssue('ABC-4')).toMatchObject({
      state: 'answered',
      data: { hierarchyKnown: true, parent: { key: 'EPIC-1' } },
    });
    expect(after.jiraIssue('ABC-5')).toMatchObject({ state: 'answered', data: { hierarchyKnown: true, level: 0 } });
  });

  it('queueHierarchy is background traffic: its requests are marked background and skipped while the background budget is spent (R5-FOREGROUND)', async () => {
    const t = jiraSetup();
    await t.svc.queueHierarchy(['ABC-1']);
    expect(t.fetch.mock.calls[0]![1]).toMatchObject({ background: true });

    const spent = jiraSetup({ canSend: false });
    expect(await spent.svc.queueHierarchy(['ABC-1'])).toBe(false); // refused: nothing answered
    expect(spent.canSend).toHaveBeenCalledWith('jira', true, 'core');
    expect(spent.fetch).not.toHaveBeenCalled();
    // Left as it was, so a later pass asks again once the budget is back.
    expect((await spent.svc.hierarchy()).jiraIssue('ABC-1')).toEqual({ state: 'pending' });
  });

  it('queueHierarchy refetches an answered entry once it is due, and leaves a fresh one', async () => {
    const t = jiraSetup({
      local: seeded({ 'ABC-1': { data: known('ABC-1') }, 'ABC-2': { data: known('ABC-2'), fetchedAt: T0 - 60 * MIN } }),
    });
    await t.svc.queueHierarchy(['ABC-1', 'ABC-2']);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(jql(t.fetch.mock.calls[0]![1])).toEqual(['ABC-2']);
  });

  it('#327: a page reading that replaces an API answer keeps its parent and level (expired session: the tab reads its page)', async () => {
    const page = (s: string) => ({ texts: [], extracts: { 'adapter:jira.issuePage.status': s }, formEdited: false });
    const t = jiraSetup({
      tabs: [tab(1, 'https://acme.atlassian.net/browse/ABC-1'), tab(2, 'https://acme.atlassian.net/browse/EPIC-1')],
      rules: [issueRule],
      granted: true,
      facts: { 1: page('Done'), 2: page('In Progress') },
      local: seeded({
        'ABC-1': { data: known('ABC-1') },
        'EPIC-1': {
          data: {
            key: 'EPIC-1',
            url: 'https://acme.atlassian.net/browse/EPIC-1',
            status: 'To Do',
            level: 1,
            hierarchyKnown: true,
          },
        },
      }),
    });
    t.advance(60 * MIN);
    t.conn.jira = 'needs-reauth';
    await t.svc.refresh('alarm');
    expect(stateOf(t.svc, 1, 'rec/issue')).toMatchObject({ via: 'page', data: { status: 'Done' } });
    const h = await t.svc.hierarchy();
    expect(h.jiraIssue('ABC-1')).toMatchObject({
      state: 'answered',
      data: { status: 'Done', level: 0, parent: { key: 'EPIC-1' }, hierarchyKnown: true },
    });
    expect(h.hasTree('EPIC-1')).toBe(true); // the card still reads the epic's cached tree (t8-r3 I1)
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('R10-KEYRE: a key the service cannot look up (fails the default key pattern) is failed, not pending, and nothing is sent', async () => {
    const t = jiraSetup();
    const h = await t.svc.hierarchy();
    for (const k of ['MY_PROJ-12', 'abc-1']) expect(h.jiraIssue(k)).toEqual({ state: 'failed' }); // no retry: it never can be asked
    // The walk ends unknown with nothing to fetch, so the resolver keeps the own key with no hold.
    expect(walk({ kind: 'jira-key', id: 'MY_PROJ-12' }, { rootKind: 'jira-key', data: h })).toEqual({ unknown: true });
    await t.svc.queueHierarchy(['MY_PROJ-12']);
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('R10-KEYRE: an ancestor key the service cannot look up ends the walk unknown, not pending', async () => {
    const t = jiraSetup({ local: seeded({ 'ABC-1': { data: { ...known('ABC-1'), parent: { key: 'MY_PROJ-3' } } } }) });
    const h = await t.svc.hierarchy();
    expect(walk({ kind: 'jira-key', id: 'ABC-1' }, { rootKind: 'jira-key', data: h })).toEqual({ unknown: true });
  });

  it('no Jira connection: every key is failed and queueHierarchy sends nothing', async () => {
    const t = jiraSetup({ local: seeded({ 'ABC-1': { data: known('ABC-1') } }) });
    vi.mocked(t.deps.conn.defs).mockResolvedValue([GITHUB]);
    const h = await t.svc.hierarchy();
    expect(h.jiraIssue('ABC-1')).toEqual({ state: 'failed' }); // no site: not even a cached answer counts
    expect(h.jiraIssue('ABC-2')).toEqual({ state: 'failed' });
    await t.svc.queueHierarchy(['ABC-1', 'ABC-2']);
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('Revision 4: not set up is failed; needing re-auth is pending (an expired session passes); cached answers stay answered, nothing is sent', async () => {
    for (const [state, missing] of [
      ['not-configured', 'failed'],
      ['needs-reauth', 'pending'],
    ] as const) {
      const t = jiraSetup({
        conn: { jira: state },
        local: seeded({ 'ABC-1': { data: known('ABC-1'), fetchedAt: T0 - 60 * MIN } }),
      });
      const h = await t.svc.hierarchy();
      expect(h.jiraIssue('ABC-1')).toMatchObject({ state: 'answered' });
      expect(h.jiraIssue('ABC-2')).toEqual({ state: missing });
      expect(await t.svc.queueHierarchy(['ABC-1', 'ABC-2'])).toBe(false); // nothing sent: no re-plan
      expect(t.fetch).not.toHaveBeenCalled();
    }
  });

  it('120 keys → 3 requests (50/50/20), then every key is answered', async () => {
    const t = jiraSetup();
    const keys = Array.from({ length: 120 }, (_, i) => `ABC-${i + 1}`);
    await t.svc.queueHierarchy(keys);
    expect(t.fetch.mock.calls.map(([, req]) => jql(req).length)).toEqual([50, 50, 20]);
    const h = await t.svc.hierarchy();
    expect(keys.every((k) => h.jiraIssue(k).state === 'answered')).toBe(true);
  });

  it('EG-R95: the budget spent after a batch was answered still reports a send (the pass re-plans for the answered keys), and the next pass does not loop', async () => {
    const t = jiraSetup();
    t.canSend.mockResolvedValueOnce({ ok: true }).mockResolvedValue({ ok: false });
    const keys = Array.from({ length: 60 }, (_, i) => `ABC-${i + 1}`);
    expect(await t.svc.queueHierarchy(keys)).toBe(true); // batch 1 (50) answered, batch 2 refused
    const h = await t.svc.hierarchy();
    expect(h.jiraIssue('ABC-1')).toMatchObject({ state: 'answered' });
    expect(h.jiraIssue('ABC-60')).toEqual({ state: 'pending' }); // left as it was
    expect(await t.svc.queueHierarchy(keys)).toBe(false); // the re-plan: only the refused keys are due, refused again
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it('Revision 4: a key with retryAt ahead is pending and not asked before it; after it, it is asked', async () => {
    const t = jiraSetup({ local: seeded({ 'ABC-1': { via: 'none', error: 'rate-limited', retryAt: T0 + 10 * MIN } }) });
    expect((await t.svc.hierarchy()).jiraIssue('ABC-1')).toEqual({ state: 'pending' });
    expect(await t.svc.queueHierarchy(['ABC-1'])).toBe(false);
    expect(t.fetch).not.toHaveBeenCalled();
    t.advance(11 * MIN);
    expect((await t.svc.hierarchy()).jiraIssue('ABC-1')).toEqual({ state: 'pending' });
    expect(await t.svc.queueHierarchy(['ABC-1'])).toBe(true);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect((await t.svc.hierarchy()).jiraIssue('ABC-1')).toMatchObject({ state: 'answered' });
  });

  describe('Revision 4: pending until answered; unknown only when it can never be', () => {
    const errs: [string, ApiResult & { ok: false }][] = [
      ['network', { ok: false, status: 0, kind: 'network', message: 'offline' }],
      ['timeout', { ok: false, status: 0, kind: 'timeout', message: 'slow' }],
      ['server', { ok: false, status: 503, kind: 'server', message: 'down' }],
      ['rate limit', { ok: false, status: 429, kind: 'rate-limited', message: 'slow down', retryAt: T0 + 10 * MIN }],
      ['expired session', { ok: false, status: 401, kind: 'unauthorized', message: 'login' }],
    ];
    for (const [name, res] of errs) {
      it(`a ${name} failure is pending (the walk waits and names the key), not unknown; its back-off sends nothing more`, async () => {
        const t = jiraSetup({ fetch: async () => res });
        expect((await t.svc.hierarchy()).jiraIssue('ABC-1')).toEqual({ state: 'pending' }); // not asked yet
        await t.svc.queueHierarchy(['ABC-1']);
        const n = t.fetch.mock.calls.length;
        expect(n).toBeGreaterThan(0);
        const h = await t.svc.hierarchy();
        expect(h.jiraIssue('ABC-1')).toEqual({ state: 'pending' });
        expect(walk({ kind: 'jira-key', id: 'ABC-1' }, { rootKind: 'jira-key', data: h })).toEqual({
          pending: true,
          need: ['ABC-1'],
        });
        expect(await t.svc.queueHierarchy(['ABC-1'])).toBe(false); // backing off: nothing sent, so no re-plan loop
        expect(t.fetch).toHaveBeenCalledTimes(n);
      });
    }

    it('the #297 hold after a network error, and a rate-limited connection, are pending: nothing is sent', async () => {
      const held = jiraSetup();
      held.conn.jira = 'error';
      held.errorAt.jira = T0 - MIN;
      expect((await held.svc.hierarchy()).jiraIssue('ABC-1')).toEqual({ state: 'pending' });
      expect(await held.svc.queueHierarchy(['ABC-1'])).toBe(false);
      const limited = jiraSetup({ conn: { jira: 'rate-limited' } });
      expect((await limited.svc.hierarchy()).jiraIssue('ABC-1')).toEqual({ state: 'pending' });
      expect(await limited.svc.queueHierarchy(['ABC-1'])).toBe(false);
      expect([held.fetch, limited.fetch].every((f) => f.mock.calls.length === 0)).toBe(true);
    });

    it('a ticket Jira says does not exist (or cannot be seen) is an answer with no parent: Root(K) = K, no wait', async () => {
      // ABC-1 answers in the same request, so the missing ABC-404 is a real "not found" (M3-R100), not a lost session.
      const t = jiraSetup({
        fetch: async (_id, req) => ({ ok: true, status: 200, data: body(jql(req).filter((k) => k !== 'ABC-404')) }),
      });
      await t.svc.queueHierarchy(['ABC-1', 'ABC-404']);
      const h = await t.svc.hierarchy();
      expect(h.jiraIssue('ABC-404')).toMatchObject({
        state: 'answered',
        data: { key: 'ABC-404', hierarchyKnown: true },
      });
      expect(h.jiraIssue('ABC-404')).not.toHaveProperty('data.parent');
      expect(walk({ kind: 'jira-key', id: 'ABC-404' }, { rootKind: 'jira-key', data: h })).toMatchObject({
        root: { id: 'ABC-404' },
      });
    });
  });

  describe('Revision 4 wake-ups: a waiting tab re-plans when its answer can come, with no timer', () => {
    const subtask = {
      key: 'ABC-8',
      url: 'https://acme.atlassian.net/browse/ABC-8',
      level: -1,
      parent: { key: 'ABC-6', level: 0 },
      hierarchyKnown: true,
    };
    const story = {
      key: 'ABC-6',
      fields: {
        summary: 'Story',
        issuetype: { hierarchyLevel: 0 },
        parent: { key: 'EPIC-1', fields: { summary: 'Epic', issuetype: { hierarchyLevel: 1 } } },
      },
    };
    const ok: ApiResult = { ok: true, status: 200, data: { issues: [story] } };
    /** Jira answers the ABC-6 lookup with `s.res` while it is set, else with ABC-6. ABC-8 (the open subtask) is cached. */
    const jira = () => {
      const s: { res?: ApiResult } = {};
      const t = setup({ local: seeded({ 'ABC-8': { data: subtask } }), fetch: async () => s.res ?? ok });
      return { t, s };
    };
    const asked = (t: ReturnType<typeof setup>) =>
      t.fetch.mock.calls.filter(([, r]) => (r.query?.jql ?? '').includes('ABC-6')).length;
    /**
     * One live pass as the engine runs it (projects/roll-up.ts): walk ABC-8 over the cache and queue the walk's keys.
     * `sent`: afterPass re-plans (reconciler.schedule('sourceUpdated')).
     */
    const pass = async (t: ReturnType<typeof setup>) => {
      const w = walk({ kind: 'jira-key', id: 'ABC-8' }, { rootKind: 'jira-key', data: await t.svc.hierarchy() });
      const sent = await t.svc.queueHierarchy(('need' in w && w.need) || []);
      return { w, sent };
    };

    it('(a) the in-flight lookup answers: the pass that queued it re-plans, and the next one finds the root', async () => {
      const { t } = jira();
      expect(await pass(t)).toEqual({ w: { pending: true, need: ['ABC-6'] }, sent: true });
      expect((await pass(t)).w).toMatchObject({ root: { id: 'EPIC-1' } });
      expect(asked(t)).toBe(1);
    });

    it('(b) a network error: the tab waits (no re-plan loop); the connection recovering re-plans, and the key is asked again', async () => {
      const { t, s } = jira();
      s.res = { ok: false, status: 0, kind: 'network', message: 'offline' };
      expect(await pass(t)).toEqual({ w: { pending: true, need: ['ABC-6'] }, sent: true });
      // The manager turns the connection to error; the key backs off: still pending, nothing sent, no re-plan.
      t.conn.jira = 'error';
      t.errorAt.jira = t.now();
      for (let i = 0; i < 3; i++) {
        expect(await pass(t)).toEqual({ w: { pending: true, need: ['ABC-6'] }, sent: false });
        t.advance(MIN);
      }
      expect(asked(t)).toBe(1);
      // ErrorRetry's refresh (or the sources alarm) gets an answer: the connection is ok again and its status is emitted.
      delete s.res;
      t.conn.jira = 'ok';
      delete t.errorAt.jira;
      t.onUpdated.mockClear();
      await t.svc.connectionChanged('jira');
      expect(t.onUpdated).toHaveBeenCalled(); // background: reconciler.schedule('sourceUpdated')
      expect(await pass(t)).toEqual({ w: { pending: true, need: ['ABC-6'] }, sent: true });
      expect((await pass(t)).w).toMatchObject({ root: { id: 'EPIC-1' } });
      expect(asked(t)).toBe(2);
    });

    it('(c) an expired session: the tab waits; logging in again re-plans, and the key is asked again', async () => {
      const { t, s } = jira();
      s.res = { ok: false, status: 401, kind: 'unauthorized', message: 'login' };
      await pass(t);
      t.conn.jira = 'needs-reauth';
      expect(await pass(t)).toEqual({ w: { pending: true, need: ['ABC-6'] }, sent: false });
      delete s.res;
      t.conn.jira = 'ok';
      t.onUpdated.mockClear();
      await t.svc.connectionChanged('jira');
      expect(t.onUpdated).toHaveBeenCalled();
      expect(await pass(t)).toEqual({ w: { pending: true, need: ['ABC-6'] }, sent: true });
      expect((await pass(t)).w).toMatchObject({ root: { id: 'EPIC-1' } });
    });
  });

  describe('EG-R88: a key Jira answers without, while /myself says the session is fine, is an answer with no parent', () => {
    const me = (
      search: (req: ApiRequest) => ApiResult,
      myself: ApiResult = { ok: true, status: 200, data: { accountId: 'me' } },
    ) => setup({ fetch: async (_id, req) => (req.path.includes('myself') ? myself : search(req)) });
    const empty = (): ApiResult => ({ ok: true, status: 200, data: { issues: [] } });

    it('a lone deleted or hidden ticket: Root(K) = K at once, one search and one /myself', async () => {
      const t = me(empty);
      await t.svc.queueHierarchy(['ABC-404']);
      const h = await t.svc.hierarchy();
      expect(h.jiraIssue('ABC-404')).toMatchObject({
        state: 'answered',
        data: { key: 'ABC-404', hierarchyKnown: true },
      });
      expect(h.jiraIssue('ABC-404')).not.toHaveProperty('data.parent');
      expect(walk({ kind: 'jira-key', id: 'ABC-404' }, { rootKind: 'jira-key', data: h })).toMatchObject({
        root: { id: 'ABC-404' },
      });
      expect(t.fetch.mock.calls.map(([, r]) => r.path)).toEqual(['/rest/api/3/search/jql', '/rest/api/3/myself']);
    });

    it('a batch where every key is missing: each one is answered with no parent', async () => {
      const t = me(empty);
      await t.svc.queueHierarchy(['ABC-404', 'ABC-405']);
      const h = await t.svc.hierarchy();
      for (const k of ['ABC-404', 'ABC-405'])
        expect(h.jiraIssue(k)).toMatchObject({ state: 'answered', data: { key: k, hierarchyKnown: true } });
    });

    it('an expired session (/myself 401) or no /myself answer (network) still waits: pending, never Root(K) = K', async () => {
      for (const myself of [
        { ok: false, status: 401, kind: 'unauthorized', message: 'login' },
        { ok: false, status: 0, kind: 'network', message: 'offline' },
      ] as ApiResult[]) {
        const t = me(empty, myself);
        await t.svc.queueHierarchy(['ABC-404']);
        expect((await t.svc.hierarchy()).jiraIssue('ABC-404')).toEqual({ state: 'pending' });
      }
    });
  });

  describe('R3-REPARENT: a story moved to another epic in Jira', () => {
    const site = 'acme.atlassian.net';
    /** Jira now: ABC-8 (subtask) → ABC-6 (story) → EPIC-2 (ABC-6 was moved from EPIC-1). */
    const now: Record<string, unknown> = {
      'ABC-8': {
        key: 'ABC-8',
        fields: {
          summary: 'Sub',
          issuetype: { hierarchyLevel: -1 },
          parent: { key: 'ABC-6', fields: { summary: 'Story', issuetype: { hierarchyLevel: 0 } } },
        },
      },
      'ABC-6': {
        key: 'ABC-6',
        fields: {
          summary: 'Story',
          issuetype: { hierarchyLevel: 0 },
          parent: { key: 'EPIC-2', fields: { summary: 'Epic two', issuetype: { hierarchyLevel: 1 } } },
        },
      },
    };
    const jqlKeys = (req: ApiRequest) => /key in \((.*)\)/.exec(req.query?.jql ?? '')?.[1]?.split(',') ?? [];
    const asked = (t: ReturnType<typeof setup>, k: string) =>
      t.fetch.mock.calls.filter(([, r]) => jqlKeys(r).includes(k)).length;

    it('the sources alarm refreshes the open subtask, and a pass walks and queues; the story is asked again and the root becomes EPIC-2', async () => {
      const local = memLocal();
      local.data[SOURCE_CACHE_KEY] = [
        [
          `jira|jira.issue|${site}/ABC-8`,
          {
            fetchedAt: T0,
            via: 'api',
            final: false,
            stale: false,
            usedAt: 0,
            data: {
              key: 'ABC-8',
              url: `https://${site}/browse/ABC-8`,
              level: -1,
              parent: { key: 'ABC-6', level: 0 },
              hierarchyKnown: true,
            },
          },
        ],
        // Cached when ABC-6 was still under EPIC-1.
        [
          `jira|jira.issue|${site}/ABC-6`,
          {
            fetchedAt: T0,
            via: 'api',
            final: false,
            stale: false,
            usedAt: 0,
            data: {
              key: 'ABC-6',
              url: `https://${site}/browse/ABC-6`,
              level: 0,
              parent: { key: 'EPIC-1', summary: 'Epic one', level: 1 },
              hierarchyKnown: true,
            },
          },
        ],
      ];
      const t = setup({
        local,
        tabs: [tab(1, `https://${site}/browse/ABC-8`)],
        rules: [issueRule],
        fetch: async (_id, req) => ({
          ok: true,
          status: 200,
          data: { issues: jqlKeys(req).flatMap((k) => (now[k] ? [now[k]] : [])) },
        }),
      });
      const pass = async () => {
        const w = walk({ kind: 'jira-key', id: 'ABC-8' }, { rootKind: 'jira-key', data: await t.svc.hierarchy() });
        await t.svc.queueHierarchy(('need' in w && w.need) || []);
        return w;
      };
      t.advance(60 * MIN); // an hour later: every entry is past its 5 min TTL
      await t.svc.refresh('alarm'); // the regular status refresh of open tabs
      expect(asked(t, 'ABC-8')).toBe(1); // the open subtask's own entry is refreshed
      for (let i = 0; i < 3; i++) {
        await pass();
        t.advance(MIN);
      }
      expect(asked(t, 'ABC-6')).toBeGreaterThan(0);
      expect(await pass()).toMatchObject({ root: { id: 'EPIC-2' } });
      // No loop: once refetched, the walk names nothing until the next TTL.
      const n = t.fetch.mock.calls.length;
      expect('need' in (await pass())).toBe(false);
      expect(t.fetch).toHaveBeenCalledTimes(n);
    });

    it('a failed refetch of a stale step keeps its answer and is not named again within the back-off (no loop)', async () => {
      const local = memLocal();
      local.data[SOURCE_CACHE_KEY] = [
        [
          `jira|jira.issue|${site}/ABC-6`,
          {
            fetchedAt: T0 - 60 * MIN,
            via: 'api',
            final: false,
            stale: false,
            usedAt: 0,
            data: {
              key: 'ABC-6',
              url: `https://${site}/browse/ABC-6`,
              level: 0,
              parent: { key: 'EPIC-1', level: 1 },
              hierarchyKnown: true,
            },
          },
        ],
      ];
      const t = setup({
        local,
        fetch: async () => ({ ok: false, status: 500, kind: 'server', message: 'boom' }) as ApiResult,
      });
      const w1 = walk({ kind: 'jira-key', id: 'ABC-6' }, { rootKind: 'jira-key', data: await t.svc.hierarchy() });
      expect(w1).toMatchObject({ root: { id: 'EPIC-1' }, need: ['ABC-6'] });
      await t.svc.queueHierarchy(['ABC-6']);
      const n = t.fetch.mock.calls.length;
      expect(n).toBeGreaterThan(0);
      const w2 = walk({ kind: 'jira-key', id: 'ABC-6' }, { rootKind: 'jira-key', data: await t.svc.hierarchy() });
      expect(w2).toMatchObject({ root: { id: 'EPIC-1' } });
      expect('need' in w2).toBe(false);
    });
  });
});

describe('SourceService: epic tree (#324)', () => {
  const site = 'acme.atlassian.net';
  const issue = (key: string, cat: 'new' | 'indeterminate' | 'done' = 'new', lvl = 0) => ({
    key,
    fields: {
      summary: `S ${key}`,
      status: { name: cat, statusCategory: { key: cat } },
      issuetype: { hierarchyLevel: lvl },
    },
  });
  const stories = Array.from({ length: 60 }, (_, i) => `ST-${i + 1}`);
  /** EPIC-1: 60 stories; ST-1 has a done subtask, ST-55 an open one. */
  const TREE: Record<string, ReturnType<typeof issue>[]> = {
    'EPIC-1': stories.map((k) => issue(k)),
    'ST-1': [issue('SUB-1', 'done', -1)],
    'ST-55': [issue('SUB-2', 'indeterminate', -1)],
  };
  const parentsOf = (req: ApiRequest) => {
    const jql = req.query!.jql!.replace(/^key = \S+ OR /, '');
    return /^parent = (\S+)$/.exec(jql)?.[1]?.split(',') ?? /^parent in \((.*)\)$/.exec(jql)![1]!.split(',');
  };
  /** A /search/jql that pages 40 issues at a time (`nextPageToken`: the offset). */
  const jiraTree =
    (tree: Record<string, ReturnType<typeof issue>[]>) =>
    async (_id: string, req: ApiRequest): Promise<ApiResult> => {
      const all = [
        ...(/^key = (\S+) OR /.test(req.query!.jql!)
          ? [issue(/^key = (\S+)/.exec(req.query!.jql!)![1]!, 'new', 1)]
          : []),
        ...parentsOf(req).flatMap((p) => tree[p] ?? []),
      ];
      const from = Number(req.query!.nextPageToken ?? 0);
      const last = from + 40 >= all.length;
      return {
        ok: true,
        status: 200,
        data: { issues: all.slice(from, from + 40), isLast: last, ...(!last && { nextPageToken: String(from + 40) }) },
      };
    };

  it("pages the epic's children, then asks their children 50 parents a query (60 stories: two `parent in` requests)", async () => {
    const t = setup({ fetch: jiraTree(TREE) });
    const tree = await t.svc.treeOf('EPIC-1');
    const reqs = t.fetch.mock.calls.map(([, r]) => r);
    expect(reqs.map((r) => r.query!.jql)).toEqual([
      'key = EPIC-1 OR parent = EPIC-1',
      'key = EPIC-1 OR parent = EPIC-1',
      `parent in (${stories.slice(0, 50).join(',')})`,
      `parent in (${stories.slice(50).join(',')})`,
    ]);
    expect(reqs.map((r) => r.query!.nextPageToken)).toEqual([undefined, '40', undefined, undefined]);
    // A listing's lookup, as SourceService.issues: in the foreground, no background budget asked.
    expect(reqs.every((r) => (r as ApiRequest & { background?: boolean }).background === false)).toBe(true);
    expect(t.canSend).not.toHaveBeenCalled();
    expect(tree).toHaveLength(62);
    expect(tree!.map((i) => i.key)).not.toContain('EPIC-1'); // EG-R82: the epic answers too, never as its own child
    expect(tree!.slice(0, 2)).toEqual([
      { key: 'ST-1', url: `https://${site}/browse/ST-1`, statusCategory: 'new' },
      { key: 'ST-2', url: `https://${site}/browse/ST-2`, statusCategory: 'new' },
    ]);
    expect(tree!.slice(60)).toEqual([
      { key: 'SUB-1', url: `https://${site}/browse/SUB-1`, statusCategory: 'done' },
      { key: 'SUB-2', url: `https://${site}/browse/SUB-2`, statusCategory: 'indeterminate' },
    ]);
  });

  it('is cached per epic for 15 minutes, and stored with the source cache', async () => {
    const t = setup({ fetch: jiraTree(TREE) });
    const first = await t.svc.treeOf('EPIC-1');
    const n = t.fetch.mock.calls.length;
    t.advance(15 * MIN - 1);
    expect(await t.svc.treeOf('EPIC-1')).toEqual(first);
    expect(await t.make().treeOf('EPIC-1')).toEqual(first); // a new worker reads the stored entry
    expect(t.fetch).toHaveBeenCalledTimes(n);
    t.advance(1);
    await t.svc.treeOf('EPIC-1');
    expect(t.fetch.mock.calls.length).toBe(2 * n);
  });

  it('a failed fetch: undefined with no tree known, then backs off; a known tree stays, marked stale', async () => {
    let fail = true;
    const ok = jiraTree(TREE);
    const t = setup({
      fetch: async (id, req) =>
        fail ? ({ ok: false, status: 500, kind: 'server', message: 'boom' } as ApiResult) : ok(id, req),
    });
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined(); // backing off (#190): not asked again
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(15 * MIN);
    fail = false;
    const tree = await t.svc.treeOf('EPIC-1');
    expect(tree).toHaveLength(62);
    t.advance(15 * MIN);
    fail = true;
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree);
  });

  it('a failure on a later page fails the whole fetch: no half tree is cached', async () => {
    const ok = jiraTree(TREE);
    const t = setup({
      fetch: async (id, req) =>
        req.query!.jql!.startsWith('parent in')
          ? ({ ok: false, status: 500, kind: 'server', message: 'boom' } as ApiResult)
          : ok(id, req),
    });
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
  });

  it('asks nothing without a usable Jira connection, nor for a key it cannot look up', async () => {
    const t = setup({ fetch: jiraTree(TREE), conn: { jira: 'needs-reauth' } });
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
    const u = setup({ fetch: jiraTree(TREE) });
    expect(await u.svc.treeOf('epic-1) OR x')).toBeUndefined();
    expect(t.fetch).not.toHaveBeenCalled();
    expect(u.fetch).not.toHaveBeenCalled();
  });

  it('a rate-limited answer: no request before its retryAt, even past the back-off; asked again after it; a known tree stays', async () => {
    let retryAt = Date.parse('2026-11-02T10:20:00Z'); // 20 min ahead: later than the 15-min back-off
    let limited = true;
    const ok = jiraTree(TREE);
    const t = setup({
      fetch: async (id, req) =>
        limited ? ({ ok: false, kind: 'rate-limited', message: 'slow down', retryAt } as ApiResult) : ok(id, req),
    });
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(16 * MIN); // the back-off is over, the retryAt is not
    limited = false;
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
    expect(await t.make().treeOf('EPIC-1')).toBeUndefined(); // the retryAt is stored with the cache
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.advance(4 * MIN); // at the retryAt
    const tree = await t.svc.treeOf('EPIC-1');
    expect(tree).toHaveLength(62);
    expect(t.fetch).toHaveBeenCalledTimes(5);
    t.advance(15 * MIN);
    limited = true;
    retryAt = t.now() + 20 * MIN;
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree); // the known tree answers, stale
    t.advance(16 * MIN);
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree);
    expect(t.fetch).toHaveBeenCalledTimes(6);
  });

  it('#297: right after a network error the connection is held (nothing asked); asked again once the hold is over', async () => {
    const t = setup({ fetch: jiraTree(TREE), conn: { jira: 'error' } });
    t.errorAt.jira = t.now() - 1000;
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
    expect(t.fetch).not.toHaveBeenCalled();
    t.advance(LISTING_ERROR_HOLD_MS);
    expect(await t.svc.treeOf('EPIC-1')).toHaveLength(62); // `error` is askable: the next request is the retry
    expect(t.fetch).toHaveBeenCalledTimes(4);
  });

  it('a network error: a known tree stays and is not asked again within the back-off', async () => {
    let down = false;
    const ok = jiraTree(TREE);
    const t = setup({
      fetch: async (id, req) =>
        down ? ({ ok: false, kind: 'network', message: 'offline' } as ApiResult) : ok(id, req),
    });
    const tree = await t.svc.treeOf('EPIC-1');
    t.advance(15 * MIN);
    down = true;
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree);
    t.advance(LISTING_ERROR_HOLD_MS);
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree);
    expect(t.fetch).toHaveBeenCalledTimes(5);
  });

  it('reads at most TREE_PAGE_CAP pages, even from a server that never ends its paging', async () => {
    const t = setup({
      fetch: async () => ({
        ok: true,
        status: 200,
        data: { issues: [issue('ST-1')], isLast: false, nextPageToken: 'again' },
      }),
    });
    expect(await t.svc.treeOf('EPIC-1')).toEqual([
      { key: 'ST-1', url: `https://${site}/browse/ST-1`, statusCategory: 'new' },
    ]);
    expect(t.fetch).toHaveBeenCalledTimes(TREE_PAGE_CAP);
  });

  it('P2R2-EMPTYTREE (M3-R100): an anonymous / expired-session 200 keeps the known tree and re-validates GET /myself', async () => {
    let anonymous = false;
    const ok = jiraTree(TREE);
    const t = setup({
      fetch: async (id, req) =>
        req.path === '/rest/api/3/myself'
          ? ({ ok: false, kind: 'unauthorized', status: 401, message: 'Sign in to Jira again' } as ApiResult)
          : anonymous
            ? { ok: true, status: 200, data: { issues: [], isLast: true } }
            : ok(id, req),
    });
    const tree = await t.svc.treeOf('EPIC-1');
    expect(tree).toHaveLength(62);
    anonymous = true;
    t.advance(15 * MIN);
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree); // not a fresh, complete, empty tree
    expect(t.fetch.mock.calls.filter(([, req]) => req.path === '/rest/api/3/myself')).toHaveLength(1);
    anonymous = false; // signed in again
    t.advance(5 * MIN);
    expect(await t.svc.treeOf('EPIC-1')).toEqual(tree);
  });

  it("P2R2-EMPTYTREE (M1): a failed tree fetch is retried after jira.issue's back-off (5 min), not the 15-min tree TTL", async () => {
    let fail = true;
    const ok = jiraTree(TREE);
    const t = setup({
      fetch: async (id, req) =>
        fail ? ({ ok: false, status: 500, kind: 'server', message: 'boom' } as ApiResult) : ok(id, req),
    });
    expect(await t.svc.treeOf('EPIC-1')).toBeUndefined();
    fail = false;
    t.advance(5 * MIN);
    expect(await t.svc.treeOf('EPIC-1')).toHaveLength(62);
  });
});
