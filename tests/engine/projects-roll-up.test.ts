// Jira epic grouping, the engine half (spec "Where the roll-up runs", "Pending lookups"): ProjectService builds the walk
// from the source cache, queues the keys it lacks and holds a new ticket tab where it is until its root is known.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { compileProgram } from '../../src/core/lang/compile';
import { defaultConfig } from '../../src/core/config/defaults';
import { ProjectService, ProjectStore } from '../../src/engine/projects';
import { Reconciler } from '../../src/engine/reconciler';
import { planTargets } from '../../src/core/group/plan';
import { groupRuleToRule, userKey } from '../../src/core/config/migrate';
import { FakeBrowserPort } from '../../src/platform/fake-port';
import { hierarchyView, type HierarchyData, type HierarchySource, type Lookup } from '../../src/core/sources/hierarchy';
import type { Program, Recipe } from '../../src/core/lang/types';
import type { GithubIssueInfo, JiraIssue, PrInfo, SourceEntry } from '../../src/core/sources/types';
import type { Config, TabSnap } from '../../src/core/types';

const NOW = 1_800_000_000_000;
const RID = 'jira-ticket-title';
const SITE = 'acme.atlassian.net';
const S8 = `https://${SITE}/browse/SCRUM-8`;
const P5 = `${RID}:SCRUM-5`;
const P8 = `${RID}:SCRUM-8`;

const ROLL = { when: '{params.groupByEpic}', via: ['jira.parent'] };
const recipe = (rollUp: boolean): Recipe =>
  ({
    recipe: RID,
    version: 1,
    name: 'Jira ticket (title)',
    description: 'x',
    params: {
      githubOrgs: { type: 'string[]', default: [], label: 'orgs' },
      projectPrefixes: { type: 'string[]', default: [], label: 'prefixes' },
      groupByEpic: { type: 'boolean', default: false, label: 'Group by epic' },
    },
    project: { key: '{key}', title: '{key} · {summary}', color: 'blue', container: 'group', join: ['rules', 'manual'] },
    rules: [
      {
        id: 'ticket',
        name: 'Jira ticket (title)',
        enabled: true,
        match: { url: '*.atlassian.net/browse/*' },
        extract: { key: { from: 'url', jiraKey: {} } },
        actions: [{ assignProject: { key: '{key}', create: true, ...(rollUp && { rollUp: ROLL }) } }],
      },
    ],
  }) as unknown as Recipe;
