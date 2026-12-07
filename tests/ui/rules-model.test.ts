import { describe, it, expect } from 'vitest';
import { reorderRules, addRule, updateRule, removeRule, orderedUserRules } from '../../src/ui/rules/crud';
import { addSampleRule, RULE_SAMPLES } from '../../src/ui/rules/samples';
import {
  liveErrors,
  previewMatches,
  patternError,
  configPatternErrors,
  errorsForPath,
} from '../../src/ui/rules/patterns';
import { ruleRows } from '../../src/ui/rules/rows';
import { customizeRule, setRecipeRuleOn } from '../../src/ui/rules/customize';
import { formRule, ruleForm } from '../../src/ui/rules/form';
import { addNewRule, groupRuleChoices } from '../../src/ui/rules/new-rule';
import { defaultConfig } from '../../src/core/config/defaults';
import { validateConfig } from '../../src/core/config/schema';
import type { Config, GroupRule, Rule, TabSnap } from '../../src/core/types';
import type { Recipe } from '../../src/core/lang/types';
import { withGroupRules } from '../helpers/config';
import { compileProgram } from '../../src/core/lang/compile';
import { evaluateTab } from '../../src/core/lang/evaluate';
import { builtinRecipes } from '../../src/recipes/load';
import { withRecipe } from '../../src/ui/recipes-model';
import Ajv from 'ajv';
import ruleSchema from '../../src/core/lang/rule.schema.json';
import recipeSchema from '../../src/core/lang/recipe.schema.json';
import recipeRuleSchema from '../../src/core/lang/recipe-rule.schema.generated.json';
import configSchema from '../../src/core/config/config.schema.json';

const rule = (id: string, url: string | string[] = 'a.com/*'): GroupRule => ({
  id,
  name: id,
  enabled: true,
  match: { url },
  group: { title: id, color: 'blue' },
});
const cfg = (...ids: string[]): Config => withGroupRules(ids.map((i) => rule(i)));
const shownIds = (c: Config) => orderedUserRules(c).map((x) => x.id);
const tab = (id: number, url: string): TabSnap => ({
  id,
  windowId: 1,
  index: id,
  url,
  title: '',
  pinned: false,
  groupId: -1,
  incognito: false,
  discarded: false,
  active: false,
  audible: false,
});

describe('rules-model', () => {
  it('reorderRules moves a rule by editing order only, keeps ids, does not mutate', () => {
    const c = cfg('a', 'b', 'c');
    const r = reorderRules(c, 0, 2);
    expect(r.order).toEqual(['user/b', 'user/c', 'user/a']);
    expect(shownIds(r)).toEqual(['b', 'c', 'a']);
    expect(r.rules).toBe(c.rules);
    expect(c.order).toEqual(['user/a', 'user/b', 'user/c']);
    expect(reorderRules(c, 1, 9)).toBe(c);
    expect(reorderRules(c, 1, 1)).toBe(c);
  });

  it('reorderRules keeps recipe keys in place and appends user rules missing from order', () => {
    const c = { ...cfg('a', 'b', 'c'), order: ['user/a', 'github-prs/pr', 'user/b'] };
    expect(shownIds(c)).toEqual(['a', 'b', 'c']);
    expect(reorderRules(c, 2, 0).order).toEqual(['user/c', 'github-prs/pr', 'user/a', 'user/b']);
    expect(validateConfig(reorderRules(c, 2, 0)).ok).toBe(true);
  });

  it('addRule produces a valid config with a generated id', () => {
    const r = addRule(defaultConfig());
    expect(r.rules).toHaveLength(1);
    expect(r.rules[0]!.id).toMatch(/\S/);
    expect(r.order).toEqual([`user/${r.rules[0]!.id}`]);
    expect(validateConfig(r).ok).toBe(true);
    const r2 = addRule(r, { name: 'X' });
    expect(r2.rules[1]!.name).toBe('X');
    expect(r2.rules[1]!.id).not.toBe(r2.rules[0]!.id);
    expect(validateConfig(r2).ok).toBe(true);
  });

  it('updateRule patches by id and removeRule deletes', () => {
    const c = cfg('a', 'b');
    expect(updateRule(c, 'b', { enabled: false }).rules[1]!.enabled).toBe(false);
    expect(formRule(updateRule(c, 'b', { strict: false, dedupe: 'ask' }).rules[1]!)).toMatchObject({
      strict: false,
      dedupe: 'ask',
    });
    expect(
      formRule(updateRule(updateRule(c, 'b', { dedupe: 'ask' }), 'b', { dedupe: undefined }).rules[1]!)!.dedupe,
    ).toBeUndefined();
    expect(updateRule(c, 'zz', { enabled: false })).toBe(c);
    const removed = removeRule(c, 'a');
    expect(removed.rules.map((x) => x.id)).toEqual(['b']);
    expect(removed.order).toEqual(['user/b']);
  });

  it('rules the form cannot express are not editable through updateRule', () => {
    const c = {
      ...defaultConfig(),
      rules: [{ id: 'x', name: 'X', enabled: true, match: { title: '*a*' }, actions: [{ close: {} }] }],
      order: ['user/x'],
    } as Config;
    expect(formRule(c.rules[0]!)).toBeNull();
    expect(updateRule(c, 'x', { enabled: false })).toBe(c);
  });

  it('previewMatches returns only matching tabs', () => {
    const tabs = [
      tab(1, 'https://github.com/acme/x'),
      tab(2, 'https://github.com/other/y'),
      tab(3, 'https://github.com/acme/z'),
    ];
    expect(previewMatches(rule('r', 'github.com/acme/*'), tabs).map((t) => t.id)).toEqual([1, 3]);
    expect(previewMatches(rule('r', ['github.com/other/*', 'nomatch.test/*']), tabs).map((t) => t.id)).toEqual([2]);
  });

  it('previewMatches also requires the title pattern, and no URL patterns match any URL', () => {
    const titled = (id: number, url: string, title: string): TabSnap => ({ ...tab(id, url), title });
    const tabs = [
      titled(1, 'https://github.com/x', 'PR - App'),
      titled(2, 'https://a.com/', 'Docs - App'),
      titled(3, 'https://github.com/y', 'Plain'),
    ];
    expect(previewMatches(rule('r', ''), tabs, '* - App').map((t) => t.id)).toEqual([1, 2]);
    expect(previewMatches(rule('r', 'github.com/*'), tabs, '* - App').map((t) => t.id)).toEqual([1]);
    expect(previewMatches(rule('r', ''), tabs).map((t) => t.id)).toEqual([]);
    expect(previewMatches(rule('r', ''), tabs, '/(/')).toEqual([]);
    expect(previewMatches(rule('r', '/(/'), tabs, '* - App')).toEqual([]);
  });

  it('previewMatches matches as the engine: an empty URL list matches nothing, and a loading tab by its pending URL', () => {
    const titled = (id: number, url: string, title: string): TabSnap => ({ ...tab(id, url), title });
    const tabs = [titled(1, 'https://github.com/x', 'PR - App'), titled(2, 'https://a.com/', 'Docs - App')];
    // YAML-only {all: [{url: []}, {title}]}: the form shows url [] and the engine matches no tab.
    expect(previewMatches(rule('r', []), tabs, '* - App')).toEqual([]);
    const loading: TabSnap = { ...tab(3, 'https://a.com/'), pendingUrl: 'https://github.com/acme/x' };
    expect(previewMatches(rule('r', 'github.com/*'), [loading]).map((t) => t.id)).toEqual([3]);
    expect(previewMatches(rule('r', 'a.com/*'), [loading])).toEqual([]);
  });

  it('previewMatches tolerates invalid patterns', () => {
    expect(previewMatches(rule('r', '/(/'), [tab(1, 'https://a.com/')])).toEqual([]);
  });

  it('patternError reports compile errors', () => {
    expect(patternError('/(/')).toMatch(/invalid regex/);
    expect(patternError('a.com/*')).toBeUndefined();
  });

  it('configPatternErrors covers rules and dedupe lists', () => {
    const c = cfg('a');
    expect(configPatternErrors(c)).toEqual([]);
    c.rules[0]!.match = { url: ['ok.com/*', '/(/'] };
    c.dedupe.allowDuplicates = ['/(/'];
    expect(configPatternErrors(c).map((e) => e.path)).toEqual(['/rules/0/match/url/1', '/dedupe/allowDuplicates/0']);
  });

  it('configPatternErrors checks the T18 override patterns', () => {
    const c = cfg('a');
    c.dedupe.fragmentOverrides = [
      { pattern: 'a.com/*', keepFragment: true },
      { pattern: '/(/', keepFragment: false },
    ];
    c.dedupe.titleOverrides = [
      { pattern: '', matchTitle: true },
      { pattern: 'x'.repeat(501), matchTitle: true },
    ];
    expect(configPatternErrors(c).map((e) => e.path)).toEqual([
      '/dedupe/fragmentOverrides/1/pattern',
      '/dedupe/titleOverrides/0/pattern',
      '/dedupe/titleOverrides/1/pattern',
    ]);
  });

  it('errorsForPath matches server errors by path prefix', () => {
    const errs = ['/rules/2/actions/0/group/color must be equal', '/dedupe/mode bad', 'duplicate rule id: x'];
    expect(errorsForPath(errs, '/rules/2/actions/0/group/color')).toEqual(['must be equal']);
    expect(errorsForPath(errs, '/rules/2')).toEqual(['actions/0/group/color must be equal']);
    expect(errorsForPath(errs, '/rules/1')).toEqual([]);
  });
});

