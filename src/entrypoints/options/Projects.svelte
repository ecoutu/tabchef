<script lang="ts">
  // The Projects page (M4 T3): one link per project (projects.list) to its Project home. M4 T6 (M4-R8): a New project
  // form (a name, then projects.create of a Manual project), open on `#/projects?new=<tabId>` (the context menu's "Add
  // to project › New project…", with that tab), else behind a New project button; Create opens the new project's home.
  // M4-R10: with the Manual projects recipe off (R68: off on installs from before it), a note links to the Recipes page,
  // where it is turned on through the preview; no form. Unknown (config.get failed): the form, and Create's error.
  // M4 T8: a "Save a group" list of the open groups no project holds (projects.groups; self-contained: it loads and
  // saves by itself), each with a Save button (projects.saveGroup, then the new project's home). Not offered when the
  // recipe is off (the engine then lists none).
  // M4 T9: three sections, Open (projects.list; Close and archive on a ticket Done by fresh data, M3-R90), Saved (kept,
  // nothing open: Reopen, Archive) and Archived ("Archived: reopen?" when a rule assigns its key: Reopen, Unarchive), from
  // projects.savedLists; kept current like Project home (M4-R6: config.changed and every LIVE_MS while visible).
  // Open's order (#217): the first list is most recently active first; later lists keep each project in place (one that
  // leaves Open and comes back returns to it) and add a new one at the end (keepOrder). The options page holds the order
  // (`cardOrder`), so going to a project home or another page and back keeps it; opening or reloading the page sorts again.
  import { onDestroy, onMount, tick } from 'svelte';
  import { send } from '../../ui/send';
  import { createProjectActions, startLiveRefresh, type Toast } from '../../ui/project-actions';
  import {
    buildProjectCards,
    keepOrder,
    projectSubtitle,
    type CardOrder,
    type ProjectCard,
  } from '../../ui/projects-model';
  import { projectHomeHash, recipeHash } from '../../ui/routes';
  import ProjectTitle from '../../ui/ProjectTitle.svelte';
  import { requestPermissions } from '../../ui/permissions';
  import Field from './Field.svelte';
  import type { SyncStatus } from '../../engine/project-sync';
  import type { SavedProjectData } from '../../core/projects/types';

  /** The route's `new` param: the tab to put in the new project. */
  let {
    newTab,
    initialError,
    cardOrder,
  }: {
    newTab?: string;
    initialError?: string;
    /** Open's card order (#217), held by the options page so a remount keeps it; without it this page holds its own. */
    cardOrder?: CardOrder;
  } = $props();

  let cards = $state<ProjectCard[] | undefined>(undefined);
  // svelte-ignore state_referenced_locally
  let error = $state(initialError ?? ''); // M4 T8: the context menu's failed Save group as project
  // Read once: the route remounts this page ({#key}) when `new` changes.
  // svelte-ignore state_referenced_locally
  let formOpen = $state(newTab !== undefined);
  let name = $state('');
  let creating = $state(false);
  /** Whether the manual-project recipe is on; undefined until (or unless) config.get answers. */
  let manualOn = $state<boolean | undefined>(undefined);
  let groups = $state<{ id: number; title: string; color: string; tabCount: number }[]>([]);
  let savingGroup = $state<number | undefined>(undefined);
  let saved = $state<SavedProjectData[]>([]);
  let archived = $state<SavedProjectData[]>([]);
  /** After Close and archive: the closed tabs' recently-closed entries, which Undo reopens (recent.undo). */
  let toast = $state<Toast | undefined>(undefined);
  let seq = 0;
  /** Without `cardOrder`: this page's own card order (#217). */
  const ownOrder: CardOrder = {};
  let sync = $state<SyncStatus>({ enabled: false, wanted: false });
  let syncError = $state('');
  let syncBox = $state<HTMLInputElement | undefined>(undefined);
  const result = $derived(sync.lastResult && 'error' in sync.lastResult ? undefined : sync.lastResult);
  const notices = $derived(Array.isArray(sync.notices) ? sync.notices : []);
  const syncFailure = $derived(sync.lastResult && 'error' in sync.lastResult ? sync.lastResult.error : '');
  const empty = $derived(cards !== undefined && cards.length === 0 && saved.length === 0 && archived.length === 0);
  const tabId = $derived(newTab !== undefined && /^\d+$/.test(newTab) ? Number(newTab) : undefined);

  async function create(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!name.trim() || creating) return;
    creating = true;
    const r = await send({
      type: 'projects.create',
      recipeId: 'manual-project',
      name: name.trim(),
      ...(tabId !== undefined && { tabIds: [tabId] }),
    });
    creating = false;
    if (!r.ok) {
      error = r.error;
      return;
    }
    error = '';
    window.location.hash = projectHomeHash(r.data.id);
  }

  async function saveGroup(id: number): Promise<void> {
    if (savingGroup !== undefined) return;
    savingGroup = id;
    const r = await send({ type: 'projects.saveGroup', groupId: id });
    savingGroup = undefined;
    if (!r.ok) {
      error = r.error;
      return;
    }
    error = '';
    window.location.hash = projectHomeHash(r.data.id);
  }

  function ago(at: number): string {
    const min = Math.max(0, Math.floor((Date.now() - at) / 60_000));
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.floor(h / 24);
    return `${d} ${d === 1 ? 'day' : 'days'} ago`;
  }

  async function loadSync(): Promise<void> {
    // Read defensively: the sync block must never break the page.
    const r = await send({ type: 'projects.sync.status' });
    if (r.ok && r.data && typeof r.data === 'object') sync = r.data;
  }

  /** The permission request is the first statement: Chrome needs the click's user gesture, lost after any await. */
  async function toggleSync(e: Event): Promise<void> {
    const box = e.currentTarget as HTMLInputElement;
    const enabled = box.checked;
    const granted = enabled ? requestPermissions({ permissions: ['bookmarks'] }) : undefined;
    syncError = '';
    if (granted && !(await granted.catch(() => false))) {
      box.checked = false;
      syncError = 'Sync stays off: Chrome did not give Tabchef access to your bookmarks.';
      return;
    }
    const r = await send({ type: 'projects.sync.set', enabled });
    if (!r.ok) {
      box.checked = sync.wanted;
      syncError = r.error;
      return;
    }
    sync = r.data;
    box.checked = sync.wanted;
  }

  /**
   * M4-R46/R47: clears the sync notes shown (projects.sync.dismiss up to the newest one listed; one a sync added since
   * the page read the status stays). When the block goes, focus moves to the sync toggle, not the page body.
   */
  async function dismissNotes(): Promise<void> {
    const r = await send({ type: 'projects.sync.dismiss', upTo: Math.max(...notices.map((n) => n.at)) });
    if (!r.ok) {
      syncError = r.error;
      return;
    }
    sync = r.data;
    await tick();
    if (notices.length === 0) syncBox?.focus();
  }

  /** Paused (the toggle on, the bookmarks permission taken away): asks for it again, in the click, then resumes. */
  async function allowSync(): Promise<void> {
    const granted = requestPermissions({ permissions: ['bookmarks'] });
    syncError = '';
    if (!(await granted.catch(() => false))) {
      syncError = 'Sync stays paused: Chrome did not give Tabchef access to your bookmarks.';
      return;
    }
    const r = await send({ type: 'projects.sync.set', enabled: true });
    if (!r.ok) {
      syncError = r.error;
      return;
    }
    sync = r.data;
  }

  /** The three sections and the Save a group list. An error stays until an action succeeds (an initial one too). */
  async function load(): Promise<void> {
    const n = ++seq;
    const [r, l, g] = await Promise.all([
      send({ type: 'projects.list' }),
      send({ type: 'projects.savedLists' }),
      send({ type: 'projects.groups' }),
    ]);
    if (n !== seq) return; // a newer read is on its way
    if (r.ok) {
      const held = cardOrder ?? ownOrder;
      ({ cards, order: held.ids } = keepOrder(held.ids, buildProjectCards(r.data)));
    } else error = r.error;
    // Read defensively: the Saved / Archived and group lists must never break the page.
    const lists = l.ok ? (l.data as Partial<Record<'saved' | 'archived', unknown>> | null) : undefined;
    if (lists) {
      saved = Array.isArray(lists.saved) ? lists.saved : [];
      archived = Array.isArray(lists.archived) ? lists.archived : [];
    }
    if (g.ok && Array.isArray(g.data)) groups = g.data;
  }

  const actions = createProjectActions({
    reload: load,
    setError: (e) => {
      error = e;
    },
    getToast: () => toast,
    setToast: (t) => {
      toast = t;
    },
  });
  const { closeAndArchive, reopen, archive, unarchive, undo } = actions;

  let stopLive: (() => void) | undefined;
  onDestroy(() => stopLive?.());

  onMount(async () => {
    stopLive = startLiveRefresh(load);
    void send({ type: 'config.get' }).then(
      (c) => {
        // Read defensively: this note must never break the page.
        const refs: unknown = c.ok ? (c.data as { config?: { recipes?: unknown } } | null)?.config?.recipes : undefined;
        if (Array.isArray(refs))
          manualOn = refs.some(
            (r: { id?: unknown; enabled?: unknown }) => r?.id === 'manual-project' && r.enabled === true,
          );
      },
      () => {},
    );
    void loadSync();
    await load();
  });