function program(groupByEpic: boolean, rollUp = true, siteRule?: 'before' | 'after'): Program {
  // `siteRule`: a user rule grouping every Jira page into "Jira", ranked before the recipe (where a new user rule goes) or after it.
  const user = siteRule
    ? [
        groupRuleToRule({
          id: 'jira-site',
          name: 'Jira',
          enabled: true,
          match: { url: '*.atlassian.net/*' },
          group: { title: 'Jira', color: 'grey' },
        }),
      ]
    : [];
  const c: Config = {
    ...defaultConfig(),
    rules: user,
    order:
      siteRule === 'before'
        ? [userKey('jira-site')]
        : siteRule === 'after'
          ? [`${RID}/ticket`, userKey('jira-site')]
          : [],
    recipes: [{ id: RID, enabled: true, params: { groupByEpic }, source: 'builtin' }],
  };
  const { program: p, errors } = compileProgram(c, { [RID]: recipe(rollUp) });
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
    data,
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

/** SCRUM-8 (subtask) → SCRUM-6 (story) → SCRUM-5 (epic), as the search answers them. */
const ISSUES: Record<string, JiraIssue> = {
  'SCRUM-8': {
    key: 'SCRUM-8',
    summary: 'Subtask eight',
    url: S8,
    hierarchyKnown: true,
    level: -1,
    parent: { key: 'SCRUM-6', summary: 'Story six', level: 0 },
  },
  'SCRUM-6': {
    key: 'SCRUM-6',
    summary: 'Story six',
    url: 'x',
    hierarchyKnown: true,
    level: 0,
    parent: { key: 'SCRUM-5', summary: 'Epic five', level: 1 },
  },
  // Stories in WEB, their epic in PLAT (EG-R93).
  'WEB-12': {
    key: 'WEB-12',
    summary: 'Story twelve',
    url: 'x',
    hierarchyKnown: true,
    level: 0,
    parent: { key: 'PLAT-5', summary: 'Platform epic', level: 1 },
  },
  'WEB-13': {
    key: 'WEB-13',
    summary: 'Story thirteen',
    url: 'x',
    hierarchyKnown: true,
    level: 0,
    parent: { key: 'PLAT-5', summary: 'Platform epic', level: 1 },
  },
};

function harness(o: { program?: Program; cached?: string[] } = {}) {
  const f = new FakeBrowserPort();
  f.addWindow(1, { focused: true });
  const local = memoryArea();
  const p = o.program ?? program(true);
  const clock = { now: NOW };
  /** The jira.issue cache the walk reads (when asked, like SourceService.hierarchy). */
  const cache = new Map((o.cached ?? []).map((k) => [k, ISSUES[k]!]));
  const data: HierarchyData = {
    jiraIssue: (k): Lookup<JiraIssue> =>
      cache.has(k) ? { state: 'answered', data: cache.get(k)! } : { state: 'pending' },
    answeredPrefixes: () => [...cache.keys()].map((k) => k.slice(0, k.lastIndexOf('-'))),
  };
  const sources = {
    factsFor: vi.fn<(id: number, url?: string) => Record<string, SourceEntry<Record<string, unknown>>> | undefined>(
      () => undefined,
    ),
    issues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<JiraIssue>>>>(async () => new Map()),
    linkedFor: vi.fn<(keys: string[], orgs: string[]) => Promise<Map<string, PrInfo[]>>>(async () => new Map()),
    jiraSite: vi.fn<() => Promise<string | undefined>>(async () => 'acme.atlassian.net'),
    githubIssues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<GithubIssueInfo>>>>(async () => new Map()),
    hierarchy: vi.fn(async () => hierarchyView(data, SITE)),
    /** The fake Jira answers every queued key it knows. */
    queueHierarchy: vi.fn(async (keys: readonly string[]) => {
      for (const k of keys) if (ISSUES[k]) cache.set(k, ISSUES[k]);
      return true;
    }),
  };
  const schedule = vi.fn();
  const store = new ProjectStore(local);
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
    schedule,
    now: () => clock.now,
  });
  r = new Reconciler(f, async () => p, { projects: svc, now: () => clock.now, log: { add: () => {} } });
  const pass = async () => {
    const t = await svc.targets(await f.snapshot());
    await settle();
    return t;
  };
  return { f, clock, cache, sources, schedule, store, svc, pass };
}
/** Lets the fire-and-forget queueHierarchy (afterPass) and its schedule run. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const ids = async (store: ProjectStore) => (await store.list()).map((p) => p.id).sort();

describe('ProjectService: Jira epic roll-up (engine)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => vi.useRealTimers());

  it("cached SCRUM-8 → 6 → 5: an ungrouped SCRUM-8 tab joins SCRUM-5, summarized from SCRUM-6's parent fields", async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    const t = await h.pass();
    expect(t.get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(await ids(h.store)).toEqual([P5]);
    expect((await h.store.list())[0]!.summary).toBe('Epic five');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
  });

  it('nothing cached: the tab is held while its keys are queued, then joins SCRUM-5 without ever creating SCRUM-8', async () => {
    const h = harness();
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).has(1)).toBe(false);
    expect(h.svc.rollUpHeld(1)).toBeDefined();
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']]]);
    // The answer re-plans (an ancestor's answer is no open tab's data, so SourceService.onUpdated would not).
    expect(h.schedule).toHaveBeenCalledWith('sourceUpdated');
    // SCRUM-8 is known now, its parent SCRUM-6 is not (EG-R5): still held, SCRUM-6 queued.
    h.clock.now += 1_000;
    expect((await h.pass()).has(1)).toBe(false);
    expect(h.svc.rollUpHeld(1)).toBeDefined();
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']], [['SCRUM-6']]]);
    h.clock.now += 1_000;
    const t = await h.pass();
    expect(t.get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
    expect(await ids(h.store)).toEqual([P5]);
    expect(h.sources.queueHierarchy).toHaveBeenCalledTimes(2);
  });

  it('a refused epic lookup (background budget spent) does not re-plan, so the pass does not loop (R5-FOREGROUND)', async () => {
    const h = harness();
    h.sources.queueHierarchy.mockImplementation(async () => false);
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']]]);
    expect(h.schedule).not.toHaveBeenCalledWith('sourceUpdated');
  });

  it('Revision 4: Jira slow or failing: the tab waits where it is however long it takes (no timer), then moves once to SCRUM-5', async () => {
    const h = harness();
    h.sources.queueHierarchy.mockImplementation(async () => false); // no answer: in flight, failed, or backing off
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    for (let i = 0; i < 5; i++) {
      expect((await h.pass()).has(1)).toBe(false);
      expect(h.svc.rollUpHeld(1)).toBeDefined();
      await vi.advanceTimersByTimeAsync(60_000);
      h.clock.now += 60_000;
    }
    expect(h.schedule).not.toHaveBeenCalled(); // nothing armed a re-plan of its own
    expect(await ids(h.store)).toEqual([]); // SCRUM-8's project is never created
    // The answers land: the next pass moves the tab to its epic, its one move.
    h.cache.set('SCRUM-8', ISSUES['SCRUM-8']!);
    h.cache.set('SCRUM-6', ISSUES['SCRUM-6']!);
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
    expect(await ids(h.store)).toEqual([P5]);
  });

  it('Revision 4: a walk that can never be answered (no Jira connection) joins its own key at once: not held, nothing queued', async () => {
    const h = harness();
    h.sources.hierarchy.mockResolvedValue(hierarchyView({ jiraIssue: () => ({ state: 'failed' }) }, SITE));
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(await ids(h.store)).toEqual([P8]);
  });

  it("R3-GROUPEDHOLD: a ticket opened from inside its epic's group waits there for its root, then stays; SCRUM-8 is never created", async () => {
    // Chrome puts a tab opened from a grouped tab into the opener's group: no sticky membership, but in a group.
    const EPIC = 'SCRUM-5 · Epic five';
    const h = harness();
    h.f.addGroup({ id: 10, windowId: 1, title: EPIC, color: 'blue', collapsed: false });
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira', { groupId: 10 }));
    const t1 = await h.pass();
    expect(t1.has(1)).toBe(false); // held where it is: no move out of the epic's group
    expect(h.svc.rollUpHeld(1)).toBeDefined();
    h.clock.now += 1_000;
    await h.pass(); // SCRUM-8 answered, SCRUM-6 queued
    h.clock.now += 1_000;
    const t3 = await h.pass();
    expect(t3.get(1)?.title).toBe(EPIC);
    expect(await ids(h.store)).not.toContain(P8);
  });

  it('R3-REPARENT: a stale cached parent still answers at once (no hold), is refetched, and the tab follows the story to its new epic', async () => {
    const h = harness();
    const S6 = ISSUES['SCRUM-6']!;
    let story: Lookup<JiraIssue> = { state: 'answered', data: S6, refresh: true };
    const epic = (key: string, summary: string): JiraIssue => ({
      key,
      summary,
      url: 'x',
      hierarchyKnown: true,
      level: 1,
    });
    const fresh: Record<string, JiraIssue> = {
      'SCRUM-8': ISSUES['SCRUM-8']!,
      'SCRUM-5': epic('SCRUM-5', 'Epic five'),
      'SCRUM-7': epic('SCRUM-7', 'Epic seven'),
    };
    const data: HierarchyData = {
      jiraIssue: (k): Lookup<JiraIssue> =>
        k === 'SCRUM-6' ? story : fresh[k] ? { state: 'answered', data: fresh[k] } : { state: 'pending' },
    };
    h.sources.hierarchy.mockImplementation(async () => hierarchyView(data, SITE));
    // The refetch answers: SCRUM-6 was moved to epic SCRUM-7 in Jira.
    h.sources.queueHierarchy.mockImplementation(async (keys) => {
      if (keys.includes('SCRUM-6'))
        story = { state: 'answered', data: { ...S6, parent: { key: 'SCRUM-7', summary: 'Epic seven', level: 1 } } };
      return true;
    });
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-6']]]);
    h.clock.now += 1_000;
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-7 · Epic seven');
    // Fresh now: nothing more to ask.
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-6']]]);
  });

  it('Review Focus 4: a ticket tab on another Jira site keeps its own key at once: nothing queued, no hold', async () => {
    const h = harness();
    h.f.addTab(tab(1, 'https://other.atlassian.net/browse/SCRUM-8', '[SCRUM-8] Elsewhere - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
    expect(await ids(h.store)).toEqual([P8]);
  });

  it('R8-BOARDSITE: a board on another Jira site with a ticket in its popup keeps its own key: nothing queued, no hold', async () => {
    // The built-in ticket rule with boardPopups on: a jira.issue source, ticket pages and boards with ?selectedIssue=.
    const board = { any: [{ url: '*.atlassian.net/browse/*' }, { url: '*.atlassian.net/*selectedIssue=*' }] };
    const source = {
      connection: 'jira',
      query: 'jira.issue' as const,
      args: { key: '{key}' },
      fields: { status: 'status' },
    };
    const r = recipe(true);
    const c: Config = {
      ...defaultConfig(),
      recipes: [{ id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' }],
    };
    const { program: p, errors } = compileProgram(c, {
      [RID]: { ...r, rules: r.rules.map((x) => ({ ...x, match: board, source })) } as Recipe,
    });
    expect(errors).toEqual([]);
    // The connection's site (acme) answers SCRUM-8 → 6 → 5; the board is on other.atlassian.net.
    const h = harness({ program: p, cached: ['SCRUM-8', 'SCRUM-6'] });
    h.f.addTab(
      tab(
        1,
        'https://other.atlassian.net/jira/software/projects/SCRUM/boards/1?selectedIssue=SCRUM-8',
        'SCRUM board - Jira',
      ),
    );
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(1)).toBeUndefined();
  });

  /** The ticket rule with a jira.issue source plus a PR rule that rolls up, with recipe params `params`. */
  const withPr = (params: Record<string, unknown>): Program => {
    const source = {
      connection: 'jira',
      query: 'jira.issue' as const,
      args: { key: '{key}' },
      fields: { status: 'status' },
    };
    const pr = {
      id: 'pr',
      name: 'pr',
      enabled: true,
      match: { url: 'github.com/:owner/:repo/pull/*' },
      extract: { key: { from: 'title', jiraKey: {} } },
      actions: [{ assignProject: { key: '{key}', rollUp: ROLL } }],
    };
    const r = recipe(true);
    const c: Config = {
      ...defaultConfig(),
      recipes: [{ id: RID, enabled: true, params: { groupByEpic: true, ...params }, source: 'builtin' }],
    };
    const { program: p, errors } = compileProgram(c, {
      [RID]: { ...r, rules: [...r.rules.map((x) => ({ ...x, source })), pr] } as Recipe,
    });
    expect(errors).toEqual([]);
    return p;
  };

  it('Revision 5: a PR of a confirmed prefix opened before any ticket tab waits ungrouped, then joins the epic in one move', async () => {
    const h = harness({ program: withPr({ projectPrefixes: ['SCRUM'] }) });
    h.f.addTab(tab(2, 'https://github.com/acme/web/pull/7', 'SCRUM-8 fix'));
    // KAFKA is no confirmed prefix: never looked up, never held.
    h.f.addTab(tab(3, 'https://github.com/acme/web/pull/9', 'Port KAFKA-1234 to 3.x'));
    const prTitles: (string | undefined)[] = [];
    for (let i = 0; i < 2; i++) {
      const t = await h.pass(); // 1: SCRUM-8 queued; 2: SCRUM-8 answered, SCRUM-6 queued (EG-R5)
      prTitles.push(t.get(2)?.title);
      expect(h.svc.rollUpHeld(2)).toBeDefined();
      expect(h.svc.rollUpHeld(3)).toBeUndefined();
      h.clock.now += 1_000;
    }
    const t = await h.pass();
    prTitles.push(t.get(2)?.title);
    expect(prTitles).toEqual([undefined, undefined, 'SCRUM-5 · Epic five']);
    expect(h.svc.rollUpHeld(2)).toBeUndefined();
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']], [['SCRUM-6']]]);
    // Never assigned to its own key's project: SCRUM-8's is never created.
    expect(await ids(h.store)).toEqual([P5]);
  });

  it('EG-R93: stories in WEB, epics in PLAT: once Jira answered a WEB ticket, a PR naming an unopened WEB key waits, then joins the epic', async () => {
    const h = harness({ program: withPr({}) });
    h.f.addTab(tab(1, `https://${SITE}/browse/WEB-12`, '[WEB-12] Story twelve - Jira'));
    await h.pass(); // WEB-12 queued and answered
    h.clock.now += 1_000;
    expect((await h.pass()).get(1)?.title).toBe('PLAT-5 · Platform epic');
    // Only the epic's project is stored: no stored WEB project confirms WEB.
    expect(await ids(h.store)).toEqual([`${RID}:PLAT-5`]);
    h.f.addTab(tab(2, 'https://github.com/acme/web/pull/13', 'WEB-13 fix'));
    h.f.addTab(tab(3, 'https://github.com/acme/web/pull/9', 'Port KAFKA-1234 to 3.x'));
    h.clock.now += 1_000;
    expect((await h.pass()).has(2)).toBe(false);
    expect(h.svc.rollUpHeld(2)).toBeDefined();
    h.clock.now += 1_000;
    const t = await h.pass();
    expect(t.get(2)?.title).toBe('PLAT-5 · Platform epic');
    // KAFKA: no answer for any KAFKA key, so still never looked up, never held.
    expect(t.has(3)).toBe(false);
    expect(h.svc.rollUpHeld(3)).toBeUndefined();
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['WEB-12']], [['WEB-13']]]);
    expect(await ids(h.store)).toEqual([`${RID}:PLAT-5`]);
  });

  it('a PR opened first with a confirmed prefix and its ticket both wait, then both join the epic; no own-key project (EG-R78)', async () => {
    const h = harness({ program: withPr({ projectPrefixes: ['SCRUM'] }) });
    h.f.addTab(tab(2, 'https://github.com/acme/web/pull/7', 'SCRUM-8 fix'));
    expect((await h.pass()).has(2)).toBe(false);
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    h.clock.now += 1_000;
    let t = await h.pass(); // SCRUM-8 answered, SCRUM-6 queued: both wait
    expect([t.has(1), t.has(2)]).toEqual([false, false]);
    expect([h.svc.rollUpHeld(1), h.svc.rollUpHeld(2)]).toEqual([0, 1]); // each waits on its own rule's priority (ticket, pr)
    h.clock.now += 1_000;
    t = await h.pass();
    expect([t.get(1)?.title, t.get(2)?.title]).toEqual(['SCRUM-5 · Epic five', 'SCRUM-5 · Epic five']);
    expect(await ids(h.store)).toEqual([P5]);
  });

  it('a PR of an unconfirmed prefix with a stored SCRUM-8 project joins it at once, then moves once to the epic with its ticket', async () => {
    const h = harness({ program: withPr({}) });
    await h.store.put({
      id: P8,
      recipeId: RID,
      key: 'SCRUM-8',
      createdAt: 1,
      updatedAt: 1,
      manual: [],
      excluded: [],
      linked: [],
    });
    const prTitles: (string | undefined)[] = [];
    h.f.addTab(tab(2, 'https://github.com/acme/web/pull/7', 'SCRUM-8 fix'));
    let t = await h.pass();
    prTitles.push(t.get(2)?.title);
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    for (let i = 0; i < 2; i++) {
      t = await h.pass(); // 1: SCRUM-8 queued; 2: SCRUM-8 answered, SCRUM-6 queued (EG-R5)
      prTitles.push(t.get(2)?.title);
      // The ticket waits for its root although SCRUM-8's project exists (R44); the PR is never held.
      expect(t.has(1)).toBe(false);
      expect(h.svc.rollUpHeld(1)).toBeDefined();
      expect(h.svc.rollUpHeld(2)).toBeUndefined();
      h.clock.now += 1_000;
    }
    t = await h.pass();
    prTitles.push(t.get(2)?.title);
    expect(t.get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(prTitles).toEqual(['SCRUM-8', 'SCRUM-8', 'SCRUM-8', 'SCRUM-5 · Epic five']);
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']], [['SCRUM-6']]]);
    // The stored SCRUM-8 project is left in place, with no tabs: it follows the normal rules (spec, Revision 1).
    expect(await ids(h.store)).toEqual([P5, P8]);
  });

  it('7c: an injected hierarchy source drives the roll-up through the engine: walk, hold, queue, then the root', async () => {
    // A fake parent source with its own data (never the Jira cache): CHILD-1 → ROOT-1, no answer until its key is queued.
    // Injected through hierarchyView's `sources`, not the registry, with jira-key refs: this proves the engine forwards
    // what hierarchy() returns and the walk honours the given sources, not that a non-Jira source plugs in end to end.
    const answered = new Set<string>();
    const fake: HierarchySource = {
      name: 'fake.parent',
      from: 'jira-key',
      to: 'jira-key',
      connectionKind: 'github',
      provides: 'parent',
      step: (ref) =>
        !answered.has(ref.id)
          ? { pending: true }
          : ref.id === 'CHILD-1'
            ? { next: { kind: 'jira-key', id: 'ROOT-1' }, summary: 'Root one', nextIsRoot: true }
            : { root: true },
    };
    // The ticket rule on example.com, rolling up through every given source (no `via`).
    const r = recipe(true);
    const c: Config = {
      ...defaultConfig(),
      recipes: [{ id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' }],
    };
    const rules = r.rules.map((x) => ({
      ...x,
      match: { url: 'example.com/items/*' },
      extract: { key: { from: 'title', jiraKey: {} } },
      actions: [{ assignProject: { key: '{key}', create: true, rollUp: { when: '{params.groupByEpic}' } } }],
    }));
    const { program: p, errors } = compileProgram(c, { [RID]: { ...r, rules } as unknown as Recipe });
    expect(errors).toEqual([]);
    const g = harness({ program: p });
    const failed: HierarchyData = { jiraIssue: () => ({ state: 'failed' }) };
    g.sources.hierarchy.mockImplementation(async () => hierarchyView(failed, SITE, [fake]));
    g.sources.queueHierarchy.mockImplementation(async (keys) => {
      for (const k of keys) answered.add(k);
      return true;
    });
    g.f.addTab(tab(1, 'https://example.com/items/CHILD-1', 'CHILD-1'));
    expect((await g.pass()).has(1)).toBe(false);
    expect(g.svc.rollUpHeld(1)).toBeDefined();
    expect(g.sources.queueHierarchy.mock.calls).toEqual([[['CHILD-1']]]);
    expect(g.schedule).toHaveBeenCalledWith('sourceUpdated');
    g.clock.now += 1_000;
    expect((await g.pass()).get(1)?.title).toBe('ROOT-1 · Root one');
    expect(g.svc.rollUpHeld(1)).toBeUndefined();
    expect(await ids(g.store)).toEqual([`${RID}:ROOT-1`]);
  });

  it("Review Focus 1: toggle off: the cache is never read, nothing queued, and the assignments are today's", async () => {
    const off = harness({ program: program(false), cached: ['SCRUM-8', 'SCRUM-6'] });
    const today = harness({ program: program(false, false), cached: ['SCRUM-8', 'SCRUM-6'] });
    for (const h of [off, today]) h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    const [a, b] = [await off.pass(), await today.pass()];
    expect(a.get(1)?.title).toBe('SCRUM-8');
    expect([...a].map(([id, x]) => [id, x?.title, x?.key])).toEqual([...b].map(([id, x]) => [id, x?.title, x?.key]));
    expect(await ids(off.store)).toEqual(await ids(today.store));
    expect(off.sources.hierarchy).not.toHaveBeenCalled();
    expect(off.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(off.svc.rollUpHeld(1)).toBeUndefined();
  });

  it('previews walk the cache but never queue a lookup; a ticket tab waiting for its root is left where it is, as live', async () => {
    const cold = harness();
    cold.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    const p = program(true);
    expect((await cold.svc.previewTargets(await cold.f.snapshot(), p)).has(1)).toBe(false);
    await settle();
    expect(cold.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(await ids(cold.store)).toEqual([]);
    const warm = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    warm.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    // A preview stores nothing, so the created project has no summary yet.
    expect((await warm.svc.previewTargets(await warm.f.snapshot(), p)).get(1)?.title).toBe('SCRUM-5');
    expect(await ids(warm.store)).toEqual([]);
  });

  it('Revision 2: a closed member leaves the next search; a smaller set never searches early; a reopened one within 15 min neither', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: 'x', hierarchyKnown: true, level: 1 });
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = {
      owner: 'acme',
      repo: 'web',
      number: 8,
      state: 'open',
      title: 'SCRUM-8 fix',
      url: 'https://github.com/acme/web/pull/8',
    };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-8' ? [pr8] : []])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr8.url]);
    // The member's tab closes: its key is no longer searched, but a smaller set waits for the 15 minutes.
    await h.f.closeTab(2);
    h.clock.now += 5 * 60_000;
    await h.svc.cards();
    // Reopened within the 15 minutes: SCRUM-8 is among the keys last searched, so no search either.
    h.f.addTab(tab(4, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    h.clock.now += 5 * 60_000;
    await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5', 'SCRUM-8']]);
    // Closed again, and 15 minutes on: only the current keys are searched, so its PR leaves the card.
    await h.f.closeTab(4);
    h.clock.now += 15 * 60_000;
    const [card] = await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5', 'SCRUM-8'], ['SCRUM-5']]);
    expect(card!.linked).toEqual([]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toBeUndefined();
  });

  it("a member ticket moved to another epic in Jira leaves the old epic's search with its tab", async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    const epic = (key: string, summary: string): JiraIssue => ({
      key,
      summary,
      url: 'x',
      hierarchyKnown: true,
      level: 1,
    });
    h.cache.set('SCRUM-5', epic('SCRUM-5', 'Epic five'));
    h.cache.set('SCRUM-7', epic('SCRUM-7', 'Epic seven'));
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = {
      owner: 'acme',
      repo: 'web',
      number: 8,
      state: 'open',
      title: 'SCRUM-8 fix',
      url: 'https://github.com/acme/web/pull/8',
    };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-8' ? [pr8] : []])));
    expect((await h.svc.cards()).find((c) => c.id === P5)!.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-8']);
    // In Jira, SCRUM-6 (SCRUM-8's story) moves to epic SCRUM-7; the refetched answer is in the cache (EG-R46).
    h.cache.set('SCRUM-6', { ...ISSUES['SCRUM-6']!, parent: { key: 'SCRUM-7', summary: 'Epic seven', level: 1 } });
    h.clock.now += 1_000;
    expect((await h.pass()).get(2)?.title).toBe('SCRUM-7 · Epic seven');
    h.clock.now += 15 * 60_000;
    const cards = await h.svc.cards();
    expect(cards.find((c) => c.id === `${RID}:SCRUM-7`)!.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect(cards.find((c) => c.id === P5)!.linked).toEqual([]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toBeUndefined();
  });

  it('a member kept in its epic by the fallback (target epic archived) is searched once per 15 min', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    const epic = (key: string, summary: string): JiraIssue => ({
      key,
      summary,
      url: 'x',
      hierarchyKnown: true,
      level: 1,
    });
    h.cache.set('SCRUM-5', epic('SCRUM-5', 'Epic five'));
    h.cache.set('SCRUM-7', epic('SCRUM-7', 'Epic seven'));
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = {
      owner: 'acme',
      repo: 'web',
      number: 8,
      state: 'open',
      title: 'SCRUM-8 fix',
      url: 'https://github.com/acme/web/pull/8',
    };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-8' ? [pr8] : []])));
    await h.svc.cards();
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-8']);
    // SCRUM-7's project exists and is archived; in Jira SCRUM-6 moves to SCRUM-7. The tab stays in SCRUM-5 (EG-R22),
    // keeping ownKey SCRUM-8 (EG-R62).
    const p5 = (await h.store.list()).find((p) => p.id === P5)!;
    await h.store.put({ ...structuredClone(p5), id: `${RID}:SCRUM-7`, key: 'SCRUM-7', linked: [], archivedAt: NOW });
    h.cache.set('SCRUM-6', { ...ISSUES['SCRUM-6']!, parent: { key: 'SCRUM-7', summary: 'Epic seven', level: 1 } });
    h.clock.now += 1_000;
    expect((await h.pass()).get(2)?.title).toBe('SCRUM-5 · Epic five');
    const calls = h.sources.linkedFor.mock.calls.length;
    const at = (await h.store.list()).find((p) => p.id === P5)?.linkedFetchedAt;
    // Two live-refresh passes (5 s apart), well inside LINKED_REFRESH_MS.
    for (let i = 0; i < 2; i++) {
      h.clock.now += 5_000;
      expect((await h.svc.cards()).find((c) => c.id === P5)!.linked.map((l) => l.url)).toEqual([pr8.url]);
    }
    expect(h.sources.linkedFor.mock.calls.length).toBe(calls);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedFetchedAt).toBe(at);
  });

  it("R3-PARTIAL: a search that answers the epic but not a member keeps the member's PR, and asks for that key again", async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: 'x', hierarchyKnown: true, level: 1 });
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = {
      owner: 'acme',
      repo: 'web',
      number: 8,
      state: 'open',
      title: 'SCRUM-8 fix',
      url: 'https://github.com/acme/web/pull/8',
    };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-8' ? [pr8] : []])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr8.url]);
    h.clock.now += 15 * 60_000;
    // GitHub answers SCRUM-5 (cached) but not SCRUM-8 (its batch failed, the error hold, or GitHub signed out).
    h.sources.linkedFor.mockImplementation(
      async (keys) => new Map(keys.filter((k) => k !== 'SCRUM-8').map((k) => [k, []])),
    );
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-8']);
  });
  it('R3-PARTIAL: toggle off, an unanswered key keeps the list and waits 15 min, as before', async () => {
    const h = harness({ program: program(false) });
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    await h.pass();
    const pr5: PrInfo = {
      owner: 'acme',
      repo: 'web',
      number: 5,
      state: 'open',
      title: 'SCRUM-5 fix',
      url: 'https://github.com/acme/web/pull/5',
    };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, [pr5]])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr5.url]);
    h.clock.now += 15 * 60_000;
    h.sources.linkedFor.mockImplementation(async () => new Map());
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr5.url]);
    await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5'], ['SCRUM-5']]);
    expect((await h.store.list())[0]?.linkedKeys).toBeUndefined();
  });

  describe("R1-STATUS: the epic card's status and Done prompt follow the epic, never a member ticket", () => {
    const fact = (category: 'done' | 'indeterminate'): Record<string, SourceEntry<Record<string, unknown>>> => ({
      'jira.issue': {
        data: {
          key: 'SCRUM-8',
          summary: 'Subtask eight',
          status: category === 'done' ? 'Done' : 'In Progress',
          statusCategory: category,
          url: S8,
        },
        via: 'page',
        fetchedAt: NOW,
        final: false,
        stale: false,
      } as SourceEntry<Record<string, unknown>>,
    });
    const epic = (category: 'done' | 'indeterminate'): SourceEntry<JiraIssue> =>
      ({
        data: {
          key: 'SCRUM-5',
          summary: 'Epic five',
          status: category === 'done' ? 'Done' : 'In Progress',
          statusCategory: category,
          url: 'x',
        },
        via: 'api',
        fetchedAt: NOW,
        final: false,
        stale: false,
      }) as SourceEntry<JiraIssue>;

    it("only a subtask tab open: the epic key is looked up, and the card shows the epic's status and Done", async () => {
      const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      await h.pass();
      h.sources.factsFor.mockImplementation(() => fact('indeterminate'));
      h.sources.issues.mockResolvedValue(new Map([['SCRUM-5', epic('done')]]));
      const [card] = await h.svc.cards();
      expect(h.sources.issues).toHaveBeenCalledWith(['SCRUM-5']);
      expect(card).toMatchObject({
        id: P5,
        key: 'SCRUM-5',
        summary: 'Epic five',
        status: { name: 'Done', category: 'done' },
        done: true,
      });
    });

    it('the epic In Progress, its subtask Done: the card is not done', async () => {
      const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      await h.pass();
      h.sources.factsFor.mockImplementation(() => fact('done'));
      h.sources.issues.mockResolvedValue(new Map([['SCRUM-5', epic('indeterminate')]]));
      const [card] = await h.svc.cards();
      expect(card).toMatchObject({ id: P5, status: { name: 'In Progress' }, done: false });
    });

    it('CR-I1: the epic lookup has no status, its subtask is Done: no status, no Done prompt', async () => {
      const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      await h.pass();
      h.sources.factsFor.mockImplementation(() => fact('done'));
      h.sources.issues.mockResolvedValue(
        new Map([
          [
            'SCRUM-5',
            { via: 'api', fetchedAt: NOW, final: false, stale: true, error: 'not-found' } as SourceEntry<JiraIssue>,
          ],
        ]),
      );
      const [card] = await h.svc.cards();
      expect(card!.id).toBe(P5);
      expect(card!.status).toBeUndefined();
      expect(card!.done).toBe(false);
      expect((await h.store.list())[0]!.status).toBeUndefined();
    });

    it('INV-I1a: sticky in SCRUM-5, then its walk fails: the tab stays (EG-R36) as a rolled tab, so SCRUM-5 is not done', async () => {
      const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
      // Every lookup fails now (no site / cache evicted / connection down): the walk is unknown.
      h.sources.hierarchy.mockResolvedValue(hierarchyView({ jiraIssue: () => ({ state: 'failed' }) }, SITE));
      h.clock.now += 1_000;
      expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
      expect(await ids(h.store)).toEqual([P5]);
      h.sources.factsFor.mockImplementation(() => fact('done'));
      h.sources.issues.mockResolvedValue(
        new Map([
          [
            'SCRUM-5',
            { via: 'api', fetchedAt: NOW, final: false, stale: true, error: 'not-found' } as SourceEntry<JiraIssue>,
          ],
        ]),
      );
      const [card] = await h.svc.cards();
      expect(card!.id).toBe(P5);
      expect(card!.done).toBe(false);
    });
  });

  describe('T8-R4 I1: a group rule ranked before the recipe takes a tab that waits for its epic, as with the toggle off', () => {
    /** One live pass, planned with the hold wired as the background wires it (core.ts). */
    const plan = async (h: ReturnType<typeof harness>, p: Program) => {
      const snap = await h.f.snapshot();
      const overrides = await h.pass();
      const t = planTargets(snap, p, { leaveAlone: new Set(), managedTitles: new Set(), overrides }, NOW, {
        get: () => undefined,
        awaiting: () => false,
        waits: (tab) => h.svc.rollUpHeld(tab.id),
      });
      return t.matches.get(1)?.title;
    };
    it('toggle off: the user rule wins over the ticket project', async () => {
      const p = program(false, true, 'before');
      const h = harness({ program: p });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      expect(await plan(h, p)).toBe('Jira');
    });
    it('toggle on, root answered: the user rule wins over the epic project', async () => {
      const p = program(true, true, 'before');
      const h = harness({ program: p, cached: ['SCRUM-8', 'SCRUM-6'] });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      expect(await plan(h, p)).toBe('Jira');
    });
    it('toggle on, root pending (session expired: Jira never answers): the user rule still wins, the tab is not frozen', async () => {
      const p = program(true, true, 'before');
      const h = harness({ program: p });
      h.sources.queueHierarchy.mockImplementation(async () => false); // needs-reauth: nothing sent, nothing answered
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      expect(await plan(h, p)).toBe('Jira');
      expect(await plan(h, p)).toBe('Jira');
    });
    it('toggle on, root pending, the user rule ranked after the recipe: still held (EG-R25 / Revision 4)', async () => {
      const p = program(true, true, 'after');
      const h = harness({ program: p });
      h.sources.queueHierarchy.mockImplementation(async () => false);
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      expect(await plan(h, p)).toBeUndefined();
    });
  });
});
