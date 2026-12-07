// ProjectService.home (M4 T4): one project's card data plus its groups in tab-bar order, its settings and its recipe's
// name, fetched through the same path as cards() (only that project's ticket and linked PRs are asked for).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { compileProgram } from '../../src/core/lang/compile';
import { defaultConfig } from '../../src/core/config/defaults';
import { ProjectService, ProjectStore } from '../../src/engine/projects';
import { Reconciler } from '../../src/engine/reconciler';
import { FakeBrowserPort } from '../../src/platform/fake-port';
import { hierarchyView, type HierarchyData } from '../../src/core/sources/hierarchy';
import type { Program, Recipe } from '../../src/core/lang/types';
import type { Project } from '../../src/core/projects/types';
import type { JiraIssue, PrInfo, SourceEntry } from '../../src/core/sources/types';
import type { Config, TabSnap } from '../../src/core/types';

const NOW = 1_800_000_000_000;
const RID = 'jira-ticket-title';
const PID = `${RID}:ABC-1`;
const TICKET = 'https://acme.atlassian.net/browse/ABC-1';
const PR = 'https://github.com/acme/api/pull/5';

const recipe: Recipe = {
  recipe: RID,
  version: 1,
  name: 'Jira ticket (title)',
  description: 'x',
  project: { key: '{key}', title: '{key}', color: 'blue', container: 'group', join: ['rules', 'manual'] },
  rules: [
    {
      id: 'ticket',
      name: 'Jira ticket (title)',
      enabled: true,
      match: { url: '*.atlassian.net/browse/*' },
      extract: { key: { from: 'url', jiraKey: {} } },
      actions: [{ assignProject: { key: '{key}', create: true } }],
    },
    {
      id: 'pr',
      name: 'PR title',
      enabled: true,
      match: { url: 'github.com/:owner/:repo/pull/*' },
      extract: { key: { from: 'title', jiraKey: {} } },
      actions: [{ assignProject: { key: '{key}' } }],
    },
  ],
};
function program(r: Recipe = recipe, params: Record<string, unknown> = {}): Program {
  const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params, source: 'builtin' }] };
  const { program: p, errors } = compileProgram(c, { [RID]: r });
  expect(errors).toEqual([]);
  return p;
}
const tab = (id: number, url: string, title: string, o: Partial<TabSnap> = {}) => ({
  id,
  windowId: 1,
  url,
  title,
  pinned: false,
  incognito: false,
  discarded: false,
  active: false,
  audible: false,
  ...o,
});
const memoryArea = () => {
  const data = new Map<string, unknown>();
  return {
    get: vi.fn(async (k: string | string[]) =>
      Object.fromEntries(
        (Array.isArray(k) ? k : [k]).filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))]),
      ),
    ),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    }),
  };
};
const stored = (o: Partial<Project> = {}): Project => ({
  id: PID,
  recipeId: RID,
  key: 'ABC-1',
  createdAt: NOW,
  updatedAt: NOW,
  manual: [],
  excluded: [],
  linked: [],
  ...o,
});

