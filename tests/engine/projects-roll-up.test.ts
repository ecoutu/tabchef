// Jira epic grouping, the engine half (spec "Where the roll-up runs", "Pending lookups"): ProjectService builds the walk
// from the source cache, queues the keys it lacks and holds a new tab up to 3 s for its root.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { compileProgram } from '../../src/core/lang/compile';
import { defaultConfig } from '../../src/core/config/defaults';
import { ProjectService, ProjectStore } from '../../src/engine/projects';
import { Reconciler } from '../../src/engine/reconciler';
import { RollUpHold } from '../../src/engine/roll-up-hold';
import { FakeBrowserPort } from '../../src/platform/fake-port';
import type { HierarchyData, Lookup } from '../../src/core/sources/hierarchy';
import type { Program, Recipe } from '../../src/core/lang/types';
import type { Project } from '../../src/core/projects/types';
import type { GithubIssueInfo, JiraIssue, PrInfo, SourceEntry } from '../../src/core/sources/types';
import type { Config, TabSnap } from '../../src/core/types';

const NOW = 1_800_000_000_000;
const RID = 'jira-ticket-title';
const S8 = 'https://acme.atlassian.net/browse/SCRUM-8';
const P5 = `${RID}:SCRUM-5`;
const P8 = `${RID}:SCRUM-8`;

const ROLL = { when: '{params.groupByEpic}', via: ['jira.parent'] };
const recipe = (rollUp: boolean): Recipe => ({
  recipe: RID, version: 1, name: 'Jira ticket (title)', description: 'x',
  params: {
    githubOrgs: { type: 'string[]', default: [], label: 'orgs' },
    projectPrefixes: { type: 'string[]', default: [], label: 'prefixes' },
    groupByEpic: { type: 'boolean', default: false, label: 'Group by epic' },
  },
  project: { key: '{key}', title: '{key} · {summary}', color: 'blue', container: 'group', join: ['rules', 'manual'] },
  rules: [{
    id: 'ticket', name: 'Jira ticket (title)', enabled: true, match: { url: '*.atlassian.net/browse/*' },
    extract: { key: { from: 'url', jiraKey: {} } },
    actions: [{ assignProject: { key: '{key}', create: true, ...(rollUp && { rollUp: ROLL }) } }],
  }],
} as unknown as Recipe);
function program(groupByEpic: boolean, rollUp = true): Program {
  const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: { groupByEpic }, source: 'builtin' }] };
  const { program: p, errors } = compileProgram(c, { [RID]: recipe(rollUp) });
  expect(errors).toEqual([]);
  return p;
}
const tab = (id: number, url: string, title: string, o: Partial<TabSnap> = {}) => ({
  id, windowId: 1, url, title, pinned: false, incognito: false, discarded: false, active: false, audible: false, ...o,
});
const memoryArea = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))]))),
    set: vi.fn(async (items: Record<string, unknown>) => { for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v)); }),
  };
};

/** SCRUM-8 (subtask) → SCRUM-6 (story) → SCRUM-5 (epic), as the search answers them. */
const ISSUES: Record<string, JiraIssue> = {
  'SCRUM-8': { key: 'SCRUM-8', summary: 'Subtask eight', url: S8, hierarchyKnown: true, level: -1, parent: { key: 'SCRUM-6', summary: 'Story six', level: 0 } },
  'SCRUM-6': { key: 'SCRUM-6', summary: 'Story six', url: 'x', hierarchyKnown: true, level: 0, parent: { key: 'SCRUM-5', summary: 'Epic five', level: 1 } },
};