describe('unclaimedErrors', () => {
  it('keeps only errors no field shows', async () => {
    const { unclaimedErrors } = await import('../../src/ui/rules/patterns');
    expect(
      unclaimedErrors([
        '/rules/2/actions/0/group/color bad',
        '/rules/0/actions/1/dedupe/mode bad',
        '/ must have x',
        '/rules/1/id duplicate rule id: x',
        '/dedupe/mode bad',
      ]),
    ).toEqual(['/ must have x', '/rules/1/id duplicate rule id: x']);
  });

  it('claims the T15 form fields too: dryRun, title / all[url, title] match, close', async () => {
    const { unclaimedErrors } = await import('../../src/ui/rules/patterns');
    expect(
      unclaimedErrors([
        '/rules/0/dryRun bad',
        '/rules/0/match/title bad',
        '/rules/0/match/all/0/url/1 bad',
        '/rules/0/match/all/1/title bad',
        '/rules/0/actions/1/close/after bad',
        '/rules/0/actions/1/close bad',
        '/rules/0/match/any/0/url bad',
      ]),
    ).toEqual(['/rules/0/match/any/0/url bad']);
  });

  it('claims the T18 dedupe fields; urlTransforms (not editable on the form) stays unclaimed', async () => {
    const { unclaimedErrors } = await import('../../src/ui/rules/patterns');
    expect(
      unclaimedErrors([
        '/dedupe/matchTitle bad',
        '/dedupe/fragmentOverrides/0/pattern bad',
        '/dedupe/titleOverrides/1/matchTitle bad',
        '/dedupe/urlTransforms/0/pattern regex too long',
      ]),
    ).toEqual(['/dedupe/urlTransforms/0/pattern regex too long']);
  });
});

describe('rules-model: YAML (M2 T15)', () => {
  it('yamlToRule(ruleToYaml(r)) round-trips every built-in rule (param defaults substituted)', async () => {
    const { ruleRows } = await import('../../src/ui/rules/rows');
    const { ruleToYaml, yamlToRule } = await import('../../src/ui/rules/yaml');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = { ...defaultConfig(), recipes: defaultConfig().recipes.map((r) => ({ ...r, enabled: true })) };
    const rows = ruleRows(c, builtinRecipes()).filter((r) => r.kind === 'recipe');
    expect(rows.map((r) => r.key)).toEqual([
      'github-prs/group-by-repo',
      'finished/oauth-callback',
      'finished/meet-ended',
      'finished/redirect',
      'merged-prs/pr-state',
      'merged-prs/auto-close-merged',
      ...['title', 'branch', 'either'].flatMap((v) => [`jira-ticket-${v}/ticket`, `jira-ticket-${v}/pr`]),
      'github-issue/issue',
      'github-issue/pr',
    ]);
    // Recipe rows are read-only, and a user rule refuses rollUp (EG-R20), so the round-trip leaves a recipe rule's rollUp out.
    const noRollUp = (rule: (typeof rows)[number]['rule']) => ({
      ...rule,
      actions: rule.actions.map((a) => {
        if (!('assignProject' in a)) return a;
        const rest = { ...a.assignProject };
        delete rest.rollUp;
        return { assignProject: rest };
      }),
    });
    for (const row of rows) {
      const rule = noRollUp(row.rule);
      expect(yamlToRule(ruleToYaml(rule))).toEqual({ ok: true, rule });
    }
  });

  it('round-trips a user rule', async () => {
    const { ruleToYaml, yamlToRule } = await import('../../src/ui/rules/yaml');
    const r = cfg('a').rules[0]!;
    expect(yamlToRule(ruleToYaml(r))).toEqual({ ok: true, rule: r });
  });

  it('maps a schema error to its line: actions: [{ eval: x }] on line 4 → line 4', async () => {
    const { yamlToRule } = await import('../../src/ui/rules/yaml');
    const r = yamlToRule("id: x\nname: X\nenabled: true\nactions: [{ eval: x }]\nmatch: { url: 'a.com/*' }\n");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]!.line).toBe(4);
    expect(r.errors[0]!.message).toMatch(/eval/);
  });

  it("an unknown top-level key points at that key's line; a bad color at the color line", async () => {
    const { yamlToRule } = await import('../../src/ui/rules/yaml');
    const r = yamlToRule(
      'id: x\nname: X\nenabled: true\nmatch:\n  url: a.com/*\nbogus: 1\nactions:\n  - group:\n      title: A\n      color: blue\n',
    );
    expect(!r.ok && r.errors.map((e) => e.line)).toEqual([6]);
    const c = yamlToRule(
      'id: x\nname: X\nenabled: true\nmatch:\n  url: a.com/*\nactions:\n  - group:\n      title: A\n      color: nope\n',
    );
    expect(!c.ok && c.errors.map((e) => e.line)).toEqual([9]);
  });

  it('reports YAML syntax errors with their line, and a non-mapping document', async () => {
    const { yamlToRule } = await import('../../src/ui/rules/yaml');
    const r = yamlToRule('id: x\nname: [unclosed\n');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]!.line).toBeGreaterThanOrEqual(2);
    expect(yamlToRule('- a\n- b\n')).toEqual({
      ok: false,
      errors: [{ line: 1, message: 'A rule must be a mapping (id, name, enabled, match, actions)' }],
    });
  });

  it('runs the post-checks (pattern compile) too', async () => {
    const { yamlToRule } = await import('../../src/ui/rules/yaml');
    const r = yamlToRule(
      "id: x\nname: X\nenabled: true\nmatch:\n  url: '/(/'\nactions:\n  - group: { title: A, color: blue }\n",
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatchObject({ line: 5 });
  });
});