function harness(
  o: {
    recipeName?: (id: string) => Promise<string | undefined>;
    program?: Program;
    hierarchy?: HierarchyData;
    treeOf?: (epic: string) => Promise<JiraIssue[] | undefined>;
  } = {},
) {
  const f = new FakeBrowserPort();
  f.addWindow(1, { focused: true });
  f.addWindow(2);
  const p = o.program ?? program();
  type Facts = Record<string, SourceEntry<Record<string, unknown>>> | undefined;
  const sources = {
    factsFor: vi.fn<(id: number, url?: string) => Facts>(() => undefined),
    issues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<JiraIssue>>>>(async () => new Map()),
    linkedFor: vi.fn<(keys: string[], orgs: string[]) => Promise<Map<string, PrInfo[]>>>(async () => new Map()),
    jiraSite: vi.fn<() => Promise<string | undefined>>(async () => 'acme.atlassian.net'),
    githubIssues: vi.fn(async () => new Map()),
    hierarchy: vi.fn(async () =>
      hierarchyView(o.hierarchy ?? { jiraIssue: () => ({ state: 'failed' }) }, 'acme.atlassian.net'),
    ),
    queueHierarchy: vi.fn<(keys: readonly string[]) => Promise<boolean>>(async () => true),
    ...(o.treeOf && { treeOf: vi.fn(o.treeOf) }),
  };
  const store = new ProjectStore(memoryArea());
  // eslint-disable-next-line prefer-const -- the service reads the reconciler's state lazily
  let r: Reconciler;
  const svc = new ProjectService({
    store,
    port: f,
    getProgram: async () => p,
    sources,
    facts: { get: () => undefined },
    log: { add: () => {} },
    recentlyClosed: { add: () => 'rc' },
    safety: { isProtected: () => false },
    state: () => r.liveState(),
    now: () => NOW,
    ...(o.recipeName && { recipeName: o.recipeName }),
  });
  r = new Reconciler(f, async () => p, { projects: svc, now: () => NOW, log: { add: () => {} } });
  return { f, sources, store, svc, r };
}

describe('ProjectService.home (M4 T4)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it("groups the project's tabs by group, ordered by the lowest tab index per window; tabs in index order", async () => {
    const h = harness();
    await h.store.put(stored());
    h.f.addTab(tab(1, 'https://example.com/a', 'Other'));
    h.f.addTab(tab(2, TICKET, '[ABC-1] Login fails - Jira'));
    h.f.addTab(tab(3, PR, 'ABC-1: fix login'));
    await h.r.flush(); // the reconciler groups 2 and 3 as ABC-1 in window 1
    // A second ABC-1 group in window 2, after a tab of another group, and one in window 1 before the first one.
    h.f.addGroup({ id: 50, windowId: 2, title: 'ABC-1', color: 'blue', collapsed: false });
    h.f.addGroup({ id: 60, windowId: 1, title: 'ABC-1 (2)', color: 'red', collapsed: false });
    h.f.addTab(tab(10, 'https://github.com/acme/web/pull/9', 'ABC-1: web', { windowId: 2, groupId: 50 }));
    h.f.addTab(tab(11, 'https://github.com/acme/web/pull/7', 'ABC-1: docs', { windowId: 1, groupId: 60 }));
    await h.svc.cards(); // membership of the new tabs (sticky by rule)
    await h.f.moveGroup(60, 0); // tab 11's group is first in window 1's tab bar
    const snap = await h.f.snapshot();
    const idx = (id: number) => snap.tabs.find((t) => t.id === id)!.index;
    expect(idx(11)).toBeLessThan(idx(2));
    const home = await h.svc.home(PID);
    expect(home?.groups).toEqual([
      { title: 'ABC-1 (2)', color: 'red', windowId: 1, tabIds: [11] },
      { title: 'ABC-1', color: 'blue', windowId: 1, tabIds: [2, 3] },
      { title: 'ABC-1', color: 'blue', windowId: 2, tabIds: [10] },
    ]);
  });

  it('tabs not in a group form one untitled grey entry per window', async () => {
    const h = harness();
    await h.store.put(stored({ manual: [{ url: 'https://example.com/x', windowId: 1, tabId: 1 }] }));
    h.f.addTab(tab(1, 'https://example.com/x', 'X'));
    const home = await h.svc.home(PID);
    expect(home?.groups).toEqual([{ title: '', color: 'grey', windowId: 1, tabIds: [1] }]);
  });

  it("carries the card data, the settings from the ProjectDef and the recipe's name", async () => {
    const h = harness({ recipeName: async (id) => (id === RID ? 'Jira ticket (title)' : undefined) });
    await h.store.put(stored());
    h.f.addTab(tab(1, TICKET, '[ABC-1] Login fails - Jira'));
    await h.r.flush();
    const home = await h.svc.home(PID);
    expect(home).toMatchObject({
      id: PID,
      key: 'ABC-1',
      title: 'ABC-1',
      done: false,
      linked: [],
      tabs: [{ tabId: 1, url: TICKET }],
      settings: {
        container: 'group',
        placement: ['existing', 'current'],
        join: ['rules', 'manual'],
        onOpenElsewhere: 'move-and-follow',
        onSwitchAway: 'unload',
      },
      recipeName: 'Jira ticket (title)',
    });
    expect(Object.keys(home!.settings!).sort()).toEqual([
      'container',
      'join',
      'onOpenElsewhere',
      'onSwitchAway',
      'placement',
    ]);
  });

  it('without a recipeName dep (or an unknown recipe) the recipe id is the name', async () => {
    const h = harness();
    await h.store.put(stored());
    h.f.addTab(tab(1, TICKET, '[ABC-1] Login fails - Jira'));
    await h.r.flush();
    expect((await h.svc.home(PID))?.recipeName).toBe(RID);
  });

  it('an unknown, closed or tab-less project is undefined', async () => {
    const h = harness();
    await h.store.put(stored(), stored({ id: `${RID}:ZZZ-9`, key: 'ZZZ-9' }));
    h.f.addTab(tab(1, TICKET, '[ABC-1] Login fails - Jira'));
    await h.r.flush();
    expect(await h.svc.home('nope')).toBeUndefined();
    expect(await h.svc.home(`${RID}:ZZZ-9`)).toBeUndefined();
    await h.svc.closeGroup(PID);
    expect(await h.svc.home(PID)).toBeUndefined();
  });

  it('asks the sources about that project only (the cards() fetch path, one project)', async () => {
    const h = harness();
    await h.store.put(stored(), stored({ id: `${RID}:ZZZ-9`, key: 'ZZZ-9' }));
    h.f.addTab(tab(1, TICKET, '[ABC-1] Login fails - Jira'));
    h.f.addTab(tab(2, 'https://acme.atlassian.net/browse/ZZZ-9', '[ZZZ-9] Other - Jira'));
    await h.r.flush();
    await h.svc.home(PID);
    expect(h.sources.issues.mock.calls).toEqual([[['ABC-1']]]);
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['ABC-1']]);
  });
});

