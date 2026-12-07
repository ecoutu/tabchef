<script lang="ts">
  // Recipes page (M2 T15, route #/recipes): one card per recipe with its needs, its status and the status of each of
  // its rules (R45: "Paused: needs access to <host>" from recipes.list), and a params form generated from ParamDef.
  //
  // Every change previews first (spec §6.10, R52: the dialog opens only for real effects). Enable follows R5: the
  // click handler calls requestNeeds FIRST, synchronously (it needs the user gesture), then preview.change for the
  // config with the recipe enabled, then on Apply recipes.enable {id, params, baseRev}. Denied recipe-level needs stop
  // there; denied rule-level needs (Finished / Meet) still enable, and that rule shows paused.
  //
  // Capability levels (M3 T12): a recipe that declares `levels` lists each as "<label>: available" or "<label>: locked,
  // needs <what>". A locked host level has a button that requests its hosts and permissions (requestNeeds first, in the click; also when only a permission such as scripting is missing); a
  // locked connection level links to the Connections page, and so does an available one whose connection needs a new
  // sign-in (needs-reauth keeps the level, M3-R89). The list reloads on permission changes and on the
  // background's `connections.changed` broadcast, so levels follow a sign-in or a needs-reauth while the page is open.
  //
  // Each card starts collapsed to its name, status and description (#248); its toggle shows the rules, levels, params and
  // actions. Open cards stay open across reloads. A running recipe whose body holds an action (a paused rule's unlock, a
  // sign-in) says "Needs attention" in its header and starts open, until its toggle is used. A card with a setting in
  // error stays open (its toggle is disabled), as a Rules page section does. `openId`
  // (`#/recipes?open=<id>`) opens that card and scrolls to it.
  import { onMount, tick, untrack } from 'svelte';
  import { browser } from 'wxt/browser';
  import type { Config } from '../../core/types';
  import type { ParamDef, Rule } from '../../core/lang/types';
  import { ruleOn } from '../../core/lang/compile';
  import { isConnectionsChangedMessage, type RecipeListItem } from '../../engine/messages/protocol';
  import type { LevelStatus, NeedStatus } from '../../engine/permissions';
  import type { PreviewResult } from '../../core/lang/preview';
  import { send } from '../../ui/send';
  import { RECIPES_GUIDE_URL } from '../../ui/routes';
  import { onPermissionsChanged, requestNeeds } from '../../ui/permissions';
  import { previewThenApply } from '../../ui/preview-flow';
  import { completeParams, hostParams, paramErrors, requestedNeeds, withRecipe } from '../../ui/recipes-model';
  import { inactiveReason, recipeBody, ruleRows } from '../../ui/rules/rows';
  import { builtinRecipes } from '../../recipes/load';
  import Field from './Field.svelte';
  import LinesField from './LinesField.svelte';
  import PreviewDialog from './PreviewDialog.svelte';

  /**
   * `saved` / `baseRev`: the stored config and its rev (App). `dirty`: unsaved rule edits, which a recipe change would
   * conflict with. `openId`: the card to open and scroll to once the list loads (`#/recipes?open=<id>`).
   */
  let {
    saved,
    baseRev,
    dirty,
    onApplied,
    openId,
  }: { saved: Config; baseRev?: string; dirty: boolean; onApplied: () => void; openId?: string } = $props();

  let items = $state<RecipeListItem[]>([]);
  let listRev = $state<string | undefined>(undefined);
  let loadError = $state('');
  /** Params form values per recipe: always the complete object (setParams / enable replace it whole, T8). */
  let values = $state<Record<string, Record<string, unknown>>>({});
  /** JSON of each recipe's stored params at the last load: a change there resets that card's form. */
  const storedParams: Record<string, string> = {};
  let messages = $state<Record<string, { text: string; error: boolean }>>({});
  let busy = $state<string | null>(null);
  let preview = $state<{ result: PreviewResult; answer: (apply: boolean) => void } | null>(null);
  /**
   * Cards the user opened (true) or closed (false) by recipe id; absent = open only while it needs attention. A setting
   * in error keeps its card open either way: collapsed, the error would hide while Enable / Save stay blocked.
   */
  let open = $state<Record<string, boolean>>({});
  /** Whether the `openId` card was scrolled to (once per `openId`, as soon as the list has it). */
  let scrolled = false;

  const builtins = builtinRecipes();
  const bodyOf = (id: string) => {
    const ref = saved.recipes.find((r) => r.id === id);
    return ref ? recipeBody(ref, builtins) : undefined;
  };

  async function load(): Promise<void> {
    const r = await send({ type: 'recipes.list' });
    if (!r.ok) {
      loadError = r.error;
      return;
    }
    if (!Array.isArray(r.data?.recipes)) return;
    loadError = '';
    items = r.data.recipes;
    listRev = r.data.rev;
    // Keep a card's unsaved param edits across reloads (another card's action, a permission change, a config change)
    // unless that recipe's stored params changed: then the stored values win (fix round 1).
    const next: Record<string, Record<string, unknown>> = {};
    for (const i of items) {
      const json = JSON.stringify(i.params);
      const kept = values[i.id];
      next[i.id] = kept && storedParams[i.id] === json ? kept : completeParams(i.paramDefs, i.params);
      storedParams[i.id] = json;
    }
    values = next;
    await scrollToOpenId();
  }

  async function scrollToOpenId(): Promise<void> {
    const id = openId;
    if (!id || scrolled || !items.some((i) => i.id === id)) return;
    scrolled = true;
    await tick();
    document.getElementById(`recipe-${id}`)?.closest('section')?.scrollIntoView?.({ block: 'start' });
  }

  // A new `openId` (a link to one recipe) opens its card and scrolls to it; leaving it (the Recipes tab) changes nothing.
  $effect(() => {
    const id = openId;
    if (!id) return;
    untrack(() => {
      open[id] = true;
      scrolled = false;
      void scrollToOpenId();
    });
  });

  $effect(() => {
    void saved;
    void load();
  });
  /** Whether onPermissionsChanged is subscribed: a grant then reloads through it (one recipes.list per grant). */
  let watchingPermissions = false;
  onMount(() => {
    const stops: (() => void)[] = [];
    try {
      stops.push(
        onPermissionsChanged(() => {
          void load();
        }),
      );
      watchingPermissions = true;
    } catch {
      /* no permissions events here */
    }
    // A connection's status changed (signed in on #/connections, or needs-reauth in the background): levels follow.
    const onMsg = (m: unknown): void => {
      if (isConnectionsChangedMessage(m)) void load();
    };
    try {
      browser.runtime.onMessage.addListener(onMsg);
      stops.push(() => browser.runtime.onMessage.removeListener(onMsg));
    } catch {
      /* no runtime here */
    }
    return () => {
      for (const stop of stops) stop();
    };
  });

  const hostOf = (p: string): string => /^[^:]+:\/\/([^/:]+)/.exec(p)?.[1] ?? p;
  function needsText(item: RecipeListItem): string {
    const n = requestedNeeds(item);
    const parts = [];
    if (n.origins.length) parts.push(`Needs access to ${n.origins.map(hostOf).join(', ')}`);
    const perms = n.permissions.filter((p) => p !== 'scripting' || n.origins.length === 0);
    if (perms.length) parts.push(`Needs the ${perms.join(', ')} permission`);
    return parts.join('. ');
  }
  const recipeStatus = (i: RecipeListItem): string =>
    !i.enabled ? 'Off' : i.status.ok ? 'On' : (i.status.reason ?? 'Paused');
  /** Why each enabled recipe rule (by `<recipe>/<rule>` key) can never match, from `saved`: one ruleRows per change (#250). */
  const inactive = $derived(
    new Map(
      ruleRows(saved, builtins).flatMap((r) => {
        const why = r.kind === 'recipe' ? inactiveReason(r.rule) : undefined;
        return why ? [[r.key, why] as const] : [];
      }),
    ),
  );
  function ruleStatus(i: RecipeListItem, rule: Rule): string {
    const ruleId = rule.id;
    // Effective state: ruleOn, the rule compileProgram uses (the #/rules override, else the body default).
    if (!i.enabled || !ruleOn(saved.recipes.find((r) => r.id === i.id) ?? {}, rule)) return 'Off';
    if (!i.status.ok) return i.status.reason ?? 'Paused';
    const st = i.rules[`${i.id}/${ruleId}`]?.status;
    if (st && !st.ok) return st.reason ?? 'Paused';
    // With the stored params substituted, a rule may never match (e.g. an empty URL list param).
    const why = inactive.get(`${i.id}/${ruleId}`);
    return why ? `Inactive: ${why}` : 'Active';
  }
  /**
   * #225: a paused rule of an enabled recipe that declares no levels (Merged PRs) gets the unlock actions a locked level
   * has: Allow access for its missing hosts / permissions, and a link to #/connections when an alternative is a connection.
   */
  function pausedRule(
    i: RecipeListItem,
    rule: Rule,
  ): { missing?: NeedStatus['missing']; connection: boolean } | undefined {
    if (i.levels?.length || !i.enabled || !i.status.ok || !ruleOn(saved.recipes.find((r) => r.id === i.id) ?? {}, rule))
      return undefined;
    const st = i.rules[`${i.id}/${rule.id}`]?.status;
    if (!st || st.ok) return undefined;
    const connection = Boolean(
      rule.needs?.connections?.length || rule.needs?.anyOf?.some((a) => a.connections?.length),
    );
    return { ...((st.missing.origins.length || st.missing.permissions.length) && { missing: st.missing }), connection };
  }
  /** #248: a running recipe whose collapsed body holds an action: a paused rule's unlock (#225) or a sign-in (M3-R89). */
  const needsAttention = (i: RecipeListItem): boolean =>
    i.enabled &&
    i.status.ok &&
    (Boolean(i.levels?.some((l) => l.available && l.reauth?.length)) ||
      Boolean(bodyOf(i.id)?.rules.some((r) => pausedRule(i, r))));
  const levelText = (l: LevelStatus): string =>
    l.available ? `${l.label}: available` : `${l.label}: locked, needs ${l.needs ?? ''}`;
  /**
   * Request a locked level's hosts. requestNeeds is the first statement (user gesture). A grant reloads through
   * onPermissionsChanged; only without that subscription does the answer reload here (never both).
   */
  function allowLevel(item: RecipeListItem, l: LevelStatus): void {
    allow(
      item.id,
      { origins: l.missing?.origins ?? [], permissions: l.missing?.permissions ?? [] },
      `${l.label}: ${deniedText({ reason: `needs ${l.needs ?? 'missing permissions'}` }, 'Not allowed')}`,
    );
  }
  /**
   * allowLevel for any needs (a paused rule's, #225): requestNeeds first, in the click. A denied (or failed) prompt
   * says so on the card with `denied`.
   */
  function allow(id: string, missing: NeedStatus['missing'], denied: string): void {
    const granted = requestNeeds(missing);
    messages[id] = { text: '', error: false };
    void granted
      .catch(() => false)
      .then((ok) => {
        if (!ok) say(id, denied, true);
        if (!watchingPermissions) void load();
      });
  }
  const deniedText = (s: Pick<NeedStatus, 'reason'>, what = 'Not enabled'): string =>
    `${what}: ${(s.reason ?? 'missing permissions').replace(/^Paused: /, '')} (permission denied).`;
  const errorsOf = (i: RecipeListItem): Record<string, string> =>
    paramErrors(i.paramDefs, values[i.id] ?? {}, hostParams(bodyOf(i.id)));
  const rev = (): string | undefined => baseRev ?? listRev;
  const say = (id: string, text: string, error = false): void => {
    messages[id] = { text, error };
  };

  const confirmPreview = (result: PreviewResult): Promise<boolean> =>
    new Promise((resolve) => {
      preview = {
        result,
        answer: (apply) => {
          preview = null;
          resolve(apply);
        },
      };
    });

  /** preview.change for `config` → [Apply] → `apply`; then reload (App reloads its config through onApplied). */
  async function change(id: string, config: Config, apply: () => ReturnType<typeof send>, done: string): Promise<void> {
    const out = await previewThenApply(config, confirmPreview, apply);
    busy = null;
    if (out.status === 'cancelled') return;
    if (out.status === 'failed') {
      say(id, `Could not preview: ${out.error}`, true);
      return;
    }
    const r = out.value;
    if (r.ok) say(id, done);
    else if (r.error === 'conflict') say(id, 'Settings changed elsewhere. Reloaded; try again.', true);
    else {
      say(id, r.errors?.length ? `${r.error}: ${r.errors.join('; ')}` : r.error, true);
      return;
    }
    await load();
    onApplied();
  }

  /** Enable (R5). requestNeeds is the first statement: nothing may be awaited before it (user gesture). */
  function enable(item: RecipeListItem): void {
    const granted = requestNeeds(requestedNeeds(item));
    void finishEnable(item, granted);
  }

  async function finishEnable(item: RecipeListItem, granted: Promise<boolean>): Promise<void> {
    const id = item.id;
    busy = id;
    messages[id] = { text: '', error: false };
    const params = $state.snapshot(values[id] ?? {});
    const ok = await granted.catch(() => false);
    // Recipe-level needs gate the enable (R5); denied rule-level needs only pause their rule.
    if (!ok && !item.status.ok) {
      busy = null;
      say(id, deniedText(item.status), true);
      return;
    }
    const cfg = withRecipe($state.snapshot(saved), id, { enabled: true, params }, builtins);
    const baseRev = rev();
    await change(
      id,
      cfg,
      () => send({ type: 'recipes.enable', id, params, ...(baseRev !== undefined && { baseRev }) }),
      'Enabled.',
    );
  }

  async function disable(item: RecipeListItem): Promise<void> {
    const id = item.id;
    busy = id;
    const baseRev = rev();
    await change(
      id,
      withRecipe($state.snapshot(saved), id, { enabled: false }),
      () => send({ type: 'recipes.disable', id, ...(baseRev !== undefined && { baseRev }) }),
      'Disabled.',
    );
  }

  async function saveParams(item: RecipeListItem): Promise<void> {
    const id = item.id;
    busy = id;
    const params = $state.snapshot(values[id] ?? {});
    const baseRev = rev();
    await change(
      id,
      withRecipe($state.snapshot(saved), id, { params }),
      () => send({ type: 'recipes.setParams', id, params, ...(baseRev !== undefined && { baseRev }) }),
      'Saved.',
    );
  }

  /**
   * An edit also pins its card open (#248): one open only for attention or for an error would otherwise close with
   * it, hiding the edit (and the field being typed in). A field shows only on an open card, so this never opens one.
   */
  const set = (id: string, name: string, v: unknown): void => {
    values[id] = { ...values[id], [name]: v };
    open[id] = true;
  };
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const kind = (d: ParamDef): 'enum' | 'boolean' | 'number' | 'list' | 'text' =>
    d.enum
      ? 'enum'
      : d.type === 'boolean'
        ? 'boolean'
        : d.type === 'number'
          ? 'number'
          : d.type === 'string[]'
            ? 'list'
            : 'text';