describe('rules-model: order across user and recipe rules (M2 T15)', () => {
  it('reorder moves a recipe key above a user key (operates on order)', async () => {
    const { reorder, ruleRows } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const base = {
      ...cfg('a', 'b'),
      recipes: defaultConfig().recipes.map((r) => ({ ...r, enabled: r.id === 'finished' || r.enabled })),
    };
    const keys = (c: Config) => ruleRows(c, builtinRecipes()).map((r) => r.key);
    expect(keys(base)).toEqual([
      'user/a',
      'user/b',
      'github-prs/group-by-repo',
      'finished/oauth-callback',
      'finished/meet-ended',
      'finished/redirect',
    ]);
    const moved = reorder(base, 'finished/oauth-callback', 0, builtinRecipes());
    expect(keys(moved)).toEqual([
      'finished/oauth-callback',
      'user/a',
      'user/b',
      'github-prs/group-by-repo',
      'finished/meet-ended',
      'finished/redirect',
    ]);
    expect(moved.order[0]).toBe('finished/oauth-callback');
    expect(moved.rules).toBe(base.rules);
    expect(validateConfig(moved).ok).toBe(true);
    expect(reorder(base, 'nope/x', 0, builtinRecipes())).toBe(base);
    expect(reorder(base, 'user/a', 0, builtinRecipes())).toBe(base);
  });

  it('reorder keeps order entries it does not show (disabled recipes) in place', async () => {
    const { reorder } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = { ...cfg('a', 'b'), order: ['user/a', 'finished/redirect', 'user/b'] };
    expect(reorder(c, 'user/b', 0, builtinRecipes()).order.slice(0, 3)).toEqual([
      'user/b',
      'finished/redirect',
      'user/a',
    ]);
  });

  it('ruleRows lists recipe rules of enabled recipes with params substituted, locked', async () => {
    const { ruleRows } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = {
      ...defaultConfig(),
      recipes: defaultConfig().recipes.map((r) =>
        r.id === 'finished' ? { ...r, enabled: true, params: { delay: '9s' } } : r,
      ),
    };
    const row = ruleRows(c, builtinRecipes()).find((r) => r.key === 'finished/oauth-callback')!;
    expect(row).toMatchObject({ kind: 'recipe', recipeId: 'finished', recipeName: 'Finished' });
    expect(row.rule.actions).toEqual([{ close: { after: '9s', mode: 'auto' } }]);
    expect(Array.isArray((row.rule.match as { url: string[] }).url)).toBe(true);
  });

  it('customizeRule copies a recipe rule into a user rule placed just above it, with a non-colliding id', async () => {
    const { ruleRows } = await import('../../src/ui/rules/rows');
    const { customizeRule } = await import('../../src/ui/rules/customize');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = { ...defaultConfig(), recipes: defaultConfig().recipes.map((r) => ({ ...r, enabled: true })) };
    const once = customizeRule(c, 'finished/meet-ended', builtinRecipes());
    const r = once.rules[0]!;
    expect(r.id).toBe('finished-meet-ended');
    expect(r).not.toHaveProperty('needs'); // user rules declare no needs (R44)
    expect(r.name).toBe('Close Meet tabs after the call ends (custom)');
    const keys = ruleRows(once, builtinRecipes()).map((x) => x.key);
    expect(keys.indexOf('user/finished-meet-ended')).toBe(keys.indexOf('finished/meet-ended') - 1);
    expect(validateConfig(once).ok).toBe(true);
    expect(customizeRule(c, 'user/zz', builtinRecipes())).toBe(c);
  });

  it('customizing again never adds a second copy: the existing one is found (also an older -N duplicate)', async () => {
    const { customizeRule, customizedCopy } = await import('../../src/ui/rules/customize');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = { ...defaultConfig(), recipes: defaultConfig().recipes.map((r) => ({ ...r, enabled: true })) };
    expect(customizedCopy(c, 'finished/meet-ended', builtinRecipes())).toBeUndefined();
    const once = customizeRule(c, 'finished/meet-ended', builtinRecipes());
    expect(customizeRule(once, 'finished/meet-ended', builtinRecipes())).toBe(once);
    expect(customizedCopy(once, 'finished/meet-ended')?.id).toBe('finished-meet-ended');
    const older = { ...c, rules: [{ ...once.rules[0]!, id: 'finished-meet-ended-2' }] };
    expect(customizedCopy(older, 'finished/meet-ended')?.id).toBe('finished-meet-ended-2');
    expect(customizedCopy(once, 'finished/oauth-callback')).toBeUndefined();
    expect(customizedCopy(once, 'user/finished-meet-ended')).toBeUndefined();
  });

  it('a user rule that only shares the copy id (another name) is not a copy: Customize still makes one', async () => {
    const { customizeRule, customizedCopy } = await import('../../src/ui/rules/customize');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const mine: Rule = {
      id: 'github-prs-group-by-repo',
      name: 'My thing',
      enabled: true,
      match: { url: 'x.com/*' },
      actions: [],
    };
    const c = { ...defaultConfig(), rules: [mine], order: ['user/github-prs-group-by-repo'] };
    expect(customizedCopy(c, 'github-prs/group-by-repo', builtinRecipes())).toBeUndefined();
    const next = customizeRule(c, 'github-prs/group-by-repo', builtinRecipes());
    expect(next.rules.map((r) => r.id)).toEqual(['github-prs-group-by-repo', 'github-prs-group-by-repo-2']);
    expect(customizedCopy(next, 'github-prs/group-by-repo', builtinRecipes())?.id).toBe('github-prs-group-by-repo-2');
  });
});