/** The recipe with a `groupByEpic` param that rolls the ticket key up to its epic (Jira epic grouping). */
const epicRecipe = {
  ...recipe,
  params: { groupByEpic: { type: 'boolean', default: false, label: 'Group by epic' } },
  rules: [
    {
      ...recipe.rules[0]!,
      actions: [{ assignProject: { key: '{key}', create: true, rollUp: { when: '{params.groupByEpic}' } } }],
    },
  ],
} as unknown as Recipe;
const browse = (k: string) => `https://acme.atlassian.net/browse/${k}`;
/** SCRUM-6, SCRUM-7 (stories) and SCRUM-8 (a subtask of SCRUM-6) under the epic SCRUM-5, as the search answers them. */
const HIERARCHY: Record<string, JiraIssue> = {
  'SCRUM-5': { key: 'SCRUM-5', summary: 'Epic five', url: browse('SCRUM-5'), hierarchyKnown: true, level: 1 },
  'SCRUM-6': {
    key: 'SCRUM-6',
    summary: 'Story six',
    url: browse('SCRUM-6'),
    hierarchyKnown: true,
    level: 0,
    parent: { key: 'SCRUM-5', level: 1, summary: 'Epic five' },
  },
  'SCRUM-7': {
    key: 'SCRUM-7',
    summary: 'Story seven',
    url: browse('SCRUM-7'),
    hierarchyKnown: true,
    level: 0,
    parent: { key: 'SCRUM-5', level: 1, summary: 'Epic five' },
  },
  'SCRUM-8': {
    key: 'SCRUM-8',
    summary: 'Subtask eight',
    url: browse('SCRUM-8'),
    hierarchyKnown: true,
    level: -1,
    parent: { key: 'SCRUM-6', level: 0, summary: 'Story six' },
  },
};
const pr = (n: number, title: string): PrInfo => ({
  owner: 'acme',
  repo: 'api',
  number: n,
  state: 'open',
  title,
  url: `https://github.com/acme/api/pull/${n}`,
});

