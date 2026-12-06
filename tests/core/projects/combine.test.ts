import { describe, expect, it } from 'vitest';
import { mergeProjects, unmergeProject } from '../../../src/core/projects/combine';
import type { MergeEntry } from '../../../src/core/projects/merge-log';
import type { Project } from '../../../src/core/projects/types';

const proj = (key: string, over: Partial<Project> = {}): Project => ({
  id: `jira:${key}`, recipeId: 'jira', key, updatedAt: 1, createdAt: 1, manual: [], excluded: [], linked: [], ...over,
});
const st = (name: string) => ({ name, category: 'new' as const, via: 'api' as const });

describe('mergeProjects', () => {
  const NOW = 500;

  it('unions manual entries, deduped by URL key and window', () => {
    const r = proj('E-1', { manual: [{ url: 'https://a.test/x', windowId: 1, tabId: 9 }] });
    const k = proj('S-1', { manual: [
      { url: 'https://a.test/x', windowId: 1, tabId: 4 }, { url: 'https://a.test/x', windowId: 2 }, { url: 'https://a.test/y', windowId: 1 },
    ] });
    expect(mergeProjects(r, k, 'E-1', NOW).manual).toEqual([
      { url: 'https://a.test/x', windowId: 1, tabId: 9 }, { url: 'https://a.test/x', windowId: 2 }, { url: 'https://a.test/y', windowId: 1 },
    ]);
  });

  it('dedupes manual entries by normalized URL key', () => {
    const r = proj('E-1', { manual: [{ url: 'https://a.test', windowId: 1 }] });
    const k = proj('S-1', { manual: [{ url: 'https://a.test/', windowId: 1 }] });
    expect(mergeProjects(r, k, 'E-1', NOW).manual).toHaveLength(1);
  });

  it('unions excluded URLs', () => {
    const r = proj('E-1', { excluded: ['a', 'b'] });
    const k = proj('S-1', { excluded: ['b', 'c'] });
    expect(mergeProjects(r, k, 'E-1', NOW).excluded).toEqual(['a', 'b', 'c']);
  });

  it('appends saved tabs deduped by URL key, root first, keeping the root saved time and closed flag', () => {
    const r = proj('E-1', { saved: { tabs: [{ url: 'https://a.test', title: 'A' }], at: 10, closed: true } });
    const k = proj('S-1', { saved: { tabs: [{ url: 'https://a.test/', title: 'A2' }, { url: 'https://b.test', title: 'B' }], at: 20 } });
    expect(mergeProjects(r, k, 'E-1', NOW).saved).toEqual({
      tabs: [{ url: 'https://a.test', title: 'A' }, { url: 'https://b.test', title: 'B' }], at: 10, closed: true,
    });
  });

  it('takes the ticket saved list when the root has none', () => {
    const k = proj('S-1', { saved: { tabs: [{ url: 'https://b.test', title: 'B' }], at: 20 } });
    expect(mergeProjects(proj('E-1'), k, 'E-1', NOW).saved).toEqual({ tabs: [{ url: 'https://b.test', title: 'B' }], at: 20 });
  });

  it('dedupes linked PRs by URL, root first', () => {
    const r = proj('E-1', { linked: [{ url: 'u1', title: 'one', state: 'open' }] });
    const k = proj('S-1', { linked: [{ url: 'u1', title: 'dup', state: 'merged' }, { url: 'u2', title: 'two', state: 'open' }] });
    expect(mergeProjects(r, k, 'E-1', NOW).linked).toEqual([
      { url: 'u1', title: 'one', state: 'open' }, { url: 'u2', title: 'two', state: 'open' },
    ]);
  });

  it('keeps when either keeps', () => {
    expect(mergeProjects(proj('E-1'), proj('S-1', { keep: true }), 'E-1', NOW).keep).toBe(true);
    expect(mergeProjects(proj('E-1', { keep: true }), proj('S-1'), 'E-1', NOW).keep).toBe(true);
    expect(mergeProjects(proj('E-1'), proj('S-1'), 'E-1', NOW).keep).toBeUndefined();
  });

  it('takes name, color, summary and site from the root, else the ticket; status from the root only', () => {
    const k = proj('S-1', { name: 'kn', color: 'red', summary: 'ks', status: st('K'), site: 'k.atlassian.net' });
    const full = mergeProjects(proj('E-1', { name: 'rn', color: 'blue', summary: 'rs', status: st('R'), site: 'r.atlassian.net' }), k, 'E-1', NOW);
    expect(full).toMatchObject({ name: 'rn', color: 'blue', summary: 'rs', status: st('R'), site: 'r.atlassian.net' });
    const bare = mergeProjects(proj('E-1'), k, 'E-1', NOW);
    expect(bare).toMatchObject({ name: 'kn', color: 'red', summary: 'ks', site: 'k.atlassian.net' });
    expect(bare.status).toBeUndefined();
  });

  it('ignores the ticket closedFor, closedAt and closedIds, and keeps the root archivedAt', () => {
    const r = proj('E-1', { archivedAt: 7, closedFor: 3 });
    const k = proj('S-1', { closedFor: 99, closedAt: 98, closedIds: ['x'] });
    const out = mergeProjects(r, k, 'E-1', NOW);
    expect(out).toMatchObject({ archivedAt: 7, closedFor: 3 });
    expect(out.closedAt).toBeUndefined();
    expect(out.closedIds).toBeUndefined();
    const created = mergeProjects(undefined, k, 'E-1', NOW);
    expect(created.closedFor).toBeUndefined();
    expect(created.closedAt).toBeUndefined();
  });

  it('bumps updatedAt to now', () => {
    expect(mergeProjects(proj('E-1', { updatedAt: 9 }), proj('S-1', { updatedAt: 800 }), 'E-1', NOW).updatedAt).toBe(NOW);
  });

  it('creates the root from the ticket data when there is none', () => {
    const k = proj('S-1', {
      name: 'kn', color: 'red', keep: true, site: 'k.atlassian.net', status: st('K'), summary: 'story summary',
      manual: [{ url: 'https://a.test', windowId: 1 }], excluded: ['x'], linked: [{ url: 'u', title: 't', state: 'open' }],
      saved: { tabs: [{ url: 'https://b.test', title: 'B' }], at: 20 },
    });
    const out = mergeProjects(undefined, k, 'E-1', NOW);
    expect(out).toMatchObject({
      id: 'jira:E-1', recipeId: 'jira', key: 'E-1', name: 'kn', color: 'red', keep: true, site: 'k.atlassian.net',
      manual: [{ url: 'https://a.test', windowId: 1 }], excluded: ['x'], linked: [{ url: 'u', title: 't', state: 'open' }],
      saved: { tabs: [{ url: 'https://b.test', title: 'B' }], at: 20 }, updatedAt: NOW, createdAt: NOW,
    });
  });

  it('CR-I2: never takes the ticket status: a created root, or a root with none, has no status until its own lookup', () => {
    const k = proj('S-1', { status: { name: 'Done', category: 'done', via: 'api' } });
    expect(mergeProjects(undefined, k, 'E-1', NOW, 'epic summary').status).toBeUndefined();
    expect(mergeProjects(proj('E-1'), k, 'E-1', NOW).status).toBeUndefined();
    expect(mergeProjects(proj('E-1', { status: st('R') }), k, 'E-1', NOW).status).toEqual(st('R'));
  });

  it('titles a created root by the root summary, never the ticket summary (EG-R9)', () => {
    const k = proj('S-1', { summary: 'story summary' });
    expect(mergeProjects(undefined, k, 'E-1', NOW, 'epic summary').summary).toBe('epic summary');
    expect(mergeProjects(undefined, k, 'E-1', NOW).summary).toBeUndefined();
  });

  it('keeps the own summary of an existing root over rootSummary, and falls back to the ticket one only there', () => {
    const k = proj('S-1', { summary: 'story summary' });
    expect(mergeProjects(proj('E-1', { summary: 'own' }), k, 'E-1', NOW, 'epic summary').summary).toBe('own');
    expect(mergeProjects(proj('E-1'), k, 'E-1', NOW, 'epic summary').summary).toBe('epic summary');
    expect(mergeProjects(proj('E-1'), k, 'E-1', NOW).summary).toBe('story summary');
  });

  it('does not mutate its inputs', () => {
    const r = proj('E-1', { manual: [{ url: 'a', windowId: 1 }], excluded: ['a'], linked: [{ url: 'u1', title: 't', state: 'open' }], saved: { tabs: [{ url: 'a', title: 'A' }], at: 1 } });
    const k = proj('S-1', { manual: [{ url: 'b', windowId: 1 }], excluded: ['b'], linked: [{ url: 'u2', title: 't', state: 'open' }], saved: { tabs: [{ url: 'b', title: 'B' }], at: 2 } });
    const [rc, kc] = [structuredClone(r), structuredClone(k)];
    mergeProjects(r, k, 'E-1', NOW);
    mergeProjects(undefined, k, 'E-1', NOW);
    expect(r).toEqual(rc);
    expect(k).toEqual(kc);
  });
});

