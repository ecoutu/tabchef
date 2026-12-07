import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  afterConfigChange,
  CLOSE_ALARM_PREFIX,
  CLOSE_SUGGESTIONS_KEY,
  CloseExecutor,
  PENDING_CLOSES_KEY,
  type CloseExecutorDeps,
} from '../../src/engine/close-executor';
import { SafetyService } from '../../src/engine/safety';
import { PermissionsManager } from '../../src/engine/permissions';
import { RecentlyClosed } from '../../src/core/safety/recently-closed';
import { defaultConfig } from '../../src/core/config/defaults';
import { FakeBrowserPort } from '../../src/platform/fake-port';
import type { Config, TabSnap } from '../../src/core/types';
import type { Program, Rule } from '../../src/core/lang/types';
import type { WhyEntry } from '../../src/core/safety/why-log';
import { programOf } from '../helpers/config';
import { fakeAlarms, sessionKv } from '../helpers/worker-state';

type NewTab = Omit<TabSnap, 'index' | 'groupId'> & Partial<Pick<TabSnap, 'index' | 'groupId'>>;
const CB = 'https://example.com/cb?code=1';
const tab = (id: number, url: string, o: Partial<NewTab> = {}): NewTab => ({
  id,
  windowId: 1,
  url,
  title: `t${id}`,
  pinned: false,
  incognito: false,
  discarded: false,
  active: false,
  audible: false,
  ...o,
});
const closeRule = (
  close: { after?: string; mode?: 'auto' | 'suggest' } = { after: '3s' },
  o: Partial<Rule> = {},
): Rule => ({
  id: 'cb',
  name: 'Callback',
  enabled: true,
  match: { url: 'example.com/cb*' },
  actions: [{ close }],
  ...o,
});
const cfgOf = (rules: Rule[]): Config => ({ ...defaultConfig(), rules, order: rules.map((r) => `user/${r.id}`) });

/** One worker: a CloseExecutor over a real SafetyService, sharing `store` (storage.session), `alarms` and `port` across restarts. */
function worker(env: Env, over: Partial<CloseExecutorDeps> = {}, program?: Program) {
  const { port, store, cfg } = env;
  const logs: WhyEntry[] = [];
  const recentlyClosed = new RecentlyClosed();
  const safety = new SafetyService(port, {
    recentlyClosed,
    log: { add: () => {} },
    schedule: () => {},
    exemptOnce: () => {},
    armExemption: () => () => {},
    api: { executeScript: async () => {}, sendMessage: async () => ({ ok: true }), createNotification: async () => {} },
    bannerFile: 'banner.js',
  });
  const toast = vi.spyOn(safety, 'toast').mockResolvedValue();
  const banner = vi.fn(async () => true);
  const alarms = env.alarms.alarms;
  const alarmApi = env.alarms.at;
  const facts = new Map<number, { texts: string[]; extracts: Record<string, string>; formEdited: boolean }>();
  const deps: CloseExecutorDeps = {
    safety,
    recentlyClosed,
    log: {
      add: (e) => {
        logs.push(e);
      },
    },
    facts: { get: (id) => facts.get(id) },
    banner,
    alarms: alarmApi,
    session: store,
    ...over,
  };
  const ex = new CloseExecutor(port, async () => program ?? programOf(cfg.c), deps);
  const closes = () => port.calls.filter((c) => c.method === 'closeTab').map((c) => c.args[0]);
  return { ex, safety, toast, banner, alarms, alarmApi, logs, recentlyClosed, facts, closes };
}

type Env = ReturnType<typeof env>;
function env(rules: Rule[] = [closeRule()]) {
  const port = new FakeBrowserPort();
  port.addWindow(1, { focused: true });
  port.addWindow(2);
  return { port, store: sessionKv(), alarms: fakeAlarms(() => Date.now()), cfg: { c: cfgOf(rules) } };
}