</script>

<section>
  <h2>Projects</h2>
  {#if manualOn === false}
    <p class="muted">
      Manual projects are turned off. Turn them on under <a href={recipeHash('manual-project')}>Recipes</a> to create a project.
    </p>
  {:else if formOpen}
    <form class="new" onsubmit={create}>
      <label for="new-project-name">Project name</label>
      <input id="new-project-name" bind:value={name} />
      <button type="submit" disabled={!name.trim() || creating}>Create</button>
    </form>
  {:else}
    <button
      type="button"
      onclick={() => {
        formOpen = true;
      }}>
      New project
    </button>
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  <div class="sync">
    <Field
      inline
      label="Sync kept projects across your devices"
      help="Sync saves your kept projects as folders in a visible Tabchef folder in Other bookmarks, and Chrome Sync carries it to your other devices. Delete a project's folder there and Tabchef removes that project on your other devices only if it has not changed there since the last sync; otherwise it stays and is listed here. A project with tabs open on a device is not removed there, only no longer kept. If the Tabchef folder is missing, nothing is deleted and your projects are written again. If Chrome starts using a different Tabchef folder (you sign in or out of Chrome, or switch accounts), nothing is removed: your projects and that folder's are combined, so projects or saved tabs removed since this device last synced with that folder may come back. While a folder inside Tabchef cannot be read, a project that has synced before and whose folder is not found is not updated or removed on this device until that folder is fixed or removed; the sync status names the folder. Editing the tabs in the bookmark manager is fine. Reordering tabs or groups does not sync. Chrome shows saved groups on the bookmarks bar itself, and extensions cannot hide them.">
      <input type="checkbox" bind:this={syncBox} checked={sync.wanted} onchange={toggleSync} />
    </Field>
    {#if syncError}<p class="err" role="alert">{syncError}</p>{/if}
    {#if sync.wanted && !sync.enabled}
      <p class="muted">
        Sync is paused: Tabchef no longer has access to your bookmarks.
        <button type="button" onclick={allowSync}>Allow access to bookmarks</button>
      </p>
    {:else if sync.enabled}
      <div class="muted" role="status">
        {#if syncFailure}
          <p>The last sync failed: {syncFailure}</p>
        {:else if sync.lastSyncAt === undefined}
          <p>Not synced yet.</p>
        {:else}
          <p>
            {`Last synced ${ago(sync.lastSyncAt)}.${result ? ` ${result.merged} ${result.merged === 1 ? 'project' : 'projects'} merged.` : ''}`}
          </p>
        {/if}
        {#if result && result.ignored.length > 0}
          <p>Skipped ({result.ignored.length})</p>
          <ul class="plain">
            {#each result.ignored as c, i (i)}<li>{c}</li>{/each}
          </ul>
        {/if}
      </div>
    {/if}
    {#if notices.length > 0}
      <!-- M4-R46: one-time reports, kept until dismissed; shown while sync is paused or off too. -->
      <div class="muted">
        <p>
          {`Sync notes (${notices.length})`}
          <button type="button" aria-label="Dismiss sync notes" onclick={dismissNotes}>Dismiss</button>
        </p>
        <ul class="plain">
          {#each notices as n, i (i)}<li>{`${n.text} (${ago(n.at)})`}</li>{/each}
        </ul>
      </div>
    {/if}
  </div>
  {#if toast}
    {@const t = toast}
    <p class="toast" role="status">
      {t.text}
      {#if t.ids.length > 0}<button type="button" onclick={() => undo(t.ids)}>Undo</button>{/if}
    </p>
  {/if}
  {#if cards === undefined && !error}<p class="muted" role="status">Loading projects…</p>{/if}
  {#if empty}
    <p class="muted">
      No projects yet. Create one with New project, or turn on a Jira ticket or GitHub issue recipe and open a ticket or
      issue.
    </p>
  {/if}
  {#if cards && cards.length > 0}
    <section aria-labelledby="projects-open">
      <h3 id="projects-open">Open</h3>
      <ul>
        {#each cards as c (c.id)}
          <li>
            <a href={projectHomeHash(c.id)}><ProjectTitle title={c.title} subtitle={c.subtitle} /></a>
            {#if c.status}<span class="status">{c.status.label}</span>{/if}
            <span class="muted">{c.tabCount} {c.tabCount === 1 ? 'tab' : 'tabs'}</span>
            {#if c.done}
              <button type="button" aria-label={`Close and archive ${c.title}`} onclick={() => closeAndArchive(c.id)}>
                Close and archive
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
  {#if saved.length > 0}
    <section aria-labelledby="projects-saved">
      <h3 id="projects-saved">Saved</h3>
      <ul>
        {#each saved as p (p.id)}
          {@const s = projectSubtitle(p)}
          <li>
            <a href={projectHomeHash(p.id)}><ProjectTitle title={p.title} subtitle={s} /></a>
            <span class="muted">{p.savedCount} saved {p.savedCount === 1 ? 'tab' : 'tabs'}</span>
            {#if p.savedCount > 0}
              <button type="button" aria-label={`Reopen ${p.title}`} onclick={() => reopen(p.id)}>Reopen</button>
            {/if}
            <button type="button" aria-label={`Archive ${p.title}`} onclick={() => archive(p.id)}>Archive</button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
  {#if archived.length > 0}
    <section aria-labelledby="projects-archived">
      <h3 id="projects-archived">Archived</h3>
      <ul>
        {#each archived as p (p.id)}
          {@const s = projectSubtitle(p)}
          <li>
            <a href={projectHomeHash(p.id)}><ProjectTitle title={p.title} subtitle={s} /></a>
            {#if p.held > 0}<span class="note">Archived: reopen?</span>{/if}
            <button type="button" aria-label={`Reopen ${p.title}`} onclick={() => reopen(p.id)}>Reopen</button>
            <button type="button" aria-label={`Unarchive ${p.title}`} onclick={() => unarchive(p.id)}>Unarchive</button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
  {#if groups.length > 0 && manualOn !== false}
    <h3>Save a group</h3>
    <ul>
      {#each groups as g (g.id)}
        <li>
          <span class={`swatch g-${g.color}`} aria-hidden="true"></span>
          <span class="grow">{g.title || 'Name the group in Chrome to save it'}</span>
          <span class="muted">{g.tabCount} {g.tabCount === 1 ? 'tab' : 'tabs'}</span>
          {#if g.title}
            <button
              type="button"
              aria-label={`Save ${g.title}`}
              disabled={savingGroup !== undefined}
              onclick={() => saveGroup(g.id)}>
              Save
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  h3 {
    font-size: 14px;
    margin: 16px 0 4px;
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .swatch {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex: none;
    background: #5f6368;
  }
  .g-blue {
    background: #1a73e8;
  }
  .g-red {
    background: #d93025;
  }
  .g-yellow {
    background: #f9ab00;
  }
  .g-green {
    background: #188038;
  }
  .g-pink {
    background: #d01884;
  }
  .g-purple {
    background: #a142f4;
  }
  .g-cyan {
    background: #007b83;
  }
  .g-orange {
    background: #fa903e;
  }
  h2 {
    font-size: 16px;
    margin: 0 0 8px;
  }
  .new {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 8px;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
  }
  li a {
    flex: 1;
    min-width: 0;
    color: var(--accent);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status {
    font-size: 12px;
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 1px 8px;
    color: var(--muted);
  }
  .sync {
    margin: 8px 0;
  }
  .sync p {
    margin: 2px 0;
  }
  ul.plain li {
    border: 0;
    padding: 0 0 0 12px;
    display: list-item;
    list-style: disc inside;
  }
  .muted {
    color: var(--muted);
  }
  .err {
    color: var(--danger);
  }
  .note {
    font-size: 12px;
    color: var(--accent);
  }
  .toast {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--surface);
  }
</style>