describe('rules-model: Customize never writes assignProject.rollUp (Jira epic grouping, Review Focus 2)', () => {
  /** The synced-config check of a build before rollUp: rule.schema.json without it, compiled with ajv. */
  const olderValidate = () => {
    const rule = JSON.parse(JSON.stringify(ruleSchema)) as {
      $defs: { action: { oneOf: { properties: Record<string, { properties: Record<string, unknown> }> }[] } };
    };
    const assign = rule.$defs.action.oneOf.find((a) => 'assignProject' in a.properties)!.properties.assignProject!;
    expect(assign.properties).toHaveProperty('rollUp');
    delete assign.properties.rollUp;
    const ajv = new Ajv({ allErrors: true, unicode: false });
    for (const s of [rule, recipeSchema, recipeRuleSchema, configSchema]) ajv.addSchema(s);
    return ajv.getSchema('https://schemas.tabchef.invalid/config.json')!;
  };
  /** The built-in jira-ticket-title with its ticket rule rolling up under a groupByEpic param (as Task 8 adds). */
  const builtins = (): Record<string, Recipe> => {
    const b = builtinRecipes();
    const t = JSON.parse(JSON.stringify(b['jira-ticket-title'])) as Recipe;
    t.params = { ...t.params, groupByEpic: { type: 'boolean', default: false, label: 'Group by epic' } };
    for (const a of t.rules.find((r) => r.id === 'ticket')!.actions) {
      if ('assignProject' in a) a.assignProject.rollUp = { when: '{params.groupByEpic}' as unknown as boolean };
    }
    return { ...b, 'jira-ticket-title': t };
  };

  it('the copy of jira-ticket-title/ticket with groupByEpic on has no rollUp, and an older build accepts the config', () => {
    const b = builtins();
    const base = defaultConfig();
    const c: Config = {
      ...base,
      recipes: base.recipes.map((r) =>
        r.id === 'jira-ticket-title' ? { ...r, enabled: true, params: { groupByEpic: true } } : r,
      ),
    };
    expect(compileProgram(c, b).program.rollUp).toEqual({ 'jira-ticket-title': { kind: 'jira-key' } }); // the recipe rule does roll up
    const out = customizeRule(c, 'jira-ticket-title/ticket', b);
    const copy = out.rules.find((r) => r.id === 'jira-ticket-title-ticket')!;
    const assigns = copy.actions.filter((a) => 'assignProject' in a);
    expect(assigns).toHaveLength(1);
    for (const a of assigns) expect(a.assignProject).not.toHaveProperty('rollUp');
    expect(validateConfig(out).ok).toBe(true);
    const older = olderValidate();
    expect(older(out), JSON.stringify(older.errors)).toBe(true);
    // The check has teeth: the same config with the rollUp put back is rejected by the older build.
    const withRollUp = {
      ...out,
      rules: out.rules.map((r) =>
        r === copy
          ? {
              ...r,
              actions: r.actions.map((a) =>
                'assignProject' in a ? { assignProject: { ...a.assignProject, rollUp: { when: true } } } : a,
              ),
            }
          : r,
      ),
    };
    expect(older(withRollUp)).toBe(false);
  });
  it('T4-I1 repro: a user rule with assignProject.rollUp is refused by the YAML editor, import and restore', async () => {
    const { yamlToRule } = await import('../../src/ui/rules/yaml');
    const yaml = [
      'id: mine',
      'name: Mine',
      'enabled: true',
      'match:',
      '  url: example.atlassian.net/browse/*',
      'extract:',
      '  key:',
      '    from: url',
      '    jiraKey: {}',
      'actions:',
      '  - assignProject:',
      '      key: "{key}"',
      '      rollUp:',
      '        when: true',
    ].join('\n');
    // YAML editor (RuleYaml.svelte -> yamlToRule): must not accept it.
    const y = yamlToRule(yaml);
    expect(y.ok, JSON.stringify(y)).toBe(false);
    if (!y.ok)
      expect(y.errors).toEqual([{ line: 13, message: expect.stringContaining('only recipe rules can roll up') }]);
    // Import / Backups restore / config.set (ConfigStore.write -> validateConfig): enabled or disabled, never stored.
    const r = {
      id: 'mine',
      name: 'Mine',
      enabled: true,
      match: { url: 'example.atlassian.net/browse/*' },
      extract: { key: { from: 'url', jiraKey: {} } },
      actions: [{ assignProject: { key: '{key}', rollUp: { when: true } } }],
    } as unknown as Rule;
    for (const rule of [r, { ...r, enabled: false }]) {
      const c: Config = { ...defaultConfig(), rules: [rule], order: [...defaultConfig().order, 'user/mine'] };
      // An older build rejects this synced config wholesale.
      expect(olderValidate()(c)).toBe(false);
      expect(validateConfig(c).ok, `enabled=${rule.enabled}`).toBe(false);
    }
  });
  it('the source recipe body is left untouched', () => {
    const b = builtins();
    const base = defaultConfig();
    const c: Config = {
      ...base,
      recipes: base.recipes.map((r) =>
        r.id === 'jira-ticket-title' ? { ...r, enabled: true, params: { groupByEpic: true } } : r,
      ),
    };
    customizeRule(c, 'jira-ticket-title/ticket', b);
    const ticket = b['jira-ticket-title']!.rules.find((r) => r.id === 'ticket')!;
    expect(ticket.actions.find((a) => 'assignProject' in a)).toMatchObject({
      assignProject: { rollUp: { when: '{params.groupByEpic}' } },
    });
  });
});