describe('CloseExecutor', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("auto close after 3 s: closeTab once at 3,000 ms, recorded, logged, undo toast in the window's active tab", async () => {
    const e = env();
    e.port.addTab(tab(1, 'https://other.test/', { active: true }));
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([
      expect.objectContaining({ tabId: 2, url: CB, ruleKey: 'user/cb', fireAt: 1_003_000 }),
    ]);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(w.closes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.closes()).toEqual([2]);
    expect(w.recentlyClosed.list()).toEqual([
      expect.objectContaining({ url: CB, reason: 'Callback', ruleId: 'user/cb', windowId: 1, tabId: 2 }),
    ]);
    expect(w.logs).toContainEqual(expect.objectContaining({ tabId: 2, ruleId: 'user/cb', action: 'auto-close' }));
    expect(w.toast).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ url: CB }),
      expect.objectContaining({ id: 1 }),
    );
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.closes()).toEqual([2]);
  });

  it('a close rule on a source field reads TabFacts.source from the sources provider (M3 T11)', async () => {
    const e = env();
    const url = 'https://github.com/acme/api/pull/7';
    e.port.addTab(tab(1, 'https://other.test/', { active: true }));
    e.port.addTab(tab(2, url));
    const base = programOf(cfgOf([]));
    const program: Program = {
      ...base,
      rules: [
        {
          key: 'rec/merged',
          recipeId: 'rec',
          index: 0,
          dryRun: false,
          rule: {
            id: 'merged',
            name: 'Merged PR',
            enabled: true,
            source: {
              connection: 'github',
              query: 'github.pull_request',
              args: { owner: '{o}', repo: '{r}', number: '{n}' },
              fields: { state: 'state' },
            },
            match: {
              all: [
                { url: 'github.com/:o/:r/pull/:n' },
                { field: { field: 'source.state', op: '==', value: 'merged' } },
              ],
            },
            actions: [{ close: { after: '1s' } }],
          },
        },
      ],
    };
    let state = 'open';
    const factsFor = vi.fn((id: number, u?: string) =>
      id === 2 && u === url ? { 'rec/merged': { data: { state } } } : undefined,
    );
    const w = worker(e, { sources: { factsFor } }, program);
    await w.ex.evaluate(2);
    expect(e.store.data[PENDING_CLOSES_KEY] ?? []).toEqual([]);
    state = 'merged';
    await w.ex.evaluate(2);
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'rec/merged' })]);
    expect(factsFor).toHaveBeenCalledWith(2, url);
  });

  describe('M3-R90: stale or unknown source data never drives a close', () => {
    const url = 'https://github.com/acme/api/pull/8';
    const sourceProgram = (match: Rule['match'], mode: 'auto' | 'suggest' = 'auto'): Program => ({
      ...programOf(cfgOf([])),
      rules: [
        {
          key: 'rec/merged',
          recipeId: 'rec',
          index: 0,
          dryRun: false,
          rule: {
            id: 'merged',
            name: 'Merged PR',
            enabled: true,
            source: {
              connection: 'github',
              query: 'github.pull_request',
              args: { owner: '{o}', repo: '{r}', number: '{n}' },
              fields: { state: 'state' },
            },
            match,
            actions: [{ close: { after: '1s', mode } }],
          },
        },
      ],
    });
    const mergedMatch: Rule['match'] = {
      all: [{ url: 'github.com/:o/:r/pull/:n' }, { field: { field: 'source.state', op: '==', value: 'merged' } }],
    };
    function setupStale(match: Rule['match'] = mergedMatch, mode: 'auto' | 'suggest' = 'auto') {
      const e = env();
      e.port.addTab(tab(1, 'https://other.test/', { active: true }));
      e.port.addTab(tab(2, url));
      const src: { entry: { data?: Record<string, unknown>; stale?: boolean } | undefined } = {
        entry: { data: { state: 'merged' }, stale: true },
      };
      const factsFor = (id: number) => (id === 2 && src.entry ? { 'rec/merged': src.entry } : undefined);
      const w = worker(e, { sources: { factsFor } }, sourceProgram(match, mode));
      const skips = () => w.logs.filter((l) => l.action === 'close-skipped');
      return { e, w, src, skips, pending: () => (e.store.data[PENDING_CLOSES_KEY] as unknown[] | undefined) ?? [] };
    }

    it('a merged entry that is stale is not scheduled; the skip is logged once per page', async () => {
      const t = setupStale();
      await t.w.ex.onCommitted(2);
      await t.w.ex.evaluate(2);
      await t.w.ex.evaluate(2);
      expect(t.pending()).toEqual([]);
      expect(t.skips()).toEqual([
        expect.objectContaining({ tabId: 2, ruleId: 'rec/merged', detail: 'Not closed: its source data is stale' }),
      ]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.w.closes()).toEqual([]);
      // Fresh again: the next evaluation schedules and closes.
      t.src.entry = { data: { state: 'merged' } };
      await t.w.ex.evaluate(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.w.closes()).toEqual([2]);
    });

    it('data that turns stale between scheduling and the fire time: dropped at fire time and logged, not closed', async () => {
      const t = setupStale();
      t.src.entry = { data: { state: 'merged' } };
      await t.w.ex.onCommitted(2);
      await t.w.ex.evaluate(2);
      expect(t.pending()).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'rec/merged' })]);
      t.src.entry = { data: { state: 'merged' }, stale: true };
      await vi.advanceTimersByTimeAsync(1_000);
      await t.w.ex.idle();
      expect(t.w.closes()).toEqual([]);
      expect(t.pending()).toEqual([]);
      expect(t.skips()).toEqual([
        expect.objectContaining({ tabId: 2, detail: 'Not closed: its source data is stale' }),
      ]);
      expect(t.w.recentlyClosed.list()).toEqual([]);
    });

    it('a source rule whose data is unknown (no entry) never closes, even when its match reads no field', async () => {
      const t = setupStale({ url: 'github.com/:o/:r/pull/:n' });
      t.src.entry = undefined;
      await t.w.ex.onCommitted(2);
      await t.w.ex.evaluate(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.w.closes()).toEqual([]);
      expect(t.skips()).toEqual([expect.objectContaining({ detail: 'Not closed: its source data is unknown' })]);
    });

    it('M3-R92: a merged PR just under autoCloseAfter is armed by the age tick (evaluateAll) once mergedAt crosses it', async () => {
      const agoMatch: Rule['match'] = {
        all: [mergedMatch, { field: { field: 'source.mergedAt', op: '<', value: { ago: '1h' } } }],
      };
      const t = setupStale(agoMatch);
      // vi's fake Date starts at 1_000_000 ms: merged 1 h - 30 s ago.
      t.src.entry = { data: { state: 'merged', mergedAt: new Date(1_000_000 - 3_600_000 + 30_000).toISOString() } };
      await t.w.ex.onCommitted(2);
      await t.w.ex.evaluate(2);
      expect(t.pending()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000); // one age tick later, nothing else happened
      expect(t.pending()).toEqual([]);
      await t.w.ex.evaluateAll(); // what the age.tick alarm runs
      expect(t.pending()).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'rec/merged' })]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.w.closes()).toEqual([2]);
      expect(t.skips()).toEqual([]);
    });

    it('M3-R92: a skipped stale close re-arms when the entry turns fresh with the same data (sourceUpdated -> evaluate)', async () => {
      const t = setupStale();
      await t.w.ex.onCommitted(2);
      await t.w.ex.evaluate(2);
      expect(t.skips()).toHaveLength(1);
      t.src.entry = { data: { state: 'merged' } }; // SourceService reports the flag flip: onUpdated -> evaluate
      await t.w.ex.evaluate(2);
      expect(t.pending()).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'rec/merged' })]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.w.closes()).toEqual([2]);
    });

    it('M3-R92: a stale winner falls through to the next live close rule (auto, or a suggestion), like dry run', async () => {
      for (const mode of ['auto', 'suggest'] as const) {
        const e = env();
        e.port.addTab(tab(1, 'https://other.test/', { active: true }));
        e.port.addTab(tab(2, url));
        const base = sourceProgram(mergedMatch);
        const lower: Program['rules'][number] = {
          key: 'user/all-prs',
          index: 1,
          dryRun: false,
          rule: {
            id: 'all-prs',
            name: 'All PRs',
            enabled: true,
            match: { url: 'github.com/*/pull/*' },
            actions: [{ close: { after: '2s', mode } }],
          },
        };
        const factsFor = (id: number) =>
          id === 2 ? { 'rec/merged': { data: { state: 'merged' }, stale: true } } : undefined;
        const w = worker(e, { sources: { factsFor } }, { ...base, rules: [...base.rules, lower] });
        await w.ex.onCommitted(2);
        await w.ex.evaluate(2);
        expect(w.logs.filter((l) => l.action === 'close-skipped')).toEqual([
          expect.objectContaining({ ruleId: 'rec/merged' }),
        ]);
        if (mode === 'suggest') {
          expect(w.ex.suggestions()).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'user/all-prs' })]);
        } else {
          expect(e.store.data[PENDING_CLOSES_KEY] as unknown[]).toEqual([
            expect.objectContaining({ tabId: 2, ruleKey: 'user/all-prs' }),
          ]);
          await vi.advanceTimersByTimeAsync(2_000);
          expect(w.closes()).toEqual([2]);
          expect(w.recentlyClosed.list()).toEqual([expect.objectContaining({ ruleId: 'user/all-prs' })]);
        }
      }
    });

    it('M3-R95a: under (global) dry run a stale source close logs no "Would close" (live would skip it)', async () => {
      const e = env();
      e.port.addTab(tab(1, 'https://other.test/', { active: true }));
      e.port.addTab(tab(2, url));
      const base = sourceProgram(mergedMatch);
      const src: { entry: { data?: Record<string, unknown>; stale?: boolean } } = {
        entry: { data: { state: 'merged' }, stale: true },
      };
      const factsFor = (id: number) => (id === 2 ? { 'rec/merged': src.entry } : undefined);
      const w = worker(
        e,
        { sources: { factsFor } },
        { ...base, rules: base.rules.map((r) => ({ ...r, dryRun: true })) },
      );
      await w.ex.onCommitted(2);
      await w.ex.evaluate(2);
      expect(w.logs.filter((l) => l.action === 'would-close')).toEqual([]);
      src.entry = { data: { state: 'merged' } }; // fresh: now the dry run previews the close
      await w.ex.evaluate(2);
      expect(w.logs.filter((l) => l.action === 'would-close')).toEqual([
        expect.objectContaining({ tabId: 2, ruleId: 'rec/merged', detail: 'Would close (dry run)' }),
      ]);
      expect(w.closes()).toEqual([]);
    });

    it('M3-R95a: a dry-run close rule ranked after a stale live winner gets its "Would close" logged', async () => {
      const e = env();
      e.port.addTab(tab(1, 'https://other.test/', { active: true }));
      e.port.addTab(tab(2, url));
      const base = sourceProgram(mergedMatch);
      const lower: Program['rules'][number] = {
        key: 'user/all-prs',
        index: 1,
        dryRun: true,
        rule: {
          id: 'all-prs',
          name: 'All PRs',
          enabled: true,
          match: { url: 'github.com/*/pull/*' },
          actions: [{ close: { after: '2s' } }],
        },
      };
      const factsFor = (id: number) =>
        id === 2 ? { 'rec/merged': { data: { state: 'merged' }, stale: true } } : undefined;
      const w = worker(e, { sources: { factsFor } }, { ...base, rules: [...base.rules, lower] });
      await w.ex.onCommitted(2);
      await w.ex.evaluate(2);
      expect(w.logs.filter((l) => l.action === 'close-skipped')).toEqual([
        expect.objectContaining({ ruleId: 'rec/merged' }),
      ]);
      expect(w.logs.filter((l) => l.action === 'would-close')).toEqual([
        expect.objectContaining({ tabId: 2, ruleId: 'user/all-prs', detail: 'Would close (dry run)' }),
      ]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(w.closes()).toEqual([]);
    });

    it('a stale entry is not suggested either, and an earlier suggestion of that rule goes away', async () => {
      const t = setupStale(mergedMatch, 'suggest');
      t.src.entry = { data: { state: 'merged' } };
      await t.w.ex.evaluate(2);
      expect(t.w.ex.suggestions()).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'rec/merged' })]);
      t.src.entry = { data: { state: 'merged' }, stale: true };
      await t.w.ex.evaluate(2);
      expect(t.w.ex.suggestions()).toEqual([]);
    });
  });

  it('form edited at 2 s: no close, banner called', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(2_000);
    w.safety.markFormEdited(2, CB);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.closes()).toEqual([]);
    expect(w.banner).toHaveBeenCalledWith(2, 'protected-close', 'user/cb');
    expect(w.ex.suggestions()).toEqual([]);
  });

  it('the tab became active in the focused window: banner, not close', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    e.port.state.tabs.find((t) => t.id === 2)!.active = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.banner).toHaveBeenCalledTimes(1);
  });

  it('the URL changed before the fire time: nothing happens', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    e.port.state.tabs.find((t) => t.id === 2)!.url = 'https://example.com/cb?code=2';
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.banner).not.toHaveBeenCalled();
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([]);
  });

  it('Review Focus #4: a worker restart and rearm() close exactly once; a second rearm() does not close again', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w1 = worker(e);
    await w1.ex.onCommitted(2);
    await w1.ex.evaluate(2);
    vi.clearAllTimers(); // the worker dies with its timers (this also resets the fake clock)
    vi.setSystemTime(1_005_000);
    const w2 = worker(e);
    await w2.ex.rearm();
    await vi.advanceTimersByTimeAsync(0);
    expect(w2.closes()).toEqual([2]);
    await w2.ex.rearm();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w2.closes()).toEqual([2]);
  });

  it('rearm() before the fire time re-arms the remaining delay', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w0 = worker(e);
    await w0.ex.onCommitted(2);
    await w0.ex.evaluate(2);
    vi.clearAllTimers(); // the worker dies with its timers (this also resets the fake clock)
    vi.setSystemTime(1_001_000);
    const w2 = worker(e);
    await w2.ex.rearm();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(w2.closes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(w2.closes()).toEqual([2]);
  });

  it('suggest mode: suggestions() lists it (persisted for a restarted worker), nothing closes', async () => {
    const e = env([closeRule({ mode: 'suggest' })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.closes()).toEqual([]);
    expect(w.ex.suggestions()).toEqual([{ tabId: 2, url: CB, ruleKey: 'user/cb', reason: 'Callback' }]);
    expect(e.store.data[CLOSE_SUGGESTIONS_KEY]).toEqual([expect.objectContaining({ tabId: 2, ruleKey: 'user/cb' })]);
    const w2 = worker(e);
    await w2.ex.ready;
    expect(w2.ex.suggestions()).toEqual([{ tabId: 2, url: CB, ruleKey: 'user/cb', reason: 'Callback' }]);
  });

  it('a suggestion goes away when its tab navigates away or closes', async () => {
    const e = env([closeRule({ mode: 'suggest' })]);
    e.port.addTab(tab(2, CB));
    e.port.addTab(tab(3, `${CB}3`));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onCommitted(3);
    await w.ex.evaluate(3);
    expect(w.ex.suggestions().map((s) => s.tabId)).toEqual([2, 3]);
    e.port.state.tabs.find((t) => t.id === 2)!.url = 'https://other.test/';
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onTabRemoved(3);
    expect(w.ex.suggestions()).toEqual([]);
    expect(e.store.data[CLOSE_SUGGESTIONS_KEY]).toEqual([]);
  });

  it('dry run: no closeTab, the why-log has a dry-run entry', async () => {
    const e = env([closeRule({ after: '3s' }, { dryRun: true })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.logs).toContainEqual(
      expect.objectContaining({ tabId: 2, ruleId: 'user/cb', action: 'would-close', detail: 'Would close (dry run)' }),
    );
    await w.ex.onFacts(2); // re-evaluation of the same page does not log it again
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.logs.filter((l) => l.action === 'would-close')).toHaveLength(1);
  });

  it('banner unavailable: goes to suggestions', async () => {
    const e = env();
    e.port.addTab(tab(2, CB, { pinned: true }));
    const w = worker(e);
    w.banner.mockResolvedValue(false);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.ex.suggestions()).toEqual([{ tabId: 2, url: CB, ruleKey: 'user/cb', reason: 'Callback' }]);
    await w.ex.onFacts(2); // a protected tab is not re-armed by later facts
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.closes()).toEqual([]);
  });

  it('delays over 25 s use chrome.alarms (close:<tabId>); onAlarm fires it', async () => {
    const e = env([closeRule({ after: '2m' })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    expect(w.alarms.get(`${CLOSE_ALARM_PREFIX}2`)?.scheduledTime).toBe(1_000_000 + 120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(w.closes()).toEqual([]); // no setTimeout
    await w.ex.onAlarm(`${CLOSE_ALARM_PREFIX}2`);
    expect(w.closes()).toEqual([2]);
  });

  it('a 25 s delay uses setTimeout', async () => {
    const e = env([closeRule({ after: '25s' })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    expect(w.alarmApi.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(w.closes()).toEqual([2]);
  });

  it('pause-all or a paused rule keeps the entry pending; rearm() after resume closes it', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const paused = new Set<string>();
    const w = worker(e, { isRulePaused: (k) => paused.has(k) });
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    w.safety.pause('15m');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(e.store.data[PENDING_CLOSES_KEY]).toHaveLength(1);
    w.safety.resume();
    paused.add('user/cb');
    await w.ex.rearm();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.closes()).toEqual([]);
    expect(e.store.data[PENDING_CLOSES_KEY]).toHaveLength(1);
    paused.clear();
    await w.ex.rearm();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.closes()).toEqual([2]);
  });

  it('a paused recipe rule keeps its entry through re-evaluation (the Program leaves paused rules out)', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const paused = new Set<string>();
    const w = worker(e, { isRulePaused: (k) => paused.has(k) });
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    paused.add('user/cb');
    e.cfg.c = cfgOf([]); // as compiled without the paused rule
    await w.ex.onFacts(2);
    expect(e.store.data[PENDING_CLOSES_KEY]).toHaveLength(1);
  });

  it('the rule no longer wins at fire time: dropped', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    e.cfg.c = cfgOf([closeRule({ after: '3s' }, { id: 'other' }), closeRule()]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([]);
  });

  it('anchors are never auto-closed', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const anchor = { on: false };
    const w = worker(e, { isAnchor: () => anchor.on });
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    anchor.on = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.banner).not.toHaveBeenCalled();
  });

  it('an undone close is exempt until its URL changes (R24)', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.exempt(2, CB);
    await vi.advanceTimersByTimeAsync(3_000);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    e.port.state.tabs.find((t) => t.id === 2)!.url = 'https://example.com/cb?code=9';
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([2]);
  });

  it('form state unobservable: a tab active since commit is not closed', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e, { observesForm: () => false });
    w.banner.mockResolvedValue(false);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onActivated(2); // the user looked at it, then switched away
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.ex.suggestions().map((s) => s.tabId)).toEqual([2]);
  });

  it('I1: the watch is registered for the URL but never reported for this tab: form state unobservable, a used tab is not closed', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e, { observesForm: () => true }); // registered, but no page facts for tab 2
    w.banner.mockResolvedValue(false);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onActivated(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.ex.suggestions().map((s) => s.tabId)).toEqual([2]);
  });

  it('I1: an unknown registration (before the first permission sync) is unobservable even with page facts', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const pm = new PermissionsManager(
      e.port,
      async () => {
        throw new Error('not yet');
      },
      { register: async () => [], unregister: async () => [] },
      { warn: () => {} },
    );
    const w = worker(e, { observesForm: (u) => pm.coversKnown(u) });
    w.facts.set(2, { texts: [], extracts: {}, formEdited: false });
    w.banner.mockResolvedValue(false);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onActivated(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
  });

  it('form state unobservable: a recommit of the same page restarts the activity baseline', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e, { observesForm: () => false });
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onActivated(2);
    await w.ex.onCommitted(2); // reloaded in the background
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([2]);
  });

  it('form state observable: activity since commit alone does not block the close', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e, { observesForm: () => true });
    w.facts.set(2, { texts: [], extracts: {}, formEdited: false }); // the watch reported for this document
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onActivated(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([2]);
  });

  it('protected-close banner: Close closes the tab (same URL), Keep keeps it', async () => {
    const e = env();
    e.port.addTab(tab(2, CB, { audible: true }));
    e.port.addTab(tab(3, `${CB}3`, { audible: true }));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onCommitted(3);
    await w.ex.evaluate(3);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.banner).toHaveBeenCalledTimes(2);
    await w.ex.onCloseChoice(3, 'keep');
    await w.ex.onCloseChoice(3, 'close'); // answered already
    await w.ex.onCloseChoice(2, 'close');
    expect(w.closes()).toEqual([2]);
    expect(w.logs).toContainEqual(expect.objectContaining({ tabId: 2, action: 'close-confirmed' }));
    expect(w.recentlyClosed.list()).toEqual([expect.objectContaining({ url: CB, ruleId: 'user/cb' })]);
  });

  it('a banner choice for a tab that navigated since is ignored', async () => {
    const e = env();
    e.port.addTab(tab(2, CB, { audible: true }));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    e.port.state.tabs.find((t) => t.id === 2)!.url = 'https://other.test/';
    await w.ex.onCloseChoice(2, 'close');
    expect(w.closes()).toEqual([]);
  });

  it('re-evaluating a scheduled tab does not push its fire time back', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await w.ex.onFacts(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.closes()).toEqual([2]);
  });

  it('a removed tab cancels its pending close and alarm', async () => {
    const e = env([closeRule({ after: '1m' })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await w.ex.onTabRemoved(2);
    expect(w.alarms.size).toBe(0);
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([]);
  });

  it('waits for beforeRun (locks / page facts loaded) before deciding', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const w = worker(e, { beforeRun: () => gate });
    const done = w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(e.store.data[PENDING_CLOSES_KEY]).toBeUndefined();
    release();
    await done;
    expect(e.store.data[PENDING_CLOSES_KEY]).toHaveLength(1);
  });

  it('restart before the permissions sync: a rule paused meanwhile stays pending (beforeRun awaits PermissionsManager.ready)', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w0 = worker(e);
    await w0.ex.onCommitted(2);
    await w0.ex.evaluate(2);
    vi.clearAllTimers();
    vi.setSystemTime(1_005_000); // overdue
    // The new worker's paused set is empty until its first sync, which finds the rule's permission revoked.
    let paused = new Set<string>();
    let synced!: () => void;
    const ready = new Promise<void>((r) => {
      synced = () => {
        paused = new Set(['user/cb']);
        r();
      };
    });
    const w2 = worker(e, { isRulePaused: (k) => paused.has(k), beforeRun: () => ready });
    const rearmed = w2.ex.rearm();
    await vi.advanceTimersByTimeAsync(0);
    synced();
    await rearmed;
    await vi.advanceTimersByTimeAsync(0);
    expect(w2.closes()).toEqual([]);
    expect(e.store.data[PENDING_CLOSES_KEY]).toHaveLength(1);
  });

  it('restart without a recorded commit: a re-evaluated background tab counts as used since load (unobservable form state)', async () => {
    const e = env([closeRule({ after: '3s' }, { match: { url: 'example.com/cb*' } })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e, { observesForm: () => false });
    w.banner.mockResolvedValue(false);
    await w.ex.evaluate(2); // e.g. a tabs.onUpdated hash change seen by a restarted worker: no onCommitted recorded
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.ex.suggestions().map((x) => x.tabId)).toEqual([2]);
  });

  it('an observed commit of a never-active background tab still closes (unobservable form state)', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e, { observesForm: () => false });
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([2]);
  });

  it('evaluateAll (browser startup) schedules every matching tab', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    e.port.addTab(tab(3, 'https://other.test/'));
    const w = worker(e, { observesForm: () => true }); // no commit seen yet: closes only where form state is known (R46)
    w.facts.set(2, { texts: [], extracts: {}, formEdited: false });
    await w.ex.evaluateAll();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([2]);
  });
});

