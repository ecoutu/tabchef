import { describe, expect, it, vi } from 'vitest';
import { compileProgram } from '../../../src/core/lang/compile';
import { defaultConfig } from '../../../src/core/config/defaults';
import { planGroups, type PlanContext } from '../../../src/core/group/plan';
import {
  issueTitlePrefixes,
  projectGroupTitle,
  projectKeyFor,
  projectTargets,
  resolveProjects,
  titleBelongsToProject,
  type ResolveInput,
  type StickyMap,
} from '../../../src/core/projects/resolve';
import type { Project, ProjectDef } from '../../../src/core/projects/types';
import type { Program, Recipe, Rule, TabFacts } from '../../../src/core/lang/types';
import type { Config, Snapshot, TabSnap } from '../../../src/core/types';
import { pickFields } from '../../../src/core/sources/registry';
import { builtinRecipes } from '../../../src/recipes/load';
import type { Ref, WalkResult } from '../../../src/core/sources/hierarchy';

const NOW = 1_800_000_000_000;
const RID = 'jira-ticket-title';
const TICKET = 'https://acme.atlassian.net/browse/ABC-1';
const PR = 'https://github.com/acme/api/pull/5';

const def: ProjectDef = {
  recipeId: RID,
  key: '{key}',
  title: '{key} · {summary}',
  color: 'blue',
  container: 'group',
  join: ['rules', 'manual'],
  placement: ['existing', 'current'],
  onOpenElsewhere: 'move-and-follow',
  onSwitchAway: 'unload',
  start: 'auto',
};
const recipe: Recipe = {
  recipe: RID,
  version: 1,
  name: 'Jira ticket (title)',
  description: 'x',
  project: { key: def.key, title: def.title, color: def.color, container: 'group', join: def.join },
  rules: [
    {
      id: 'ticket',
      name: 'ticket',
      enabled: true,
      match: { url: '*.atlassian.net/browse/*' },
      extract: {
        key: { from: 'url', jiraKey: {} },
        summary: { from: 'title', regex: '^\\[[^\\]]+\\]\\s*(?<s>.+?)\\s*-\\s*Jira$', group: 's' },
      },
      actions: [{ assignProject: { key: '{key}', create: true } }],
    },
    {
      id: 'pr',
      name: 'pr',
      enabled: true,
      match: { url: 'github.com/:owner/:repo/pull/*' },
      extract: { key: { from: 'title', jiraKey: {} } },
      actions: [{ assignProject: { key: '{key}' } }],
    },
  ],
};
const acme: Rule = {
  id: 'acme',
  name: 'acme',
  enabled: true,
  match: { url: 'github.com/acme/*' },
  actions: [{ group: { title: 'acme', color: 'red' } }],
};

function program(over: Partial<Config> = {}): Program {
  const c: Config = {
    ...defaultConfig(),
    recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }],
    ...over,
  };
  const { program: p, errors } = compileProgram(c, { [RID]: recipe });
  expect(errors).toEqual([]);
  return p;
}
const tab = (id: number, url: string, title: string, o: Partial<TabSnap> = {}): TabSnap => ({
  id,
  windowId: 1,
  index: id,
  url,
  title,
  pinned: false,
  groupId: -1,
  incognito: false,
  discarded: false,
  active: false,
  audible: false,
  ...o,
});
const snapOf = (...tabs: TabSnap[]): Snapshot => ({
  tabs,
  groups: [],
  windows: [{ id: 1, type: 'normal', focused: true }],
});
const project = (key: string, o: Partial<Project> = {}): Project => ({
  id: `${RID}:${key}`,
  recipeId: RID,
  key,
  createdAt: 1,
  updatedAt: 1,
  manual: [],
  excluded: [],
  linked: [],
  ...o,
});
function resolve(snap: Snapshot, o: Partial<ResolveInput> = {}) {
  return resolveProjects({
    snap,
    program: program(),
    facts: (): Partial<TabFacts> => ({}),
    projects: [],
    knownPrefixes: new Set(),
    allowPrefixes: [],
    now: NOW,
    sticky: new Map(),
    ...o,
  });
}

describe('resolveProjects: rule join', () => {
  it('a Jira ticket tab and a PR whose title has its key → both in jira-ticket-title:ABC-1, one project created', () => {
    const r = resolve(
      snapOf(tab(1, TICKET, '[ABC-1] Login fails - Jira'), tab(2, PR, 'ABC-1: fix login · Pull Request #5 · acme/api')),
    );
    expect(r.assignments.get(1)).toEqual({
      projectId: `${RID}:ABC-1`,
      key: 'ABC-1',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
    });
    expect(r.assignments.get(2)).toEqual({
      projectId: `${RID}:ABC-1`,
      key: 'ABC-1',
      via: 'rule',
      ruleKey: `${RID}/pr`,
      index: 1,
    });
    expect(r.created).toEqual([project('ABC-1', { createdAt: NOW, updatedAt: NOW })]);
    expect(r.summaries).toEqual(new Map([[`${RID}:ABC-1`, 'Login fails']]));
  });

  it('an existing project is kept, not created again; a PR joins it with no ticket tab', () => {
    const r = resolve(snapOf(tab(2, PR, 'ABC-1 fix')), { projects: [project('ABC-1')] });
    expect(r.assignments.get(2)?.projectId).toBe(`${RID}:ABC-1`);
    expect(r.created).toEqual([]);
  });

  it('a source summary of the ticket rule wins over the title one', () => {
    const facts = (id: number): Partial<TabFacts> =>
      id === 1 ? { source: { [`${RID}/ticket`]: { data: { summary: 'From API' } } } } : {};
    const r = resolve(snapOf(tab(1, TICKET, '[ABC-1] Login fails - Jira')), { facts });
    expect(r.summaries.get(`${RID}:ABC-1`)).toBe('From API');
  });
});

describe('resolveProjects: order independence (M3-R56)', () => {
  const mentionProgram = (): Program => {
    const r2: Recipe = {
      ...recipe,
      rules: [
        {
          id: 'mention',
          name: 'mention',
          enabled: true,
          match: { url: '*' },
          extract: { key: { from: 'title', jiraKey: {} } },
          actions: [{ assignProject: { key: '{key}' } }],
        },
        recipe.rules[0]!,
      ],
    };
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: r2 });
    expect(errors).toEqual([]);
    return p;
  };
  it('pass 2a skips a candidate whose project excludes this tab, so its later create still settles before PRs', () => {
    const projects = [project('DEF-7', { excluded: [TICKET] })];
    const r = resolve(snapOf(tab(1, PR, 'ABC-1 fix'), tab(2, TICKET, 'DEF-7 mentioned')), {
      program: mentionProgram(),
      projects,
    });
    expect(r.assignments.get(2)?.projectId).toBe(`${RID}:ABC-1`);
    expect(r.assignments.get(1)?.projectId).toBe(`${RID}:ABC-1`);
  });
  it('a PR tab listed before a tab whose later create candidate makes the project still joins it', () => {
    const r2: Recipe = {
      ...recipe,
      rules: [
        {
          id: 'mention',
          name: 'mention',
          enabled: true,
          match: { url: '*' },
          extract: { key: { from: 'title', jiraKey: {} } },
          actions: [{ assignProject: { key: '{key}' } }],
        },
        recipe.rules[0]!,
      ],
    };
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: r2 });
    expect(errors).toEqual([]);
    // Tab 1 (PR) comes first; tab 2's top candidate is an unconfirmed DEF-7, its second creates ABC-1.
    const r = resolve(snapOf(tab(1, PR, 'ABC-1 fix'), tab(2, TICKET, 'DEF-7 mentioned')), { program: p });
    expect(r.assignments.get(2)?.projectId).toBe(`${RID}:ABC-1`);
    expect(r.assignments.get(1)?.projectId).toBe(`${RID}:ABC-1`);
    expect(r.created.map((x) => x.id)).toEqual([`${RID}:ABC-1`]);
  });
  it('a project a sticky tab moves into counts for the other tabs of the same pass: no second move, no empty project', () => {
    const r3: Recipe = {
      ...recipe,
      rules: [
        {
          id: 'mention',
          name: 'mention',
          enabled: true,
          match: { url: '*' },
          extract: { key: { from: 'title', jiraKey: {} } },
          actions: [{ assignProject: { key: '{key}' } }],
        },
        recipe.rules[0]!,
        {
          id: 'late',
          name: 'late',
          enabled: true,
          match: { url: 'nowhere.test/*' },
          actions: [{ assignProject: { key: 'ZZZ-1' } }],
        },
      ],
    };
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: r3 });
    expect(errors).toEqual([]);
    // Tab 1 mentions DEF-7 (unconfirmed) above its own ticket ABC-1; tab 2, the DEF-7 ticket, is sticky in ZZZ-1 by
    // the lower `late` rule, so its ticket candidate creates DEF-7.
    const DEF = 'https://acme.atlassian.net/browse/DEF-7';
    const sticky: StickyMap = new Map([[2, { projectId: `${RID}:ZZZ-1`, url: DEF, ruleKey: `${RID}/late`, index: 2 }]]);
    const r = resolve(snapOf(tab(1, TICKET, 'DEF-7 mentioned'), tab(2, DEF, 'x')), {
      program: p,
      projects: [project('ZZZ-1')],
      sticky,
    });
    expect(r.assignments.get(2)?.projectId).toBe(`${RID}:DEF-7`);
    expect(r.assignments.get(1)?.projectId).toBe(`${RID}:DEF-7`);
    expect(r.created.map((x) => x.id)).toEqual([`${RID}:DEF-7`]);
  });
});

describe('resolveProjects: Review Focus #5 (unconfirmed keys)', () => {
  it('a PR titled "Bump UTF-8 lib" with no ticket tab → no assignment, no project', () => {
    const r = resolve(snapOf(tab(2, PR, 'Bump UTF-8 lib')));
    expect(r.assignments.size).toBe(0);
    expect(r.created).toEqual([]);
  });
  it('a PR "DEF-3 fix" with no ticket tab → no project unless DEF is an allowed or known prefix', () => {
    const s = snapOf(tab(2, PR, 'DEF-3 fix'));
    expect(resolve(s).assignments.size).toBe(0);
    expect(resolve(s).created).toEqual([]);
    for (const o of [{ allowPrefixes: ['DEF'] }, { knownPrefixes: new Set(['DEF']) }]) {
      const r = resolve(s, o);
      expect(r.assignments.get(2)?.projectId).toBe(`${RID}:DEF-3`);
      expect(r.created.map((p) => p.id)).toEqual([`${RID}:DEF-3`]);
    }
  });
});

