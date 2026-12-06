// Jira epic grouping, the merge pass (spec "Merging projects into the root", "Recoverable merges"): with the toggle on,
// a stored ticket project whose key walks up to its epic joins the epic's project, recorded in the merge log first.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { compileProgram } from '../../src/core/lang/compile';
import { defaultConfig } from '../../src/core/config/defaults';
import { MERGE_LOG_KEY, MergeLogFull, type MergeEntry } from '../../src/core/projects/merge-log';
import { MergeLog } from '../../src/engine/merge-log';
import { ProjectService, ProjectStore } from '../../src/engine/projects';
import { Reconciler } from '../../src/engine/reconciler';
import { CLOSED_CLOCK_KEY, PRUNE_AFTER_MS, ProjectClock } from '../../src/engine/project-clock';
import { FakeBrowserPort } from '../../src/platform/fake-port';
import { normalizeUrl } from '../../src/core/url/normalize';
import type { HierarchyData, Lookup } from '../../src/core/sources/hierarchy';
import type { Program, Recipe } from '../../src/core/lang/types';
import type { Project } from '../../src/core/projects/types';
import type { GithubIssueInfo, JiraIssue, PrInfo, SourceEntry } from '../../src/core/sources/types';
import type { Config } from '../../src/core/types';

const NOW = 1_800_000_000_000;
const RID = 'jira-ticket-title';
const S6 = 'https://acme.atlassian.net/browse/SCRUM-6';
const P5 = `${RID}:SCRUM-5`;
const P6 = `${RID}:SCRUM-6`;
const P8 = `${RID}:SCRUM-8`;
const DOC = 'https://docs.example/carts';
const MERGED = 'Joined SCRUM-5: SCRUM-6 is in epic SCRUM-5';

const recipe: Recipe = {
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
    actions: [{ assignProject: { key: '{key}', create: true, rollUp: { when: '{params.groupByEpic}', via: ['jira.parent'] } } }],
  }],
} as unknown as Recipe;
function program(groupByEpic: boolean, dryRun = false): Program {
  const c: Config = { ...defaultConfig(), dryRun, recipes: [{ id: RID, enabled: true, params: { groupByEpic }, source: 'builtin' }] };
  const { program: p, errors } = compileProgram(c, { [RID]: recipe });
  expect(errors).toEqual([]);
  return p;
}
const tab = (id: number, url: string, title: string) => ({
  id, windowId: 1, url, title, pinned: false, incognito: false, discarded: false, active: false, audible: false,
});
const memoryArea = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))]))),
    set: vi.fn(async (items: Record<string, unknown>) => { for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v)); }),
  };
};
/** MergeLog's key-value area: a value per key (as the background adapts storage.local). */
const logArea = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async (k: string) => structuredClone(data.get(k))),
    set: vi.fn(async (k: string, v: unknown) => { data.set(k, structuredClone(v)); }),
  };
};

/** SCRUM-8 (subtask) → SCRUM-6 (story) → SCRUM-5 (epic). */
const ISSUES: Record<string, JiraIssue> = {
  'SCRUM-8': { key: 'SCRUM-8', summary: 'Subtask eight', url: 'x', hierarchyKnown: true, level: -1, parent: { key: 'SCRUM-6', summary: 'Story six', level: 0 } },
  'SCRUM-6': { key: 'SCRUM-6', summary: 'Story six', url: S6, hierarchyKnown: true, level: 0, parent: { key: 'SCRUM-5', summary: 'Epic five', level: 1 } },
};
const project = (key: string, o: Partial<Project> = {}): Project => ({
  id: `${RID}:${key}`, recipeId: RID, key, createdAt: NOW - 10, updatedAt: NOW - 10, manual: [], excluded: [], linked: [], ...o,
});
/** A story saved with a page added by hand and no open tab. */
const story = (o: Partial<Project> = {}) => project('SCRUM-6', {
  name: 'Carts', summary: 'Story six', keep: true, manual: [{ url: DOC, windowId: 1 }],
  saved: { tabs: [{ url: S6, title: 'SCRUM-6' }, { url: DOC, title: 'Carts doc' }], at: NOW - 10 }, ...o,
});

function harness(o: { program?: Program; cached?: string[]; failed?: Record<string, { retry?: true }> } = {}) {
  const f = new FakeBrowserPort();
  f.addWindow(1, { focused: true });
  const local = memoryArea();
  let p = o.program ?? program(true);
  const clock = { now: NOW };
  const cache = new Map((o.cached ?? []).map((k) => [k, ISSUES[k]!]));
  const data: HierarchyData = {
    jiraIssue: (k): Lookup<JiraIssue> => {
      const failed = o.failed?.[k];
      if (failed) return { state: 'failed', ...failed };
      return cache.has(k) ? { state: 'answered', data: cache.get(k)! } : { state: 'pending' };
    },
  };
  const sources = {
    factsFor: vi.fn<(id: number, url?: string) => Record<string, SourceEntry<Record<string, unknown>>> | undefined>(() => undefined),
    issues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<JiraIssue>>>>(async () => new Map()),
    linkedFor: vi.fn<(keys: string[], orgs: string[]) => Promise<Map<string, PrInfo[]>>>(async () => new Map()),
    jiraSite: vi.fn<() => Promise<string | undefined>>(async () => 'acme.atlassian.net'),
    githubIssues: vi.fn<(keys: string[]) => Promise<Map<string, SourceEntry<GithubIssueInfo>>>>(async () => new Map()),
    jiraHierarchy: vi.fn(async () => data),
    /** Jira slow: nothing is answered unless a test says so. */
    queueHierarchy: vi.fn<(keys: readonly string[]) => Promise<boolean>>(async () => true),
  };
  const schedule = vi.fn();
  const why = { add: vi.fn() };
  const area = logArea();
  const mergeLog = new MergeLog(area, () => clock.now);
  const store = new ProjectStore(local);
  // eslint-disable-next-line prefer-const -- the service reads the reconciler's state lazily
  let r: Reconciler;
  const svc = new ProjectService({
    store, port: f, getProgram: async () => p, sources, facts: { get: () => undefined }, log: why,
    recentlyClosed: { add: () => 'rc' }, safety: { isProtected: () => false },
    state: () => r.liveState(), schedule, now: () => clock.now, mergeLog,
  });
  r = new Reconciler(f, async () => p, { projects: svc, now: () => clock.now, log: { add: () => {} } });
  const pass = async () => {
    const t = await svc.targets(await f.snapshot());
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return t;
  };
  const history = (action: string) => (why.add.mock.calls as [{ tabId: number; action: string; detail: string }][])
    .map(([e]) => e).filter((e) => e.action === action).map((e) => [e.tabId, e.detail]);
  const merges = () => history('project-merge');
  return {
    f, clock, cache, sources, schedule, store, svc, pass, area, mergeLog, merges, history,
    setProgram: (x: Program) => { p = x; },
    sticky: async () => (await r.liveState()).projectTabs,
    byId: async (id: string) => (await store.list()).find((x) => x.id === id),
    ids: async () => (await store.list()).map((x) => x.id).sort(),
  };
}