function harness(o: { program?: Program; cached?: string[] } = {}) {
  const f = new FakeBrowserPort();
  f.addWindow(1, { focused: true });
  const local = memoryArea();
  const p = o.program ?? program(true);
  const clock = { now: NOW };
  /** The jira.issue cache the walk reads (when asked, like SourceService.jiraHierarchy). */
  const cache = new Map((o.cached ?? []).map((k) => [k, ISSUES[k]!]));
  const data: HierarchyData = {
    jiraIssue: (k): Lookup<JiraIssue> => (cache.has(k) ? { state: 'answered', data: cache.get(k)! } : { state: 'pending' }),
  };
  const sources = {
    factsFor: vi.fn<(id: number, url?: string) => Record<string, SourceEntry<Record<string, unknown>>> | undefined>(() => undefined),
    issues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<JiraIssue>>>>(async () => new Map()),
    linkedFor: vi.fn<(keys: string[], orgs: string[]) => Promise<Map<string, PrInfo[]>>>(async () => new Map()),
    jiraSite: vi.fn<() => Promise<string | undefined>>(async () => 'acme.atlassian.net'),
    githubIssues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<GithubIssueInfo>>>>(async () => new Map()),
    jiraHierarchy: vi.fn(async () => data),
    /** The fake Jira answers every queued key it knows. */
    queueHierarchy: vi.fn(async (keys: readonly string[]) => { for (const k of keys) if (ISSUES[k]) cache.set(k, ISSUES[k]); return true; }),
  };
  const schedule = vi.fn();
  const store = new ProjectStore(local);
  const hold = new RollUpHold(() => schedule('rollup-hold'), () => clock.now);
  // eslint-disable-next-line prefer-const -- the service reads the reconciler's state lazily
  let r: Reconciler;
  const svc = new ProjectService({
    store, port: f, getProgram: async () => p, sources, facts: { get: () => undefined }, log: { add: () => {} },
    recentlyClosed: { add: () => 'rc' }, safety: { isProtected: () => false },
    state: () => r.liveState(), schedule, now: () => clock.now, rollUpHold: hold,
  });
  r = new Reconciler(f, async () => p, { projects: svc, now: () => clock.now, log: { add: () => {} } });
  const pass = async () => {
    const t = await svc.targets(await f.snapshot());
    await settle();
    return t;
  };
  return { f, clock, cache, sources, schedule, store, svc, hold, pass };
}
/** Lets the fire-and-forget queueHierarchy (afterPass) and its schedule run. */
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const ids = async (store: ProjectStore) => (await store.list()).map((p) => p.id).sort();