describe('CloseExecutor: age conditions (R66, M3-R3)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(10_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const H = 3_600_000;
  const pendingIds = (e: ReturnType<typeof env>) =>
    (e.store.data[PENDING_CLOSES_KEY] as { tabId: number }[]).map((x) => x.tabId);

  it('a close rule age > 1h schedules a tab created over an hour ago (exact or lower bound), not a younger one', async () => {
    const e = env([closeRule({ after: '3s' }, { match: { age: { gt: '1h' } } })]);
    e.port.addTab(tab(2, 'https://a.test/', { created: { at: 10_000_000 - 2 * H, exact: true } }));
    e.port.addTab(tab(3, 'https://b.test/', { created: { at: 10_000_000 - 2 * H, exact: false } }));
    e.port.addTab(tab(4, 'https://c.test/', { created: { at: 10_000_000 - H / 2, exact: true } }));
    e.port.addTab(tab(5, 'https://d.test/'));
    const w = worker(e, { observesForm: () => false });
    await w.ex.evaluateAll();
    expect(pendingIds(e)).toEqual([2, 3]);
  });

  it('not: { age: { lt: 1h } } never closes a tab whose age is unknown', async () => {
    const e = env([closeRule({ after: '3s' }, { match: { not: { age: { lt: '1h' } } } })]);
    e.port.addTab(tab(2, 'https://a.test/')); // no created
    e.port.addTab(tab(3, 'https://b.test/', { created: { at: 10_000_000 - H / 2, exact: false } })); // lower bound below 1h
    e.port.addTab(tab(4, 'https://c.test/', { created: { at: 10_000_000 - 2 * H, exact: false } })); // at least 2h old
    const w = worker(e, { observesForm: () => false });
    for (const id of [2, 3, 4]) await w.ex.onCommitted(id); // activity known: a scheduled close fires
    await w.ex.evaluateAll();
    expect(pendingIds(e)).toEqual([4]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([4]);
  });
});