describe('resolveProjects: a project created by a confirmed prefix', () => {
  it("records the creating candidate's summary", () => {
    const pr: Rule = {
      ...recipe.rules[1]!,
      extract: { key: { from: 'title', jiraKey: {} }, summary: { from: 'title', regex: '^\\S+ (.+)$' } },
    };
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: { ...recipe, rules: [recipe.rules[0]!, pr] } });
    expect(errors).toEqual([]);
    const r = resolve(snapOf(tab(2, PR, 'DEF-3 fix login')), { program: p, allowPrefixes: ['DEF'] });
    expect(r.summaries).toEqual(new Map([[`${RID}:DEF-3`, 'fix login']]));
  });
});

describe('resolveProjects: manual and excluded', () => {
  it('a tab manually added to ABC-1 whose rules say DEF-2 → ABC-1', () => {
    const r = resolve(snapOf(tab(2, PR, 'DEF-2 fix')), {
      projects: [project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] }), project('DEF-2')],
    });
    expect(r.assignments.get(2)).toEqual({ projectId: `${RID}:ABC-1`, key: 'ABC-1', via: 'manual', index: -1 });
  });
  // #150 (M4-R53): once its own tab is gone, an entry claims a tab at its URL only inside the project's own titled group,
  // the group Chrome restores after a restart. A tab the user opened elsewhere at that URL is left to its rules.
  const grouped = (id: number, title: string) => ({ id, windowId: 1, title, color: 'blue' as const, collapsed: false });
  const inGroup = (s: Snapshot, ...groups: ReturnType<typeof grouped>[]): Snapshot => ({ ...s, groups });
  it("a manual entry whose tab id is gone claims a tab at its URL in the project's own group (browser restart), reported as rebound", () => {
    const p = project('ABC-1', { summary: 'Login fails', manual: [{ url: PR, windowId: 1, tabId: 2 }] });
    const r = resolve(
      inGroup(snapOf(tab(9, `${PR}#top`, 'x', { groupId: 5 })), grouped(5, projectGroupTitle(def, p))),
      { projects: [p] },
    );
    expect(r.assignments.get(9)?.via).toBe('manual');
    expect(r.rebound).toEqual([{ projectId: p.id, index: 0, tabId: 9 }]);
  });
  it("a rule project's restored group is its own while its title is the key or `key · …` (the summary may differ)", () => {
    const p = project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] });
    for (const title of ['ABC-1', 'ABC-1 · old summary']) {
      const r = resolve(inGroup(snapOf(tab(9, PR, 'x', { groupId: 5 })), grouped(5, title)), { projects: [p] });
      expect(r.assignments.get(9)?.key).toBe('ABC-1');
    }
  });
  it('a manual entry whose tab id is gone does not claim a tab at its URL ungrouped or in another group (#150)', () => {
    const p = project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] });
    for (const groups of [[], [grouped(5, 'acme')], [grouped(5, 'ABC-12')]]) {
      const r = resolve(inGroup(snapOf(tab(9, PR, 'x', { groupId: groups.length ? 5 : -1 })), ...groups), {
        projects: [p],
      });
      expect(r.assignments.get(9)?.via).not.toBe('manual');
      expect(r.rebound).toEqual([]);
    }
  });
  it('an own tab (live id) holds outside its group: the user dragged it out', () => {
    const r = resolve(inGroup(snapOf(tab(2, PR, 'x', { groupId: 5 })), grouped(5, 'acme')), {
      projects: [project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] })],
    });
    expect(r.assignments.get(2)?.via).toBe('manual');
    expect(r.rebound).toEqual([]);
  });
  it('a manual entry whose own tab navigated away does not claim another tab at its URL outside its group', () => {
    const r = resolve(snapOf(tab(2, 'https://github.com/acme/api/pull/6', 'x'), tab(3, PR, 'y')), {
      projects: [project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] })],
    });
    expect(r.assignments.has(2)).toBe(false);
    expect(r.assignments.get(3)?.via).not.toBe('manual');
  });
  it("a second copy of a manually added page joins only in the project's group (Chrome's Duplicate puts it there)", () => {
    const projects = [project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] })];
    const out = resolve(snapOf(tab(2, PR, 'x'), tab(3, PR, 'y')), { projects });
    expect(out.assignments.get(2)?.via).toBe('manual');
    expect(out.assignments.get(3)?.via).not.toBe('manual');
    const r = resolve(
      inGroup(snapOf(tab(2, PR, 'x', { groupId: 5 }), tab(3, PR, 'y', { groupId: 5 })), grouped(5, 'ABC-1')),
      { projects },
    );
    expect(r.assignments.get(3)).toEqual({ projectId: `${RID}:ABC-1`, key: 'ABC-1', via: 'manual', index: -1 });
    expect(r.rebound).toEqual([]); // the entry still has its own tab
  });
  it('two projects listing the same URL each keep their own tab; a further copy in neither group goes to its rules', () => {
    const r = resolve(snapOf(tab(2, PR, 'x'), tab(3, PR, 'y'), tab(4, PR, 'z')), {
      projects: [
        project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] }),
        project('DEF-2', { manual: [{ url: PR, windowId: 1, tabId: 3 }] }),
      ],
    });
    expect([2, 3].map((id) => r.assignments.get(id)?.key)).toEqual(['ABC-1', 'DEF-2']);
    expect(r.assignments.get(4)?.via).not.toBe('manual');
  });
  it('two dead entries at one URL rebind to two restored tabs, one each', () => {
    const p = project('ABC-1', {
      manual: [
        { url: PR, windowId: 1, tabId: 2 },
        { url: PR, windowId: 1, tabId: 3 },
      ],
    });
    const r = resolve(
      inGroup(snapOf(tab(8, PR, 'x', { groupId: 5 }), tab(9, PR, 'y', { groupId: 5 })), grouped(5, 'ABC-1')),
      { projects: [p] },
    );
    expect([8, 9].map((id) => r.assignments.get(id)?.via)).toEqual(['manual', 'manual']);
    expect(r.rebound).toEqual([
      { projectId: p.id, index: 0, tabId: 8 },
      { projectId: p.id, index: 1, tabId: 9 },
    ]);
  });
  it('a dead entry never rebinds to a tab another entry holds by id, here or in a project left out (M4-R58)', () => {
    // A (dead id 1) and B (own tab 2, showing A for now) in ABC-1's group; tab 3 at A is held by an archived project.
    const p = project('ABC-1', {
      manual: [
        { url: PR, windowId: 1, tabId: 1 },
        { url: 'https://github.com/acme/api/pull/6', windowId: 1, tabId: 2 },
      ],
    });
    const snap = inGroup(snapOf(tab(2, PR, 'x', { groupId: 5 }), tab(3, PR, 'y', { groupId: 5 })), grouped(5, 'ABC-1'));
    const r = resolve(snap, { projects: [p], heldTabIds: new Set([1, 2, 3]) });
    expect(r.rebound).toEqual([]);
    expect([2, 3].map((id) => r.assignments.get(id)?.key)).toEqual(['ABC-1', 'ABC-1']); // still members, through the group
    expect(resolve(snap, { projects: [p] }).rebound).toEqual([{ projectId: p.id, index: 0, tabId: 3 }]); // default: ids of `projects`
  });
  it('a manual entry whose tab navigated away no longer holds that tab', () => {
    const r = resolve(snapOf(tab(2, 'https://github.com/acme/api/pull/6', 'x')), {
      projects: [project('ABC-1', { manual: [{ url: PR, windowId: 1, tabId: 2 }] })],
    });
    expect(r.assignments.size).toBe(0);
  });
  it('an excluded URL is never assigned by rules (nor by sticky membership)', () => {
    const projects = [project('ABC-1', { excluded: [PR] })];
    const s = snapOf(tab(1, TICKET, '[ABC-1] Login fails - Jira'), tab(2, PR, 'ABC-1 fix'));
    const r = resolve(s, { projects, sticky: new Map([[2, { projectId: `${RID}:ABC-1`, url: PR }]]) });
    expect(r.assignments.get(1)?.projectId).toBe(`${RID}:ABC-1`);
    expect(r.assignments.has(2)).toBe(false);
  });
});

describe('resolveProjects: sticky membership', () => {
  it('the title loses the key while loading (same URL) → still assigned; the URL changes → re-evaluated', () => {
    const ticket = tab(1, TICKET, '[ABC-1] Login fails - Jira');
    const first = resolve(snapOf(ticket, tab(2, PR, 'ABC-1: fix login · Pull Request #5 · acme/api')));
    expect(first.sticky.get(2)).toEqual({
      projectId: `${RID}:ABC-1`,
      url: PR,
      ruleKey: `${RID}/pr`,
      index: 1,
      sig: expect.any(String),
    });
    const projects = first.created;

    const loading = resolve(snapOf(ticket, tab(2, PR, 'github.com/acme/api/pull/5')), {
      projects,
      sticky: first.sticky,
    });
    expect(loading.assignments.get(2)).toMatchObject({ projectId: `${RID}:ABC-1`, via: 'rule' });
    expect(loading.sticky.get(2)).toEqual(first.sticky.get(2));

    const moved = resolve(snapOf(ticket, tab(2, 'https://github.com/acme/api/pull/6', 'github.com/acme/api/pull/6')), {
      projects,
      sticky: loading.sticky,
    });
    expect(moved.assignments.has(2)).toBe(false);
    expect(moved.sticky.has(2)).toBe(false);
  });
  it("while loading, a sticky tab keeps the rule that assigned it (T14 carry), at that rule's current index", () => {
    const extra: Recipe = {
      ...recipe,
      rules: [
        ...recipe.rules,
        {
          id: 'late',
          name: 'late',
          enabled: true,
          match: { url: 'nowhere.test/*' },
          actions: [{ assignProject: { key: 'ZZZ-1' } }],
        },
      ],
    };
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: extra });
    expect(errors).toEqual([]);
    const projects = [project('ABC-1')];
    const sticky: StickyMap = new Map([[2, { projectId: `${RID}:ABC-1`, url: PR, ruleKey: `${RID}/pr`, index: 7 }]]);
    const r = resolve(snapOf(tab(2, PR, 'github.com/acme/api/pull/5')), { program: p, projects, sticky });
    expect(r.assignments.get(2)).toMatchObject({ ruleKey: `${RID}/pr`, index: 1 }); // not the recipe's last rule (late, 2)
    expect(r.sticky.get(2)).toEqual({
      projectId: `${RID}:ABC-1`,
      url: PR,
      ruleKey: `${RID}/pr`,
      index: 1,
      sig: expect.any(String),
    });
  });
  it('a sticky entry for a project that no longer exists is dropped', () => {
    const sticky: StickyMap = new Map([[2, { projectId: `${RID}:ABC-1`, url: PR }]]);
    expect(resolve(snapOf(tab(2, PR, 'loading')), { sticky }).assignments.size).toBe(0);
  });
});