</script>

<section class="page">
  <p class="help">
    Recipes are ready-made rules. Enabling one shows what it would do to your open tabs first. <a
      href={RECIPES_GUIDE_URL}
      target="_blank"
      rel="noopener noreferrer">
      Guide to recipes and rules
    </a>
  </p>
  {#if loadError}<p class="err" role="alert">{loadError}</p>{/if}
  {#if dirty}<p class="warn" role="note">You have unsaved rule edits. Save or discard your rule edits first.</p>{/if}
  {#if preview}
    <PreviewDialog
      result={preview.result}
      onApply={() => preview?.answer(true)}
      onCancel={() => preview?.answer(false)} />
  {/if}

  {#each items as item (item.id)}
    {@const body = bodyOf(item.id)}
    {@const errs = errorsOf(item)}
    {@const locked = Object.keys(errs).length > 0}
    {@const attention = needsAttention(item)}
    {@const opened = locked || (open[item.id] ?? attention)}
    {@const blocked = dirty || busy !== null || locked}
    <section class="card" aria-label={item.name}>
      <div class="head">
        <h2>
          <button
            type="button"
            class="toggle"
            aria-expanded={opened}
            aria-controls={opened ? `recipe-${item.id}` : undefined}
            disabled={locked}
            title={locked ? 'Kept open while a setting here has an error' : undefined}
            onclick={() => {
              if (!locked) open[item.id] = !opened;
            }}>
            <span aria-hidden="true">{opened ? '▾' : '▸'}</span>
            {item.name}
          </button>
        </h2>
        {#if attention}<span class="attention">Needs attention</span>{/if}
        <span class="status" class:paused={item.enabled && !item.status.ok}>{recipeStatus(item)}</span>
      </div>
      <p>{item.description}</p>
      {#if opened}
        <div class="body" id={`recipe-${item.id}`}>
          {#if needsText(item)}<p class="needs">{needsText(item)}</p>{/if}
          {#if body?.rules.length}
            <ul class="rules">
              {#each body.rules as r (r.id)}
                {@const unlock = pausedRule(item, r)}
                {@const st = ruleStatus(item, r)}
                <li data-rule={`${item.id}/${r.id}`}>
                  {r.name}:
                  <span class:paused={st.startsWith('Paused')}>{st}</span>{#if unlock?.missing}{@const missing =
                      unlock.missing}
                    <button
                      type="button"
                      disabled={busy !== null}
                      onclick={() =>
                        allow(
                          item.id,
                          missing,
                          `${r.name}: ${deniedText(item.rules[`${item.id}/${r.id}`]?.status ?? {}, 'Not allowed')}`,
                        )}>
                      Allow access
                    </button>{/if}{#if unlock?.connection}
                    <a href="#/connections">Set up a connection</a>{/if}
                </li>
              {/each}
            </ul>
          {/if}

          {#if item.levels?.length}
            <ul class="levels" aria-label="Capability levels">
              {#each item.levels as l (l.id)}
                <li data-level={l.id}>
                  <span class="level-text" class:locked={!l.available}>{levelText(l)}</span>
                  {#if !l.available && l.missing?.connections.length}
                    <a href="#/connections">Set up a connection</a>
                  {:else if !l.available && (l.missing?.origins.length || l.missing?.permissions.length)}
                    <button type="button" disabled={busy !== null} onclick={() => allowLevel(item, l)}>
                      Allow access
                    </button>
                  {:else if l.available && l.reauth?.length}
                    <a href="#/connections" class="reauth">Sign in again</a>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}

          {#if Object.keys(item.paramDefs).length}
            <div class="params">
              {#each Object.entries(item.paramDefs) as [name, def] (name)}
                {@const v = values[item.id]?.[name]}
                {#if kind(def) === 'list'}
                  <LinesField
                    label={def.label}
                    value={strList(v)}
                    rows={3}
                    help={def.help}
                    onChange={(l) => set(item.id, name, l)} />
                {:else if kind(def) === 'enum'}
                  <Field label={def.label} help={def.help}>
                    <select
                      value={String(v)}
                      onchange={(e) => {
                        const s = e.currentTarget.value;
                        set(
                          item.id,
                          name,
                          def.enum?.find((o) => String(o) === s),
                        );
                      }}>
                      {#each def.enum ?? [] as opt (String(opt))}<option value={String(opt)}>
                          {String(opt)}
                        </option>{/each}
                    </select>
                  </Field>
                {:else if kind(def) === 'boolean'}
                  <Field label={def.label} help={def.help} inline>
                    <input
                      type="checkbox"
                      checked={v === true}
                      onchange={(e) => set(item.id, name, e.currentTarget.checked)} />
                  </Field>
                {:else if kind(def) === 'number'}
                  <Field label={def.label} help={def.help}>
                    <input
                      type="number"
                      value={typeof v === 'number' ? v : ''}
                      oninput={(e) => set(item.id, name, e.currentTarget.valueAsNumber)} />
                  </Field>
                {:else}
                  <Field label={def.label} help={def.help}>
                    <input
                      value={typeof v === 'string' ? v : ''}
                      oninput={(e) => set(item.id, name, e.currentTarget.value)} />
                  </Field>
                {/if}
                {#if errs[name]}<p class="err" role="alert">{def.label}: {errs[name]}</p>{/if}
              {/each}
            </div>
          {/if}

          <div class="actions">
            {#if item.enabled}
              <button type="button" disabled={blocked} onclick={() => saveParams(item)}>Save settings</button>
              <button type="button" disabled={dirty || busy !== null} onclick={() => disable(item)}>Disable</button>
            {:else}
              <button type="button" class="primary" disabled={blocked} onclick={() => enable(item)}>Enable</button>
            {/if}
            {#if messages[item.id]?.text}
              <span
                class={messages[item.id]!.error ? 'err' : 'ok'}
                role={messages[item.id]!.error ? 'alert' : 'status'}>
                {messages[item.id]!.text}
              </span>
            {/if}
          </div>
        </div>
      {/if}
    </section>
  {:else}
    {#if !loadError}<p class="muted">Loading recipes…</p>{/if}
  {/each}
</section>

<style>
  .help,
  .muted {
    color: var(--muted);
    margin: 0 0 12px;
  }
  .card {
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: 8px;
    padding: 10px 12px;
    margin-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .card p {
    margin: 0;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  h2 {
    font-size: 15px;
    margin: 0;
    flex: 1;
  }
  .toggle {
    background: none;
    border: none;
    border-radius: 4px;
    padding: 0 4px;
    margin-left: -4px;
    font: inherit;
    color: var(--text);
    cursor: pointer;
    text-align: left;
  }
  .toggle:hover:not(:disabled) {
    background: var(--hover);
  }
  .toggle:disabled {
    cursor: default;
  }
  .attention {
    font-size: 12px;
    color: var(--danger);
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .status {
    font-size: 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 0 8px;
  }
  .paused {
    color: var(--danger);
  }
  .needs {
    color: var(--muted);
    font-size: 12px;
  }
  .rules {
    margin: 0;
    padding-left: 18px;
    font-size: 13px;
  }
  .rules li > button,
  .rules li > a {
    margin-left: 8px;
  }
  .levels {
    margin: 0;
    padding-left: 18px;
    font-size: 13px;
  }
  .levels li {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .locked {
    color: var(--muted);
  }
  .params {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 8px;
  }
  .actions {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .err {
    color: var(--danger);
    font-size: 12px;
  }
  .ok {
    color: var(--accent);
    font-size: 12px;
  }
  .warn {
    color: var(--danger);
    margin: 0 0 8px;
  }
</style>