describe('CloseExecutor robustness (M2 polish P1)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("an alarm that arrives before the entry's fire time re-arms instead of closing early", async () => {
    const e = env([closeRule({ after: '2m' })]);
    e.port.addTab(tab(2, CB));
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await w.ex.onAlarm(`${CLOSE_ALARM_PREFIX}2`); // a stale alarm of an earlier entry
    expect(w.closes()).toEqual([]);
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual([expect.objectContaining({ tabId: 2, fireAt: 1_120_000 })]);
    expect(w.alarms.get(`${CLOSE_ALARM_PREFIX}2`)?.scheduledTime).toBe(1_120_000);
    await vi.advanceTimersByTimeAsync(110_000);
    await w.ex.onAlarm(`${CLOSE_ALARM_PREFIX}2`);
    expect(w.closes()).toEqual([2]);
  });

  it('a close fired by a timer after a restart also clears the alarm an earlier worker armed', async () => {
    const e = env([closeRule({ after: '2m' })]);
    e.port.addTab(tab(2, CB));
    const alarms = e.alarms.alarms;
    const w1 = worker(e);
    await w1.ex.onCommitted(2);
    await w1.ex.evaluate(2);
    expect(alarms.has(`${CLOSE_ALARM_PREFIX}2`)).toBe(true);
    vi.setSystemTime(1_100_000); // the worker was torn down; a new one starts 20 s before the fire time
    const w2 = worker(e);
    await w2.ex.rearm();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w2.closes()).toEqual([2]);
    expect(alarms.size).toBe(0);
  });

  it('a failed load never lets a save overwrite the stored state; the next step loads it again and arms what it merged', async () => {
    const e = env();
    const other = 'https://example.com/cb?code=other';
    // Tab 3's close was due while no worker ran (its setTimeout died with the old worker): no alarm exists for it.
    e.store.data[PENDING_CLOSES_KEY] = [
      { tabId: 3, url: other, ruleKey: 'user/cb', fireAt: 999_000, committedAt: 0, activated: false },
      { tabId: 5, url: other, ruleKey: 'user/cb', fireAt: 9_000_000, committedAt: 0, activated: true },
    ];
    e.store.data[CLOSE_SUGGESTIONS_KEY] = [{ tabId: 4, url: other, ruleKey: 'user/cb', reason: 'Callback' }];
    e.port.addTab(tab(2, CB));
    e.port.addTab(tab(3, other));
    e.port.addTab(tab(4, other));
    e.port.addTab(tab(5, other));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 3; i++) e.store.get.mockRejectedValueOnce(new Error('session unavailable')); // the three gets of the first load
    const w = worker(e);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    expect(e.store.data[PENDING_CLOSES_KEY]).toEqual(
      expect.arrayContaining([expect.objectContaining({ tabId: 5 }), expect.objectContaining({ tabId: 2 })]),
    );
    expect(w.ex.suggestions()).toEqual([expect.objectContaining({ tabId: 4 })]);
    // The retried load armed the entries it merged, as rearm() would have: tab 3, already due, closes.
    await vi.advanceTimersByTimeAsync(0);
    expect(w.closes()).toEqual([3]);
    expect(w.alarms.get(`${CLOSE_ALARM_PREFIX}5`)?.scheduledTime).toBe(9_000_000);
  });

  it('a failed alarm create is reported, not swallowed', async () => {
    const e = env([closeRule({ after: '2m' })]);
    e.port.addTab(tab(2, CB));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = worker(e, {
      alarms: {
        create: async () => {
          throw new Error('quota');
        },
        clear: async () => {},
      },
    });
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('close alarm'), expect.any(Error));
  });
});