describe('ProjectService: merging a ticket\'s project into its epic\'s', () => {
  beforeEach(() => { fakeBrowser.reset(); });

  it('a saved story with a page added by hand: one pass moves it all into a created SCRUM-5, and logs the merge', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    const before = story();
    await h.store.put(before);
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    const epic = (await h.byId(P5))!;
    expect(epic.manual.map((m) => m.url)).toEqual([DOC]);
    expect(epic.saved?.tabs.map((t) => t.url)).toEqual([S6, DOC]);
    expect(epic.keep).toBe(true);
    // The epic's own summary from the walk (EG-R9), the story's name (user-set) carried over.
    expect(epic.summary).toBe('Epic five');
    expect(epic.name).toBe('Carts');
    const log = await h.mergeLog.list();
    expect(log).toHaveLength(1);
    expect(log[0]).toEqual<MergeEntry>({
      id: `${NOW}:${P6}`, at: NOW, recipeId: RID, from: before, intoId: P5,
      why: { source: 'jira.parent', path: ['SCRUM-6', 'SCRUM-5'] },
    });
    expect(h.schedule).toHaveBeenCalledWith('project');
  });

  it('an epic already stored: the log keeps it as it was, and its name, summary and color win', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    const epic = project('SCRUM-5', { name: 'Checkout', summary: 'Epic five', color: 'red', manual: [{ url: 'https://docs.example/checkout', windowId: 1 }] });
    await h.store.put(epic, story());
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    const merged = (await h.byId(P5))!;
    expect([merged.name, merged.color]).toEqual(['Checkout', 'red']);
    expect(merged.manual.map((m) => m.url)).toEqual(['https://docs.example/checkout', DOC]);
    // R2-SF-I1: R's record keeps only the entries it shares with K (its own doc page is not the story's).
    expect((await h.mergeLog.list())[0]!.into).toEqual({ ...epic, manual: [] });
  });

  it('a subtask and its story both join the epic in one pass, the second merge logged against the first one\'s result', async () => {
    const h = harness({ cached: ['SCRUM-8', 'SCRUM-6'] });
    await h.store.put(story(), project('SCRUM-8', { manual: [{ url: 'https://docs.example/api', windowId: 1 }] }));
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((await h.byId(P5))!.manual.map((m) => m.url).sort()).toEqual(['https://docs.example/api', DOC]);
    const log = await h.mergeLog.list();
    // One pass, one time: newest first by id.
    expect(log.map((e) => [e.from.id, e.into?.id])).toEqual([[P8, P5], [P6, undefined]]);
    expect(log[0]!.why.path).toEqual(['SCRUM-8', 'SCRUM-6', 'SCRUM-5']);
  });

  it('on enable: every stored key without an answer is looked up in one batch, and nothing merges until it is answered', async () => {
    const h = harness();
    await h.store.put(story(), project('SCRUM-8'));
    await h.pass();
    expect(await h.ids()).toEqual([P6, P8]);
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-6', 'SCRUM-8']]]);
    expect(await h.mergeLog.list()).toEqual([]);
    // The answers land: the next pass merges both.
    h.cache.set('SCRUM-6', ISSUES['SCRUM-6']!);
    h.cache.set('SCRUM-8', ISSUES['SCRUM-8']!);
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
  });

  it('R12-CYCLE: a stale parent cycle never merges back and forth; only the stale answer is queued', async () => {
    // SCRUM-7 was SCRUM-6's subtask (its cached answer, now stale); in Jira SCRUM-7 became a story and SCRUM-6 its
    // subtask (SCRUM-6's fresh answer). No tab of either.
    const s6: JiraIssue = { key: 'SCRUM-6', url: S6, hierarchyKnown: true, level: -1, parent: { key: 'SCRUM-7', summary: 'Seven', level: 0 } };
    const s7: JiraIssue = { key: 'SCRUM-7', url: 'x', hierarchyKnown: true, level: -1, parent: { key: 'SCRUM-6', summary: 'Story six', level: 0 } };
    const h = harness();
    let refresh = true;
    h.sources.jiraHierarchy.mockResolvedValue({
      jiraIssue: (k: string): Lookup<JiraIssue> => (k === 'SCRUM-6' ? { state: 'answered', data: s6 }
        : k === 'SCRUM-7' ? { state: 'answered', data: s7, ...(refresh && { refresh: true as const }) } : { state: 'pending' }),
    });
    await h.store.put(project('SCRUM-6'), project('SCRUM-7'));
    for (let i = 0; i < 3; i++) await h.pass();
    expect(await h.ids()).toEqual([P6, `${RID}:SCRUM-7`]);
    expect(await h.mergeLog.list()).toEqual([]);
    expect(h.schedule).not.toHaveBeenCalledWith('project');
    expect(h.sources.queueHierarchy.mock.calls.at(-1)).toEqual([['SCRUM-7']]);
    // Jira not askable (no refresh flag): still no merge, and nothing queued (no re-plan loop).
    refresh = false;
    h.sources.queueHierarchy.mockClear();
    for (let i = 0; i < 3; i++) await h.pass();
    expect(await h.ids()).toEqual([P6, `${RID}:SCRUM-7`]);
    expect(await h.mergeLog.list()).toEqual([]);
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
  });

  it('a failed lookup never merges: queued again only once its back-off is over (EG-R24)', async () => {
    const h = harness({ failed: { 'SCRUM-6': {}, 'SCRUM-8': { retry: true } } });
    await h.store.put(story(), project('SCRUM-8'));
    await h.pass();
    expect(await h.ids()).toEqual([P6, P8]);
    expect(h.sources.queueHierarchy.mock.calls).toEqual([[['SCRUM-8']]]);
    expect(await h.mergeLog.list()).toEqual([]);
  });

  it('an archived story, a noRollUp one (even tombstoned) and another Jira site\'s stay; a tombstoned story merges', async () => {
    const h = harness({ cached: ['SCRUM-6', 'SCRUM-8'] });
    await h.store.put(story({ archivedAt: NOW - 5 }), project('SCRUM-8', { noRollUp: true, closedAt: NOW - 5 }));
    await h.pass();
    expect(await h.ids()).toEqual([P6, P8]);
    const other = harness({ cached: ['SCRUM-6'] });
    await other.store.put(story({ site: 'other.atlassian.net' }));
    await other.pass();
    expect(await other.ids()).toEqual([P6]);
    const tomb = harness({ cached: ['SCRUM-6'] });
    await tomb.store.put(story({ keep: false, closedAt: NOW - 5 }));
    await tomb.pass();
    expect(await tomb.ids()).toEqual([P5]);
    expect((await tomb.byId(P5))!.manual.map((m) => m.url)).toEqual([DOC]);
    for (const x of [h, other]) expect(await x.mergeLog.list()).toEqual([]);
  });

  it('Review Focus 5: nothing merges into an archived epic', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(project('SCRUM-5', { archivedAt: NOW - 5 }), story());
    await h.pass();
    expect(await h.ids()).toEqual([P5, P6]);
    expect((await h.byId(P5))!.manual).toEqual([]);
    expect(await h.mergeLog.list()).toEqual([]);
  });

  describe('R4-UNREADSAVED: a saved list this build cannot read', () => {
    /** A newer build's saved list (tabs as objects this build does not know): unreadable here. */
    const RAW = { v: 2, tabs: { [S6]: { title: 'SCRUM-6' } }, at: NOW - 10 };
    const area = (h: ReturnType<typeof harness>) => (h.store as unknown as { local: { data: Map<string, unknown> } }).local.data;
    const rawSaved = (h: ReturnType<typeof harness>, id: string) =>
      (area(h).get('projects') as { id: string; saved?: unknown }[]).find((p) => p.id === id)?.saved;

    it('a story with one stays unmerged, its list kept as stored, nothing logged or looked up', async () => {
      const h = harness({ cached: ['SCRUM-6'] });
      area(h).set('projects', [{ ...story(), saved: RAW }]);
      await h.pass();
      expect(await h.ids()).toEqual([P6]);
      expect(rawSaved(h, P6)).toEqual(RAW);
      expect(await h.mergeLog.list()).toEqual([]);
      // Cold cache: its key is not queued either (no Jira traffic for a merge that cannot happen).
      const cold = harness();
      area(cold).set('projects', [{ ...story(), saved: RAW }]);
      await cold.pass();
      expect(cold.sources.queueHierarchy.mock.calls.flat(2)).not.toContain('SCRUM-6');
    });

    it('an epic with one: a readable story does not merge into it, so the epic\'s list is not overwritten', async () => {
      const h = harness({ cached: ['SCRUM-6'] });
      area(h).set('projects', [{ ...project('SCRUM-5', { keep: true }), saved: RAW }, story()]);
      await h.pass();
      expect(await h.ids()).toEqual([P5, P6]);
      expect(rawSaved(h, P5)).toEqual(RAW);
      expect(await h.mergeLog.list()).toEqual([]);
    });
  });

  it('a live story merged into a tombstoned epic brings it back', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(project('SCRUM-5', { closedAt: NOW - 5 }), story());
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((await h.byId(P5))!.closedAt).toBeUndefined();
  });

  it('a story tab: its sticky entry moves to the epic and History says why; toggling off splits nothing', async () => {
    const h = harness({ program: program(false), cached: ['SCRUM-6'] });
    h.f.addTab(tab(1, S6, '[SCRUM-6] Story six - Jira'));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-6');
    // A page added by hand, then the tab saved as well.
    const p6 = (await h.byId(P6))!;
    await h.store.put({ ...p6, keep: true, manual: [{ url: DOC, windowId: 1 }] });
    h.setProgram(program(true));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect((await h.sticky()).get(1)?.projectId).toBe(P5);
    expect(h.merges()).toEqual([[1, MERGED]]);
    expect(await h.ids()).toEqual([P5]);
    // Off again: the story tab gets its own project back; the epic keeps the page and the saved list.
    h.setProgram(program(false));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-6');
    expect(await h.ids()).toEqual([P5, P6]);
    const epic = (await h.byId(P5))!;
    expect(epic.manual.map((m) => m.url)).toEqual([DOC]);
    expect(epic.saved?.tabs.map((t) => t.url)).toContain(S6);
    expect(h.merges()).toHaveLength(1);
    expect(await h.mergeLog.list()).toHaveLength(1);
  });

  it('R9-T-I1: a tab rolled into the story by another key keeps that key when the story joins the epic (EG-R61)', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(story());
    // Two tabs sticky in SCRUM-6 that no rule matches now: one rolled in by subtask SCRUM-8, one joined by SCRUM-6 itself.
    const PR = 'https://github.com/acme/shop/pull/7';
    const PAGE = 'https://docs.example/story-six';
    h.f.addTab(tab(1, PR, 'SCRUM-8 fix carts'));
    h.f.addTab(tab(2, PAGE, 'Story six notes'));
    const url = (u: string) => normalizeUrl(u, program(true).dedupe)!.key;
    const sticky = await h.sticky();
    sticky.set(1, { projectId: P6, url: url(PR), ruleKey: `${RID}/ticket`, index: 0, ownKey: 'SCRUM-8' });
    sticky.set(2, { projectId: P6, url: url(PAGE), ruleKey: `${RID}/ticket`, index: 0 });
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((await h.sticky()).get(1)).toMatchObject({ projectId: P5, ownKey: 'SCRUM-8' });
    expect((await h.sticky()).get(2)).toMatchObject({ projectId: P5, ownKey: 'SCRUM-6' });
  });

  it('global dry run: nothing merges and nothing is logged', async () => {
    const h = harness({ program: program(true, true), cached: ['SCRUM-6'] });
    await h.store.put(story());
    await h.pass();
    expect(await h.ids()).toEqual([P6]);
    expect(await h.mergeLog.list()).toEqual([]);
    expect(h.merges()).toEqual([]);
  });

  it('the recipe paused (waiting for a permission): nothing merges, nothing is looked up', async () => {
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' }] };
    const { program: p } = compileProgram(c, { [RID]: recipe }, { paused: new Set([RID]) });
    expect(p.rules).toEqual([]);
    const h = harness({ program: p, cached: ['SCRUM-6'] });
    await h.store.put(story(), project('SCRUM-8'));
    await h.pass();
    expect(await h.ids()).toEqual([P6, P8]);
    expect(await h.mergeLog.list()).toEqual([]);
    expect(h.merges()).toEqual([]);
    expect(h.sources.queueHierarchy).not.toHaveBeenCalled();
  });

  it('the rolling-up rule is dry-run: nothing merges and nothing is logged', async () => {
    const dry = { ...recipe, rules: recipe.rules.map((r) => ({ ...r, dryRun: true })) } as Recipe;
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: { groupByEpic: true }, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: dry });
    expect(errors).toEqual([]);
    const h = harness({ program: p, cached: ['SCRUM-6'] });
    await h.store.put(story());
    await h.pass();
    expect(await h.ids()).toEqual([P6]);
    expect(await h.mergeLog.list()).toEqual([]);
    expect(h.merges()).toEqual([]);
  });

  describe('R3-STOREFAIL: the project store refuses a write', () => {
    it('merge pass: the pass goes on with the story unmerged, the log entry is rolled back, and a later pass merges once', async () => {
      const h = harness({ cached: ['SCRUM-6'] });
      await h.store.put(story());
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const local = (h.store as unknown as { local: { set: ReturnType<typeof vi.fn> } }).local;
      local.set.mockRejectedValue(new Error('QUOTA_BYTES quota exceeded'));
      const r1 = await h.pass().then(() => 'ok', (e: Error) => e.message);
      h.clock.now += 1000;
      const r2 = await h.pass().then(() => 'ok', (e: Error) => e.message);
      expect({ r1, r2, ids: await h.ids(), log: (await h.mergeLog.list()).length }).toEqual({ r1: 'ok', r2: 'ok', ids: [P6], log: 0 });
      expect(warn).toHaveBeenCalledWith('[tabchef] project store write failed: merges wait for a later pass', P6, expect.any(Error));
      expect(h.merges()).toEqual([]);
      // The store takes writes again: the next pass merges, with one log row.
      local.set.mockReset();
      h.clock.now += 1000;
      await h.pass();
      expect(await h.ids()).toEqual([P5]);
      expect(await h.mergeLog.list()).toHaveLength(1);
      warn.mockRestore();
    });
  });

  describe('R3-STALECARD: a card pass overlapping a merge or a Restore', () => {
    const S5 = 'https://acme.atlassian.net/browse/SCRUM-5';
    const pr42: PrInfo = { owner: 'acme', repo: 'web', number: 42, state: 'open', title: 'SCRUM-6 carts', url: 'https://github.com/acme/web/pull/42' };
    /** linkedFor held open until `release` answers it. */
    function gate(h: ReturnType<typeof harness>) {
      let release!: (m: Map<string, PrInfo[]>) => void;
      h.sources.linkedFor.mockImplementationOnce(() => new Promise((res) => { release = res; }));
      return { release: (m: Map<string, PrInfo[]>) => release(m) };
    }

    it('a merge lands while the epic card searches GitHub: the epic keeps the story\'s key and PR', async () => {
      const h = harness();
      h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: S5, hierarchyKnown: true, level: 1 });
      h.f.addTab(tab(1, S5, '[SCRUM-5] Epic five - Jira'));
      await h.store.put(story({ linked: [{ url: pr42.url, title: pr42.title!, state: 'open' }], linkedFetchedAt: NOW - 1000 }));
      await h.pass(); // SCRUM-6's lookup is pending: no merge yet
      expect(await h.ids()).toEqual([P5, P6]);
      const g = gate(h);
      const listing = h.svc.cards();
      await vi.waitFor(() => expect(h.sources.linkedFor).toHaveBeenCalledTimes(1));
      expect(h.sources.linkedFor.mock.calls[0]![0]).toEqual(['SCRUM-5']);
      // SCRUM-6's lookup settles during the search; the reconciler's pass merges the story.
      h.cache.set('SCRUM-6', ISSUES['SCRUM-6']!);
      await h.pass();
      expect(await h.ids()).toEqual([P5]);
      expect((await h.byId(P5))!.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-6']);
      g.release(new Map([['SCRUM-5', []]]));
      await listing;
      const r = (await h.byId(P5))!;
      expect(r.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-6']);
      expect(r.linked.map((l) => l.url)).toEqual([pr42.url]);
      // The next pass searches the merged set (the merge cleared linkedFetchedAt).
      h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-6' ? [pr42] : []])));
      const [card] = await h.svc.cards();
      expect(h.sources.linkedFor.mock.calls[1]![0]).toEqual(['SCRUM-5', 'SCRUM-6']);
      expect(card!.linked.map((l) => l.url)).toEqual([pr42.url]);
    });

    it('a Restore lands while the epic card searches GitHub: the story\'s key and PR stay out of the epic', async () => {
      const h = harness({ cached: ['SCRUM-6'] });
      h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: S5, hierarchyKnown: true, level: 1 });
      h.f.addTab(tab(1, S5, '[SCRUM-5] Epic five - Jira'));
      await h.store.put(story({ linked: [{ url: pr42.url, title: pr42.title!, state: 'open' }] }));
      await h.pass();
      expect((await h.byId(P5))!.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-6']);
      const g = gate(h);
      const listing = h.svc.cards();
      await vi.waitFor(() => expect(h.sources.linkedFor).toHaveBeenCalledTimes(1));
      expect(h.sources.linkedFor.mock.calls[0]![0]).toEqual(['SCRUM-5', 'SCRUM-6']);
      h.clock.now += 1000;
      await h.svc.restoreMerge(`${NOW}:${P6}`);
      expect((await h.byId(P5))!.linkedKeys).toBeUndefined();
      g.release(new Map([['SCRUM-5', []], ['SCRUM-6', [pr42]]]));
      await listing;
      const r = (await h.byId(P5))!;
      expect(r.linkedKeys).toBeUndefined();
      expect(r.linked).toEqual([]);
      h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-6' ? [pr42] : []])));
      const [card] = await h.svc.cards();
      expect(h.sources.linkedFor.mock.calls[1]![0]).toEqual(['SCRUM-5']);
      expect(card!.linked).toEqual([]);
    });
  });

  it('turning grouping on with 60 stored stories: every applied merge has a Restore row', async () => {
    const h = harness();
    const keys = Array.from({ length: 60 }, (_, i) => `SCRUM-${100 + i}`);
    for (const k of keys) {
      h.cache.set(k, { key: k, summary: k, url: 'x', hierarchyKnown: true, level: 0, parent: { key: 'SCRUM-5', summary: 'Epic five', level: 1 } });
    }
    await h.store.put(...keys.map((k) => project(k, { keep: true })));
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    const logged = new Set((await h.mergeLog.list()).map((m) => m.from.key));
    expect(keys.filter((k) => !logged.has(k))).toEqual([]);
  });

  it('R2-SF-I1: 60 realistic stories under one epic all merge in one pass, and each log entry stays small', async () => {
    const h = harness();
    const keys = Array.from({ length: 60 }, (_, i) => `SCRUM-${100 + i}`);
    const realistic = (k: string, i: number): Project => project(k, {
      keep: true, summary: `As a shopper I want to see my cart total update when I change quantity (${k})`,
      manual: [
        { url: `https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz${i}0123456789/edit`, windowId: 1 },
        { url: `https://acme.atlassian.net/wiki/spaces/ENG/pages/12345${i}/Cart+total+design+notes`, windowId: 1 },
      ],
      excluded: [`https://acme.atlassian.net/jira/software/projects/SCRUM/boards/1?selectedIssue=${k}`],
      linked: [
        { url: `https://github.com/acme/storefront/pull/${1000 + i}`, title: `${k}: update cart total on quantity change`, state: 'open' },
        { url: `https://github.com/acme/checkout-api/pull/${2000 + i}`, title: `${k}: expose cart totals endpoint`, state: 'merged' },
      ],
      saved: { at: NOW - 10, tabs: [
        { url: `https://acme.atlassian.net/browse/${k}`, title: `[${k}] As a shopper I want to see my cart total update - Jira`, group: `${k} · Cart total` },
        { url: `https://github.com/acme/storefront/pull/${1000 + i}`, title: `${k}: update cart total on quantity change by dev · Pull Request #${1000 + i} · acme/storefront`, group: `${k} · Cart total` },
        { url: `https://github.com/acme/checkout-api/pull/${2000 + i}/files`, title: `${k}: expose cart totals endpoint by dev · Pull Request #${2000 + i} · acme/checkout-api`, group: `${k} · Cart total` },
        { url: `https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz${i}0123456789/edit`, title: 'Cart total design - Google Docs', group: `${k} · Cart total` },
        { url: `https://acme.atlassian.net/wiki/spaces/ENG/pages/12345${i}/Cart+total+design+notes`, title: 'Cart total design notes - Engineering - Confluence', group: `${k} · Cart total` },
      ] },
    });
    for (const k of keys) {
      h.cache.set(k, { key: k, summary: k, url: 'x', hierarchyKnown: true, level: 0, parent: { key: 'SCRUM-5', summary: 'Epic five', level: 1 } });
    }
    await h.store.put(...keys.map(realistic));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await h.pass();
    const warned = warn.mock.calls.filter((c) => String(c[0]).includes('merge log full')).length;
    warn.mockRestore();
    const raw = (h.area.data.get(MERGE_LOG_KEY) as MergeEntry[] | undefined) ?? [];
    expect(warned).toBe(0);
    expect(await h.ids()).toEqual([P5]);
    expect(raw).toHaveLength(60);
    // An entry is K's record plus R's entries K shares: O(K), not O(R) (R grows by every merge of the pass).
    expect(Math.max(...raw.map((e) => JSON.stringify(e).length))).toBeLessThan(4 * 1024);
  });

  it('R2-CR-I2: a stored story with a linked PR and no tab merges into the open epic: the epic card keeps its PR', async () => {
    const S5 = 'https://acme.atlassian.net/browse/SCRUM-5';
    const pr42: PrInfo = { owner: 'acme', repo: 'web', number: 42, state: 'open', title: 'SCRUM-6 carts', url: 'https://github.com/acme/web/pull/42' };
    const h = harness({ cached: ['SCRUM-6'] });
    h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: S5, hierarchyKnown: true, level: 1 });
    h.f.addTab(tab(1, S5, '[SCRUM-5] Epic five - Jira'));
    await h.store.put(story({ linked: [{ url: pr42.url, title: pr42.title!, state: 'open' }], linkedFetchedAt: NOW - 1000 }));
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((await h.byId(P5))!.linked.map((l) => l.url)).toEqual([pr42.url]);
    // GitHub answers per key: SCRUM-5 has no PRs, SCRUM-6 has PR 42.
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-6' ? [pr42] : []])));
    const [card] = await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls[0]![0]).toEqual(['SCRUM-5', 'SCRUM-6']);
    expect(card!.linked.map((l) => l.url)).toEqual([pr42.url]);
    expect((await h.byId(P5))!.linked.map((l) => l.url)).toEqual([pr42.url]);
  });

  it('the merge log full: the pass stops merging at the first refusal, warns once, and the next pass goes on', async () => {
    const h = harness({ cached: ['SCRUM-6', 'SCRUM-8'] });
    await h.store.put(story(), project('SCRUM-8'));
    const add = vi.spyOn(h.mergeLog, 'add').mockRejectedValueOnce(new MergeLogFull());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await h.pass();
    expect(await h.ids()).toEqual([P6, P8]);
    expect(add).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect(await h.mergeLog.list()).toHaveLength(2);
  });

  it('a merge the log cannot record is not applied; the next pass merges once the log is writable', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(story());
    h.area.set.mockRejectedValueOnce(new Error('quota'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await h.pass();
    expect(await h.ids()).toEqual([P6]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((h.area.data.get(MERGE_LOG_KEY) as MergeEntry[]).map((e) => e.from.id)).toEqual([P6]);
  });
});