describe('resolveProjects: sticky never outranks a higher-priority candidate that resolves (#238)', () => {
  // Jira ticket projects ordered above GitHub issue projects. A PR titled SCRUM-1 that closes acme/fixtures#2 is first
  // seen with no SCRUM-1 ticket tab and no stored project: its Jira candidate (create: false) cannot resolve, so it
  // joins acme/fixtures#2 (create: true) and stores a sticky entry there.
  const JT = 'jira-ticket-either';
  const GI = 'github-issue';
  const SCRUM = 'https://acme.atlassian.net/browse/SCRUM-1';
  const GH_PR = 'https://github.com/acme/fixtures/pull/1';
  const order = [`${JT}/ticket`, `${JT}/pr`, `${GI}/issue`, `${GI}/pr`];
  /** Both recipes enabled, Jira first; `jtRules` turns rules of the Jira recipe on or off. */
  const programOf = (jtRules?: Record<string, boolean>): Program => {
    const c: Config = {
      ...defaultConfig(),
      order,
      recipes: defaultConfig().recipes.map((r) => ({
        ...r,
        enabled: r.id === JT || r.id === GI,
        ...(r.id === JT && jtRules && { ruleEnabled: jtRules }),
      })),
    };
    const { program: p, errors } = compileProgram(c, builtinRecipes());
    expect(errors).toEqual([]);
    return p;
  };
  const both = programOf();
  const prData = { headRefName: 'feature/scrum-1-login', state: 'open', closingIssues: ['acme/fixtures#2'] };
  /** The PR tab's (id 2) source facts: `data` as the GitHub API answers it. */
  const prFactsOf =
    (data: typeof prData) =>
    (id: number): Partial<TabFacts> =>
      id !== 2
        ? {}
        : ({
            source: Object.fromEntries(
              both.rules
                .filter((r) => r.rule.source?.query === 'github.pull_request')
                .map((r) => [r.key, { data: pickFields(data as never, r.rule.source!.fields) }]),
            ),
          } as Partial<TabFacts>);
  const prFacts = prFactsOf(prData);
  /** The same PR on a branch that names no key. */
  const noBranchKey = prFactsOf({ ...prData, headRefName: 'feature/login' });
  const jt = (key: string, o: Partial<Project> = {}): Project => ({
    id: `${JT}:${key}`,
    recipeId: JT,
    key,
    createdAt: 1,
    updatedAt: 1,
    manual: [],
    excluded: [],
    linked: [],
    ...o,
  });
  const run = (s: Snapshot, o: Partial<ResolveInput> = {}) => resolve(s, { program: both, facts: prFacts, ...o });
  const prTab = tab(2, GH_PR, 'SCRUM-1 fix login by acme · Pull Request #1');
  const ticketTab = tab(1, SCRUM, '[SCRUM-1] Login fails - Jira');
  const firstPass = () => {
    const a = run(snapOf(prTab));
    expect(a.assignments.get(2)?.projectId).toBe(`${GI}:acme/fixtures#2`);
    return a;
  };

  it('the ticket tab opens later: the PR moves to SCRUM-1, and its sticky entry follows', () => {
    const a = firstPass();
    const b = run(snapOf(ticketTab, prTab), { projects: a.created, sticky: a.sticky });
    expect(b.assignments.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-1`, ruleKey: `${JT}/pr` });
    expect(b.sticky.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-1`, ruleKey: `${JT}/pr` });
    // It does not flip back while its title briefly loses the key.
    const c = run(snapOf(ticketTab, { ...prTab, title: 'github.com/acme/fixtures/pull/1' }), {
      projects: [...a.created, ...b.created],
      sticky: b.sticky,
    });
    expect(c.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
  });
  it('a stored SCRUM-1 project (no ticket tab open): the PR moves to it', () => {
    const a = firstPass();
    const stored: Project = {
      id: `${JT}:SCRUM-1`,
      recipeId: JT,
      key: 'SCRUM-1',
      createdAt: 1,
      updatedAt: 1,
      manual: [],
      excluded: [],
      linked: [],
    };
    const b = run(snapOf(prTab), { projects: [...a.created, stored], sticky: a.sticky });
    expect(b.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
    expect(b.sticky.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
  });
  it('with nothing ranked above it resolving, the PR stays in its sticky project', () => {
    const a = firstPass();
    const b = run(snapOf(prTab), { projects: a.created, sticky: a.sticky });
    expect(b.assignments.get(2)?.projectId).toBe(`${GI}:acme/fixtures#2`);
    expect(b.sticky.get(2)).toEqual(a.sticky.get(2));
  });
  it('a title edited to another stored key moves the PR there, whether or not its branch still names the old key', () => {
    const projects = [jt('SCRUM-1'), jt('SCRUM-2')];
    const edited = { ...prTab, title: 'SCRUM-2 fix login by acme · Pull Request #1' };
    for (const facts of [prFacts, noBranchKey]) {
      const a = run(snapOf(prTab), { projects, facts });
      expect(a.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
      const b = run(snapOf(edited), { projects, facts, sticky: a.sticky });
      expect(b.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-2`);
      expect(b.sticky.get(2)?.projectId).toBe(`${JT}:SCRUM-2`);
    }
  });
  it('a PR in SCRUM-1 whose title and branch name no key (loading) stays in SCRUM-1', () => {
    const projects = [jt('SCRUM-1')];
    const a = run(snapOf(prTab), { projects, facts: noBranchKey });
    expect(a.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
    const b = run(snapOf({ ...prTab, title: 'github.com/acme/fixtures/pull/1' }), {
      projects,
      facts: noBranchKey,
      sticky: a.sticky,
    });
    expect(b.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
    expect(b.sticky.get(2)).toEqual(a.sticky.get(2));
  });
  it('a higher-ranked project that excludes the PR does not take it: it stays in acme/fixtures#2', () => {
    const a = firstPass();
    const b = run(snapOf(ticketTab, prTab), {
      projects: [...a.created, jt('SCRUM-1', { excluded: [GH_PR] })],
      sticky: a.sticky,
    });
    expect(b.assignments.get(1)?.projectId).toBe(`${JT}:SCRUM-1`);
    expect(b.assignments.get(2)?.projectId).toBe(`${GI}:acme/fixtures#2`);
    expect(b.sticky.get(2)).toEqual(a.sticky.get(2));
  });
  it('a confirmed prefix alone (no ticket tab, nothing stored) moves the PR, creating SCRUM-1', () => {
    const a = firstPass();
    const b = run(snapOf(prTab), { projects: a.created, sticky: a.sticky, knownPrefixes: new Set(['SCRUM']) });
    expect(b.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
    expect(b.created.map((p) => p.id)).toEqual([`${JT}:SCRUM-1`]);
    expect(b.sticky.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
  });
  it('the rule that moved it turned off while its title lost the key (#196): it falls back to acme/fixtures#2', () => {
    const projects = [jt('SCRUM-1')];
    const a = run(snapOf(prTab), { projects, facts: noBranchKey });
    expect(a.assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
    const loading = { ...prTab, title: 'github.com/acme/fixtures/pull/1' };
    const b = run(snapOf(loading), {
      program: programOf({ pr: false }),
      projects,
      facts: noBranchKey,
      sticky: a.sticky,
    });
    expect(b.assignments.get(2)?.projectId).toBe(`${GI}:acme/fixtures#2`);
    expect(b.sticky.get(2)?.projectId).toBe(`${GI}:acme/fixtures#2`);
  });
  it('an archived SCRUM-1 whose prefix is confirmed does not pull the PR out of acme/fixtures#2; a fresh PR tab still names it', () => {
    const a = firstPass();
    const o = { knownPrefixes: new Set(['SCRUM']), archived: new Set([`${JT}:SCRUM-1`]) };
    const b = run(snapOf(prTab), { projects: a.created, sticky: a.sticky, ...o });
    expect(b.assignments.get(2)?.projectId).toBe(`${GI}:acme/fixtures#2`);
    expect(b.sticky.get(2)).toEqual(a.sticky.get(2));
    expect(b.created).toEqual([]);
    // With no sticky entry, the archived key is its project (the engine holds it out: "Archived: reopen?").
    expect(run(snapOf(prTab), { projects: a.created, ...o }).assignments.get(2)?.projectId).toBe(`${JT}:SCRUM-1`);
  });
});

describe('resolveProjects: stored projects left out of `projects` and a sticky tab (#238)', () => {
  // Rule a: a title key (create: false), above rule b (BBB-1) and rule c (CCC-1), both matching every PR.
  const abc = ((): Program => {
    const lit = (id: string, key: string): Rule => ({
      id,
      name: id,
      enabled: true,
      match: { url: 'github.com/*' },
      actions: [{ assignProject: { key } }],
    });
    const r: Recipe = {
      ...recipe,
      rules: [
        {
          id: 'a',
          name: 'a',
          enabled: true,
          match: { url: 'github.com/*' },
          extract: { key: { from: 'title', jiraKey: {} } },
          actions: [{ assignProject: { key: '{key}' } }],
        },
        lit('b', 'BBB-1'),
        lit('c', 'CCC-1'),
      ],
    };
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: r });
    expect(errors).toEqual([]);
    return p;
  })();
  const pr = tab(2, PR, 'XYZ-9 fix');
  const XYZ = `${RID}:XYZ-9`;
  const inC: StickyMap = new Map([[2, { projectId: `${RID}:CCC-1`, url: PR, ruleKey: `${RID}/c`, index: 2 }]]);
  const inB: StickyMap = new Map([[2, { projectId: `${RID}:BBB-1`, url: PR, ruleKey: `${RID}/b`, index: 1 }]]);
  const run = (o: Partial<ResolveInput>) =>
    resolve(snapOf(pr), { program: abc, projects: [project('BBB-1'), project('CCC-1')], ...o });

  it('an archived candidate that would not resolve (unconfirmed prefix) does not stop a higher project from taking the tab', () => {
    const archived = new Set([XYZ]);
    expect(run({ archived }).assignments.get(2)?.projectId).toBe(`${RID}:BBB-1`); // a fresh tab
    expect(run({ archived, sticky: inC }).assignments.get(2)?.projectId).toBe(`${RID}:BBB-1`);
    // Confirmed, it would resolve (and be held): the sticky tab stays.
    expect(run({ archived, sticky: inC, knownPrefixes: new Set(['XYZ']) }).assignments.get(2)?.projectId).toBe(
      `${RID}:CCC-1`,
    );
  });
  it('a tombstoned or archived project that excludes the URL never takes the tab, sticky or fresh', () => {
    for (const archived of [undefined, new Set([XYZ])]) {
      const o = {
        knownPrefixes: new Set(['XYZ']),
        storedExcluded: new Map([[XYZ, [PR]]]),
        ...(archived && { archived }),
      };
      const sticky = run({ ...o, sticky: inB });
      expect(sticky.assignments.get(2)?.projectId).toBe(`${RID}:BBB-1`);
      expect(sticky.created).toEqual([]);
      const fresh = run(o);
      expect(fresh.assignments.get(2)?.projectId).toBe(`${RID}:BBB-1`);
      expect(fresh.created).toEqual([]);
    }
  });
});

describe("resolveProjects: a settings change that stops a sticky tab's rule from matching", () => {
  // The builtin jira-ticket-title recipe; the ticket tab (key from its URL) joins ABC-1, then the config changes while
  // the tab stays at the same URL.
  const prog = (o: { params?: Record<string, unknown>; ruleEnabled?: Record<string, boolean> } = {}): Program => {
    const c: Config = {
      ...defaultConfig(),
      recipes: defaultConfig().recipes.map((r) => (r.id === RID ? { ...r, enabled: true, ...o } : r)),
    };
    const { program: p, errors } = compileProgram(c, builtinRecipes());
    expect(errors).toEqual([]);
    return p;
  };
  const ticket = tab(1, TICKET, '[ABC-1] Login fails - Jira');
  const pr = (title: string) => tab(2, PR, title);
  /** Resolves `tabs` with `first`, then again with `next` and the sticky map and projects of the first pass. */
  function change(first: Program, next: Program, tabs: TabSnap[], again: TabSnap[] = tabs) {
    const a = resolve(snapOf(...tabs), { program: first });
    const b = resolve(snapOf(...again), { program: next, projects: a.created, sticky: a.sticky });
    return { a, b, keys: Object.fromEntries([...b.assignments].map(([t, x]) => [t, x.key])) };
  }

  it("S1. the ticket rule turned off: the ticket tab leaves ABC-1 (the recipe's other rule does not hold it)", () => {
    const { a, keys } = change(prog(), prog({ ruleEnabled: { ticket: false } }), [ticket]);
    expect(a.assignments.get(1)?.key).toBe('ABC-1');
    expect(keys).toEqual({});
  });

  it('S2. Your Jira project keys narrowed to XYZ: the ABC-1 ticket tab leaves', () => {
    expect(change(prog(), prog({ params: { projectPrefixes: ['XYZ'] } }), [ticket]).keys).toEqual({});
  });

  it('S3. ABC added to the ignored prefixes: the ABC-1 ticket tab leaves', () => {
    const ignored = builtinRecipes()[RID]!.params!.ignoredPrefixes!.default as string[];
    expect(change(prog(), prog({ params: { ignoredPrefixes: [...ignored, 'ABC'] } }), [ticket]).keys).toEqual({});
  });

  it("a changed rule that still matches keeps the tab, with the new rule's signature", () => {
    const { a, b, keys } = change(prog(), prog({ params: { projectPrefixes: ['ABC'] } }), [ticket]);
    expect(keys).toEqual({ 1: 'ABC-1' });
    expect(b.sticky.get(1)?.sig).not.toBe(a.sticky.get(1)?.sig);
  });

  it('a change no rule uses (the group color) keeps a loading PR whose title lost the key', () => {
    const { keys } = change(
      prog(),
      prog({ params: { color: 'red' } }),
      [ticket, pr('ABC-1: fix login')],
      [ticket, pr('github.com/acme/api/pull/5')],
    );
    expect(keys).toEqual({ 1: 'ABC-1', 2: 'ABC-1' });
  });

  it('a loading PR whose rule changed leaves until its title names the key again', () => {
    const next = prog({ params: { keyPattern: '[A-Z]+-\\d+' } });
    const { b, keys } = change(
      prog(),
      next,
      [ticket, pr('ABC-1: fix login')],
      [ticket, pr('github.com/acme/api/pull/5')],
    );
    expect(keys).toEqual({ 1: 'ABC-1' });
    const loaded = resolve(snapOf(ticket, pr('ABC-1: fix login')), {
      program: next,
      projects: [project('ABC-1')],
      sticky: b.sticky,
    });
    expect(loaded.assignments.get(2)?.key).toBe('ABC-1');
  });

  it("an entry stored without a signature (an older build) keeps today's behaviour: the recipe still holds the tab", () => {
    const sticky: StickyMap = new Map([
      [1, { projectId: `${RID}:ABC-1`, url: TICKET, ruleKey: `${RID}/ticket`, index: 0 }],
    ]);
    const r = resolve(snapOf(ticket), {
      program: prog({ ruleEnabled: { ticket: false } }),
      projects: [project('ABC-1')],
      sticky,
    });
    expect(r.assignments.get(1)?.key).toBe('ABC-1');
    expect(r.sticky.get(1)?.sig).toEqual(expect.any(String)); // re-stamped: the next change is checked
  });
});

describe('projectGroupTitle / titleBelongsToProject', () => {
  it('renders {key} and {summary}; a missing summary falls back to the key', () => {
    expect(projectGroupTitle(def, project('ABC-1', { summary: 'Login fails' }))).toBe('ABC-1 · Login fails');
    expect(projectGroupTitle(def, project('ABC-1'))).toBe('ABC-1');
    expect(projectGroupTitle({ ...def, title: '{key}' }, project('ABC-1', { summary: 'x' }))).toBe('ABC-1');
  });
  it('a title belongs to the key when equal or "<key> · …"', () => {
    expect(titleBelongsToProject('ABC-1', 'ABC-1')).toBe(true);
    expect(titleBelongsToProject('ABC-1 · Login fails', 'ABC-1')).toBe(true);
    expect(titleBelongsToProject('ABC-12', 'ABC-1')).toBe(false);
    expect(titleBelongsToProject('ABC-1: x', 'ABC-1')).toBe(false);
  });
});

describe('projectTargets', () => {
  it('builds full group targets: strict, not merged, index = the assignment index, titleMatches by key', () => {
    const t = projectTargets(
      new Map([[2, { projectId: `${RID}:ABC-1`, key: 'ABC-1', via: 'rule' as const, ruleKey: `${RID}/pr`, index: 3 }]]),
      [project('ABC-1', { summary: 'Login fails' })],
      [def],
    ).get(2)!;
    expect(t).toMatchObject({
      key: `${RID}/pr`,
      ruleId: `${RID}/pr`,
      index: 3,
      ruleIndex: 3,
      title: 'ABC-1 · Login fails',
      color: 'blue',
      collapsed: false,
      sortGroups: 'creation',
      strict: true,
      merge: false,
      dryRun: false,
      anchors: [],
    });
    expect(t.titleMatches?.('ABC-1')).toBe(true);
    expect(t.titleMatches?.('ABC-2')).toBe(false);
  });
  it('a Manual-only project (join: [manual]) is not strict and unordered; one rules can assign stays strict', () => {
    const a = new Map([[2, { projectId: `${RID}:ABC-1`, key: 'ABC-1', via: 'manual' as const, index: -1 }]]);
    const manualOnly = projectTargets(a, [project('ABC-1')], [{ ...def, join: ['manual'] }]).get(2)!;
    expect(manualOnly).toMatchObject({ strict: false, unordered: true });
    const ruled = projectTargets(a, [project('ABC-1')], [def]).get(2)!;
    expect(ruled.strict).toBe(true);
    expect(ruled).not.toHaveProperty('unordered');
  });
  it('an assignment whose project or def is missing gets no target', () => {
    const a = new Map([[2, { projectId: `${RID}:ABC-1`, key: 'ABC-1', via: 'manual' as const, index: -1 }]]);
    expect(projectTargets(a, [], [def]).size).toBe(0);
    expect(projectTargets(a, [project('ABC-1')], []).size).toBe(0);
  });
});

describe('priority: a project wins over a group rule only when its rule is earlier', () => {
  const ctx = (overrides: PlanContext['overrides']): PlanContext => ({
    leaveAlone: new Set(),
    managedTitles: new Set(),
    creationOrder: new Map(),
    overrides,
  });
  const titles = (order: string[]) => {
    const p = program({ rules: [acme], order });
    const s = snapOf(
      tab(1, TICKET, '[ABC-1] Login fails - Jira'),
      tab(2, PR, 'ABC-1: fix login · Pull Request #5 · acme/api'),
    );
    const r = resolve(s, { program: p });
    const projects = r.created.map((x) => ({ ...x, summary: r.summaries.get(x.id) ?? '' })); // as T15 stores them
    const overrides = projectTargets(r.assignments, projects, [def]);
    return planGroups(s, p, ctx(overrides)).flatMap((o) => (o.kind === 'group' ? [[o.title, o.tabIds]] : []));
  };
  it('user rule "acme" ordered before the project rule → the PR stays in "acme"', () => {
    expect(titles(['user/acme', `${RID}/ticket`, `${RID}/pr`])).toEqual([
      ['acme', [2]],
      ['ABC-1 · Login fails', [1]],
    ]);
  });
  it('ordered after → the PR joins the project', () => {
    expect(titles([`${RID}/ticket`, `${RID}/pr`, 'user/acme'])).toEqual([['ABC-1 · Login fails', [1, 2]]]);
  });
});

describe('GitHub issue projects: #N titles, disambiguated when two would collide', () => {
  const GH = 'github-issue';
  const ghDef: ProjectDef = { ...def, recipeId: GH, title: '#{num} · {summary}', color: 'purple' };
  const issue = (key: string, o: Partial<Project> = {}): Project => ({
    id: `${GH}:${key}`,
    recipeId: GH,
    key,
    createdAt: 1,
    updatedAt: 1,
    manual: [],
    excluded: [],
    linked: [],
    ...o,
  });
  const assign = (...keys: string[]) =>
    new Map(
      keys.map((k, i) => [
        i + 1,
        { projectId: `${GH}:${k}`, key: k, via: 'rule' as const, ruleKey: `${GH}/issue`, index: 0 },
      ]),
    );

  it('projectGroupTitle: #N · summary, or #N without one; {owner}/{repo}/{num} are template vars', () => {
    expect(projectGroupTitle(ghDef, issue('acme/web#12', { summary: 'Fix login' }))).toBe('#12 · Fix login');
    expect(projectGroupTitle(ghDef, issue('acme/web#12'))).toBe('#12');
    expect(projectGroupTitle({ ...ghDef, title: '{owner}/{repo} {num}' }, issue('acme/web#12', { summary: 'x' }))).toBe(
      'acme/web 12',
    );
    expect(projectGroupTitle(def, project('ABC-1'))).toBe('ABC-1'); // Jira unchanged
  });
  it('titleBelongsToProject: an issue key matches #N (or the prefix given), never another number', () => {
    expect(titleBelongsToProject('#12', 'acme/web#12')).toBe(true);
    expect(titleBelongsToProject('#12 · Fix login', 'acme/web#12')).toBe(true);
    expect(titleBelongsToProject('#123', 'acme/web#12')).toBe(false);
    expect(titleBelongsToProject('acme/web#12', 'acme/web#12')).toBe(true);
    expect(titleBelongsToProject('#12', 'acme/web#12', 'web#12')).toBe(false);
    expect(titleBelongsToProject('web#12 · x', 'acme/web#12', 'web#12')).toBe(true);
  });
  it('issueTitlePrefixes: #N alone; repo#N when the number collides; owner/repo#N when the repo name does too', () => {
    const ps = [issue('acme/a#12'), issue('acme/b#12'), issue('other/b#12'), issue('acme/a#7'), project('ABC-1')];
    expect(issueTitlePrefixes(ps)).toEqual(
      new Map([
        [`${GH}:acme/a#12`, 'a#12'],
        [`${GH}:acme/b#12`, 'acme/b#12'],
        [`${GH}:other/b#12`, 'other/b#12'],
        [`${GH}:acme/a#7`, '#7'],
      ]),
    );
    expect(projectGroupTitle(ghDef, issue('acme/a#12', { summary: 'Fix login' }), issueTitlePrefixes(ps))).toBe(
      'a#12 · Fix login',
    );
    expect(projectGroupTitle(ghDef, issue('acme/a#12'), issueTitlePrefixes(ps))).toBe('a#12');
  });
  it('Review Focus 2: projectTargets gives acme/a#12 and acme/b#12 their own titles; neither accepts a bare #12', () => {
    const t = projectTargets(assign('acme/a#12', 'acme/b#12'), [issue('acme/a#12'), issue('acme/b#12')], [ghDef]);
    expect([t.get(1)?.title, t.get(2)?.title]).toEqual(['a#12', 'b#12']);
    expect(t.get(1)?.titleMatches?.('#12')).toBe(false);
    expect(t.get(1)?.titleMatches?.('a#12')).toBe(true);
    expect(t.get(1)?.titleMatches?.('acme/a#12 · x')).toBe(true);
    expect(t.get(1)?.titleMatches?.('b#12')).toBe(false);
    // Only projects with tabs count: alone, acme/a#12 is #12 again, and adopts its a#12 group.
    const alone = projectTargets(assign('acme/a#12'), [issue('acme/a#12'), issue('acme/b#12')], [ghDef]).get(1)!;
    expect(alone.title).toBe('#12');
    expect(alone.titleMatches?.('a#12')).toBe(true);
    expect(alone.titleMatches?.('b#12')).toBe(false);
  });

  describe('a {repo}#{num} title template: base repo#N, owner/repo#N on a collision', () => {
    const repoDef: ProjectDef = { ...ghDef, title: '{repo}#{num} · {summary}' };
    it('projectGroupTitle: repo#N with no summary (never the full key), repo#N · summary with one', () => {
      expect(projectGroupTitle(repoDef, issue('acme/web#12'))).toBe('web#12');
      expect(projectGroupTitle({ ...repoDef, title: '{repo}#{num}' }, issue('acme/web#12', { summary: 'x' }))).toBe(
        'web#12',
      );
      expect(projectGroupTitle(repoDef, issue('acme/web#12', { summary: 'Fix login' }))).toBe('web#12 · Fix login');
    });
    it('projectTargets: acme/web#12 alone → web#12; never takes a bare #12', () => {
      const t = projectTargets(assign('acme/web#12'), [issue('acme/web#12')], [repoDef]).get(1)!;
      expect(t.title).toBe('web#12');
      expect(t.titleMatches?.('web#12 · Fix login')).toBe(true);
      expect(t.titleMatches?.('acme/web#12')).toBe(true);
      expect(t.titleMatches?.('#12')).toBe(false);
    });
    it('acme/web#12 and acme/api#12 keep web#12 and api#12 (no collision)', () => {
      const t = projectTargets(
        assign('acme/web#12', 'acme/api#12'),
        [issue('acme/web#12'), issue('acme/api#12')],
        [repoDef],
      );
      expect([t.get(1)?.title, t.get(2)?.title]).toEqual(['web#12', 'api#12']);
    });
    it('acme/web#12 and other/web#12 → acme/web#12 and other/web#12; neither accepts web#12; alone again → web#12, adopting its old group', () => {
      const ps = [issue('acme/web#12', { summary: 'Fix login' }), issue('other/web#12')];
      const t = projectTargets(assign('acme/web#12', 'other/web#12'), ps, [repoDef]);
      expect([t.get(1)?.title, t.get(2)?.title]).toEqual(['acme/web#12 · Fix login', 'other/web#12']);
      expect(t.get(1)?.titleMatches?.('web#12')).toBe(false);
      expect(t.get(1)?.titleMatches?.('other/web#12')).toBe(false);
      const alone = projectTargets(assign('acme/web#12'), ps, [repoDef]).get(1)!;
      expect(alone.title).toBe('web#12 · Fix login');
      expect(alone.titleMatches?.('acme/web#12 · Fix login')).toBe(true);
    });
    it('Jira keys are unchanged', () => {
      expect(projectGroupTitle(def, project('ABC-1'))).toBe('ABC-1');
      expect(projectGroupTitle(def, project('ABC-1', { summary: 'x' }))).toBe('ABC-1 · x');
    });
  });

  // A manual entry's group test (#150) where another stored issue project has the same number: the bare `#N` forms may be
  // either one's group, so an entry whose tab is gone takes only its own rendered title or its `repo#N`/`owner/repo#N` forms.
  describe('resolveProjects: a manual entry of an issue project whose number another project shares', () => {
    // The builtin github-issue recipe with `#{num} · {summary}` titles, the format whose groups can be another repo's.
    const ghProgram = (): Program => {
      const c: Config = {
        ...defaultConfig(),
        recipes: defaultConfig().recipes.map((r) =>
          r.id === GH ? { ...r, enabled: true, params: { titleFormat: '#{num} · {summary}' } } : r,
        ),
      };
      const { program: p, errors } = compileProgram(c, builtinRecipes());
      expect(errors).toEqual([]);
      return p;
    };
    const DOC = 'https://docs.example/design';
    const grouped = (id: number, title: string) => ({
      id,
      windowId: 1,
      title,
      color: 'blue' as const,
      collapsed: false,
    });
    const run = (groupTitle: string, tabs: TabSnap[], projects: Project[]) =>
      resolve({ ...snapOf(...tabs), groups: [grouped(5, groupTitle)] }, { program: ghProgram(), projects });
    it('a closed entry of acme/web#12 does not take a copy in other/api#12\'s "#12 · B" group', () => {
      const a = issue('acme/web#12', { manual: [{ url: DOC, windowId: 1, tabId: 99 }] }); // own tab closed
      const b = issue('other/api#12', { summary: 'B', manual: [{ url: DOC, windowId: 1, tabId: 3 }] });
      const r = run('#12 · B', [tab(3, DOC, 'x', { groupId: 5 }), tab(4, DOC, 'x', { groupId: 5 })], [a, b]);
      expect(r.assignments.get(3)?.projectId).toBe(b.id);
      expect(r.rebound).toEqual([]);
      expect(r.assignments.get(4)?.projectId).toBe(b.id);
    });
    it('nor one in a bare "#12" group, which may be either\'s', () => {
      const a = issue('acme/web#12', { manual: [{ url: DOC, windowId: 1, tabId: 99 }] });
      for (const b of [issue('other/api#12'), issue('other/api#12', { summary: 'B' })]) {
        const r = run('#12', [tab(4, DOC, 'x', { groupId: 5 })], [a, b]);
        expect(r.rebound).toEqual([]);
        expect(r.assignments.has(4)).toBe(false);
      }
    });
    it('a restarted tab still rejoins its own "#12 · A" group (A was the only #12 open), or its "web#12" one', () => {
      const a = issue('acme/web#12', { summary: 'A', manual: [{ url: DOC, windowId: 1, tabId: 99 }] });
      for (const title of ['#12 · A', 'web#12 · A', 'acme/web#12']) {
        const r = run(title, [tab(9, DOC, 'x', { groupId: 5 })], [a, issue('other/api#12', { summary: 'B' })]);
        expect(r.rebound).toEqual([{ projectId: a.id, index: 0, tabId: 9 }]);
      }
    });
    it('with no other #12, the bare "#12" forms are its own', () => {
      const a = issue('acme/web#12', { manual: [{ url: DOC, windowId: 1, tabId: 99 }] });
      for (const title of ['#12', '#12 · old summary']) {
        expect(run(title, [tab(9, DOC, 'x', { groupId: 5 })], [a, issue('acme/web#7')]).rebound).toEqual([
          { projectId: a.id, index: 0, tabId: 9 },
        ]);
      }
    });
  });

  describe('a {owner}/{repo}#{num} title template: always the full key, never escalated', () => {
    const ownerDef: ProjectDef = { ...ghDef, title: '{owner}/{repo}#{num} · {summary}' };
    it('projectGroupTitle: owner/repo#N with no summary, owner/repo#N · summary with one', () => {
      expect(projectGroupTitle(ownerDef, issue('acme/web#12'))).toBe('acme/web#12');
      expect(projectGroupTitle(ownerDef, issue('acme/web#12', { summary: 'Fix login' }))).toBe(
        'acme/web#12 · Fix login',
      );
      expect(
        projectGroupTitle({ ...ownerDef, title: '{owner}/{repo}#{num}' }, issue('acme/web#12', { summary: 'x' })),
      ).toBe('acme/web#12');
    });
    it('projectTargets: acme/web#12 and other/web#12 keep their keys; neither takes web#12 or #12', () => {
      const ps = [issue('acme/web#12', { summary: 'Fix login' }), issue('other/web#12')];
      const t = projectTargets(assign('acme/web#12', 'other/web#12'), ps, [ownerDef]);
      expect([t.get(1)?.title, t.get(2)?.title]).toEqual(['acme/web#12 · Fix login', 'other/web#12']);
      const alone = projectTargets(assign('acme/web#12'), ps, [ownerDef]).get(1)!;
      expect(alone.title).toBe('acme/web#12 · Fix login');
      for (const g of ['#12', 'web#12', 'web#12 · Fix login']) expect(alone.titleMatches?.(g)).toBe(false);
      expect(alone.titleMatches?.('acme/web#12')).toBe(true);
    });
  });
});

describe('resolveProjects: roll-up through projectKeyFor (Jira epic grouping)', () => {
  const UP = { when: true, via: ['jira.parent'] };
  /** `r` with `rollUp` on each of its assignProject actions. */
  const rolling = (r: Recipe): Recipe =>
    ({
      ...r,
      rules: r.rules.map((x) => ({
        ...x,
        actions: x.actions.map((a) =>
          'assignProject' in a ? { assignProject: { ...a.assignProject, rollUp: UP } } : a,
        ),
      })),
    }) as Recipe;
  const roll = ((): Program => {
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: rolling(recipe) });
    expect(errors).toEqual([]);
    return p;
  })();
  const S8 = 'https://acme.atlassian.net/browse/SCRUM-8';
  const ticket8 = (o: Partial<TabSnap> = {}) => tab(1, S8, '[SCRUM-8] Story eight - Jira', o);
  const pr8 = tab(2, PR, 'SCRUM-8 fix login');
  const root = (id: string, summary?: string): WalkResult => ({
    root: { kind: 'jira-key', id },
    path: [],
    via: ['jira.parent'],
    ...(summary !== undefined && { summary }),
  });
  /** A fake walk over key → answer; a key not listed is unknown. */
  const walkOf = (m: Record<string, WalkResult>) => vi.fn((ref: Ref): WalkResult => m[ref.id] ?? { unknown: true });
  const rolled = (s: Snapshot, m: Record<string, WalkResult>, o: Partial<ResolveInput> = {}) => {
    const walk = walkOf(m);
    const r = resolve(s, { program: roll, rollUp: { walk }, ...o });
    return { r, walk };
  };

  it("a ticket SCRUM-8 under epic SCRUM-5 creates SCRUM-5, titled with the epic's summary, never the story's", () => {
    const { r, walk } = rolled(snapOf(ticket8()), { 'SCRUM-8': root('SCRUM-5', 'Epic five') });
    expect(r.assignments.get(1)).toEqual({
      projectId: `${RID}:SCRUM-5`,
      key: 'SCRUM-5',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
      ownKey: 'SCRUM-8',
    });
    expect(r.created).toEqual([project('SCRUM-5', { createdAt: NOW, updatedAt: NOW })]);
    expect(r.summaries).toEqual(new Map([[`${RID}:SCRUM-5`, 'Epic five']]));
    // EG-R7: the walk gets the candidate's tab.
    expect(walk).toHaveBeenCalledWith(
      { kind: 'jira-key', id: 'SCRUM-8' },
      ['jira.parent'],
      expect.objectContaining({ id: 1 }),
    );
    // No root summary: no summary at all (not the story's).
    expect(rolled(snapOf(ticket8()), { 'SCRUM-8': root('SCRUM-5') }).r.summaries).toEqual(new Map());
    expect(r.rollUpPending).toEqual(new Set());
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
  });

  it("a root that is the own key (an epic's own tab) stays own: no ownKey, the tab's summary", () => {
    const { r } = rolled(snapOf(ticket8()), { 'SCRUM-8': root('SCRUM-8') });
    expect(r.assignments.get(1)).toEqual({
      projectId: `${RID}:SCRUM-8`,
      key: 'SCRUM-8',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
    });
    expect(r.summaries).toEqual(new Map([[`${RID}:SCRUM-8`, 'Story eight']]));
  });

  it("a PR naming SCRUM-8 joins an existing SCRUM-5; with SCRUM-5 absent it needs its own key's prefix confirmed", () => {
    const m = { 'SCRUM-8': root('SCRUM-5', 'Epic five') };
    const joined = rolled(snapOf(pr8), m, { projects: [project('SCRUM-5')] }).r;
    expect(joined.assignments.get(2)).toEqual({
      projectId: `${RID}:SCRUM-5`,
      key: 'SCRUM-5',
      via: 'rule',
      ruleKey: `${RID}/pr`,
      index: 1,
      ownKey: 'SCRUM-8',
    });
    expect(joined.created).toEqual([]);
    const none = rolled(snapOf(pr8), m).r;
    expect(none.assignments.size).toBe(0);
    expect(none.created).toEqual([]);
    const allowed = rolled(snapOf(pr8), m, { allowPrefixes: ['SCRUM'] }).r;
    expect(allowed.assignments.get(2)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
    expect(allowed.created.map((p) => p.id)).toEqual([`${RID}:SCRUM-5`]);
    expect(allowed.summaries).toEqual(new Map([[`${RID}:SCRUM-5`, 'Epic five']]));
  });

  it("prefix confirmation checks the own key, not the root's", () => {
    const pr = tab(2, PR, 'ABC-8 fix');
    const m = { 'ABC-8': root('SCRUM-5') };
    expect(rolled(snapOf(pr), m, { allowPrefixes: ['SCRUM'] }).r.assignments.size).toBe(0);
    expect(rolled(snapOf(pr), m, { allowPrefixes: ['ABC'] }).r.assignments.get(2)?.projectId).toBe(`${RID}:SCRUM-5`);
  });

  it('Revision 4: pending: a ticket tab with no sticky membership waits where it is, ungrouped or in the group it opened in, with no timer', () => {
    const m: Record<string, WalkResult> = { 'SCRUM-8': { pending: true, need: ['SCRUM-6'] } };
    for (const groupId of [-1, 7]) {
      const held = rolled(snapOf(ticket8({ groupId })), m).r;
      expect(held.assignments.size).toBe(0);
      expect(held.created).toEqual([]);
      expect(held.sticky.size).toBe(0);
      expect(new Set(held.rollUpHeld.keys())).toEqual(new Set([1]));
      expect(held.rollUpPending).toEqual(new Set(['SCRUM-6']));
    }
    // Its PR is never held (Revision 5: its prefix is unconfirmed): with no project, it stays free.
    const withPr = rolled(snapOf(ticket8(), pr8), m).r;
    expect(new Set(withPr.rollUpHeld.keys())).toEqual(new Set([1]));
    expect(withPr.assignments.has(2)).toBe(false);
  });

  it("pending: a ticket tab its own key's project excludes is never held; it joins its next candidate at once", () => {
    // SCRUM-8's project excludes the ticket's URL (the user took the tab out of it), so its create candidate never
    // applies; a lower non-create rule names ZZZ-1 from the title, an existing project. Pending root: the tab
    // joins ZZZ-1 at once instead of waiting for a root it can never use.
    const r2: Recipe = rolling({
      ...recipe,
      rules: [
        recipe.rules[0]!,
        {
          id: 'late',
          name: 'late',
          enabled: true,
          match: { url: '*.atlassian.net/browse/*' },
          extract: { key: { from: 'title', jiraKey: {} } },
          actions: [{ assignProject: { key: '{key}' } }],
        },
      ],
    });
    const c: Config = { ...defaultConfig(), recipes: [{ id: RID, enabled: true, params: {}, source: 'builtin' }] };
    const { program: p, errors } = compileProgram(c, { [RID]: r2 });
    expect(errors).toEqual([]);
    const m: Record<string, WalkResult> = { 'SCRUM-8': { pending: true, need: ['SCRUM-6'] } };
    const out = project('SCRUM-8', { excluded: [S8] });
    const joins = rolled(snapOf(ticket8({ title: 'ZZZ-1 mentioned' })), m, {
      program: p,
      projects: [out, project('ZZZ-1')],
    }).r;
    expect(new Set(joins.rollUpHeld.keys())).toEqual(new Set());
    expect(joins.assignments.get(1)).toMatchObject({ projectId: `${RID}:ZZZ-1`, ruleKey: `${RID}/late` });
    // Nothing else resolves: it stays free, not held either.
    const free = rolled(snapOf(ticket8()), m, { projects: [out] }).r;
    expect(new Set(free.rollUpHeld.keys())).toEqual(new Set());
    expect(free.assignments.size).toBe(0);
  });

  it('Revision 5: a PR of a confirmed prefix whose root is pending queues its need and waits, held', () => {
    // Spec "PR candidates": a PR whose own key's prefix is confirmed waits like a ticket tab, never on its own key.
    const m: Record<string, WalkResult> = { 'SCRUM-8': { pending: true, need: ['SCRUM-6'] } };
    for (const o of [{ allowPrefixes: ['SCRUM'] }, { knownPrefixes: new Set(['SCRUM']) }]) {
      const { r } = rolled(snapOf(pr8), m, o);
      expect(r.rollUpPending).toEqual(new Set(['SCRUM-6']));
      expect(new Set(r.rollUpHeld.keys())).toEqual(new Set([2]));
      expect(r.assignments.has(2)).toBe(false);
      expect(r.created).toEqual([]);
    }
  });

  it('Revision 5: a PR of an unconfirmed prefix with a pending root queues nothing and is never held', () => {
    const m: Record<string, WalkResult> = { 'SCRUM-8': { pending: true, need: ['SCRUM-6'] } };
    const runs = [
      { o: {}, check: (r: ReturnType<typeof resolve>) => expect(r.assignments.size).toBe(0) },
      {
        o: { projects: [project('SCRUM-8')] },
        check: (r: ReturnType<typeof resolve>) =>
          expect(r.assignments.get(2)).toEqual({
            projectId: `${RID}:SCRUM-8`,
            key: 'SCRUM-8',
            via: 'rule',
            ruleKey: `${RID}/pr`,
            index: 1,
          }),
      },
    ];
    for (const { o, check } of runs) {
      const { r } = rolled(snapOf(pr8), m, o);
      check(r);
      expect(r.rollUpPending).toEqual(new Set());
      expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
    }
  });

  it('Revision 5: a PR whose root is unknown takes its own key at once', () => {
    const { r } = rolled(snapOf(pr8), { 'SCRUM-8': { unknown: true } }, { allowPrefixes: ['SCRUM'] });
    expect(r.created.map((p) => p.id)).toEqual([`${RID}:SCRUM-8`]);
    expect(r.assignments.get(2)).toMatchObject({ projectId: `${RID}:SCRUM-8` });
    expect(r.rollUpPending).toEqual(new Set());
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
  });

  it('Revision 5: a sticky PR whose root is pending stays in its project, never held', () => {
    const sticky: StickyMap = new Map([
      [2, { projectId: `${RID}:SCRUM-8`, url: PR, ruleKey: `${RID}/pr`, index: 1, ownKey: 'SCRUM-8' }],
    ]);
    const { r } = rolled(
      snapOf(pr8),
      { 'SCRUM-8': { pending: true, need: ['SCRUM-6'] } },
      { allowPrefixes: ['SCRUM'], projects: [project('SCRUM-8')], sticky },
    );
    expect(r.assignments.get(2)).toMatchObject({ projectId: `${RID}:SCRUM-8` });
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
  });

  it('EG-R89: a sticky PR retitled to a key whose root is pending stays where it is, then moves once (title variant)', () => {
    // SCRUM-9 rolled the PR into SCRUM-5. Retitled "SCRUM-8 …": its only candidate is SCRUM-8, kept by the fallback.
    const a = rolled(
      snapOf(tab(2, PR, 'SCRUM-9 fix login')),
      { 'SCRUM-9': root('SCRUM-5') },
      { allowPrefixes: ['SCRUM'] },
    ).r;
    expect(a.sticky.get(2)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-9' });
    const o = { allowPrefixes: ['SCRUM'], projects: a.created, sticky: a.sticky };
    const r = rolled(snapOf(pr8), { 'SCRUM-8': { pending: true, need: ['SCRUM-8'] } }, o).r;
    expect(r.assignments.get(2)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-9' });
    expect(r.created).toEqual([]);
    expect(r.rollUpPending).toEqual(new Set(['SCRUM-8']));
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
    // Jira answers: one move to SCRUM-8's root (or none when it is SCRUM-5).
    const o2 = { ...o, sticky: r.sticky };
    expect(rolled(snapOf(pr8), { 'SCRUM-8': root('SCRUM-6') }, o2).r.assignments.get(2)).toMatchObject({
      projectId: `${RID}:SCRUM-6`,
      ownKey: 'SCRUM-8',
    });
    expect(rolled(snapOf(pr8), { 'SCRUM-8': root('SCRUM-5') }, o2).r.assignments.get(2)).toMatchObject({
      projectId: `${RID}:SCRUM-5`,
      ownKey: 'SCRUM-8',
    });
  });

  it('Revision 5: a PR with a cached root joins it whatever its prefix; its stale steps are not refetched', () => {
    // KAFKA-1234 is in the cache (a ticket tab asked for it): the PR follows it, though KAFKA is no confirmed prefix.
    const pr = tab(2, PR, 'Port KAFKA-1234 to 3.x');
    const P5 = `${RID}:SCRUM-5`;
    const { r, walk } = rolled(
      snapOf(pr),
      { 'KAFKA-1234': { ...root('SCRUM-5'), need: ['KAFKA-1234'] } },
      { projects: [project('SCRUM-5')] },
    );
    expect(walk).toHaveBeenCalledWith(
      { kind: 'jira-key', id: 'KAFKA-1234' },
      ['jira.parent'],
      expect.objectContaining({ id: 2 }),
    );
    expect(r.assignments.get(2)).toMatchObject({ projectId: P5, ownKey: 'KAFKA-1234' });
    expect(r.rollUpPending).toEqual(new Set());
    // Control: a ticket tab's stale steps are queued for a refetch (R46).
    const ticket = rolled(snapOf(ticket8()), { 'SCRUM-8': { ...root('SCRUM-5'), need: ['SCRUM-6'] } }).r;
    expect(ticket.rollUpPending).toEqual(new Set(['SCRUM-6']));
  });

  it('unknown: the own key, not pending', () => {
    const { r } = rolled(snapOf(ticket8()), {});
    expect(r.assignments.get(1)).toEqual({
      projectId: `${RID}:SCRUM-8`,
      key: 'SCRUM-8',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
    });
    expect(r.rollUpPending).toEqual(new Set());
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
  });

  it('R12-CYCLE: unknown naming stale steps due a refetch: the own key, never held, and the keys are queued', () => {
    const { r } = rolled(snapOf(ticket8()), { 'SCRUM-8': { unknown: true, need: ['SCRUM-6'] } });
    expect(r.assignments.get(1)).toEqual({
      projectId: `${RID}:SCRUM-8`,
      key: 'SCRUM-8',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
    });
    expect(r.rollUpPending).toEqual(new Set(['SCRUM-6']));
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
  });

  it('an archived own key stops the roll-up: the candidate keeps its own key and the walk is not asked', () => {
    const { r, walk } = rolled(
      snapOf(ticket8()),
      { 'SCRUM-8': root('SCRUM-5') },
      { archived: new Set([`${RID}:SCRUM-8`]) },
    );
    expect(walk).not.toHaveBeenCalled();
    // Its archived project (the engine's holdArchived holds the tab out, "Archived: reopen?").
    expect(r.assignments.get(1)?.projectId).toBe(`${RID}:SCRUM-8`);
  });

  it('Review Focus 5 (EG-R2): a story whose root epic is archived is assigned to the archived epic, which holds it out', () => {
    const s6 = tab(1, 'https://acme.atlassian.net/browse/SCRUM-6', '[SCRUM-6] Story six - Jira');
    const { r } = rolled(
      snapOf(s6),
      { 'SCRUM-6': root('SCRUM-5', 'Epic five') },
      { archived: new Set([`${RID}:SCRUM-5`]) },
    );
    expect(r.assignments.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-6' });
    expect(r.assignments.get(1)?.projectId).not.toBe(`${RID}:SCRUM-6`);
  });

  it("no rollUp input, or a candidate without rollUp: today's result", () => {
    const r = resolve(snapOf(ticket8()), { program: roll });
    expect(r.assignments.get(1)).toEqual({
      projectId: `${RID}:SCRUM-8`,
      key: 'SCRUM-8',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
    });
    expect(r.rollUpPending).toEqual(new Set());
    expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
    const walk = walkOf({ 'SCRUM-8': root('SCRUM-5') });
    const plain = resolve(snapOf(ticket8()), { rollUp: { walk } });
    expect(walk).not.toHaveBeenCalled();
    expect(plain.assignments.get(1)?.projectId).toBe(`${RID}:SCRUM-8`);
  });

  it("a sticky tab in its own key's project moves to the root once the walk answers", () => {
    // The pass before the toggle (no walk) made the tab sticky in SCRUM-8.
    const { sticky } = resolve(snapOf(ticket8()), { program: roll });
    expect(sticky.get(1)?.projectId).toBe(`${RID}:SCRUM-8`);
    const { r } = rolled(
      snapOf(ticket8({ groupId: 7 })),
      { 'SCRUM-8': root('SCRUM-5') },
      { projects: [project('SCRUM-8')], sticky },
    );
    expect(r.assignments.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
    expect(r.sticky.get(1)?.projectId).toBe(`${RID}:SCRUM-5`);
  });

  it("a sticky tab in its root's project stays there while the walk is pending (no bounce to its own key)", () => {
    const a = rolled(snapOf(ticket8({ groupId: 7 })), { 'SCRUM-8': root('SCRUM-5') }).r;
    expect(a.sticky.get(1)?.projectId).toBe(`${RID}:SCRUM-5`);
    for (const groupId of [7, -1]) {
      const { r } = rolled(
        snapOf(ticket8({ groupId })),
        { 'SCRUM-8': { pending: true, need: ['SCRUM-8'] } },
        { projects: a.created, sticky: a.sticky },
      );
      expect(r.assignments.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
      expect(r.created).toEqual([]);
      expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
      expect(r.rollUpPending).toEqual(new Set(['SCRUM-8']));
    }
  });

  it("R2-CR-I1: a sticky tab in its root's project stays there while the walk is unknown", () => {
    const a = rolled(snapOf(ticket8({ groupId: 7 })), { 'SCRUM-8': root('SCRUM-5') }).r;
    expect(a.sticky.get(1)?.projectId).toBe(`${RID}:SCRUM-5`);
    // The walk can no longer be answered (the connection removed), or a cycle names stale steps due a refetch.
    for (const answer of [{ unknown: true }, { unknown: true, need: ['SCRUM-8'] }] as WalkResult[]) {
      const { r } = rolled(
        snapOf(ticket8({ groupId: 7 })),
        { 'SCRUM-8': answer },
        { projects: a.created, sticky: a.sticky },
      );
      expect(r.assignments.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
      expect(r.created).toEqual([]);
      expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
      expect(r.rollUpPending).toEqual(new Set('need' in answer ? answer.need : []));
    }
  });

  it('R4-ARCHIVED (EG-R22): turning grouping on keeps a sticky story tab in its own project when its epic is archived, cached or not', () => {
    const s6 = tab(1, 'https://acme.atlassian.net/browse/SCRUM-6', '[SCRUM-6] Story six - Jira', { groupId: 7 });
    // Before the toggle: the rule without rollUp made the tab sticky in SCRUM-6.
    const before = resolve(snapOf(s6));
    expect(before.sticky.get(1)?.projectId).toBe(`${RID}:SCRUM-6`);
    const o = { projects: [project('SCRUM-6')], sticky: before.sticky, archived: new Set([`${RID}:SCRUM-5`]) };
    // Warm cache: the walk answers the archived epic at once (the rule's signature changed with rollUp).
    const warm = rolled(snapOf(s6), { 'SCRUM-6': root('SCRUM-5', 'Epic five') }, o).r;
    expect(warm.assignments.get(1)).toEqual({
      projectId: `${RID}:SCRUM-6`,
      key: 'SCRUM-6',
      via: 'rule',
      ruleKey: `${RID}/ticket`,
      index: 0,
    });
    expect(warm.created).toEqual([]);
    expect(warm.sticky.get(1)?.projectId).toBe(`${RID}:SCRUM-6`);
    // Control: cold cache (pending) keeps it, and so does the next pass once the walk answers.
    const cold = rolled(snapOf(s6), { 'SCRUM-6': { pending: true, need: ['SCRUM-6'] } }, o).r;
    expect(cold.assignments.get(1)?.projectId).toBe(`${RID}:SCRUM-6`);
    const next = rolled(snapOf(s6), { 'SCRUM-6': root('SCRUM-5') }, { ...o, sticky: cold.sticky }).r;
    expect(next.assignments.get(1)?.projectId).toBe(`${RID}:SCRUM-6`);
    // The epic unarchived: the tab moves to it (the roll-up resumes).
    const back = rolled(
      snapOf(s6),
      { 'SCRUM-6': root('SCRUM-5') },
      { projects: [project('SCRUM-6')], sticky: warm.sticky },
    ).r;
    expect(back.assignments.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-6' });
  });

  it('R9-ARCHIVEDMOVE: a rolled story kept in its epic by the fallback keeps the ownKey that rolled it in', () => {
    // SCRUM-8 is sticky in epic SCRUM-5 (ownKey SCRUM-8).
    const a = rolled(snapOf(ticket8({ groupId: 7 })), { 'SCRUM-8': root('SCRUM-5') }).r;
    expect(a.sticky.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
    const o = { projects: [...a.created], sticky: a.sticky };
    const kept = (r: ReturnType<typeof resolve>): void => {
      expect(r.assignments.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
      expect(r.sticky.get(1)).toMatchObject({ projectId: `${RID}:SCRUM-5`, ownKey: 'SCRUM-8' });
      expect(r.created).toEqual([]);
    };
    // The story moved to epic SCRUM-9, whose project is archived: it stays in SCRUM-5 (EG-R22), still as SCRUM-8.
    kept(
      rolled(
        snapOf(ticket8({ groupId: 7 })),
        { 'SCRUM-8': root('SCRUM-9') },
        { ...o, archived: new Set([`${RID}:SCRUM-9`]) },
      ).r,
    );
    // ... or SCRUM-9's project excludes the tab's URL (the user took it out).
    kept(
      rolled(
        snapOf(ticket8({ groupId: 7 })),
        { 'SCRUM-8': root('SCRUM-9') },
        { ...o, projects: [...a.created, project('SCRUM-9', { excluded: [a.sticky.get(1)!.url] })] },
      ).r,
    );
    // ... or the story left every epic and its own project is archived.
    kept(
      rolled(
        snapOf(ticket8({ groupId: 7 })),
        { 'SCRUM-8': root('SCRUM-8') },
        { ...o, archived: new Set([`${RID}:SCRUM-8`]) },
      ).r,
    );
    // A second pass from the kept sticky entry still keeps it (the ownKey sticks).
    const once = rolled(
      snapOf(ticket8({ groupId: 7 })),
      { 'SCRUM-8': root('SCRUM-9') },
      { ...o, archived: new Set([`${RID}:SCRUM-9`]) },
    ).r;
    kept(
      rolled(
        snapOf(ticket8({ groupId: 7 })),
        { 'SCRUM-8': root('SCRUM-9') },
        { ...o, sticky: once.sticky, archived: new Set([`${RID}:SCRUM-9`]) },
      ).r,
    );
    // Control: SCRUM-9 unarchived, the story moves to it.
    expect(
      rolled(snapOf(ticket8({ groupId: 7 })), { 'SCRUM-8': root('SCRUM-9') }, o).r.assignments.get(1),
    ).toMatchObject({ projectId: `${RID}:SCRUM-9`, ownKey: 'SCRUM-8' });
  });

  describe('either variant (title key, else branch key)', () => {
    const JT = 'jira-ticket-either';
    const either = ((): Program => {
      const c: Config = {
        ...defaultConfig(),
        recipes: defaultConfig().recipes.map((r) => ({ ...r, enabled: r.id === JT })),
      };
      const b = builtinRecipes();
      const { program: p, errors } = compileProgram(c, { ...b, [JT]: rolling(b[JT]!) });
      expect(errors).toEqual([]);
      return p;
    })();
    const facts = (id: number): Partial<TabFacts> =>
      id !== 2
        ? {}
        : ({
            source: Object.fromEntries(
              either.rules
                .filter((r) => r.rule.source?.query === 'github.pull_request')
                .map((r) => [
                  r.key,
                  {
                    data: pickFields(
                      { headRefName: 'feature/scrum-9-login', state: 'open' } as never,
                      r.rule.source!.fields,
                    ),
                  },
                ]),
            ),
          } as Partial<TabFacts>);
    const run = (title: string, m: Record<string, WalkResult>) => {
      const walk = walkOf(m);
      return resolve(snapOf(tab(2, 'https://github.com/acme/api/pull/5', title)), {
        program: either,
        facts,
        allowPrefixes: ['SCRUM'],
        rollUp: { walk },
      });
    };

    it("Revision 5: title key pending with a confirmed prefix, branch key rolled: the PR waits for the title key's root", () => {
      const m: Record<string, WalkResult> = {
        'SCRUM-8': { pending: true, need: ['SCRUM-8'] },
        'SCRUM-9': root('SCRUM-5'),
      };
      const r = run('SCRUM-8 fix login', m);
      expect(r.assignments.has(2)).toBe(false);
      expect(new Set(r.rollUpHeld.keys())).toEqual(new Set([2]));
      expect(r.rollUpPending).toEqual(new Set(['SCRUM-8']));
    });

    it('an unanswered title key that cannot resolve passes to the branch key', () => {
      // ABC-8 (title) has no answer and its prefix is unconfirmed, so it cannot resolve on its own key: the branch's
      // SCRUM-9 resolves, rolled up to SCRUM-5. Nothing is queued or held for an unconfirmed prefix (Revision 5).
      const r = run('ABC-8 fix login', { 'ABC-8': { pending: true, need: ['ABC-8'] }, 'SCRUM-9': root('SCRUM-5') });
      expect(r.assignments.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-5`, key: 'SCRUM-5', ownKey: 'SCRUM-9' });
      expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
      expect(r.rollUpPending).toEqual(new Set());
    });

    it('R8-PRKEY: a sticky PR keeps the branch key that rolled it as its ownKey, never an unresolved title key', () => {
      const pr = (groupId = -1) => tab(2, 'https://github.com/acme/api/pull/5', 'OPS-77 follow-up', { groupId });
      const go = (m: Record<string, WalkResult>, o: Partial<ResolveInput> = {}) =>
        resolve(snapOf(pr(7)), { program: either, facts, allowPrefixes: ['SCRUM'], rollUp: { walk: walkOf(m) }, ...o });
      // Pass 1: OPS-77 (title) has no answer yet and OPS is unconfirmed; the branch's SCRUM-9 rolls the tab into SCRUM-5.
      const a = go({ 'OPS-77': { pending: true, need: ['OPS-77'] }, 'SCRUM-9': root('SCRUM-5') });
      expect(a.assignments.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-5`, ownKey: 'SCRUM-9' });
      // Pass 2..: OPS-77 pending, failed, or retryable; SCRUM-9 still rolled, or its own walk failed too (EG-R36).
      for (const ops of [
        { pending: true, need: ['OPS-77'] },
        { unknown: true },
        { unknown: true, need: ['OPS-77'] },
      ] as WalkResult[]) {
        for (const s9 of [root('SCRUM-5'), { unknown: true }] as WalkResult[]) {
          const r = go({ 'OPS-77': ops, 'SCRUM-9': s9 }, { projects: a.created, sticky: a.sticky });
          // Stays in SCRUM-5 (no bounce), credited to SCRUM-9: OPS-77 is never the project's key.
          expect(r.assignments.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-5`, ownKey: 'SCRUM-9' });
          expect(r.created).toEqual([]);
        }
      }
    });
    describe('EG-R89: a sticky PR whose higher-ranked title key waits on a pending root stays where it is', () => {
      const pr = (title: string) => tab(2, 'https://github.com/acme/api/pull/5', title, { groupId: 7 });
      const go = (title: string, m: Record<string, WalkResult>, o: Partial<ResolveInput> = {}) =>
        resolve(snapOf(pr(title)), { program: either, facts, rollUp: { walk: walkOf(m) }, ...o });
      const stays = (r: ReturnType<typeof resolve>): void => {
        expect(r.assignments.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-5`, ownKey: 'SCRUM-9' });
        expect(r.created).toEqual([]);
        expect(r.rollUpPending).toEqual(new Set(['SCRUM-8']));
        expect(new Set(r.rollUpHeld.keys())).toEqual(new Set());
      };
      const pending: Record<string, WalkResult> = {
        'SCRUM-8': { pending: true, need: ['SCRUM-8'] },
        'SCRUM-9': root('SCRUM-5'),
      };

      it('retitled to SCRUM-8, its root pending: stays in SCRUM-5, then moves once', () => {
        const a = go('Login fix', { 'SCRUM-9': root('SCRUM-5') }, { allowPrefixes: ['SCRUM'] });
        expect(a.sticky.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-5`, ownKey: 'SCRUM-9' });
        const o = { allowPrefixes: ['SCRUM'], projects: a.created, sticky: a.sticky };
        const r = go('SCRUM-8 fix login', pending, o);
        stays(r);
        const done = go(
          'SCRUM-8 fix login',
          { 'SCRUM-8': root('SCRUM-6'), 'SCRUM-9': root('SCRUM-5') },
          { ...o, sticky: r.sticky },
        );
        expect(done.assignments.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-6`, ownKey: 'SCRUM-8' });
      });

      it('SCRUM confirmed after it joined by the branch key: stays in SCRUM-5 while SCRUM-8 is pending', () => {
        const a = go('SCRUM-8 fix login', pending, {
          projects: [project('SCRUM-5', { id: `${JT}:SCRUM-5`, recipeId: JT })],
        });
        expect(a.sticky.get(2)).toMatchObject({ projectId: `${JT}:SCRUM-5`, ownKey: 'SCRUM-9' });
        stays(
          go('SCRUM-8 fix login', pending, {
            knownPrefixes: new Set(['SCRUM']),
            projects: [project('SCRUM-5', { id: `${JT}:SCRUM-5`, recipeId: JT })],
            sticky: a.sticky,
          }),
        );
      });
    });
  });
});

describe('projectKeyFor', () => {
  const c = {
    key: 'SCRUM-8',
    ruleKey: `${RID}/ticket`,
    index: 0,
    create: true,
    rollUp: { kind: 'jira-key' as const, via: ['jira.parent'] },
  };
  const rootOf = (id: string, summary?: string) => (): WalkResult => ({
    root: { kind: 'jira-key', id },
    path: [],
    via: [],
    ...(summary !== undefined && { summary }),
  });
  it("rolled, pending (with the walk's need), unknown, own", () => {
    expect(projectKeyFor(c, RID, { walk: rootOf('SCRUM-5', 'Epic') })).toEqual({
      key: 'SCRUM-5',
      summary: 'Epic',
      state: 'rolled',
    });
    expect(projectKeyFor(c, RID, { walk: () => ({ pending: true, need: ['SCRUM-6'] }) })).toEqual({
      key: 'SCRUM-8',
      state: 'pending',
      need: ['SCRUM-6'],
    });
    expect(projectKeyFor(c, RID, { walk: () => ({ unknown: true }) })).toEqual({ key: 'SCRUM-8', state: 'unknown' });
    expect(projectKeyFor(c, RID, { walk: () => ({ unknown: true, need: ['SCRUM-6'] }) })).toEqual({
      key: 'SCRUM-8',
      state: 'unknown',
      need: ['SCRUM-6'],
    });
    expect(projectKeyFor(c, RID, {})).toEqual({ key: 'SCRUM-8', state: 'own' });
    const plain = { key: c.key, ruleKey: c.ruleKey, index: c.index, create: c.create };
    expect(projectKeyFor(plain, RID, { walk: rootOf('SCRUM-5') })).toEqual({ key: 'SCRUM-8', state: 'own' });
  });
  it('R3-REPARENT: a root walk naming stale steps passes its need on, state unchanged (own or rolled: never held)', () => {
    const stale = (id: string) => (): WalkResult => ({
      root: { kind: 'jira-key', id },
      path: [],
      via: [],
      need: ['SCRUM-6'],
    });
    expect(projectKeyFor(c, RID, { walk: stale('SCRUM-5') })).toEqual({
      key: 'SCRUM-5',
      state: 'rolled',
      need: ['SCRUM-6'],
    });
    expect(projectKeyFor(c, RID, { walk: stale('SCRUM-8') })).toEqual({
      key: 'SCRUM-8',
      state: 'own',
      need: ['SCRUM-6'],
    });
  });
  it('an archived own project stops the roll-up', () => {
    const walk = vi.fn(rootOf('SCRUM-5'));
    expect(projectKeyFor(c, RID, { walk, archived: new Set([`${RID}:SCRUM-8`]) })).toEqual({
      key: 'SCRUM-8',
      state: 'own',
    });
    expect(walk).not.toHaveBeenCalled();
  });
});