describe('locked and pinned tabs are never offered for closing (ruling R71)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [
      'locked',
      (w: ReturnType<typeof worker>) => {
        w.safety.lock(2);
      },
      {},
    ],
    ['pinned', () => {}, { pinned: true }],
  ] as const)('a %s tab gets no banner: it is listed as a suggestion', async (why, prep, o) => {
    const e = env();
    e.port.addTab(tab(2, CB, o));
    const w = worker(e);
    await w.safety.ready;
    prep(w);
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([]);
    expect(w.banner).not.toHaveBeenCalled();
    expect(w.ex.suggestions()).toEqual([{ tabId: 2, url: CB, ruleKey: 'user/cb', reason: 'Callback' }]);
    expect(w.logs).toContainEqual(
      expect.objectContaining({
        tabId: 2,
        action: 'close-suggested',
        detail: `Not closed (${why}): suggested instead`,
      }),
    );
  });

  it('a tab locked or pinned while its banner was up is kept when the banner answers Close', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    e.port.addTab(tab(3, CB));
    const w = worker(e);
    await w.safety.ready;
    for (const id of [2, 3]) {
      await w.ex.onCommitted(id);
      await w.ex.evaluate(id);
      w.safety.markFormEdited(id, CB);
    }
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.banner).toHaveBeenCalledTimes(2);
    w.safety.lock(2);
    e.port.state.tabs.find((t) => t.id === 3)!.pinned = true;
    await w.ex.onCloseChoice(2, 'close');
    await w.ex.onCloseChoice(3, 'close');
    expect(w.closes()).toEqual([]);
  });

  it('a tab that became an anchor while its banner was up is kept when the banner answers Close', async () => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const anchor = { on: false };
    const w = worker(e, { isAnchor: (id) => anchor.on && id === 2 });
    await w.safety.ready;
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    w.safety.markFormEdited(2, CB);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.banner).toHaveBeenCalledTimes(1);
    anchor.on = true; // a group was created whose anchor URL adopted the tab
    await w.ex.onCloseChoice(2, 'close');
    expect(w.closes()).toEqual([]);
  });
});