describe('rules-model: form and helpers (M2 T15)', () => {
  it('ruleForm covers url/title match, group, dedupe mode, close, enabled and dryRun; null for nested any', async () => {
    const { ruleForm } = await import('../../src/ui/rules/form');
    const r = {
      id: 'x',
      name: 'X',
      enabled: true,
      dryRun: true,
      match: { all: [{ url: 'a.com/*' }, { title: '*Inbox*' }] },
      actions: [{ group: { title: 'A', color: 'blue' } }, { close: { after: '5s', mode: 'suggest' } }],
    } as Rule;
    expect(ruleForm(r)).toEqual({
      name: 'X',
      enabled: true,
      dryRun: true,
      url: 'a.com/*',
      title: '*Inbox*',
      group: { title: 'A', color: 'blue' },
      dedupe: null,
      close: { after: '5s', mode: 'suggest' },
    });
    expect(ruleForm({ ...r, match: { any: [{ url: 'a' }, { url: 'b' }] } } as Rule)).toBeNull();
    expect(ruleForm({ ...r, actions: [{ group: { title: 'A', color: '{c}' } }] } as Rule)).toBeNull();
    expect(ruleForm({ ...r, trigger: { on: ['pageText'] } } as Rule)).toBeNull();
  });

  it('patchRuleForm rebuilds match and actions in place and leaves non-form rules alone', async () => {
    const { patchRuleForm, ruleForm } = await import('../../src/ui/rules/form');
    const c = cfg('a');
    const withTitle = patchRuleForm(c, 'a', { title: '*x*' });
    expect(withTitle.rules[0]!.match).toEqual({ all: [{ url: 'a.com/*' }, { title: '*x*' }] });
    const closing = patchRuleForm(withTitle, 'a', { close: { after: '3s' }, dryRun: true });
    expect(closing.rules[0]!.actions).toEqual([{ group: { title: 'a', color: 'blue' } }, { close: { after: '3s' } }]);
    expect(closing.rules[0]!.dryRun).toBe(true);
    const noGroup = patchRuleForm(closing, 'a', { group: null, title: '', dryRun: false });
    expect(noGroup.rules[0]).toEqual({
      id: 'a',
      name: 'a',
      enabled: true,
      match: { url: 'a.com/*' },
      actions: [{ close: { after: '3s' } }],
    });
    expect(ruleForm(noGroup.rules[0]!)!.group).toBeNull();
    const odd = {
      ...defaultConfig(),
      rules: [{ id: 'x', name: 'X', enabled: true, match: { any: [{ url: 'a' }] }, actions: [{ close: {} }] }],
      order: [],
    } as Config;
    expect(patchRuleForm(odd, 'x', { enabled: false })).toBe(odd);
  });

  it('a rule matching no URL (url: []) keeps matching nothing when edited in the form (#240)', async () => {
    const { patchRuleForm } = await import('../../src/ui/rules/form');
    const r = {
      id: 'n',
      name: 'N',
      enabled: true,
      match: { all: [{ url: [] }, { title: '*Inbox*' }] },
      actions: [{ group: { title: 'G', color: 'blue' } }],
    } as Rule;
    const c = { ...defaultConfig(), rules: [r], order: ['user/n'] } as Config;
    expect(ruleForm(r)).toMatchObject({ url: [], title: '*Inbox*' });
    const renamed = patchRuleForm(c, 'n', { name: 'Renamed' });
    expect(renamed.rules[0]).toEqual({ ...r, name: 'Renamed' });
    const { program, errors } = compileProgram(renamed, builtinRecipes());
    expect(errors).toEqual([]);
    const inbox: TabSnap = { ...tab(1, 'https://mail.example.com/'), title: 'Inbox (3)' };
    expect(evaluateTab(program, { tab: inbox }, 1_800_000_000_000).group).toBeUndefined();
    expect(previewMatches(rule('n', []), [inbox], '*Inbox*')).toEqual([]);
    expect(patchRuleForm(c, 'n', { title: '' }).rules[0]!.match).toEqual({ url: [] });
  });

  it("a rule with no URL condition ('') and a title saves as a title-only match", async () => {
    const { patchRuleForm } = await import('../../src/ui/rules/form');
    const r = {
      id: 't',
      name: 'T',
      enabled: true,
      match: { title: '*Inbox*' },
      actions: [{ group: { title: 'G', color: 'blue' } }],
    } as Rule;
    const c = { ...defaultConfig(), rules: [r], order: ['user/t'] } as Config;
    expect(ruleForm(r)).toMatchObject({ url: '', title: '*Inbox*' });
    expect(patchRuleForm(c, 't', { name: 'Renamed' }).rules[0]!.match).toEqual({ title: '*Inbox*' });
    const cleared = patchRuleForm(
      { ...c, rules: [{ ...r, match: { all: [{ url: 'a.com/*' }, { title: '*x*' }] } }] },
      't',
      { url: '' },
    );
    expect(cleared.rules[0]!.match).toEqual({ title: '*x*' });
  });

  it('replaceRule swaps a rule by id, renames its order key, and refuses an id that collides', async () => {
    const { replaceRule } = await import('../../src/ui/rules/crud');
    const c = cfg('a', 'b');
    const r = replaceRule(c, 'a', { ...c.rules[0]!, id: 'z', name: 'Z' });
    expect(r.ok && r.config.rules.map((x) => x.id)).toEqual(['z', 'b']);
    expect(r.ok && r.config.order).toEqual(['user/z', 'user/b']);
    expect(replaceRule(c, 'a', { ...c.rules[0]!, id: 'b' })).toEqual({
      ok: false,
      error: 'Another rule already has id "b"',
    });
  });

  it('ruleSummary describes a rule the form cannot show', async () => {
    const { ruleSummary } = await import('../../src/ui/rules/form');
    const r = {
      id: 'x',
      name: 'X',
      enabled: true,
      match: { any: [{ url: 'a.com/*' }, { title: '*b*' }] },
      actions: [{ close: { after: '2s', mode: 'suggest' } }, { showInView: { view: 'finished' } }],
    } as Rule;
    expect(ruleSummary(r)).toEqual([
      'Match: any of (url a.com/*; title *b*)',
      'Close after 2s (suggest)',
      'Show in view finished',
    ]);
  });

  it('ruleSummary describes M3 sources, field conditions and assignProject (M3-R20)', async () => {
    const { ruleSummary } = await import('../../src/ui/rules/form');
    const r = {
      id: 'x',
      name: 'X',
      enabled: true,
      source: { connection: 'github', query: 'github.pull_request', args: {}, fields: { mergedAt: 'mergedAt' } },
      match: {
        all: [
          { url: 'a.com/*' },
          { field: { field: 'source.mergedAt', op: '<', value: { ago: '24h' } } },
          { field: { field: 'source.state', op: '==', value: 'merged' } },
        ],
      },
      actions: [{ assignProject: { key: 'ABC-1', create: true } }],
    } as Rule;
    expect(ruleSummary(r)).toEqual([
      'Match: all of (url a.com/*; source.mergedAt < 24h ago; source.state == "merged")',
      'Source: github.pull_request via the github connection',
      'Assign to project ABC-1 (create it if missing)',
    ]);
    const fb = {
      ...r,
      match: { url: 'a.com/*' },
      source: undefined,
      actions: [{ assignProject: { key: '{keyTitle}', fallbackKey: '{keyBranch}' } }],
    } as Rule;
    expect(ruleSummary(fb).at(-1)).toBe('Assign to project {keyTitle}, else {keyBranch}');
  });

  it('patternHints: exact-path patterns and open-ended host globs', async () => {
    const { patternHints } = await import('../../src/ui/rules/patterns');
    const EXACT = 'matches only exactly this path; add * to include deeper pages';
    expect(patternHints('https://github.com/:repo')).toEqual([EXACT]);
    expect(patternHints('github.com/acme/repo')).toEqual([EXACT]);
    expect(patternHints('github.com/acme/*')).toEqual([]);
    expect(patternHints('github.com/:owner/:repo*')).toEqual([]);
    expect(patternHints('/^https:\\/\\/a/')).toEqual([]);
    expect(patternHints('https://github.com*')).toEqual([
      'also matches look-alike hosts such as github.com.evil.com; use github.com/* to match only github.com',
    ]);
    expect(patternHints('*.github.com/*')).toEqual([]);
    expect(patternHints('*://*/*')).toEqual([]);
  });

  it('configPatternErrors also checks url and title patterns nested in all/any/not', async () => {
    const c = {
      ...defaultConfig(),
      rules: [
        {
          id: 'x',
          name: 'X',
          enabled: true,
          match: { all: [{ url: 'a.com/*' }, { not: { title: '/(/' } }] },
          actions: [{ close: {} }],
        },
      ],
      order: [],
    } as Config;
    expect(configPatternErrors(c).map((e) => e.path)).toEqual(['/rules/0/match/all/1/not/title']);
  });
});