describe('ProjectService: Jira epic roll-up (engine)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => vi.useRealTimers());

  it('cached SCRUM-8 → 6 → 5: an ungrouped SCRUM-8 tab joins SCRUM-5, summarized from SCRUM-6\'s parent fields', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    const t = await h.pass();
    expect(t.get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(await ids(h.store)).toEqual([P5]);
    expect((await h.store.list())[0]!.summary).toBe('Epic five');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(1)).toBe(false);
  });

  it('nothing cached: the tab is held while its keys are queued, then joins SCRUM-5 without ever creating SCRUM-8', async () => {
    const h = harness();
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).has(1)).toBe(false);
    expect(h.svc.rollUpHeld(1)).toBe(true);
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']]]);
    // The answer re-plans (an ancestor's answer is no open tab's data, so SourceService.onUpdated would not).
    expect(h.schedule).toHaveBeenCalledWith('sourceUpdated');
    // SCRUM-8 is known now, its parent SCRUM-6 is not (EG-R5): still held, SCRUM-6 queued.
    h.clock.now += 1_000;
    expect((await h.pass()).has(1)).toBe(false);
    expect(h.svc.rollUpHeld(1)).toBe(true);
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']], [['SCRUM-6']]]);
    h.clock.now += 1_000;
    const t = await h.pass();
    expect(t.get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(h.svc.rollUpHeld(1)).toBe(false);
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

  it('the hold expires after 3 s: SCRUM-8 joins its own project; a later answer moves it to SCRUM-5', async () => {
    const h = harness();
    h.sources.queueHierarchy.mockImplementation(async () => true); // Jira slow: no answer yet
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).has(1)).toBe(false);
    expect(h.svc.rollUpHeld(1)).toBe(true);
    // The hold's own timer re-plans when it runs out.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.schedule).toHaveBeenCalledWith('rollup-hold');
    h.clock.now += 3_000;
    expect(h.svc.rollUpHeld(1)).toBe(false);
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(await ids(h.store)).toEqual([P8]);
    // The answers land: the next pass moves the tab to its epic.
    h.cache.set('SCRUM-8', ISSUES['SCRUM-8']!);
    h.cache.set('SCRUM-6', ISSUES['SCRUM-6']!);
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(h.svc.rollUpHeld(1)).toBe(false);
  });

  it('R3-GROUPEDHOLD: a ticket opened from inside its epic\'s group waits there for its root, then stays; SCRUM-8 is never created', async () => {
    // Chrome puts a tab opened from a grouped tab into the opener's group: no sticky membership, but in a group.
    const EPIC = 'SCRUM-5 · Epic five';
    const h = harness();
    h.f.addGroup({ id: 10, windowId: 1, title: EPIC, color: 'blue', collapsed: false });
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira', { groupId: 10 }));
    const t1 = await h.pass();
    expect(t1.has(1)).toBe(false); // held where it is: no move out of the epic's group
    expect(h.svc.rollUpHeld(1)).toBe(true);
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
    const epic = (key: string, summary: string): JiraIssue => ({ key, summary, url: 'x', hierarchyKnown: true, level: 1 });
    const fresh: Record<string, JiraIssue> = { 'SCRUM-8': ISSUES['SCRUM-8']!, 'SCRUM-5': epic('SCRUM-5', 'Epic five'), 'SCRUM-7': epic('SCRUM-7', 'Epic seven') };
    const data: HierarchyData = {
      jiraIssue: (k): Lookup<JiraIssue> => (k === 'SCRUM-6' ? story : fresh[k] ? { state: 'answered', data: fresh[k] } : { state: 'pending' }),
    };
    h.sources.jiraHierarchy.mockImplementation(async () => data);
    // The refetch answers: SCRUM-6 was moved to epic SCRUM-7 in Jira.
    h.sources.queueHierarchy.mockImplementation(async (keys) => {
      if (keys.includes('SCRUM-6')) story = { state: 'answered', data: { ...S6, parent: { key: 'SCRUM-7', summary: 'Epic seven', level: 1 } } };
      return true;
    });
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(h.svc.rollUpHeld(1)).toBe(false);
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
    expect(h.svc.rollUpHeld(1)).toBe(false);
    expect(await ids(h.store)).toEqual([P8]);
  });

  it('R8-BOARDSITE: a board on another Jira site with a ticket in its popup keeps its own key, and its project never merges into the connection site\'s epic', async () => {
    // The built-in ticket rule with boardPopups on: a jira.issue source, ticket pages and boards with ?selectedIssue=.
    const board = { any: [{ url: '*.atlassian.net/browse/*' }, { url: '*.atlassian.net/*selectedIssue=*' }] };
    const source = { connection: 'jira', query: 'jira.issue' as const, args: { key: '{key}' }, fields: { status: 'status' } };
    const r = recipe(true);
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: { ...r, rules: r.rules.map((x) => ({ ...x, match: board, source })) } as Recipe });
    expect(errors).toEqual([]);
    // The connection's site (acme) answers SCRUM-8 → 6 → 5; the board is on other.atlassian.net.
    const h = harness({ program: p, cached: ['SCRUM-8', 'SCRUM-6'] });
    h.f.addTab(tab(1, 'https://other.atlassian.net/jira/software/projects/SCRUM/boards/1?selectedIssue=SCRUM-8', 'SCRUM board - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(1)).toBe(false);
    expect((await h.store.list()).map((x) => [x.id, x.site])).toEqual([[P8, 'other.atlassian.net']]);
    // Next pass: the stored project is another site's, so the merge pass leaves it too.
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(await ids(h.store)).toEqual([P8]);
  });

  it('EG-R70: a ticket or project on another Jira site vouches for no prefix: PRs naming it are never queued or held', async () => {
    // A jira.issue source on the ticket rule (so ticketSites stores the project's site) and a PR rule.
    const source = { connection: 'jira', query: 'jira.issue' as const, args: { key: '{key}' }, fields: { status: 'status' } };
    const pr = { id: 'pr', name: 'pr', enabled: true, match: { url: 'github.com/:owner/:repo/pull/*' },
      extract: { key: { from: 'title', jiraKey: {} } }, actions: [{ assignProject: { key: '{key}', rollUp: ROLL } }] };
    const r = recipe(true);
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: { ...r, rules: [...r.rules.map((x) => ({ ...x, source })), pr] } as Recipe });
    expect(errors).toEqual([]);
    // The connection is acme; PART is partner's project.
    const h = harness({ program: p });
    h.f.addTab(tab(1, 'https://partner.atlassian.net/browse/PART-12', '[PART-12] Theirs - Jira'));
    h.f.addTab(tab(2, 'https://github.com/acme/web/pull/7', 'Fix PART-77 regression'));
    h.f.addTab(tab(3, 'https://github.com/acme/web/pull/8', 'PART-12 follow-up'));
    const t = await h.pass();
    expect(t.get(1)?.title).toBe('PART-12');
    expect(t.get(3)?.title).toBe('PART-12');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(2)).toBe(false);
    expect(h.svc.rollUpHeld(3)).toBe(false);
    expect((await h.store.list()).map((x) => [x.id, x.site])).toEqual([[`${RID}:PART-12`, 'partner.atlassian.net']]);
    // The ticket tab closed: the stored partner project vouches for nothing either.
    await h.f.closeTab(1);
    h.clock.now += 10 * 60_000;
    expect((await h.pass()).get(3)?.title).toBe('PART-12');
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(h.svc.rollUpHeld(2)).toBe(false);
  });

  it('Review Focus 1: toggle off: the cache is never read, nothing queued, and the assignments are today\'s', async () => {
    const off = harness({ program: program(false), cached: ['SCRUM-8', 'SCRUM-6'] });
    const today = harness({ program: program(false, false), cached: ['SCRUM-8', 'SCRUM-6'] });
    for (const h of [off, today]) h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    const [a, b] = [await off.pass(), await today.pass()];
    expect(a.get(1)?.title).toBe('SCRUM-8');
    expect([...a].map(([id, x]) => [id, x?.title, x?.key])).toEqual([...b].map(([id, x]) => [id, x?.title, x?.key]));
    expect(await ids(off.store)).toEqual(await ids(today.store));
    expect(off.sources.jiraHierarchy).not.toHaveBeenCalled();
    expect(off.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(off.svc.rollUpHeld(1)).toBe(false);
  });

  it('EG-R23: a tombstoned project marked noRollUp keeps its own key when a rule revives it', async () => {
    const tomb: Project = { id: P8, recipeId: RID, key: 'SCRUM-8', createdAt: NOW, updatedAt: NOW, manual: [], excluded: [], linked: [], noRollUp: true, closedAt: NOW - 1 };
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    await h.store.put(tomb);
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-8');
    expect(await ids(h.store)).toEqual([P8]);
    expect((await h.store.list())[0]!.closedAt).toBeUndefined();
  });

  it('R10-SUBTASKS: a subtask of a restored story (noRollUp) joins the story, not its epic', async () => {
    const P6 = `${RID}:SCRUM-6`;
    const story: Project = { id: P6, recipeId: RID, key: 'SCRUM-6', createdAt: NOW, updatedAt: NOW, manual: [], excluded: [], linked: [], noRollUp: true };
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    await h.store.put(story);
    h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    // A target's `key` is its rule key, so read the title: the walk stops at the story, whose summary it reports.
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-6 · Story six');
    expect(await ids(h.store)).toEqual([P6]);
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
  });

  it('R10-SUBTASKS: the merge pass merges a stored subtask project into its restored story, not its epic', async () => {
    const P6 = `${RID}:SCRUM-6`;
    const story: Project = { id: P6, recipeId: RID, key: 'SCRUM-6', createdAt: NOW, updatedAt: NOW, manual: [], excluded: [], linked: [], noRollUp: true };
    const sub: Project = { id: P8, recipeId: RID, key: 'SCRUM-8', createdAt: NOW, updatedAt: NOW, manual: [], excluded: ['https://x/'], linked: [] };
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    await h.store.put(story);
    await h.store.put(sub);
    await h.pass();
    expect(await ids(h.store)).toEqual([P6]);
    const merged = (await h.store.list())[0]!;
    expect(merged).toMatchObject({ noRollUp: true, excluded: ['https://x/'] });
  });

  it('previews walk the cache but never hold a tab or queue a lookup', async () => {
    const cold = harness();
    cold.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    const p = program(true);
    expect((await cold.svc.previewTargets(await cold.f.snapshot(), p)).get(1)?.title).toBe('SCRUM-8');
    await settle();
    expect(cold.sources.queueHierarchy).not.toHaveBeenCalled();
    expect(cold.svc.rollUpHeld(1)).toBe(false);
    const warm = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    warm.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
    // A preview stores nothing, so the created project has no summary yet.
    expect((await warm.svc.previewTargets(await warm.f.snapshot(), p)).get(1)?.title).toBe('SCRUM-5');
    expect(await ids(warm.store)).toEqual([]);
  });
  it('R2-CR-I2: a member ticket whose tab closed stays in the epic\'s linked PR search, so its PR stays on the card', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: 'x', hierarchyKnown: true, level: 1 });
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = { owner: 'acme', repo: 'web', number: 8, state: 'open', title: 'SCRUM-8 fix', url: 'https://github.com/acme/web/pull/8' };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-8' ? [pr8] : []])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5', 'SCRUM-8']]);
    await h.f.closeTab(2);
    h.clock.now += 15 * 60_000;
    const [card] = await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5', 'SCRUM-8'], ['SCRUM-5', 'SCRUM-8']]);
    expect(card!.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linked.map((l) => l.url)).toEqual([pr8.url]);
  });

  it('R5-KEYSGROW: a member ticket moved to another epic in Jira leaves the old epic\'s linked PR search, so its PR leaves that card', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    const epic = (key: string, summary: string): JiraIssue => ({ key, summary, url: 'x', hierarchyKnown: true, level: 1 });
    h.cache.set('SCRUM-5', epic('SCRUM-5', 'Epic five'));
    h.cache.set('SCRUM-7', epic('SCRUM-7', 'Epic seven'));
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = { owner: 'acme', repo: 'web', number: 8, state: 'open', title: 'SCRUM-8 fix', url: 'https://github.com/acme/web/pull/8' };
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

  it('R10-WRITELOOP: a member kept in its epic by the fallback (target epic archived) is searched once per 15 min, not every pass', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    const epic = (key: string, summary: string): JiraIssue => ({ key, summary, url: 'x', hierarchyKnown: true, level: 1 });
    h.cache.set('SCRUM-5', epic('SCRUM-5', 'Epic five'));
    h.cache.set('SCRUM-7', epic('SCRUM-7', 'Epic seven'));
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = { owner: 'acme', repo: 'web', number: 8, state: 'open', title: 'SCRUM-8 fix', url: 'https://github.com/acme/web/pull/8' };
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

  it('R3-PARTIAL: a search that answers the epic but not a member keeps the member\'s PR, and asks for that key again', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: 'x', hierarchyKnown: true, level: 1 });
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    h.f.addTab(tab(2, S8, '[SCRUM-8] Subtask eight - Jira'));
    await h.pass();
    const pr8: PrInfo = { owner: 'acme', repo: 'web', number: 8, state: 'open', title: 'SCRUM-8 fix', url: 'https://github.com/acme/web/pull/8' };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-8' ? [pr8] : []])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr8.url]);
    await h.f.closeTab(2);
    h.clock.now += 15 * 60_000;
    // GitHub answers SCRUM-5 (cached) but not SCRUM-8 (its batch failed, the error hold, or GitHub signed out).
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.filter((k) => k !== 'SCRUM-8').map((k) => [k, []])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linked.map((l) => l.url)).toEqual([pr8.url]);
    expect((await h.store.list()).find((p) => p.id === P5)?.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-8']);
  });
  it('R3-PARTIAL: toggle off, an unanswered key keeps the list and waits 15 min, as before', async () => {
    const h = harness({ program: program(false) });
    h.f.addTab(tab(1, 'https://acme.atlassian.net/browse/SCRUM-5', '[SCRUM-5] Epic five - Jira'));
    await h.pass();
    const pr5: PrInfo = { owner: 'acme', repo: 'web', number: 5, state: 'open', title: 'SCRUM-5 fix', url: 'https://github.com/acme/web/pull/5' };
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, [pr5]])));
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr5.url]);
    h.clock.now += 15 * 60_000;
    h.sources.linkedFor.mockImplementation(async () => new Map());
    expect((await h.svc.cards())[0]!.linked.map((l) => l.url)).toEqual([pr5.url]);
    await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls.map(([keys]) => keys)).toEqual([['SCRUM-5'], ['SCRUM-5']]);
    expect((await h.store.list())[0]?.linkedKeys).toBeUndefined();
  });

  describe('R1-STATUS: the epic card\'s status and Done prompt follow the epic, never a member ticket', () => {
    const fact = (category: 'done' | 'indeterminate'): Record<string, SourceEntry<Record<string, unknown>>> => ({
      'jira.issue': { data: { key: 'SCRUM-8', summary: 'Subtask eight', status: category === 'done' ? 'Done' : 'In Progress', statusCategory: category, url: S8 },
        via: 'page', fetchedAt: NOW, final: false, stale: false } as SourceEntry<Record<string, unknown>>,
    });
    const epic = (category: 'done' | 'indeterminate'): SourceEntry<JiraIssue> => ({
      data: { key: 'SCRUM-5', summary: 'Epic five', status: category === 'done' ? 'Done' : 'In Progress', statusCategory: category, url: 'x' },
      via: 'api', fetchedAt: NOW, final: false, stale: false,
    } as SourceEntry<JiraIssue>);

    it('only a subtask tab open: the epic key is looked up, and the card shows the epic\'s status and Done', async () => {
      const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
      h.f.addTab(tab(1, S8, '[SCRUM-8] Subtask eight - Jira'));
      await h.pass();
      h.sources.factsFor.mockImplementation(() => fact('indeterminate'));
      h.sources.issues.mockResolvedValue(new Map([['SCRUM-5', epic('done')]]));
      const [card] = await h.svc.cards();
      expect(h.sources.issues).toHaveBeenCalledWith(['SCRUM-5']);
      expect(card).toMatchObject({ id: P5, key: 'SCRUM-5', summary: 'Epic five', status: { name: 'Done', category: 'done' }, done: true });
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
      h.sources.issues.mockResolvedValue(new Map([['SCRUM-5', { via: 'api', fetchedAt: NOW, final: false, stale: true, error: 'not-found' } as SourceEntry<JiraIssue>]]));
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
      h.sources.jiraHierarchy.mockResolvedValue({ jiraIssue: () => ({ state: 'failed' }) });
      h.clock.now += 1_000;
      expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
      expect(await ids(h.store)).toEqual([P5]);
      h.sources.factsFor.mockImplementation(() => fact('done'));
      h.sources.issues.mockResolvedValue(new Map([['SCRUM-5', { via: 'api', fetchedAt: NOW, final: false, stale: true, error: 'not-found' } as SourceEntry<JiraIssue>]]));
      const [card] = await h.svc.cards();
      expect(card!.id).toBe(P5);
      expect(card!.done).toBe(false);
    });
  });
});