describe('ProjectService: restoring a merged project (Backups "Merged projects")', () => {
  beforeEach(() => { fakeBrowser.reset(); });
  const RESTORED = 'Restored SCRUM-6 from SCRUM-5';

  /** A story tab with a page added by hand, merged into a created SCRUM-5. */
  async function merged() {
    const h = harness({ program: program(false), cached: ['SCRUM-6'] });
    h.f.addTab(tab(1, S6, '[SCRUM-6] Story six - Jira'));
    await h.pass();
    await h.store.put({ ...(await h.byId(P6))!, keep: true, manual: [{ url: DOC, windowId: 1 }] });
    h.setProgram(program(true));
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    return h;
  }

  it('lists the merges newest first, by key', async () => {
    const h = await merged();
    expect(await h.svc.merges()).toEqual([{ id: `${NOW}:${P6}`, at: NOW, from: 'SCRUM-6', into: 'SCRUM-5' }]);
  });

  it('Restore splits the story back out, marked noRollUp: its tab joins it again and no merge follows', async () => {
    const h = await merged();
    h.schedule.mockClear();
    h.clock.now = NOW + 1000;
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    expect(await h.ids()).toEqual([P5, P6]);
    const s = (await h.byId(P6))!;
    expect(s.noRollUp).toBe(true);
    expect(s.manual.map((m) => m.url)).toEqual([DOC]);
    // The epic is kept (it may hold pages of its own by now), without what came from the story alone.
    expect((await h.byId(P5))!.manual).toEqual([]);
    expect(h.schedule).toHaveBeenCalledWith('project');
    expect(h.history('project-unmerge')).toEqual([[1, RESTORED]]);
    expect((await h.svc.merges())[0]!.restoredAt).toBe(NOW + 1000);
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-6');
    expect((await h.sticky()).get(1)?.projectId).toBe(P6);
    expect(await h.mergeLog.list()).toHaveLength(1);
    expect(h.merges()).toHaveLength(1);
    await expect(h.svc.restoreMerge(`${NOW}:${P6}`)).rejects.toThrow('already restored');
    await expect(h.svc.restoreMerge('nope')).rejects.toThrow('not found');
  });

  it('Restore succeeds when the log entry cannot be marked: tabs move, History, a warning; a second Restore changes nothing (R5-RESTOREMSG)', async () => {
    const h = await merged();
    h.clock.now = NOW + 1000;
    vi.spyOn(h.mergeLog, 'markRestored').mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    expect((await h.byId(P6))!.noRollUp).toBe(true);
    expect(h.history('project-unmerge')).toEqual([[1, RESTORED]]);
    expect((await h.sticky()).get(1)?.projectId).toBe(P6);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    // Not marked: the row offers Restore again. A second Restore changes neither project (but their updatedAt) and marks it.
    expect((await h.svc.merges())[0]!.restoredAt).toBeUndefined();
    const k = (await h.byId(P6))!;
    const r = (await h.byId(P5))!;
    h.clock.now = NOW + 2000;
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    expect({ ...(await h.byId(P6))!, updatedAt: 0 }).toEqual({ ...k, updatedAt: 0 });
    expect({ ...(await h.byId(P5))!, updatedAt: 0 }).toEqual({ ...r, updatedAt: 0 });
    expect((await h.svc.merges())[0]!.restoredAt).toBe(NOW + 2000);
  });

  it('Merge again clears the mark: the next pass merges it again, with a new log entry', async () => {
    const h = await merged();
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    await h.pass();
    h.clock.now = NOW + 5000;
    await h.svc.allowMerge(`${NOW}:${P6}`);
    expect((await h.byId(P6))!.noRollUp).toBeUndefined();
    // The entry stays restored: its record is the first merge's.
    expect((await h.svc.merges()).map((m) => m.restoredAt)).toEqual([NOW]);
    expect((await h.pass()).get(1)?.title).toBe('SCRUM-5 · Epic five');
    expect(await h.ids()).toEqual([P5]);
    expect(await h.svc.merges()).toEqual([
      { id: `${NOW + 5000}:${P6}`, at: NOW + 5000, from: 'SCRUM-6', into: 'SCRUM-5' },
      { id: `${NOW}:${P6}`, at: NOW, from: 'SCRUM-6', into: 'SCRUM-5', restoredAt: NOW, superseded: true },
    ]);
    await expect(h.svc.allowMerge(`${NOW}:${P6}`)).rejects.toThrow('merged again since');
    await expect(h.svc.allowMerge('nope')).rejects.toThrow('not found');
  });

  it('after Merge again, the old entry offers no Restore; the new one restores the story with its later pages', async () => {
    const LATER = 'https://docs.example/later';
    const h = await merged();
    const A = `${NOW}:${P6}`;
    const B = `${NOW + 5000}:${P6}`;
    h.clock.now = NOW + 1000;
    await h.svc.restoreMerge(A);
    await h.pass();
    // The user adds a page to the restored story, then merges it again.
    const k = (await h.byId(P6))!;
    await h.store.put({ ...k, manual: [...k.manual, { url: LATER, windowId: 1 }] });
    h.clock.now = NOW + 5000;
    await h.svc.allowMerge(A);
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((await h.byId(P5))!.manual.map((m) => m.url).sort()).toEqual([DOC, LATER]);
    const rows = await h.svc.merges();
    expect(rows.map((m) => m.id)).toEqual([B, A]);
    // Only the newest merge of SCRUM-6 offers Restore: the old row keeps its restoredAt.
    expect(rows[1]!.restoredAt).toBeDefined();
    await expect(h.svc.restoreMerge(A)).rejects.toThrow();
    await h.svc.restoreMerge(B);
    expect((await h.byId(P6))!.manual.map((m) => m.url).sort()).toEqual([DOC, LATER]);
  });

  it('a story merged, re-created and merged again: only the newer entry restores', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(story());
    await h.pass();
    h.clock.now = NOW + 5000;
    await h.store.put(story({ manual: [{ url: 'https://docs.example/later', windowId: 1 }] }));
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    const [b, a] = await h.svc.merges();
    expect([b!.superseded, a!.superseded]).toEqual([undefined, true]);
    await expect(h.svc.restoreMerge(a!.id)).rejects.toThrow('merged again since');
    await expect(h.svc.allowMerge(a!.id)).rejects.toThrow('merged again since');
    await h.svc.restoreMerge(b!.id);
    expect((await h.byId(P6))!.manual.map((m) => m.url)).toEqual(['https://docs.example/later']);
  });

  it('R10-CLOSEDRESTORE: a story closed for days before the merge comes back with a fresh closed clock, so the next worker start does not prune it and its mark', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    h.f.addTab(tab(9, 'https://example.com/', 'Other')); // a pass with no tab counts no closed time
    await h.store.put(story({ keep: undefined, closedFor: PRUNE_AFTER_MS - 3600_000 }));
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    const k = (await h.byId(P6))!;
    expect(k).toMatchObject({ noRollUp: true, manual: [{ url: DOC, windowId: 1 }] });
    expect(k.closedFor).toBeUndefined();
    // A later worker's first pass, 45 minutes of browser time without a SCRUM-6 tab on: not pruned.
    const session = new Map<string, unknown>([[CLOSED_CLOCK_KEY, { lastTick: NOW, pending: { [P6]: 30 * 60_000 } }]]);
    const clock = new ProjectClock({ get: async (x) => session.get(x), set: async (x, v) => { session.set(x, v); } }, () => NOW + 15 * 60_000);
    expect(await clock.closedTime(await h.f.snapshot(), [k], new Set(), new Set())).toEqual([]);
  });

  it('EG-R65: SCRUM-6 re-created and closed since the merge: Restore starts its closed clock again, so the next worker start does not prune it and its mark', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    h.f.addTab(tab(9, 'https://example.com/', 'Other'));
    await h.store.put(story({ keep: undefined }));
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    // Toggle off or another device re-creates SCRUM-6; it has had no tab for 7 days minus 10 minutes.
    await h.store.put(project('SCRUM-6', { closedFor: PRUNE_AFTER_MS - 10 * 60_000 }));
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    const k = (await h.byId(P6))!;
    expect(k).toMatchObject({ noRollUp: true });
    expect(k.manual.map((m) => m.url)).toContain(DOC);
    expect(k.closedFor).toBeUndefined();
    // A later worker's first pass, 45 minutes of browser time without a SCRUM-6 tab on: not pruned.
    const session = new Map<string, unknown>([[CLOSED_CLOCK_KEY, { lastTick: NOW, pending: { [P6]: 30 * 60_000 } }]]);
    const clock = new ProjectClock({ get: async (x) => session.get(x), set: async (x, v) => { session.set(x, v); } }, () => NOW + 15 * 60_000);
    expect(await clock.closedTime(await h.f.snapshot(), [k], new Set(), new Set())).toEqual([]);
  });

  it('the epic deleted since (EG-R11): Restore brings the story back alone', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(story());
    await h.pass();
    await h.store.remove(P5);
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    expect(await h.ids()).toEqual([P6]);
    expect((await h.byId(P6))!).toMatchObject({ noRollUp: true, name: 'Carts', manual: [{ url: DOC, windowId: 1 }] });
  });

  it('R6-CHAINRESTORE: the subtask merged into its story, the story later into its epic: restore the story first, then the subtask comes back out of the epic', async () => {
    const API = 'https://docs.example/api';
    // SCRUM-6 has no epic yet: it is the root, so SCRUM-8 merges into it.
    const h = harness({ cached: ['SCRUM-8'] });
    const noEpic = { ...ISSUES['SCRUM-6']! };
    delete noEpic.parent;
    h.cache.set('SCRUM-6', noEpic);
    await h.store.put(story(), project('SCRUM-8', { manual: [{ url: API, windowId: 1 }] }));
    await h.pass();
    expect(await h.ids()).toEqual([P6]);
    const e1 = `${NOW}:${P8}`;
    // SCRUM-6 is given the epic SCRUM-5 in Jira: the next pass merges it, SCRUM-8's page with it.
    h.cache.set('SCRUM-6', ISSUES['SCRUM-6']!);
    h.clock.now = NOW + 1000;
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    expect((await h.byId(P5))!.manual.map((m) => m.url).sort()).toEqual([API, DOC]);
    expect((await h.byId(P5))!.linkedKeys).toContain('SCRUM-8');
    const e2 = `${NOW + 1000}:${P6}`;

    // Restoring SCRUM-8 first is refused: its project's pages are in SCRUM-5 now, not in SCRUM-6.
    h.clock.now = NOW + 2000;
    await expect(h.svc.restoreMerge(e1)).rejects.toThrow('SCRUM-6 has since been merged into SCRUM-5: restore that merge first');
    expect(await h.ids()).toEqual([P5]);

    // Restore SCRUM-6, then SCRUM-8: each page is in one project only, and the epic searches by neither key.
    await h.svc.restoreMerge(e2);
    await h.svc.restoreMerge(e1);
    expect(await h.ids()).toEqual([P5, P6, P8]);
    expect((await h.byId(P8))!.manual.map((m) => m.url)).toEqual([API]);
    expect((await h.byId(P6))!.manual.map((m) => m.url)).toEqual([DOC]);
    expect((await h.byId(P5))!.manual).toEqual([]);
    expect((await h.byId(P6))!.linkedKeys ?? []).not.toContain('SCRUM-8');
    expect((await h.byId(P5))!.linkedKeys ?? []).not.toContain('SCRUM-8');
  });

  it('toggle off re-creates SCRUM-6, then Restore folds the record into it: the story\'s recorded page is not lost', async () => {
    const h = await merged();
    h.setProgram(program(false));
    await h.pass();
    const kPrime = await h.byId(P6);
    expect(kPrime, 'toggle off re-created SCRUM-6').toBeDefined();
    expect(kPrime!.manual.map((m) => m.url)).not.toContain(DOC);
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    const inK = (await h.byId(P6))!.manual.map((m) => m.url);
    const inR = (await h.byId(P5))!.manual.map((m) => m.url);
    expect([...inK, ...inR]).toContain(DOC);
  });

  it('a synced SCRUM-6 copy arrived after the merge, then Restore: saved and manual pages survive', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(story());
    await h.pass();
    expect(await h.ids()).toEqual([P5]);
    await h.store.put(project('SCRUM-6', { summary: 'Story six', manual: [{ url: 'https://docs.example/other', windowId: 1 }] }));
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    const k = (await h.byId(P6))!;
    const r = (await h.byId(P5))!;
    expect([...k.manual, ...r.manual].map((m) => m.url)).toContain(DOC);
    expect([...(k.saved?.tabs ?? []), ...(r.saved?.tabs ?? [])].map((t) => t.url)).toContain(DOC);
    expect(k.manual.map((m) => m.url)).toContain('https://docs.example/other');
    expect(k.noRollUp).toBe(true);
  });

  it('a tombstoned SCRUM-6 re-created since: Restore folds the record in and brings it back', async () => {
    const h = harness({ cached: ['SCRUM-6'] });
    await h.store.put(story());
    await h.pass();
    await h.store.put(project('SCRUM-6', { closedAt: NOW - 1, closedIds: ['rc'] }));
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    const k = (await h.byId(P6))!;
    expect(k.closedAt).toBeUndefined();
    expect(k).toMatchObject({ noRollUp: true, keep: true, name: 'Carts', manual: [{ url: DOC, windowId: 1 }] });
    expect((await h.byId(P5))!.manual).toEqual([]);
  });

  it('R2-CR-I2: Restore takes the story\'s key out of the epic\'s linked PR search again', async () => {
    const S5 = 'https://acme.atlassian.net/browse/SCRUM-5';
    const pr42: PrInfo = { owner: 'acme', repo: 'web', number: 42, state: 'open', title: 'SCRUM-6 carts', url: 'https://github.com/acme/web/pull/42' };
    const h = harness({ cached: ['SCRUM-6'] });
    h.cache.set('SCRUM-5', { key: 'SCRUM-5', summary: 'Epic five', url: S5, hierarchyKnown: true, level: 1 });
    h.f.addTab(tab(1, S5, '[SCRUM-5] Epic five - Jira'));
    await h.store.put(story({ linked: [{ url: pr42.url, title: pr42.title!, state: 'open' }] }));
    await h.pass();
    expect((await h.byId(P5))!.linkedKeys).toEqual(['SCRUM-5', 'SCRUM-6']);
    h.clock.now += 1000;
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    expect((await h.byId(P5))!.linkedKeys).toBeUndefined();
    h.sources.linkedFor.mockImplementation(async (keys) => new Map(keys.map((k) => [k, k === 'SCRUM-6' ? [pr42] : []])));
    const [card] = await h.svc.cards();
    expect(h.sources.linkedFor.mock.calls[0]![0]).toEqual(['SCRUM-5']);
    expect(card!.linked).toEqual([]);
  });

  it('a merge logged but never applied (the store write failed): the story is kept as stored, marked noRollUp', async () => {
    const h = harness({ program: program(false), cached: ['SCRUM-6'] });
    const s = story({ manual: [{ url: DOC, windowId: 1 }, { url: 'https://docs.example/later', windowId: 1 }] });
    await h.store.put(s);
    await h.mergeLog.add({ id: `${NOW}:${P6}`, at: NOW, recipeId: RID, from: story(), intoId: P5, why: { source: 'jira.parent', path: ['SCRUM-6', 'SCRUM-5'] } });
    await h.svc.restoreMerge(`${NOW}:${P6}`);
    expect(await h.ids()).toEqual([P6]);
    expect((await h.byId(P6))!).toEqual({ ...s, noRollUp: true, updatedAt: NOW });
    expect((await h.svc.merges())[0]!.restoredAt).toBe(NOW);
  });
});