describe('ProjectService: linked PRs of an epic project (Jira epic grouping)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });
  const P5 = `${RID}:SCRUM-5`;
  const epicHarness = (groupByEpic: boolean, treeOf?: (epic: string) => Promise<JiraIssue[] | undefined>) => {
    const h = harness({
      program: program(epicRecipe, { groupByEpic }),
      ...(treeOf && { treeOf }),
      hierarchy: { jiraIssue: (k) => (HIERARCHY[k] ? { state: 'answered', data: HIERARCHY[k] } : { state: 'failed' }) },
    });
    // The search finds a PR naming the subtask only.
    h.sources.linkedFor.mockImplementation(
      async (keys) => new Map(keys.filter((k) => k === 'SCRUM-8').map((k) => [k, [pr(9, 'SCRUM-8 fix')]])),
    );
    h.f.addTab(tab(1, browse('SCRUM-5'), '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, browse('SCRUM-6'), '[SCRUM-6] Story six - Jira'));
    h.f.addTab(tab(3, browse('SCRUM-8'), '[SCRUM-8] Subtask eight - Jira'));
    return h;
  };

  it("searches the epic's key and its member tickets' keys in one query, and lists a PR found for a member only", async () => {
    const h = epicHarness(true);
    const home = await h.svc.home(P5);
    expect(home?.tabs.map((t) => t.tabId).sort()).toEqual([1, 2, 3]);
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5', 'SCRUM-6', 'SCRUM-8']]);
    expect(home?.linked).toEqual([{ url: 'https://github.com/acme/api/pull/9', title: 'SCRUM-8 fix', state: 'open' }]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-6', 'SCRUM-8']);
  });

  it('a PR found for two keys is listed once', async () => {
    const h = epicHarness(true);
    h.sources.linkedFor.mockImplementation(
      async (keys) => new Map(keys.filter((k) => k !== 'SCRUM-5').map((k) => [k, [pr(9, 'SCRUM-6 SCRUM-8 fix')]])),
    );
    expect((await h.svc.home(P5))?.linked.map((l) => l.url)).toEqual(['https://github.com/acme/api/pull/9']);
  });

  it('within 15 minutes the same keys are not searched again; a new member ticket starts a new search', async () => {
    const h = epicHarness(true);
    await h.svc.home(P5);
    await h.svc.home(P5);
    expect(h.sources.linkedFor).toHaveBeenCalledTimes(1);
    h.f.addTab(tab(4, browse('SCRUM-7'), '[SCRUM-7] Story seven - Jira'));
    const home = await h.svc.home(P5);
    expect(home?.tabs.map((t) => t.tabId).sort()).toEqual([1, 2, 3, 4]);
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => [...keys].sort())).toEqual([
      ['SCRUM-5', 'SCRUM-6', 'SCRUM-8'],
      ['SCRUM-5', 'SCRUM-6', 'SCRUM-7', 'SCRUM-8'],
    ]);
  });

  it("with groupByEpic off, the epic's project searches its own key only", async () => {
    const h = epicHarness(false);
    const home = await h.svc.home(P5);
    expect(home?.tabs.map((t) => t.tabId)).toEqual([1]);
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5']]);
    expect(home?.linked).toEqual([]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toBeUndefined();
  });

  describe('#324: an epic searches the open tickets of its tree, at most 30 keys', () => {
    const child = (key: string, statusCategory: JiraIssue['statusCategory'] = 'new'): JiraIssue => ({
      key,
      url: browse(key),
      statusCategory,
    });

    it('searches the epic, its member tickets, then its other open children; lists a PR of a ticket never opened', async () => {
      const tree = [
        child('SCRUM-6', 'indeterminate'),
        child('SCRUM-7'),
        child('SCRUM-8'),
        child('SCRUM-9', 'done'),
        child('SCRUM-10'),
      ];
      const h = epicHarness(true, async () => tree);
      h.sources.linkedFor.mockImplementation(
        async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-7' ? [pr(11, 'SCRUM-7 export')] : []])),
      );
      const home = await h.svc.home(P5);
      expect(h.sources.treeOf).toHaveBeenCalledWith('SCRUM-5');
      expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7', 'SCRUM-10'],
      ]);
      expect(home?.linked).toEqual([
        { url: 'https://github.com/acme/api/pull/11', title: 'SCRUM-7 export', state: 'open' },
      ]);
      expect(home).not.toHaveProperty('unsearched');
      expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual([
        'SCRUM-5',
        'SCRUM-6',
        'SCRUM-8',
        'SCRUM-7',
        'SCRUM-10',
      ]);
    });

    it('a tree key the last search left out (late tree, new or reopened child) searches on the next pass; a smaller tree does not', async () => {
      let tree: JiraIssue[] | undefined;
      const h = epicHarness(true, async () => tree);
      h.sources.linkedFor.mockImplementation(
        async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-7' ? [pr(11, 'SCRUM-7 export')] : []])),
      );
      await h.svc.home(P5); // no tree yet: the member keys
      tree = [child('SCRUM-6', 'indeterminate'), child('SCRUM-7'), child('SCRUM-8'), child('SCRUM-9', 'done')];
      const home = await h.svc.home(P5); // the tree arrives: SCRUM-7 is new
      expect(home?.linked.map((l) => l.url)).toEqual(['https://github.com/acme/api/pull/11']);
      await h.svc.home(P5); // same tree, within 15 minutes: no search
      tree = [...tree.slice(0, 3), child('SCRUM-9', 'indeterminate')];
      await h.svc.home(P5); // SCRUM-9 reopened
      tree = tree.slice(0, 3);
      await h.svc.home(P5); // a smaller tree waits
      expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8'],
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7'],
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7', 'SCRUM-9'],
      ]);
      expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual([
        'SCRUM-5',
        'SCRUM-6',
        'SCRUM-8',
        'SCRUM-7',
        'SCRUM-9',
      ]);
    });

    it("EG-R41: a later search that answers the other keys but not a tree child keeps that child's PR, after the new ones", async () => {
      let tree = [child('SCRUM-6', 'indeterminate'), child('SCRUM-7'), child('SCRUM-8')];
      const h = epicHarness(true, async () => tree);
      h.sources.linkedFor.mockImplementation(
        async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-7' ? [pr(11, 'SCRUM-7 export')] : []])),
      );
      expect((await h.svc.home(P5))?.linked.map((l) => l.url)).toEqual(['https://github.com/acme/api/pull/11']);
      // A new child starts a new search; GitHub answers every key but SCRUM-7 (its batch failed, the hold, signed out).
      tree = [...tree, child('SCRUM-10')];
      h.sources.linkedFor.mockImplementation(
        async (keys) =>
          new Map(
            keys.filter((k) => k !== 'SCRUM-7').map((k) => [k, k === 'SCRUM-10' ? [pr(12, 'SCRUM-10 api')] : []]),
          ),
      );
      const home = await h.svc.home(P5);
      expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7'],
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7', 'SCRUM-10'],
      ]);
      expect(home?.linked.map((l) => l.url)).toEqual([
        'https://github.com/acme/api/pull/12',
        'https://github.com/acme/api/pull/11',
      ]);
      const p = (await h.store.list()).find((x) => x.id === P5);
      expect(p?.linked.map((l) => l.url)).toEqual([
        'https://github.com/acme/api/pull/12',
        'https://github.com/acme/api/pull/11',
      ]);
      expect(p?.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7', 'SCRUM-10']);
    });

    it('40 open children: 30 keys searched, and the card says how many were not, also when the next pass does not search', async () => {
      const tree = Array.from({ length: 40 }, (_, i) => child(`SCRUM-${100 + i}`));
      const h = epicHarness(true, async () => tree);
      const home = await h.svc.home(P5);
      const keys = h.sources.linkedFor.mock.calls[0]![0];
      expect(keys).toHaveLength(30);
      expect(keys.slice(0, 4)).toEqual(['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-100']);
      expect(home?.unsearched).toBe(13);
      expect((await h.svc.home(P5))?.unsearched).toBe(13); // within 15 minutes: not searched again, still shown
      expect(h.sources.linkedFor).toHaveBeenCalledTimes(1);
    });

    it('no tree (no connection, a failed lookup): the member keys alone, as before', async () => {
      const h = epicHarness(true, async () => undefined);
      const home = await h.svc.home(P5);
      expect(h.sources.treeOf).toHaveBeenCalledWith('SCRUM-5');
      expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5', 'SCRUM-6', 'SCRUM-8']]);
      expect(home).not.toHaveProperty('unsearched');
    });

    it("EG-R12: an epic with no tab open is known from the pass's own issue lookup: its first search has the tree", async () => {
      // The walk stops at the epic (its child's parent field says level 1): the epic's own entry is not cached yet.
      const cache: Record<string, JiraIssue> = { 'SCRUM-6': HIERARCHY['SCRUM-6']!, 'SCRUM-8': HIERARCHY['SCRUM-8']! };
      const tree = [child('SCRUM-6', 'indeterminate'), child('SCRUM-7'), child('SCRUM-8')];
      const h = harness({
        program: program(epicRecipe, { groupByEpic: true }),
        treeOf: async () => tree,
        hierarchy: { jiraIssue: (k) => (cache[k] ? { state: 'answered', data: cache[k] } : { state: 'failed' }) },
      });
      // The card pass's lookup answers the epic after a network round trip and caches it, as SourceService.issues does.
      h.sources.issues.mockImplementation(async (keys) => {
        await new Promise((r) => setTimeout(r, 0));
        for (const k of keys) if (HIERARCHY[k]) cache[k] = HIERARCHY[k];
        return new Map(
          keys
            .filter((k) => HIERARCHY[k])
            .map((k) => [k, { data: HIERARCHY[k], via: 'api', fetchedAt: NOW, final: false, stale: false }]),
        );
      });
      h.sources.linkedFor.mockImplementation(
        async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-7' ? [pr(11, 'SCRUM-7 export')] : []])),
      );
      h.f.addTab(tab(2, browse('SCRUM-6'), '[SCRUM-6] Story six - Jira'));
      h.f.addTab(tab(3, browse('SCRUM-8'), '[SCRUM-8] Subtask eight - Jira'));
      const home = await h.svc.home(P5);
      expect(home?.tabs.map((t) => t.tabId).sort()).toEqual([2, 3]);
      expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([
        ['SCRUM-5', 'SCRUM-6', 'SCRUM-8', 'SCRUM-7'],
      ]);
      expect(home?.linked).toEqual([
        { url: 'https://github.com/acme/api/pull/11', title: 'SCRUM-7 export', state: 'open' },
      ]);
    });

    it("EG-R12: only an epic's project asks for its tree; groupByEpic off asks none", async () => {
      const h = epicHarness(true, async () => []);
      h.f.addTab(tab(4, browse('ABC-1'), '[ABC-1] No hierarchy - Jira')); // its lookup failed: its own project, not an epic
      await h.svc.cards();
      expect((await h.store.list()).map((p) => p.key).sort()).toEqual(['ABC-1', 'SCRUM-5']);
      expect(h.sources.treeOf!.mock.calls).toEqual([['SCRUM-5']]);
      // An answered story (level 0) that is its own project's key (it has no parent) is no epic either.
      const story: JiraIssue = { key: 'ABC-2', url: browse('ABC-2'), hierarchyKnown: true, level: 0 };
      const st = harness({
        program: program(epicRecipe, { groupByEpic: true }),
        treeOf: async () => [],
        hierarchy: { jiraIssue: (k) => (k === 'ABC-2' ? { state: 'answered', data: story } : { state: 'failed' }) },
      });
      st.f.addTab(tab(5, browse('ABC-2'), '[ABC-2] Lone story - Jira'));
      await st.svc.cards();
      expect((await st.store.list()).map((p) => p.key)).toEqual(['ABC-2']);
      expect(st.sources.treeOf).not.toHaveBeenCalled();
      const off = epicHarness(false, async () => []);
      await off.svc.cards();
      expect(off.sources.treeOf).not.toHaveBeenCalled();
    });

    it('EG-R12: with two Jira recipes, the epic of the one with groupByEpic off searches its own key only', async () => {
      // Off recipe first, on other.atlassian.net; the on recipe (epicRecipe) takes acme's tickets.
      const offRecipe = {
        ...epicRecipe,
        recipe: 'jira-off',
        rules: epicRecipe.rules.map((r) => ({
          ...r,
          id: `${r.id}-off`,
          match: { url: 'other.atlassian.net/browse/*' },
        })),
      } as unknown as Recipe;
      const onRecipe = {
        ...epicRecipe,
        rules: epicRecipe.rules.map((r) => ({ ...r, match: { url: 'acme.atlassian.net/browse/*' } })),
      } as unknown as Recipe;
      const c: Config = {
        ...defaultConfig(),
        recipes: [
          { id: 'jira-off', enabled: true, params: { groupByEpic: false }, source: 'builtin' },
          { id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' },
        ],
      };
      const { program: p, errors } = compileProgram(c, { 'jira-off': offRecipe, [RID]: onRecipe });
      expect(errors).toEqual([]);
      expect(Object.keys(p.rollUp ?? {})).toEqual([RID]);
      const OPS1: JiraIssue = {
        key: 'OPS-1',
        summary: 'Ops epic',
        url: 'https://other.atlassian.net/browse/OPS-1',
        hierarchyKnown: true,
        level: 1,
      };
      const h = harness({
        program: p,
        treeOf: async (epic) => (epic === 'OPS-1' ? [child('OPS-2')] : [child('SCRUM-7')]),
        hierarchy: {
          jiraIssue: (k) =>
            k === 'OPS-1'
              ? { state: 'answered', data: OPS1 }
              : HIERARCHY[k]
                ? { state: 'answered', data: HIERARCHY[k] }
                : { state: 'failed' },
        },
      });
      h.f.addTab(tab(1, browse('SCRUM-5'), '[SCRUM-5] Epic five - Jira'));
      h.f.addTab(tab(2, 'https://other.atlassian.net/browse/OPS-1', '[OPS-1] Ops epic - Jira'));
      const cards = await h.svc.cards();
      expect(cards.map((x) => x.key).sort()).toEqual(['OPS-1', 'SCRUM-5']);
      expect(h.sources.treeOf!.mock.calls).toEqual([['SCRUM-5']]);
      const searched = h.sources.linkedFor.mock.calls.flatMap(([keys]) => keys);
      expect(searched).toContain('OPS-1');
      expect(searched).not.toContain('OPS-2');
    });

    it("M3-R110: an epic project on another Jira site never searches the connected site's tree of the same key", async () => {
      // acme (the connection) caches its own SCRUM-5 as an epic; this project's SCRUM-5 is other.atlassian.net's.
      const h = harness({
        program: program(epicRecipe, { groupByEpic: true }),
        treeOf: async () => [child('SCRUM-7')],
        hierarchy: {
          jiraIssue: (k) => (HIERARCHY[k] ? { state: 'answered', data: HIERARCHY[k] } : { state: 'failed' }),
        },
      });
      await h.store.put(stored({ id: P5, key: 'SCRUM-5', site: 'other.atlassian.net' }));
      h.f.addTab(tab(9, 'https://other.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Other epic - Jira'));
      const home = await h.svc.home(P5);
      expect(home?.tabs.map((t) => t.tabId)).toEqual([9]);
      expect(h.sources.issues).not.toHaveBeenCalled(); // fetchIssues keeps to the project's site
      expect(h.sources.treeOf).not.toHaveBeenCalled();
      expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5']]);
    });
  });
});
