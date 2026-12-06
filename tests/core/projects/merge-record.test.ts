// R2-SF-I1: R's record in a merge log entry, cut to the entries K shares (an entry is O(K), not O(R)).
import { describe, expect, it } from 'vitest';
import { mergeProjects, mergeRecord, unmergeProject } from '../../../src/core/projects/combine';
import type { MergeEntry } from '../../../src/core/projects/merge-log';
import type { Project } from '../../../src/core/projects/types';

const proj = (key: string, over: Partial<Project> = {}): Project => ({
  id: `jira:${key}`, recipeId: 'jira', key, updatedAt: 1, createdAt: 1, manual: [], excluded: [], linked: [], ...over,
});
const k = proj('S-1', {
  manual: [{ url: 'https://k.test/only', windowId: 1 }, { url: 'https://both.test/', windowId: 1 }, { url: 'https://both.test', windowId: 2 }],
  excluded: ['k-only', 'both'],
  saved: { tabs: [{ url: 'https://k.test/only', title: 'K' }, { url: 'https://both.test/', title: 'Both' }], at: 20 },
  linked: [{ url: 'pr-k', title: 'k', state: 'open' }, { url: 'pr-both', title: 'b', state: 'open' }],
});
const r = proj('E-1', {
  name: 'Epic', color: 'red', keep: true, linkedKeys: ['E-1', 'S-0'],
  manual: [{ url: 'https://r.test/only', windowId: 1, tabId: 3 }, { url: 'https://both.test', windowId: 1, tabId: 7 }],
  excluded: ['r-only', 'both'],
  saved: { tabs: [{ url: 'https://r.test/only', title: 'R' }, { url: 'https://both.test', title: 'Both' }], at: 10 },
  linked: [{ url: 'pr-r', title: 'r', state: 'open' }, { url: 'pr-both', title: 'b', state: 'merged' }],
});

describe('mergeRecord', () => {
  it('keeps only R\'s entries that K shares, R\'s other fields, and saved when R had one', () => {
    expect(mergeRecord(r, k)).toEqual({
      ...r, linkedKeys: undefined,
      manual: [{ url: 'https://both.test', windowId: 1, tabId: 7 }], excluded: ['both'],
      saved: { tabs: [{ url: 'https://both.test', title: 'Both' }], at: 10 },
      linked: [{ url: 'pr-both', title: 'b', state: 'merged' }],
    });
    expect(mergeRecord(proj('E-1', { saved: { tabs: [{ url: 'https://r.test/only', title: 'R' }], at: 10 } }), k).saved).toEqual({ tabs: [], at: 10 });
  });

  it('does not mutate its inputs', () => {
    const [rc, kc] = [structuredClone(r), structuredClone(k)];
    const rec = mergeRecord(r, k);
    rec.manual[0]!.tabId = 99;
    rec.saved!.tabs[0]!.title = 'x';
    expect(r).toEqual(rc);
    expect(k).toEqual(kc);
  });

  it('unmergeProject gives the same K and R from the record as from R\'s full copy', () => {
    const e = (into: Project): MergeEntry => ({
      id: `500:${k.id}`, at: 500, recipeId: 'jira', from: k, intoId: r.id, into, why: { source: 'jira.parent', path: ['S-1', 'E-1'] },
    });
    const merged = mergeProjects(r, k, 'E-1', 600);
    const rNow = { ...merged, manual: [...merged.manual, { url: 'https://later.test', windowId: 1 }] };
    expect(unmergeProject(rNow, e(mergeRecord(r, k)), 900)).toEqual(unmergeProject(rNow, e(r), 900));
    const rNoSaved = { ...r, saved: undefined };
    const rNow2 = mergeProjects(rNoSaved, k, 'E-1', 600);
    expect(unmergeProject(rNow2, e(mergeRecord(rNoSaved, k)), 900)).toEqual(unmergeProject(rNow2, e(rNoSaved), 900));
    const rSavedOnlyOwn = { ...r, saved: { tabs: [{ url: 'https://r.test/only', title: 'R' }], at: 10 } };
    const rNow3 = mergeProjects(rSavedOnlyOwn, k, 'E-1', 600);
    rNow3.saved = { ...rNow3.saved!, tabs: rNow3.saved!.tabs.filter((t) => t.url !== 'https://r.test/only') };
    expect(unmergeProject(rNow3, e(mergeRecord(rSavedOnlyOwn, k)), 900)).toEqual(unmergeProject(rNow3, e(rSavedOnlyOwn), 900));
  });
});