describe('fire-time protection order (R13 as amended by R71; the list atop close-executor.ts)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type W = ReturnType<typeof worker>;
  type E = ReturnType<typeof env>;
  const t2 = (e: E) => e.port.state.tabs.find((t) => t.id === 2)!;
  /** Each case makes two steps apply at once; the earlier step must decide. */
  const cases: [
    string,
    'pending' | 'nothing' | 'suggested' | 'banner' | 'closed',
    (w: W, e: E) => void,
    Partial<CloseExecutorDeps>?,
  ][] = [
    [
      '1 paused beats 5 locked',
      'pending',
      (w) => {
        w.safety.pause('15m');
        w.safety.lock(2);
      },
    ],
    [
      '2 navigated beats 5 locked',
      'nothing',
      (w, e) => {
        t2(e).url = 'https://example.com/elsewhere';
        w.safety.lock(2);
      },
    ],
    [
      '4 anchor beats 5 locked',
      'nothing',
      (w) => {
        w.safety.lock(2);
      },
      { isAnchor: (id) => id === 2 },
    ],
    [
      '5 locked beats 5 form edited (no banner, R71)',
      'suggested',
      (w) => {
        w.safety.lock(2);
        w.safety.markFormEdited(2, CB);
      },
    ],
    [
      '5 pinned beats 5 active in the focused window (no banner, R71)',
      'suggested',
      (_w, e) => {
        t2(e).pinned = true;
        t2(e).active = true;
      },
    ],
    [
      '5 form edited: banner',
      'banner',
      (w) => {
        w.safety.markFormEdited(2, CB);
      },
    ],
    [
      '6 used since load, form state unknown: banner',
      'banner',
      (w) => {
        void w.ex.onActivated(2);
      },
    ],
    ['nothing applies: closed', 'closed', () => {}],
  ];

  it.each(cases)('%s', async (_name, outcome, prep, over = {}) => {
    const e = env();
    e.port.addTab(tab(2, CB));
    const w = worker(e, over);
    await w.safety.ready;
    await w.ex.onCommitted(2);
    await w.ex.evaluate(2);
    prep(w, e);
    await vi.advanceTimersByTimeAsync(3_000);
    await w.ex.idle();
    const got = w.closes().length
      ? 'closed'
      : w.banner.mock.calls.length
        ? 'banner'
        : w.ex.suggestions().length
          ? 'suggested'
          : ((e.store.data[PENDING_CLOSES_KEY] as unknown[] | undefined) ?? []).length
            ? 'pending'
            : 'nothing';
    expect(got).toBe(outcome);
  });
});

