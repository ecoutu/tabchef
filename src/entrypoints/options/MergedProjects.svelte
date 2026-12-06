<script lang="ts">
  import { onMount } from 'svelte';
  import { send } from '../../ui/send';
  import type { MergeSummary } from '../../core/projects/merge-log';

  /**
   * Jira epic grouping: the merge log (newest first), each merge with Restore, a restored one with Merge again, and one
   * merged again since with neither (its record is out of date).
   */
  let merges = $state<MergeSummary[]>([]);
  let error = $state('');

  const time = (at: number): string => new Date(at).toLocaleString();

  async function load(): Promise<void> {
    const r = await send({ type: 'projects.merges' });
    if (r.ok) merges = (Array.isArray(r.data) ? r.data : []).slice().sort((a, b) => b.at - a.at); else error = `Could not list the merged projects: ${r.error}`;
  }

  async function restore(m: MergeSummary): Promise<void> {
    error = '';
    const r = await send({ type: 'projects.restoreMerge', id: m.id });
    if (!r.ok) { error = `Could not restore ${m.from}: ${r.error}`; return; }
    merges = merges.map((x) => (x.id === m.id ? { ...x, restoredAt: Date.now() } : x));
  }

  async function mergeAgain(m: MergeSummary): Promise<void> {
    error = '';
    const r = await send({ type: 'projects.allowMerge', id: m.id });
    if (!r.ok) { error = `Could not merge ${m.from} again: ${r.error}`; return; }
    await load();
  }

  onMount(load);
</script>

<section class="merged">
  <h2>Merged projects</h2>
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  {#if merges.length === 0}<p class="empty">No merged projects.</p>{/if}
  <ul>
    {#each merges as m (m.id)}
      <li>
        <span>{m.from} merged into {m.into}</span>
        <span class="at">{time(m.at)}</span>
        {#if m.superseded}
          <span class="restored">Merged again</span>
        {:else if m.restoredAt === undefined}
          <button type="button" aria-label={`Restore ${m.from}`} onclick={() => restore(m)}>Restore</button>
        {:else}
          <span class="restored">Restored</span>
          <button type="button" aria-label={`Merge ${m.from} again`} onclick={() => mergeAgain(m)}>Merge again</button>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  h2 { font-size: 15px; margin: 16px 0 6px; }
  ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; max-width: 560px; }
  li { display: flex; gap: 8px; align-items: center; border: 1px solid var(--border); background: var(--surface); border-radius: 6px; padding: 6px 8px; }
  li > span:first-child { flex: 1; }
  .at, .restored, .empty { color: var(--muted); }
  .err { color: var(--danger); }
</style>
