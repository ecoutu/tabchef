<script lang="ts">
  // The Rules page (M2 T15, formerly GroupRules): user rules and the rules of enabled recipes in one priority order
  // (`order`), reordered by drag or Move up / Move down across both. A user rule is edited in the form (RuleFields)
  // or as YAML (RuleYaml), toggled per rule; one the form cannot show is a read-only summary with "Edit in YAML".
  // Recipe rules are read-only rows: reorder, turn on/off (RecipeRef.ruleEnabled overrides, R56; saved through Save),
  // test and Customize (copy into a user rule), never edit. Consecutive rules of one recipe sit under one collapsible
  // header (collapsed while it holds 2+ rules), which moves them as one block (Move rules up / down, or its drag handle:
  // M4 rule sections T2); a rule that can never match (an empty URL list param) says so. Named sections (T4,
  // config.sections) group user rules the same way under a header that collapses, moves, renames and deletes; they are
  // display only, priority stays `order`.
  import { tick, untrack } from 'svelte';
  import type { Config, TabSnap } from '../../core/types';
  import type { Rule } from '../../core/lang/types';
  import { addRule, removeRule, replaceRule, ruleIndex } from '../../ui/rules/crud';
  import { addSampleRule, RULE_SAMPLES } from '../../ui/rules/samples';
  import { configPatternErrors, errorsForPath } from '../../ui/rules/patterns';
  import {
    inactiveReason,
    moveBlock,
    neighborUnit,
    reorder,
    ruleRows,
    ruleRuns,
    type RuleRow,
    type RuleRun,
  } from '../../ui/rules/rows';
  import {
    addSection,
    assignSection,
    deleteSection,
    gatherBlock,
    renameSection,
    sectionOf,
  } from '../../ui/rules/sections';
  import { customizeRule, customizedCopy, setRecipeRuleOn } from '../../ui/rules/customize';
  import { patchRuleForm, ruleForm, ruleSummary, type RuleForm } from '../../ui/rules/form';
  import { withRecipe } from '../../ui/recipes-model';
  import { builtinRecipes } from '../../recipes/load';
  import { send } from '../../ui/send';
  import { RECIPES_GUIDE_URL, recipeHash } from '../../ui/routes';
  import { previewCounts } from '../../core/lang/preview';
  import { shadowText } from '../../core/lang/explain';
  import type { ShadowedRule } from '../../engine/messages/protocol';
  import RuleFields from './RuleFields.svelte';
  import RuleYaml from './RuleYaml.svelte';
  import Field from './Field.svelte';
  import Help from './Help.svelte';

  let {
    config,
    saved,
    tabs,
    dirty,
    saving,
    serverErrors,
    onChange,
    onSave,
  }: {
    /** The draft, and the saved config the engine runs (Test results depend on both). */
    config: Config;
    saved: Config;
    tabs: TabSnap[];
    dirty: boolean;
    saving: boolean;
    serverErrors: string[];
    onChange: (c: Config) => void;
    onSave: () => void;
  } = $props();

  const builtins = builtinRecipes();
  const rows = $derived(ruleRows(config, builtins));
  const ofSection = $derived(sectionOf(config));
  const runs = $derived(ruleRuns(rows, ofSection));
  const sections = $derived(config.sections ?? []);
  const sectionById = $derived(new Map(sections.map((s) => [s.id, s])));
  /** Each section's shown keys across its fragments, in display order: built once per render, not per header. */
  const sectionKeys = $derived.by(() => {
    const out: Record<string, string[]> = {};
    for (const [i, run] of runs) if (run.kind === 'section' && run.start === i) (out[run.id] ??= []).push(...run.keys);
    return out;
  });
  /** Sections with no rule shown: listed above the rules so they can still be renamed or deleted. */
  const emptySections = $derived(sections.filter((s) => !(s.id in sectionKeys)));
  /** Every shown key of the run's section or recipe, across fragments (a section moves and counts as a whole). */
  const unitKeys = (run: RuleRun): string[] => (run.kind === 'section' ? (sectionKeys[run.id] ?? run.keys) : run.keys);
  /** A run with a header: every section run, and recipe runs of 2+ rules. */
  const headed = (run: RuleRun | undefined): run is RuleRun =>
    run !== undefined && (run.kind === 'section' || run.keys.length > 1);
  /**
   * Runs the user expanded, by `<kind>:<id>` (runKey): every run (fragment) of a recipe shares one state, so a
   * reorder or Customize that splits or re-heads a run keeps it open. A run of one rule is always shown.
   */
  let openRuns = $state<Record<string, boolean>>({});
  const runKey = (run: RuleRun): string => `${run.kind}:${run.id}`;
  const membersOf = (run: RuleRun): RuleRow[] => rows.slice(run.start, run.start + run.keys.length);
  /** Every config pattern error (one blocks Save). */
  const patternErrors = $derived(configPatternErrors(config));
  /** The config index (`/rules/<i>`) of every rule with an invalid pattern or a server error. */
  const badRuleIndexes = $derived(
    new Set(
      [...patternErrors.map((e) => e.path), ...serverErrors.map((e) => e.split(' ', 1)[0]!)]
        .map((path) => /^\/rules\/(\d+)(?:\/|$)/.exec(path)?.[1])
        .filter((i) => i !== undefined)
        .map(Number),
    ),
  );
  /** Keys of the rows with an error: a recipe rule's param error, or a user rule's invalid pattern, server error or
   * invalid YAML. Built in one pass, so headers and rows only look keys up. */
  const errorKeys = $derived.by(() => {
    const index = new Map(config.rules.map((r, i) => [r.id, i]));
    return new Set(
      rows
        .filter((r) =>
          r.kind === 'recipe'
            ? r.error !== undefined
            : yamlInvalid[r.rule.id] === true || badRuleIndexes.has(index.get(r.rule.id) ?? -1),
        )
        .map((r) => r.key),
    );
  });
  /** How many rows with an error each run holds, by its start: a section counts across its fragments, so they all
   * lock together; a recipe run counts its own rows. */
  const runErrors = $derived.by(() => {
    const count = (keys: string[]): number => keys.filter((k) => errorKeys.has(k)).length;
    const bySection = new Map(Object.entries(sectionKeys).map(([id, keys]) => [id, count(keys)]));
    return new Map(
      [...runs].map(([i, run]) => [
        i,
        run.kind === 'section' ? (bySection.get(run.id) ?? count(run.keys)) : count(run.keys),
      ]),
    );
  });
  /** A member has an error: the run is kept open, so the error is not hidden. A shadowed ("Likely") warning is
   * only likely, so it never locks the run: the header counts it instead (runSummary). */
  const runHasErrors = (run: RuleRun): boolean => (runErrors.get(run.start) ?? 0) > 0;
  // A run locked open by an error stays open once the error is fixed, so fixing a rule doesn't collapse it under the user.
  $effect(() => {
    for (const [i, n] of runErrors) {
      const run = runs.get(i);
      if (n > 0 && headed(run) && untrack(() => openRuns[runKey(run)]) !== true) openRuns[runKey(run)] = true;
    }
  });
  const runOpen = (run: RuleRun): boolean =>
    unitKeys(run).length < 2 || openRuns[runKey(run)] === true || runHasErrors(run);
  /** " · N warnings" for the shadowed ("Likely") rules among `keys`, or nothing. */
  function warningsText(keys: string[]): string {
    const n = keys.filter((k) => shadowOf(k) !== undefined).length;
    return n ? ` · ${n} ${n === 1 ? 'warning' : 'warnings'}` : '';
  }
  /** The header text of a run: its recipe, how many rules, how many on, how many can never match, have errors or
   * have warnings. */
  function runSummary(run: RuleRun): string {
    if (run.kind === 'section') {
      const keys = unitKeys(run);
      const errors = runErrors.get(run.start) ?? 0;
      return `${sectionById.get(run.id)?.name ?? run.id} (${keys.length} ${keys.length === 1 ? 'rule' : 'rules'}${errors ? ` · ${errors} with errors` : ''}${warningsText(keys)})`;
    }
    const members = membersOf(run).filter((r) => r.kind === 'recipe');
    const on = members.filter((r) => r.on).length;
    const inactive = members.filter((r) => r.on && inactiveReason(r.rule)).length;
    const errors = members.filter((r) => r.error !== undefined).length;
    return `From recipe · ${members[0]?.recipeName ?? run.id} · ${members.length} rules · ${on} on${inactive ? ` · ${inactive} inactive` : ''}${errors ? ` · ${errors} with errors` : ''}${warningsText(members.map((r) => r.key))}`;
  }
  /** "Rule N" labels count only the rows shown, so a collapsed run leaves no gap in the numbering. */
  const shownNumber = $derived.by(() => {
    const out: Record<string, number> = {};
    let n = 0;
    rows.forEach((r, i) => {
      const run = runs.get(i);
      if (!run || runOpen(run)) out[r.key] = ++n;
    });
    return out;
  });
  const hasErrors = $derived(patternErrors.length > 0);
  /** The keys being dragged: one row's, or a whole run's (dragged by its header). */
  let dragKeys = $state<string[] | null>(null);
  /** Rules shown as YAML (by id); every other user rule shows its form, or its summary when the form cannot. */
  let yaml = $state<Record<string, boolean>>({});
  /** Rule ids whose YAML text is invalid right now: Save waits for them. */
  let yamlInvalid = $state<Record<string, boolean>>({});
  const yamlBlocked = $derived(Object.values(yamlInvalid).some(Boolean));

  const move = (key: string, to: number): void => onChange(reorder(config, key, to, builtins));
  /** Move rules up / down: the whole run past one adjacent unit (a run or a row), keeping its order. */
  /** A section split by `order` (a sync merge, an import) is first gathered at its first fragment's place instead. */
  function moveRun(run: RuleRun, dir: 'up' | 'down'): void {
    const keys = unitKeys(run);
    if (keys.length > run.keys.length) {
      onChange(gatherBlock(config, keys, builtins));
      return;
    }
    onChange(moveBlock(config, keys, neighborUnit(rows, runs, run.start, dir), builtins));
  }
  const runSplit = (run: RuleRun): boolean => unitKeys(run).length > run.keys.length;
  /** The headed run row `i` belongs to, if any. */
  const headedRun = (i: number): RuleRun | undefined => {
    const run = runs.get(i);
    return headed(run) ? run : undefined;
  };
  function newSection(): void {
    const name = window.prompt('Section name');
    if (name) onChange(addSection(config, name));
  }
  function renameSectionAsk(id: string): void {
    const name = window.prompt('Section name', sectionById.get(id)?.name ?? '');
    if (name) onChange(renameSection(config, id, name));
  }
  function deleteSectionAsk(id: string): void {
    if (window.confirm(`Delete section ${sectionById.get(id)?.name ?? id}? Its rules stay, without a section.`))
      onChange(deleteSection(config, id));
  }
  /**
   * Drops the dragged keys on row `i` (or a run header, as its first row). A single row dropped outside any headed
   * run, or among its own run's rows, moves to that position as before. Otherwise the target is a whole unit: a
   * headed run (its interior snaps to it) or the row. The dragged block lands before it when coming from below,
   * after it when coming from above.
   */
  function dropAt(i: number): void {
    const keys = dragKeys;
    dragKeys = null;
    if (!keys || keys.includes(rows[i]!.key)) return;
    const run = headedRun(i);
    if (keys.length === 1 && (!run || run.keys.includes(keys[0]!))) {
      move(keys[0]!, i);
      return;
    }
    const start = run?.start ?? i;
    const from = rows.findIndex((r) => r.key === keys[0]);
    const before = from > start ? rows[start]!.key : (rows[start + (run?.keys.length ?? 1)]?.key ?? null);
    onChange(moveBlock(config, keys, before, builtins));
  }
  function dragStart(e: DragEvent, keys: string[]): void {
    dragKeys = keys;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', keys[0]!);
    }
  }
  const patch = (id: string, p: Partial<RuleForm>): void => onChange(patchRuleForm(config, id, p));
  const setEnabled = (r: Rule, enabled: boolean): void => {
    const res = replaceRule(config, r.id, { ...r, enabled });
    if (res.ok) onChange(res.config);
  };
  function fromYaml(id: string, r: Rule): string | undefined {
    const res = replaceRule(config, id, r);
    if (!res.ok) return res.error;
    if (r.id !== id) {
      yaml[r.id] = true;
      delete yaml[id];
      delete yamlInvalid[id];
    }
    onChange(res.config);
    return undefined;
  }
  function showForm(id: string): void {
    delete yaml[id];
    delete yamlInvalid[id];
  }
  /** Scrolls the rule row `key` into view and focuses its name field (or the row itself when it has none). */
  function focusRule(key: string): void {
    const el = document.querySelector<HTMLElement>(`.rule[data-key="${CSS.escape(key)}"]`);
    if (!el) return;
    el.scrollIntoView?.({ block: 'center' });
    (el.querySelector<HTMLElement>('input.name') ?? el).focus();
  }
  /** Customize (one copy per recipe rule), then take the user to the new copy. */
  async function customize(key: string): Promise<void> {
    onChange(customizeRule(config, key, builtins));
    await tick();
    const copy = customizedCopy(config, key, builtins);
    if (copy) focusRule(`user/${copy.id}`);
  }
  /** The sample chosen in the picker; Add sample adds it (choosing alone changes nothing, so arrow keys can browse). */
  let sample = $state('');
  /** Adds a copy of a sample rule, then takes the user to it. */
  async function addSample(sampleId: string): Promise<void> {
    const next = addSampleRule(config, sampleId, builtins);
    if (next === config) return;
    onChange(next);
    await tick();
    focusRule(`user/${next.rules.at(-1)!.id}`);
  }
  function remove(id: string): void {
    delete yaml[id];
    delete yamlInvalid[id];
    onChange(removeRule(config, id));
  }

  /**
   * "Test against my open tabs" (M2 T13; YAML, read-only and recipe rows since T15, R53): the rule's share of what
   * saving the draft would do to the open tabs, with the rule turned on, via preview.change {only}. `only` needs the
   * rule's recipe enabled in the config sent. The answer depends on the whole draft (order, other rules, recipes) and
   * on the saved config, so a result is shown only while both are unchanged since the test (`key` is testKey then).
   */
  const testKey = $derived(`${JSON.stringify(saved)}|${JSON.stringify(config)}`);
  let tested = $state<Record<string, { key: string; text: string }>>({});
  async function test(row: RuleRow): Promise<void> {
    const key = testKey;
    const draft = $state.snapshot(config) as Config;
    // A recipe rule is tested as if on: its recipe enabled and the rule turned on (R56 override when off).
    const cfg =
      row.kind === 'recipe'
        ? setRecipeRuleOn(withRecipe(draft, row.recipeId, { enabled: true }, builtins), row.key, true, builtins)
        : draft;
    const res = await send({ type: 'preview.change', config: cfg, only: row.key });
    const n = res.ok ? previewCounts(res.data) : undefined;
    tested[row.key] = {
      key,
      text: n ? `${n.moves} tabs would move · ${n.closes} would close` : `Could not test: ${res.ok ? '' : res.error}`,
    };
  }
  const testText = (row: RuleRow): string | undefined => {
    const t = tested[row.key];
    return t && t.key === testKey ? t.text : undefined;
  };

  /**
   * Shadowed-rule warnings (M2 T14, heuristic, "Likely"): rules.shadowed for the draft, re-asked on every edit. Only
   * the latest answer is kept; a failed request (e.g. an invalid draft) shows none.
   */
  let shadowed = $state<ShadowedRule[]>([]);
  let shadowSeq = 0;
  $effect(() => {
    const draft = $state.snapshot(config);
    const seq = ++shadowSeq;
    void (async () => {
      const res = await send({ type: 'rules.shadowed', config: draft });
      if (seq === shadowSeq) shadowed = res?.ok && Array.isArray(res.data) ? res.data : [];
    })();
  });
  const shadowOf = (key: string): ShadowedRule | undefined => shadowed.find((x) => x.key === key);