describe('rules-model: pre-filled rules (M2 T16)', () => {
  it('addNewRule: a valid rule first in priority, with a readable unique id; the input is not mutated', () => {
    const c = cfg('a');
    const n = addNewRule(c, {
      kind: 'group',
      pattern: 'github.com/acme/*',
      name: 'Group github.com/acme/*',
      group: { title: 'Acme', color: 'blue' },
    });
    const r = n.rules.at(-1)!;
    expect(r).toEqual({
      id: 'group-github-com-acme',
      name: 'Group github.com/acme/*',
      enabled: true,
      match: { url: 'github.com/acme/*' },
      actions: [{ group: { title: 'Acme', color: 'blue' } }],
    });
    expect(n.order[0]).toBe('user/group-github-com-acme');
    expect(validateConfig(n).ok).toBe(true);
    expect(c.rules).toHaveLength(1);
    const again = addNewRule(n, { kind: 'allowDup', pattern: 'github.com/acme/*', name: 'x' });
    expect(again.rules.at(-1)!.id).toBe('allowdup-github-com-acme');
    expect(again.rules.at(-1)!.actions).toEqual([{ dedupe: { mode: 'off' } }]);
    const close = addNewRule(n, {
      kind: 'close',
      pattern: '*.example.com/*',
      name: 'x',
      close: { after: '1h', mode: 'auto' },
    });
    expect(close.rules.at(-1)!.actions).toEqual([{ close: { after: '1h', mode: 'auto' } }]);
    expect(validateConfig(close).ok).toBe(true);
  });

  it('addNewRule into an existing group rule appends the pattern once, keeps order', () => {
    const c = cfg('a');
    const n = addNewRule(c, { kind: 'group', pattern: 'b.com/*', name: 'x', group: { existing: 'a' } });
    expect(n.rules).toHaveLength(1);
    expect(n.rules[0]!.match).toEqual({ url: ['a.com/*', 'b.com/*'] });
    expect(n.order).toEqual(c.order);
    expect(addNewRule(c, { kind: 'group', pattern: 'a.com/*', name: 'x', group: { existing: 'a' } })).toEqual(c);
  });

  it('groupRuleChoices lists form-editable user rules with a group action only', () => {
    const odd = {
      id: 'odd',
      name: 'Odd',
      enabled: true,
      match: { title: '*x*' },
      actions: [{ showInView: { view: 'v' } }],
    } as Rule;
    const closer = {
      id: 'cl',
      name: 'Closer',
      enabled: true,
      match: { url: 'c.com/*' },
      actions: [{ close: { mode: 'auto' } }],
    } as Rule;
    const c = { ...cfg('a'), rules: [...cfg('a').rules, odd, closer] };
    expect(groupRuleChoices(c)).toEqual([{ id: 'a', name: 'a', title: 'a' }]);
  });

  it('inactiveReason: a rule whose URL condition has no patterns can never match', async () => {
    const { inactiveReason } = await import('../../src/ui/rules/rows');
    const r = (match: Rule['match']): Rule => ({ id: 'x', name: 'x', enabled: true, match, actions: [{ close: {} }] });
    expect(inactiveReason(r({ url: [] }))).toBe('no URL patterns');
    expect(inactiveReason(r({ url: '' }))).toBe('no URL patterns');
    expect(inactiveReason(r({ all: [{ url: 'meet.google.com/*' }, { url: [] }] }))).toBe('no URL patterns');
    expect(inactiveReason(r({ any: [{ url: [] }, { url: [] }] }))).toBe('no URL patterns');
    expect(inactiveReason(r({ any: [] }))).toBe('no conditions');
    expect(inactiveReason(r({ all: [{ url: 'meet.google.com/*' }, { pageText: [] }] }))).toBe('no patterns');
    expect(inactiveReason(r({ pageText: ['', ''] }))).toBe('no patterns');
    expect(inactiveReason(r({ pageText: '' }))).toBe('no patterns');
    expect(inactiveReason(r({ pageText: ['Call ended'] }))).toBeUndefined();
    expect(inactiveReason(r({ opener: { url: [] } }))).toBe('no URL patterns');
    expect(inactiveReason(r({ opener: { url: 'a.com/*' } }))).toBeUndefined();
    expect(inactiveReason(r({ any: [{ url: [] }, { pageText: [] }] }))).toBe('no patterns');
    expect(inactiveReason(r({ any: [{ url: [] }, { url: 'a.com/*' }] }))).toBeUndefined();
    expect(inactiveReason(r({ not: { url: [] } }))).toBeUndefined();
    expect(inactiveReason(r({ url: ['a.com/*'] }))).toBeUndefined();
  });

  it('ruleRuns: consecutive rows of one recipe form a run, split by any other row', async () => {
    const { ruleRuns } = await import('../../src/ui/rules/rows');
    const u = (k: string) => ({ key: `user/${k}`, kind: 'user' as const, rule: { id: k } });
    const f = (k: string) => ({ key: `finished/${k}`, kind: 'recipe' as const, recipeId: 'finished' });
    const g = (k: string) => ({ key: `github-prs/${k}`, kind: 'recipe' as const, recipeId: 'github-prs' });
    const runs = ruleRuns([u('a'), f('o'), f('m'), g('r'), f('x'), u('b')] as never);
    expect([...runs.entries()]).toEqual([
      [1, { kind: 'recipe', id: 'finished', start: 1, keys: ['finished/o', 'finished/m'] }],
      [2, { kind: 'recipe', id: 'finished', start: 1, keys: ['finished/o', 'finished/m'] }],
      [3, { kind: 'recipe', id: 'github-prs', start: 3, keys: ['github-prs/r'] }],
      [4, { kind: 'recipe', id: 'finished', start: 4, keys: ['finished/x'] }],
    ]);
  });

  it('ruleRuns: consecutive user rows of one section form a run; a row with neither ends it', async () => {
    const { ruleRuns } = await import('../../src/ui/rules/rows');
    const u = (k: string) => ({ key: `user/${k}`, kind: 'user' as const, rule: { id: k } });
    const f = (k: string) => ({ key: `finished/${k}`, kind: 'recipe' as const, recipeId: 'finished' });
    const sectionOf = (id: string) => (id === 'a' || id === 'b' ? 'work' : undefined);
    const runs = ruleRuns([u('a'), u('b'), f('x'), u('c')] as never, sectionOf);
    const work = { kind: 'section', id: 'work', start: 0, keys: ['user/a', 'user/b'] };
    expect([...runs.entries()]).toEqual([
      [0, work],
      [1, work],
      [2, { kind: 'recipe', id: 'finished', start: 2, keys: ['finished/x'] }],
    ]);
    expect(runs.has(3)).toBe(false);
  });
});