describe('unmergeProject', () => {
  const NOW = 900;
  const entry = (from: Project, into: Project | undefined): MergeEntry => ({
    id: `500:${from.id}`, at: 500, recipeId: 'jira', from, intoId: 'jira:E-1', ...(into && { into }),
    why: { source: 'jira.parent', path: [from.key, 'E-1'] },
  });
  const kRec = proj('S-1', {
    name: 'kn', summary: 'story', keep: true,
    manual: [{ url: 'https://k.test/only', windowId: 1, tabId: 4 }, { url: 'https://both.test', windowId: 1, tabId: 5 }],
    excluded: ['k-only', 'both'],
    saved: { tabs: [{ url: 'https://k.test/only', title: 'K' }, { url: 'https://both.test', title: 'Both' }], at: 20 },
    linked: [{ url: 'pr-k', title: 'k', state: 'open' }, { url: 'pr-both', title: 'b', state: 'open' }],
  });
  const rRec = proj('E-1', {
    manual: [{ url: 'https://both.test', windowId: 1, tabId: 9 }], excluded: ['both'],
    saved: { tabs: [{ url: 'https://both.test', title: 'Both' }], at: 10 }, linked: [{ url: 'pr-both', title: 'b', state: 'open' }],
  });

  it('re-creates K from its record, marked noRollUp, and takes from R only what came from K alone', () => {
    const merged = mergeProjects(rRec, kRec, 'E-1', 500);
    // Added to R after the merge: they stay.
    const rNow: Project = {
      ...merged, manual: [...merged.manual, { url: 'https://later.test', windowId: 1 }], excluded: [...merged.excluded, 'later'],
      linked: [...merged.linked, { url: 'pr-later', title: 'l', state: 'open' }],
    };
    const { k, r } = unmergeProject(rNow, entry(kRec, rRec), NOW);
    expect(k).toMatchObject({ id: 'jira:S-1', key: 'S-1', name: 'kn', summary: 'story', keep: true, noRollUp: true, updatedAt: NOW });
    expect(k.excluded).toEqual(kRec.excluded);
    expect(k.saved).toEqual(kRec.saved);
    expect(k.linked).toEqual(kRec.linked);
    expect(r!.manual).toEqual([{ url: 'https://both.test', windowId: 1, tabId: 9 }, { url: 'https://later.test', windowId: 1 }]);
    expect(r!.excluded).toEqual(['both', 'later']);
    expect(r!.saved?.tabs.map((t) => t.url)).toEqual(['https://both.test']);
    expect(r!.linked.map((l) => l.url)).toEqual(['pr-both', 'pr-later']);
    expect(r!.noRollUp).toBeUndefined();
    expect(r!.updatedAt).toBe(NOW);
  });

  it("K's manual entries take the tab id R holds for them now; an entry R keeps loses its id (one entry per tab id)", () => {
    const merged = mergeProjects(rRec, kRec, 'E-1', 500);
    // The browser restarted since: R's copy of the K-only entry was rebound to tab 14.
    const rNow: Project = { ...merged, manual: merged.manual.map((m) => (m.url === 'https://k.test/only' ? { ...m, tabId: 14 } : m)) };
    const { k } = unmergeProject(rNow, entry(kRec, rRec), NOW);
    expect(k.manual).toEqual([{ url: 'https://k.test/only', windowId: 1, tabId: 14 }, { url: 'https://both.test', windowId: 1 }]);
  });

  it('R created by the merge is kept, with only its own later additions', () => {
    const merged = mergeProjects(undefined, kRec, 'E-1', 500, 'epic');
    const rNow: Project = { ...merged, manual: [...merged.manual, { url: 'https://later.test', windowId: 2 }] };
    const { k, r } = unmergeProject(rNow, entry(kRec, undefined), NOW);
    expect(r).toMatchObject({ id: 'jira:E-1', manual: [{ url: 'https://later.test', windowId: 2 }], excluded: [], linked: [] });
    expect(r!.saved).toBeUndefined();
    // Both came to R from K alone: they go back with the tab ids R holds for them.
    expect(k.manual).toEqual([{ url: 'https://k.test/only', windowId: 1, tabId: 4 }, { url: 'https://both.test', windowId: 1, tabId: 5 }]);
  });

  it('R gone since (EG-R11): K alone, without the tab ids of its record', () => {
    const { k, r } = unmergeProject(undefined, entry(kRec, rRec), NOW);
    expect(r).toBeUndefined();
    expect(k).toMatchObject({ id: 'jira:S-1', noRollUp: true, excluded: kRec.excluded, linked: kRec.linked });
    expect(k.manual).toEqual([{ url: 'https://k.test/only', windowId: 1 }, { url: 'https://both.test', windowId: 1 }]);
  });

  it('R10-CLOSEDRESTORE: K comes back with its closed clock started again, a Close group tombstone kept as it was', () => {
    const closed = { ...kRec, keep: undefined, closedFor: 6 * 86_400_000, closedAt: 450, closedIds: ['rc-1'] };
    for (const rNow of [mergeProjects(rRec, closed, 'E-1', 500), undefined]) {
      const { k } = unmergeProject(rNow, entry(closed, rRec), NOW);
      expect(k.closedFor).toBeUndefined();
      expect(k).toMatchObject({ noRollUp: true, closedAt: 450, closedIds: ['rc-1'] });
    }
  });

  it('does not mutate its inputs', () => {
    const rNow = mergeProjects(rRec, kRec, 'E-1', 500);
    const e = entry(kRec, rRec);
    const [rc, ec] = [structuredClone(rNow), structuredClone(e)];
    unmergeProject(rNow, e, NOW);
    expect(rNow).toEqual(rc);
    expect(e).toEqual(ec);
  });

  describe('R2-CR-I3: R loses the name, color, summary and keep it took from K only', () => {
    const k = proj('S-1', {
      name: 'Login work', color: 'red', keep: true, summary: 'Fix login',
      manual: [{ url: 'https://k.test/only', windowId: 1 }], saved: { tabs: [{ url: 'https://k.test/only', title: 'K' }], at: 20 },
    });

    it('R created by the merge loses K\'s name, color and keep; the epic summary stays', () => {
      const { r } = unmergeProject(mergeProjects(undefined, k, 'E-1', 500, 'Epic summary'), entry(k, undefined), NOW);
      expect(r!.name).toBeUndefined();
      expect(r!.color).toBeUndefined();
      expect(r!.keep).toBeUndefined();
      expect(r!.summary).toBe('Epic summary');
    });

    it('an existing R without summary or name loses the ones it took from K', () => {
      const pre = proj('E-1');
      const { r } = unmergeProject(mergeProjects(pre, k, 'E-1', 500), entry(k, pre), NOW);
      expect(r!.summary).toBeUndefined();
      expect(r!.name).toBeUndefined();
    });

    it('R\'s own later changes stay: renamed since, and kept while it holds a saved tab of its own', () => {
      const merged = mergeProjects(undefined, k, 'E-1', 500);
      const rNow: Project = { ...merged, name: 'Epic', saved: { ...merged.saved!, tabs: [...merged.saved!.tabs, { url: 'https://e.test', title: 'E' }] } };
      const { r } = unmergeProject(rNow, entry(k, undefined), NOW);
      expect(r!.name).toBe('Epic');
      expect(r!.keep).toBe(true);
    });

    it('R7-LINKEDKEEP: linked PRs (search results, not user content) never keep R kept', () => {
      // A PR R's card pass found by K's key after the merge is in neither K's record nor R's pre-merge one.
      const found = { url: 'https://github.com/o/r/pull/9', title: 'S-1 fix', state: 'open' as const };
      const created: Project = { ...mergeProjects(undefined, k, 'E-1', 500), linked: [found], linkedKeys: ['E-1', 'S-1'] };
      expect(unmergeProject(created, entry(k, undefined), NOW).r!.keep).toBeUndefined();
      // An existing, unkept R with PRs of its own found by its key: they don't keep it either.
      const pre = proj('E-1', { linked: [{ url: 'https://github.com/o/r/pull/1', title: 'E-1 work', state: 'merged' }] });
      expect(unmergeProject({ ...mergeProjects(pre, k, 'E-1', 500), linked: [...pre.linked, found] }, entry(k, pre), NOW).r!.keep).toBeUndefined();
    });

    it('R kept before the merge stays kept, though nothing is left in it', () => {
      const pre = proj('E-1', { keep: true });
      const { r } = unmergeProject(mergeProjects(pre, k, 'E-1', 500), entry(k, pre), NOW);
      expect(r!.keep).toBe(true);
    });
  });

  it('R2-CR-I2: K\'s key leaves R\'s linked PR keys, and R\'s PRs are searched again', () => {
    const rNow = (linkedKeys: string[]): Project => ({ ...mergeProjects(rRec, kRec, 'E-1', 500), linkedKeys, linkedFetchedAt: 600 });
    const two = unmergeProject(rNow(['E-1', 'S-1']), entry(kRec, rRec), NOW).r!;
    expect(two.linkedKeys).toBeUndefined();
    expect(two.linkedFetchedAt).toBeUndefined();
    expect(unmergeProject(rNow(['E-1', 'S-1', 'S-2']), entry(kRec, rRec), NOW).r!.linkedKeys).toEqual(['E-1', 'S-2']);
  });

  it('R6-CHAINRESTORE: every key K brought leaves R\'s linked PR keys (a subtask merged into K earlier too), R\'s own stays', () => {
    const k: Project = { ...kRec, linkedKeys: ['S-1', 'T-1', 'E-1'] };
    const rNow: Project = { ...mergeProjects(rRec, k, 'E-1', 500), linkedKeys: ['E-1', 'S-1', 'T-1', 'S-2'], linkedFetchedAt: 600 };
    const { r } = unmergeProject(rNow, entry(k, rRec), NOW);
    expect(r!.linkedKeys).toEqual(['E-1', 'S-2']);
    expect(r!.linkedFetchedAt).toBeUndefined();
    const alone: Project = { ...rNow, linkedKeys: ['E-1', 'S-1', 'T-1'] };
    expect(unmergeProject(alone, entry(k, rRec), NOW).r!.linkedKeys).toBeUndefined();
  });
});