</script>

<section>
  <p class="help">
    Order is priority and tab-bar order: the first rule that matches a tab wins, and groups appear in the tab bar in
    this order. Drag the handle or use Move up / Move down; a recipe's or section's header moves all its rules together.
    Recipe rules are read-only: move them, turn them on or off, or Customize to edit a copy. <a
      href={RECIPES_GUIDE_URL}
      target="_blank"
      rel="noopener noreferrer">
      Guide to recipes and rules
    </a>
  </p>

  <div class="sections">
    <button type="button" onclick={newSection}>New section</button>
    <Help
      label="Sections"
      text="Name a section, then choose it in a rule's Section menu. A section collapses and moves as one block. It only groups rules on this page: order is still priority." />
  </div>
  {#each emptySections as s (s.id)}
    <div class="run">
      <span class="run-toggle empty-section">{s.name} (0 rules)</span>
      <button type="button" onclick={() => renameSectionAsk(s.id)}>Rename section</button>
      <button type="button" class="danger" onclick={() => deleteSectionAsk(s.id)}>Delete section</button>
    </div>
  {/each}

  {#each rows as row, i (row.key)}
    {@const form = row.kind === 'user' ? ruleForm(row.rule) : null}
    {@const asYaml = row.kind === 'user' && (yaml[row.rule.id] ?? false)}
    {@const run = runs.get(i)}
    {#if headed(run) && run.start === i}
      <div
        class="run"
        role="presentation"
        ondragover={(e) => {
          if (dragKeys !== null) e.preventDefault();
        }}
        ondrop={(e) => {
          e.preventDefault();
          dropAt(run.start);
        }}>
        <span
          class="handle"
          role="img"
          aria-label="Drag to move these rules"
          title="Drag to move these rules"
          draggable="true"
          ondragstart={(e) => dragStart(e, unitKeys(run))}
          ondragend={() => (dragKeys = null)}>
          ⠿
        </span>
        <button
          type="button"
          class="run-toggle"
          aria-expanded={runOpen(run)}
          disabled={runHasErrors(run)}
          title={runHasErrors(run) ? 'Kept open while a rule here has an error' : undefined}
          onclick={() => (openRuns[runKey(run)] = !runOpen(run))}>
          <span aria-hidden="true">{runOpen(run) ? '▾' : '▸'}</span>
          {runSummary(run)}
        </button>
        <button
          type="button"
          aria-label={run.kind === 'recipe' ? 'Move rules up' : 'Move section up'}
          disabled={!runSplit(run) && run.start === 0}
          onclick={() => moveRun(run, 'up')}>
          ↑
        </button>
        <button
          type="button"
          aria-label={run.kind === 'recipe' ? 'Move rules down' : 'Move section down'}
          disabled={!runSplit(run) && run.start + run.keys.length === rows.length}
          onclick={() => moveRun(run, 'down')}>
          ↓
        </button>
        {#if run.kind === 'recipe'}
          <Help
            label="Move rules"
            text="Moves all of this recipe's rules together, keeping their order: past the next rule, or the next whole group of rules. You can also drag the handle." />
          <a href={recipeHash(run.id)}>Recipe settings</a>
        {:else}
          <Help
            label="Move section"
            text="Moves all of this section's rules together, keeping their order: past the next rule, or the next whole group of rules. You can also drag the handle. When other rules sit between the section's rules, the first move gathers them where the section starts." />
          <button type="button" onclick={() => renameSectionAsk(run.id)}>Rename section</button>
          <button type="button" class="danger" onclick={() => deleteSectionAsk(run.id)}>Delete section</button>
        {/if}
      </div>
    {/if}
    {#if !run || runOpen(run)}
      <div
        class="rule"
        data-key={row.key}
        tabindex="-1"
        class:dragging={dragKeys?.includes(row.key) ?? false}
        class:locked={row.kind === 'recipe'}
        role="group"
        aria-label={`Rule ${shownNumber[row.key]}: ${row.rule.name}`}
        ondragover={(e) => {
          if (dragKeys !== null) e.preventDefault();
        }}
        ondrop={(e) => {
          e.preventDefault();
          dropAt(i);
        }}>
        <div class="bar">
          <span
            class="handle"
            role="img"
            aria-label="Drag to reorder"
            title="Drag to reorder"
            draggable="true"
            ondragstart={(e) => dragStart(e, [row.key])}
            ondragend={() => (dragKeys = null)}>
            ⠿
          </span>
          {#if row.kind === 'user'}
            <Field
              label="Enabled"
              inline
              help="Off: the rule is kept but does nothing until you turn it back on. Saved with Save.">
              <input
                type="checkbox"
                checked={row.rule.enabled}
                onchange={(e) => setEnabled(row.rule, e.currentTarget.checked)} />
            </Field>
            {#if sections.length}
              <Field
                label="Section"
                inline
                help="Sections only group your rules on this page; order is still priority. Joining a section moves the rule to the end of it.">
                <select
                  value={ofSection(row.rule.id) ?? ''}
                  onchange={(e) =>
                    onChange(assignSection(config, row.rule.id, e.currentTarget.value || null, builtins))}>
                  <option value="">No section</option>
                  {#each sections as s (s.id)}<option value={s.id}>{s.name}</option>{/each}
                </select>
              </Field>
            {/if}
            {#if form && !asYaml}
              <input
                class="name"
                aria-label="Rule name"
                value={form.name}
                oninput={(e) => patch(row.rule.id, { name: e.currentTarget.value })} />
            {:else}
              <span class="name">{row.rule.name}</span>
            {/if}
          {:else}
            <span class="chip" title="Recipe rules can be moved, turned on or off, tested and customized, not edited">
              From recipe · {row.recipeName}
            </span>
            <Field
              label="On"
              helpLabel="On (this recipe rule)"
              inline
              help="Turn this recipe rule on or off without turning off its recipe. Saved with Save.">
              <input
                type="checkbox"
                checked={row.on}
                onchange={(e) => onChange(setRecipeRuleOn(config, row.key, e.currentTarget.checked, builtins))} />
            </Field>
            <span class="name">{row.rule.name}</span>
            {#if inactiveReason(row.rule)}
              <span class="chip inactive" title="This rule can never match until its recipe settings give it patterns">
                Inactive · {inactiveReason(row.rule)}
              </span>
              <a href={recipeHash(row.recipeId)}>Add them in Recipes</a>
            {/if}
          {/if}
          <button type="button" class="test" onclick={() => test(row)}>Test against my open tabs</button>
          {#if testText(row)}<span class="count" role="status">{testText(row)}</span>{/if}
          {#if row.kind === 'user'}
            {#if asYaml}
              {#if form}<button type="button" onclick={() => showForm(row.rule.id)}>Form</button>{/if}
            {:else}
              <button type="button" onclick={() => (yaml[row.rule.id] = true)}>{form ? 'YAML' : 'Edit in YAML'}</button>
            {/if}
          {:else}
            {@const copy = customizedCopy(config, row.key, builtins)}
            {#if copy}
              <button
                type="button"
                class="customize"
                title="This rule already has a customized copy: go to it"
                onclick={() => focusRule(`user/${copy.id}`)}>
                Edit copy
              </button>
            {:else}
              <button
                type="button"
                class="customize"
                disabled={row.error !== undefined}
                onclick={() => customize(row.key)}>
                Customize
              </button>
            {/if}
          {/if}
          <button type="button" aria-label="Move up" disabled={i === 0} onclick={() => move(row.key, i - 1)}>↑</button>
          <button
            type="button"
            aria-label="Move down"
            disabled={i === rows.length - 1}
            onclick={() => move(row.key, i + 1)}>
            ↓
          </button>
          {#if row.kind === 'user'}<button type="button" class="danger" onclick={() => remove(row.rule.id)}>
              Delete
            </button>{/if}
        </div>
        {#if shadowOf(row.key)}
          <p class="warn" role="note">
            <span class="chip">Likely</span>
            {shadowText(shadowOf(row.key)!.name, shadowOf(row.key)!.project)}
          </p>
        {/if}

        {#if row.kind === 'recipe'}
          {#if row.error}<p class="err" role="alert">{row.error}</p>{/if}
          <ul class="summary">
            {#each ruleSummary(row.rule) as l (l)}<li>{l}</li>{/each}
          </ul>
        {:else if asYaml}
          <RuleYaml
            rule={row.rule}
            onChange={(r) => fromYaml(row.rule.id, r)}
            onValidity={(ok) => (yamlInvalid[row.rule.id] = !ok)} />
          {#each errorsForPath(serverErrors, `/rules/${ruleIndex(config, row.rule.id)}`) as m (m)}<p
              class="err"
              role="alert">
              {m}
            </p>{/each}
        {:else if form}
          <RuleFields
            rule={row.rule}
            {form}
            index={ruleIndex(config, row.rule.id)}
            {tabs}
            {serverErrors}
            onPatch={(p) => patch(row.rule.id, p)} />
          {#each errorsForPath(serverErrors, `/rules/${ruleIndex(config, row.rule.id)}/name`) as m (m)}<p
              class="err"
              role="alert">
              name {m}
            </p>{/each}
        {:else}
          <ul class="summary">
            {#each ruleSummary(row.rule) as l (l)}<li>{l}</li>{/each}
          </ul>
          <p class="help">The form cannot show every part of this rule. Use "Edit in YAML" to change it.</p>
          {#each errorsForPath(serverErrors, `/rules/${ruleIndex(config, row.rule.id)}`) as m (m)}<p
              class="err"
              role="alert">
              {m}
            </p>{/each}
        {/if}
      </div>
    {/if}
  {:else}
    <p class="empty">No rules yet.</p>
  {/each}

  <div class="actions">
    <button type="button" onclick={() => onChange(addRule(config))}>Add rule</button>
    <select aria-label="Sample rule" value={sample} onchange={(e) => (sample = e.currentTarget.value)}>
      <option value="" disabled>Choose a sample rule…</option>
      {#each RULE_SAMPLES as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
    </select>
    <button
      type="button"
      disabled={sample === ''}
      onclick={() => {
        const v = sample;
        sample = '';
        void addSample(v);
      }}>
      Add sample
    </button>
    <Help
      label="Sample rules"
      text="Choose a sample, then Add sample: a ready-made rule you can edit, added at the end of the list, below your rules and the recipes you have on. Group tabs by site, by the app name at the end of their title (such as Gmail or GitHub), or by a word in their title. Edit the pattern to fit your tabs. Nothing changes until you Save." />
    <button type="button" class="primary" disabled={!dirty || saving || hasErrors || yamlBlocked} onclick={onSave}>
      Save
    </button>
    {#if hasErrors}<span class="err">Fix pattern errors to save.</span>{/if}
    {#if yamlBlocked}<span class="err">Fix YAML errors to save.</span>{/if}
  </div>
</section>

<style>
  .help {
    color: var(--muted);
    margin: 0 0 12px;
  }
  .rule {
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: 8px;
    padding: 10px;
    margin-bottom: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .rule.locked {
    background: var(--bg);
    border-style: dashed;
  }
  .rule.dragging {
    opacity: 0.5;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .handle {
    cursor: grab;
    user-select: none;
    font-size: 18px;
    color: var(--muted);
  }
  .name {
    flex: 1;
    min-width: 140px;
  }
  .count {
    color: var(--muted);
    font-size: 12px;
  }
  .actions {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-top: 8px;
  }
  .err {
    color: var(--danger);
    font-size: 12px;
    margin: 2px 0 0;
  }
  .warn {
    color: var(--muted);
    font-size: 12px;
    margin: 0;
  }
  .chip {
    display: inline-block;
    border: 1px solid var(--border);
    background: var(--hover);
    border-radius: 8px;
    padding: 0 6px;
    font-size: 11px;
  }
  .empty {
    color: var(--muted);
  }
  .run {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 0 10px;
    font-size: 13px;
  }
  .run-toggle {
    background: none;
    border: 1px dashed var(--border);
    border-radius: 8px;
    padding: 6px 10px;
    color: var(--text);
    cursor: pointer;
    text-align: left;
    flex: 1;
  }
  .run-toggle:hover:not(:disabled) {
    background: var(--hover);
  }
  .run-toggle:disabled {
    cursor: default;
  }
  .run a,
  .bar a {
    font-size: 12px;
  }
  .sections {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 10px;
  }
  .empty-section {
    color: var(--muted);
    cursor: default;
  }
  .chip.inactive {
    color: var(--muted);
    border-style: dashed;
  }
  .summary {
    margin: 0;
    padding-left: 18px;
    font-size: 12px;
    color: var(--muted);
  }
</style>