describe('rules-model: moving a run as one block (M4 rule sections T2)', () => {
  /** User rules u1, u2 plus Finished's three rules; every other recipe off. */
  const withOnlyFinished = (c: Config): Config => ({
    ...c,
    recipes: c.recipes.map((r) => ({ ...r, enabled: r.id === 'finished' })),
  });
  const base = () => ({
    ...withOnlyFinished(cfg('u1', 'u2')),
    order: ['user/u1', 'finished/oauth-callback', 'finished/meet-ended', 'user/u2'],
  });

  it('moveBlock moves the shown rows as one block before a key, keeping their order', async () => {
    const { moveBlock, ruleRows } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const keys = (c: Config) => ruleRows(c, builtinRecipes()).map((r) => r.key);
    const c = base();
    expect(keys(c)).toEqual([
      'user/u1',
      'finished/oauth-callback',
      'finished/meet-ended',
      'user/u2',
      'finished/redirect',
    ]);
    const moved = moveBlock(c, ['finished/oauth-callback', 'finished/meet-ended'], 'user/u1', builtinRecipes());
    expect(keys(moved)).toEqual([
      'finished/oauth-callback',
      'finished/meet-ended',
      'user/u1',
      'user/u2',
      'finished/redirect',
    ]);
    expect(moved.order).toEqual(['finished/oauth-callback', 'finished/meet-ended', 'user/u1', 'user/u2']); // default tail trimmed
    expect(moved.rules).toBe(c.rules);
    expect(validateConfig(moved).ok).toBe(true);
    expect(c.order).toEqual(['user/u1', 'finished/oauth-callback', 'finished/meet-ended', 'user/u2']);
  });

  it('moveBlock keeps the slots of order entries it does not show (a disabled recipe) in place', async () => {
    const { moveBlock } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = {
      ...base(),
      order: ['user/u1', 'github-prs/group-by-repo', 'finished/oauth-callback', 'finished/meet-ended', 'user/u2'],
    };
    const moved = moveBlock(c, ['finished/oauth-callback', 'finished/meet-ended'], 'user/u1', builtinRecipes());
    expect(moved.order).toEqual([
      'finished/oauth-callback',
      'github-prs/group-by-repo',
      'finished/meet-ended',
      'user/u1',
      'user/u2',
    ]);
    expect(moved.order.indexOf('github-prs/group-by-repo')).toBe(1);
  });

  it('moveBlock gathers a split block; no move, a target inside the block or an unknown target returns c', async () => {
    const { moveBlock, ruleRows } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const keys = (c: Config) => ruleRows(c, builtinRecipes()).map((r) => r.key);
    const c = {
      ...withOnlyFinished(cfg('u1')),
      order: ['finished/oauth-callback', 'user/u1', 'finished/meet-ended', 'finished/redirect'],
    };
    const block = ['finished/oauth-callback', 'finished/meet-ended', 'finished/redirect'];
    expect(keys(moveBlock(c, block, null, builtinRecipes()))).toEqual(['user/u1', ...block]);
    expect(keys(moveBlock(c, ['finished/redirect', 'finished/oauth-callback'], 'user/u1', builtinRecipes()))).toEqual([
      'finished/oauth-callback',
      'finished/redirect',
      'user/u1',
      'finished/meet-ended',
    ]); // display order, not argument order
    expect(moveBlock(c, block, 'finished/meet-ended', builtinRecipes())).toBe(c);
    expect(moveBlock(c, ['user/u1'], 'finished/meet-ended', builtinRecipes())).toBe(c);
    expect(moveBlock(c, block, 'nope/x', builtinRecipes())).toBe(c);
    expect(moveBlock(c, ['nope/x'], null, builtinRecipes())).toBe(c);
  });

  it('neighborUnit: the beforeKey that moves a unit past one adjacent unit (a whole run or one row)', async () => {
    const { neighborUnit, ruleRows, ruleRuns } = await import('../../src/ui/rules/rows');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = {
      ...base(),
      order: ['user/u1', 'finished/oauth-callback', 'finished/meet-ended', 'finished/redirect', 'user/u2'],
    };
    const rows = ruleRows(c, builtinRecipes());
    const runs = ruleRuns(rows);
    expect(neighborUnit(rows, runs, 1, 'down')).toBeNull(); // the run past u2: to the end
    expect(neighborUnit(rows, runs, 1, 'up')).toBe('user/u1');
    expect(neighborUnit(rows, runs, 4, 'up')).toBe('finished/oauth-callback'); // u2 past the whole run
    expect(neighborUnit(rows, runs, 0, 'down')).toBe('user/u2'); // u1 past the whole run
    expect(neighborUnit(rows, runs, 0, 'up')).toBe('user/u1'); // already first: its own key (moveBlock: no change)
  });
});

describe('rules-model: sections (M4 rule sections T3)', () => {
  it('sectionOf maps rule ids to their section', async () => {
    const { sectionOf } = await import('../../src/ui/rules/sections');
    const of = sectionOf({ ...cfg('a', 'b'), sections: [{ id: 'work', name: 'Work', rules: ['a'] }] });
    expect(of('a')).toBe('work');
    expect(of('b')).toBeUndefined();
    expect(sectionOf(cfg('a'))('a')).toBeUndefined();
  });

  it('addSection makes an id from the name, suffixed like sanitizeRuleId; renameSection only renames', async () => {
    const { addSection, renameSection } = await import('../../src/ui/rules/sections');
    const one = addSection(cfg('a'), 'Work');
    expect(one.sections).toEqual([{ id: 'work', name: 'Work', rules: [] }]);
    const two = addSection(one, 'Work');
    expect(two.sections!.map((s) => s.id)).toEqual(['work', 'work-2']);
    expect(validateConfig(two).ok).toBe(true);
    expect(renameSection(two, 'work-2', 'Home').sections![1]).toEqual({ id: 'work-2', name: 'Home', rules: [] });
    expect(renameSection(two, 'nope', 'X')).toBe(two);
  });

  it('assignSection joins a rule and moves it to the end of the section block; null leaves it in place', async () => {
    const { ruleRows } = await import('../../src/ui/rules/rows');
    const { assignSection } = await import('../../src/ui/rules/sections');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = {
      ...cfg('a', 'x', 'b', 'c'),
      order: ['user/a', 'user/x', 'user/b', 'user/c'],
      sections: [{ id: 'work', name: 'Work', rules: ['a', 'b'] }],
    };
    const keys = (k: Config) =>
      ruleRows(k, builtinRecipes())
        .map((r) => r.key)
        .filter((r) => r.startsWith('user/'));
    const joined = assignSection(c, 'c', 'work', builtinRecipes());
    expect(keys(joined)).toEqual(['user/a', 'user/b', 'user/c', 'user/x']);
    expect(joined.sections).toEqual([{ id: 'work', name: 'Work', rules: ['a', 'b', 'c'] }]);
    const left = assignSection(joined, 'b', null, builtinRecipes());
    expect(left.sections).toEqual([{ id: 'work', name: 'Work', rules: ['a', 'c'] }]);
    expect(left.order).toBe(joined.order);
    const moved = assignSection(joined, 'x', 'home', builtinRecipes());
    expect(moved).toBe(joined); // unknown section
  });

  it('deleteSection keeps order byte-identical; removeRule and replaceRule keep membership in step', async () => {
    const { removeRule, replaceRule } = await import('../../src/ui/rules/crud');
    const { deleteSection } = await import('../../src/ui/rules/sections');
    const c = { ...cfg('a', 'b'), sections: [{ id: 'work', name: 'Work', rules: ['a', 'b'] }] };
    const d = deleteSection(c, 'work');
    expect(d.order).toBe(c.order);
    expect(d.sections).toEqual([]);
    expect(removeRule(c, 'a').sections).toEqual([{ id: 'work', name: 'Work', rules: ['b'] }]);
    const res = replaceRule(c, 'b', { ...c.rules[1]!, id: 'b2' });
    expect(res.ok && res.config.sections).toEqual([{ id: 'work', name: 'Work', rules: ['a', 'b2'] }]);
  });

  it('gatherBlock joins a split block at the place of its first shown key', async () => {
    const { gatherBlock } = await import('../../src/ui/rules/sections');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const c = { ...cfg('p', 'a', 'x', 'b'), order: ['user/p', 'user/a', 'user/x', 'user/b'] };
    expect(gatherBlock(c, ['user/a', 'user/b'], builtinRecipes()).order).toEqual([
      'user/p',
      'user/a',
      'user/b',
      'user/x',
    ]);
    expect(gatherBlock(c, ['user/p', 'user/a'], builtinRecipes())).toBe(c);
    expect(gatherBlock(c, ['nope/x'], builtinRecipes())).toBe(c);
  });

  it('customizeRule leaves the new copy without a section', async () => {
    const { sectionOf } = await import('../../src/ui/rules/sections');
    const { customizeRule } = await import('../../src/ui/rules/customize');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const base = {
      ...cfg('a'),
      recipes: defaultConfig().recipes.map((r) => ({ ...r, enabled: r.id === 'finished' })),
      sections: [{ id: 'work', name: 'Work', rules: ['a'] }],
    };
    const out = customizeRule(base, 'finished/oauth-callback', builtinRecipes());
    expect(out.rules).toHaveLength(2);
    expect(sectionOf(out)(out.rules[1]!.id)).toBeUndefined();
  });
});

