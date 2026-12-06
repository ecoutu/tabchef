import { describe, expect, it } from 'vitest';
import { MERGE_LOG_GRACE_MS, MERGE_LOG_KEY, MERGE_LOG_MAX_BYTES, MergeLogFull, type MergeEntry } from '../../src/core/projects/merge-log';
import type { Project } from '../../src/core/projects/types';
import { MergeLog } from '../../src/engine/merge-log';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const project = (key: string): Project => ({ id: `jira:${key}`, recipeId: 'jira', key }) as Project;
const entry = (at: number, key = 'STORY-1'): MergeEntry => ({
  id: `${at}:jira:${key}`,
  at,
  recipeId: 'jira',
  from: project(key),
  into: project('EPIC-1'),
  intoId: 'jira:EPIC-1',
  why: { source: 'jira.parent', path: [key, 'EPIC-1'] },
});

function fake(initial?: unknown) {
  const store = new Map<string, unknown>(initial === undefined ? [] : [[MERGE_LOG_KEY, initial]]);
  return {
    store,
    get: async (k: string) => store.get(k),
    set: async (k: string, v: unknown) => void store.set(k, v),
  };
}

describe('MergeLog', () => {
  it('round-trips entries, newest first', async () => {
    const local = fake();
    const log = new MergeLog(local, () => NOW);
    const a = entry(NOW - 2000, 'A-1');
    const b = entry(NOW - 1000, 'B-1');
    await log.add(a);
    await log.add(b);
    expect(await new MergeLog(local, () => NOW).list()).toEqual([b, a]);
  });

  it('ignores malformed stored entries and a non-array value', async () => {
    const good = entry(NOW - 1000);
    const bad = [null, 5, { id: 'x' }, { ...good, why: { source: 'jira.parent' } }, { ...good, at: 'now' }, { ...good, from: {} }];
    expect(await new MergeLog(fake([...bad, good]), () => NOW).list()).toEqual([good]);
    expect(await new MergeLog(fake({ nope: 1 }), () => NOW).list()).toEqual([]);
  });

  it('drops expired entries and keeps at most 50 of those over a day old when adding', async () => {
    const local = fake();
    const log = new MergeLog(local, () => NOW);
    await log.add(entry(NOW - 31 * DAY, 'OLD-1'));
    for (let i = 0; i < 51; i++) await log.add(entry(NOW - MERGE_LOG_GRACE_MS - i * 1000, `S-${i}`));
    const list = await log.list();
    expect(list).toHaveLength(50);
    expect(list.some((e) => e.from.key === 'OLD-1' || e.from.key === 'S-50')).toBe(false);
    expect((local.store.get(MERGE_LOG_KEY) as unknown[]).length).toBe(50);
  });

  it('60 merges in one pass (one timestamp): every add() keeps its entry', async () => {
    const log = new MergeLog(fake(), () => NOW);
    const keys = Array.from({ length: 60 }, (_, i) => `S-${i + 1}`);
    for (const k of keys) await log.add(entry(NOW, k));
    const logged = new Set((await log.list()).map((e) => e.from.key));
    expect(keys.filter((k) => !logged.has(k))).toEqual([]);
  });

  it('60 merges, the clock 1 ms further each: the first ones keep their entries too', async () => {
    let t = NOW;
    const log = new MergeLog(fake(), () => t);
    const keys = Array.from({ length: 60 }, (_, i) => `S-${i + 1}`);
    for (const k of keys) { t++; await log.add(entry(t, k)); }
    const logged = new Set((await log.list()).map((e) => e.from.key));
    expect(keys.filter((k) => !logged.has(k))).toEqual([]);
  });

  describe('the byte bound', () => {
    /** An entry a quarter of the bound: three fit, a fourth goes over it. */
    const big = (at: number, key: string): MergeEntry => ({ ...entry(at, key), from: { ...project(key), summary: 'x'.repeat(MERGE_LOG_MAX_BYTES / 4) } });

    it('evicts the oldest entries over a day old to make room', async () => {
      const local = fake();
      const log = new MergeLog(local, () => NOW);
      for (let i = 0; i < 4; i++) await log.add(big(NOW - MERGE_LOG_GRACE_MS - (4 - i) * 1000, `OLD-${i}`));
      await log.add(big(NOW, 'NEW-1'));
      const keys = (await log.list()).map((e) => e.from.key);
      expect(keys[0]).toBe('NEW-1');
      expect(keys).not.toContain('OLD-0');
      expect(JSON.stringify(local.store.get(MERGE_LOG_KEY)).length).toBeLessThanOrEqual(MERGE_LOG_MAX_BYTES);
    });

    it('full of entries under a day old: add() rejects with MergeLogFull and writes nothing', async () => {
      const local = fake();
      const log = new MergeLog(local, () => NOW);
      for (let i = 0; i < 3; i++) await log.add(big(NOW - (i + 1) * 1000, `F-${i}`));
      const before = structuredClone(local.store.get(MERGE_LOG_KEY));
      await expect(log.add(big(NOW, 'NEW-1'))).rejects.toBeInstanceOf(MergeLogFull);
      expect(local.store.get(MERGE_LOG_KEY)).toEqual(before);
      // Later writes still run.
      await log.markRestored(`${NOW - 1000}:jira:F-0`, NOW);
      expect((await log.list()).find((e) => e.from.key === 'F-0')?.restoredAt).toBe(NOW);
    });

    it('a mark never fails on the bound: a log of young entries just under it still takes restoredAt (R5-RESTOREMSG)', async () => {
      const local = fake();
      const log = new MergeLog(local, () => NOW);
      const e = entry(NOW - 1000);
      const pad = MERGE_LOG_MAX_BYTES - 10 - JSON.stringify([{ ...e, from: { ...e.from, summary: '' } }]).length;
      await log.add({ ...e, from: { ...e.from, summary: 'x'.repeat(pad) } });
      expect(JSON.stringify(local.store.get(MERGE_LOG_KEY)).length).toBe(MERGE_LOG_MAX_BYTES - 10);
      await log.markRestored(e.id, NOW);
      expect((await log.list())[0]?.restoredAt).toBe(NOW);
      // add() still refuses.
      await expect(log.add(entry(NOW, 'NEW-1'))).rejects.toBeInstanceOf(MergeLogFull);
    });

    it('full: a second add() within the day rejects without reading the log again (R5-LOGFULL)', async () => {
      const local = fake();
      let reads = 0;
      const counted = { ...local, get: async (k: string) => { reads++; return local.get(k); } };
      let now = NOW;
      const log = new MergeLog(counted, () => now);
      for (let i = 0; i < 3; i++) await log.add(big(NOW - (i + 1) * 1000, `F-${i}`));
      await expect(log.add(big(NOW, 'NEW-1'))).rejects.toBeInstanceOf(MergeLogFull);
      reads = 0;
      now += 60_000;
      await expect(log.add(big(now, 'NEW-2'))).rejects.toBeInstanceOf(MergeLogFull);
      expect(reads).toBe(0);
      // A small entry that still fits is not refused by the guard.
      await log.add(entry(now, 'SMALL-1'));
      expect((await log.list()).map((e) => e.from.key)).toContain('SMALL-1');
    });

    it('full: once the oldest entry is a day old, add() reads again and evicts it (R5-LOGFULL)', async () => {
      const local = fake();
      let now = NOW;
      const log = new MergeLog(local, () => now);
      for (let i = 0; i < 3; i++) await log.add(big(NOW - (3 - i) * 1000, `F-${i}`));
      await expect(log.add(big(NOW, 'NEW-1'))).rejects.toBeInstanceOf(MergeLogFull);
      now = NOW - 3000 + MERGE_LOG_GRACE_MS;
      await log.add(big(now, 'NEW-2'));
      const keys = (await log.list()).map((e) => e.from.key);
      expect(keys[0]).toBe('NEW-2');
      expect(keys).not.toContain('F-0');
    });

    it('full: remove() frees room and clears the guard (R5-LOGFULL)', async () => {
      const local = fake();
      const log = new MergeLog(local, () => NOW);
      for (let i = 0; i < 3; i++) await log.add(big(NOW - (i + 1) * 1000, `F-${i}`));
      await expect(log.add(big(NOW, 'NEW-1'))).rejects.toBeInstanceOf(MergeLogFull);
      await log.remove(`${NOW - 1000}:jira:F-0`);
      await log.add(big(NOW, 'NEW-1'));
      expect((await log.list()).map((e) => e.from.key)).toContain('NEW-1');
    });
  });

  it('marks a restore', async () => {
    const log = new MergeLog(fake(), () => NOW);
    const e = entry(NOW - 1000);
    await log.add(e);
    await log.markRestored(e.id, NOW);
    expect((await log.list())[0]?.restoredAt).toBe(NOW);
  });

  it('keeps both entries when two adds overlap', async () => {
    const log = new MergeLog(fake(), () => NOW);
    await Promise.all([log.add(entry(NOW - 2000, 'A-1')), log.add(entry(NOW - 1000, 'B-1'))]);
    expect(await log.list()).toHaveLength(2);
  });
});
