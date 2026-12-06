import { describe, expect, it } from 'vitest';
import { mergeProjects } from '../../../src/core/projects/combine';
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