describe('config change re-evaluates open tabs (ruling R51)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const CALLBACK = 'http://localhost:8080/auth/callback?code=x';
  const finished = (on: boolean, params: Record<string, unknown> = {}): Config => ({
    ...defaultConfig(),
    recipes: defaultConfig().recipes.map((r) => (r.id === 'finished' ? { ...r, enabled: on, params } : r)),
  });
  const pending = (e: ReturnType<typeof env>) =>
    e.store.data[PENDING_CLOSES_KEY] as { tabId: number; ruleKey: string; fireAt: number }[] | undefined;

  it('enabling `finished` with a localhost callback tab already open schedules its close', async () => {
    const e = env();
    e.cfg.c = finished(false);
    e.port.addTab(tab(1, CALLBACK));
    const w = worker(e, { observesForm: () => true });
    w.facts.set(1, { texts: [], extracts: {}, formEdited: false });
    await w.ex.evaluateAll();
    expect(pending(e) ?? []).toEqual([]);
    e.cfg.c = finished(true);
    await afterConfigChange(async () => {}, w.ex);
    expect(pending(e)).toEqual([
      expect.objectContaining({ tabId: 1, ruleKey: 'finished/oauth-callback', fireAt: 1_003_000 }),
    ]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(w.closes()).toEqual([1]);
  });

  it('a second config change does not reset fireAt or schedule twice', async () => {
    const e = env();
    e.cfg.c = finished(true);
    e.port.addTab(tab(1, CALLBACK));
    const w = worker(e, { observesForm: () => true });
    w.facts.set(1, { texts: [], extracts: {}, formEdited: false });
    await afterConfigChange(async () => {}, w.ex);
    await vi.advanceTimersByTimeAsync(2_000);
    e.cfg.c = { ...finished(true), dryRun: false, tables: { x: { a: 'b' } } }; // an unrelated change
    await afterConfigChange(async () => {}, w.ex);
    expect(pending(e)).toEqual([expect.objectContaining({ tabId: 1, fireAt: 1_003_000 })]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.closes()).toEqual([1]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.closes()).toEqual([1]);
  });

  it('disabling the rule cancels the pending close', async () => {
    const e = env();
    e.cfg.c = finished(true);
    e.port.addTab(tab(1, CALLBACK));
    const w = worker(e, { observesForm: () => true });
    w.facts.set(1, { texts: [], extracts: {}, formEdited: false });
    await afterConfigChange(async () => {}, w.ex);
    e.cfg.c = finished(false);
    await afterConfigChange(async () => {}, w.ex);
    expect(pending(e) ?? []).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.closes()).toEqual([]);
  });

  it('re-evaluates only after the permission sync (the paused set is current)', async () => {
    const order: string[] = [];
    await afterConfigChange(
      async () => {
        await Promise.resolve();
        order.push('sync');
      },
      {
        evaluateAll: async () => {
          order.push('evaluate');
        },
      },
    );
    expect(order).toEqual(['sync', 'evaluate']);
  });

  it('then refreshes the badge (R60: it depends on config), also when the sync or re-evaluation fails (T17 fix 1)', async () => {
    const order: string[] = [];
    await afterConfigChange(
      async () => {
        order.push('sync');
      },
      {
        evaluateAll: async () => {
          order.push('evaluate');
        },
      },
      () => order.push('badge'),
    );
    expect(order).toEqual(['sync', 'evaluate', 'badge']);
    const badge = vi.fn();
    await expect(
      afterConfigChange(
        async () => {
          throw new Error('x');
        },
        { evaluateAll: async () => {} },
        badge,
      ),
    ).rejects.toThrow('x');
    expect(badge).toHaveBeenCalledTimes(1);
  });
});