describe('rules-model: sample rules', () => {
  const NOW = 1_800_000_000_000;
  const titled = (url: string, title: string): TabSnap => ({ ...tab(1, url), title });
  const groupOf = (c: Config, t: TabSnap): string | undefined => {
    const { program, errors } = compileProgram(c, builtinRecipes());
    expect(errors).toEqual([]);
    return evaluateTab(program, { tab: t }, NOW).group?.title;
  };
  const withSample = (id: string): Config => addSampleRule(defaultConfig(), id);

  it('every sample adds one valid, form-editable rule at the end of the order', () => {
    for (const s of RULE_SAMPLES) {
      const base = addRule(defaultConfig());
      const c = addSampleRule(base, s.id);
      expect(validateConfig(c).ok).toBe(true);
      expect(configPatternErrors(c)).toEqual([]);
      const added = c.rules.at(-1)!;
      expect(added.name).toBe(s.rule.name);
      expect(c.order.at(-1)).toBe(`user/${added.id}`);
      expect(ruleForm(added)).not.toBeNull();
    }
  });

  it('a sample lands below the recipe rules shown, so an enabled recipe still wins', () => {
    const b = builtinRecipes();
    const on = setRecipeRuleOn(
      withRecipe(defaultConfig(), 'github-issue', { enabled: true }, b),
      'github-prs/group-by-repo',
      true,
      b,
    );
    const c = addSampleRule(on, 'site', b);
    expect(ruleRows(c, b).at(-1)!.key).toBe(`user/${c.rules.at(-1)!.id}`);
    expect(
      groupOf(c, titled('https://github.com/acme/web/pull/7', 'Fix login by x · Pull Request #7 · acme/web · GitHub')),
    ).toBe('web');
    const { program } = compileProgram(c, b);
    const keys = program.rules.map((r) => r.key);
    expect(keys.indexOf('github-issue/issue')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('github-issue/issue')).toBeLessThan(keys.indexOf(`user/${c.rules.at(-1)!.id}`));
  });

  it('adding a sample twice gives two rules with different ids', () => {
    const c = addSampleRule(withSample('site'), 'site');
    expect(c.rules).toHaveLength(2);
    expect(c.rules[0]!.id).not.toBe(c.rules[1]!.id);
  });

  it('a stale key of the sample in order is not duplicated', () => {
    const c = addSampleRule({ ...defaultConfig(), order: ['user/sample-site'] }, 'site');
    expect(c.order.filter((k) => k === 'user/sample-site')).toHaveLength(1);
    expect(validateConfig(c).ok).toBe(true);
  });

  it('an unknown sample leaves the config unchanged', () => {
    const c = defaultConfig();
    expect(addSampleRule(c, 'nope')).toBe(c);
  });

  it('Group by site names the group after the host, without www', () => {
    const c = withSample('site');
    expect(groupOf(c, titled('https://www.example.com/a?b#c', 'x'))).toBe('example.com');
    expect(groupOf(c, titled('http://docs.python.org/3/', 'x'))).toBe('docs.python.org');
    expect(groupOf(c, titled('http://localhost:5173/', 'x'))).toBe('localhost');
    expect(groupOf(c, titled('chrome://settings/', 'x'))).toBeUndefined();
    expect(groupOf(c, titled('https://user:pw@host.com/', 'x'))).toBe('host.com');
    expect(groupOf(c, titled('http://[::1]:5173/', 'x'))).toBe('[::1]');
    expect(groupOf(c, titled('https://a.com/?next=x@y.com', 'x'))).toBe('a.com');
  });

  it('Group by app name reads the last part of the title', () => {
    const c = withSample('title-app');
    expect(groupOf(c, titled('https://mail.example.com/', 'Inbox (3) - me@example.com - Gmail'))).toBe('Gmail');
    expect(groupOf(c, titled('https://example.com/a/b', 'Fix login by x · Pull Request #7 · a/b · GitHub'))).toBe(
      'GitHub',
    );
    expect(groupOf(c, titled('https://example.com/', 'Plain title'))).toBeUndefined();
  });

  it('Group by a word in the title matches it anywhere, ignoring case', () => {
    const c = withSample('title-word');
    expect(groupOf(c, titled('https://a.com/', 'Weekly docs review'))).toBe('Docs');
    expect(groupOf(c, titled('https://a.com/', 'Google DOCS'))).toBe('Docs');
    expect(groupOf(c, titled('https://a.com/', 'Something else'))).toBeUndefined();
  });
});

describe("liveErrors (#244: a failed Save's errors after later edits)", () => {
  const r = (id: string, url: string): Rule =>
    ({ id, enabled: true, match: { url }, actions: [{ group: { title: id } }] }) as Rule;
  const checked: Config = { ...defaultConfig(), rules: [r('a', 'a.com/*'), r('b', '/(/'), r('c', 'c.com/*')] };
  const errs = ['/rules/1/match/url invalid regex', '/dedupe/mode must be one of', 'invalid config'];

  it('keeps every error while nothing changed', () => {
    expect(liveErrors(errs, checked, structuredClone(checked))).toEqual(errs);
  });
  it("a rule's errors follow it to its new index after a reorder or a delete above it", () => {
    const moved = { ...checked, rules: [checked.rules[1]!, checked.rules[0]!, checked.rules[2]!] };
    expect(liveErrors(errs, checked, moved)[0]).toBe('/rules/0/match/url invalid regex');
    const deleted = { ...checked, rules: [checked.rules[1]!, checked.rules[2]!] };
    expect(liveErrors(errs, checked, deleted)[0]).toBe('/rules/0/match/url invalid regex');
  });
  it("a rule's errors go once that rule is edited or deleted; other rules' edits leave them", () => {
    const fixed = { ...checked, rules: [checked.rules[0]!, r('b', 'b.com/*'), checked.rules[2]!] };
    expect(liveErrors(errs, checked, fixed)).toEqual(errs.slice(1));
    expect(liveErrors(errs, checked, { ...checked, rules: [checked.rules[0]!, checked.rules[2]!] })).toEqual(
      errs.slice(1),
    );
    const other = { ...checked, rules: [r('a', 'x.com/*'), checked.rules[1]!, checked.rules[2]!] };
    expect(liveErrors(errs, checked, other)).toEqual(errs);
  });
  it('an error on a rule whose id is not unique, or at the root, stays as it is', () => {
    const dup: Config = { ...checked, rules: [r('a', 'a.com/*'), r('a', 'b.com/*')] };
    expect(liveErrors(['/rules/1/id duplicate rule id: a'], dup, structuredClone(dup))).toEqual([
      '/rules/1/id duplicate rule id: a',
    ]);
    expect(liveErrors(['/ must have required property'], checked, { ...checked, rules: [] })).toEqual([
      '/ must have required property',
    ]);
  });
  it('an error elsewhere goes once that part changes; an error without a path stays', () => {
    const dedupe = { ...checked, dedupe: { ...checked.dedupe, stripFragment: !checked.dedupe.stripFragment } };
    expect(liveErrors(errs, checked, dedupe)).toEqual([errs[0], errs[2]]);
  });
});
