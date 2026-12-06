import { describe, expect, it } from 'vitest';
import { MERGE_LOG_DAYS, MERGE_LOG_GRACE_MS, MERGE_LOG_MAX, mergeReason, pruneMergeLog, type MergeEntry } from '../../../src/core/projects/merge-log';
import type { Project } from '../../../src/core/projects/types';

const DAY = 24 * 60 * 60 * 1000;
const project = (key: string): Project => ({ id: `jira:${key}`, recipeId: 'jira', key }) as Project;
const entry = (at: number, key = 'STORY-1'): MergeEntry => ({
  id: `${at}:jira:${key}`,
  at,
  recipeId: 'jira',
  from: project(key),
  intoId: 'jira:EPIC-1',
  why: { source: 'jira.parent', path: [key, 'EPIC-1'] },
});

describe('pruneMergeLog', () => {
  const now = 100 * DAY;
  it('keeps an entry exactly 30 days old and drops an older one', () => {
    const kept = entry(now - MERGE_LOG_DAYS * DAY);
    const dropped = entry(now - MERGE_LOG_DAYS * DAY - 1, 'STORY-2');
    expect(pruneMergeLog([dropped, kept], now)).toEqual([kept]);
  });
  it('keeps the newest 50 of the entries over a day old, dropping the oldest first, newest first in the result', () => {
    const all = Array.from({ length: MERGE_LOG_MAX + 1 }, (_, i) => entry(now - MERGE_LOG_GRACE_MS - i * 1000, `S-${i}`));
    const out = pruneMergeLog([...all].reverse(), now);
    expect(out).toHaveLength(MERGE_LOG_MAX);
    expect(out[0]).toBe(all[0]);
    expect(out).not.toContain(all[MERGE_LOG_MAX]);
  });
  it('never drops an entry under a day old, even beyond 50: the 50 cap applies to older entries only', () => {
    const fresh = Array.from({ length: MERGE_LOG_MAX + 10 }, (_, i) => entry(now - i * 1000, `F-${i}`));
    const old = Array.from({ length: MERGE_LOG_MAX + 1 }, (_, i) => entry(now - MERGE_LOG_GRACE_MS - i * 1000, `O-${i}`));
    const out = pruneMergeLog([...old, ...fresh], now);
    expect(out).toHaveLength(fresh.length + MERGE_LOG_MAX);
    for (const e of fresh) expect(out).toContain(e);
    expect(out).not.toContain(old[MERGE_LOG_MAX]);
  });
  it('orders entries with the same time by id, newest id first, whatever order they were stored in', () => {
    const a = entry(now, 'S-1');
    const b = entry(now, 'S-2');
    expect(pruneMergeLog([a, b], now)).toEqual([b, a]);
    expect(pruneMergeLog([b, a], now)).toEqual([b, a]);
  });
});

describe('mergeReason', () => {
  it('says how the project was rolled up', () => {
    const e = { ...entry(1, 'STORY-5'), why: { source: 'jira.parent', path: ['STORY-5', 'EPIC-1'] } };
    expect(mergeReason(e)).toBe('rolled up via jira.parent: STORY-5 → EPIC-1');
  });
});
