import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { browser } from 'wxt/browser';
import { Reconciler } from '../../src/engine/reconciler';
import type { RuntimeState } from '../../src/engine/state';
import { FakeBrowserPort } from '../../src/platform/fake-port';
import type { Config, GroupColor, GroupRule, TabSnap } from '../../src/core/types';
import { withGroupRules, programOf } from '../helpers/config';
import { builtinRecipes } from '../../src/recipes/load';
import type { GroupTarget } from '../../src/core/group/evaluate';
import type { Program } from '../../src/core/lang/types';

type NewTab = Omit<TabSnap, 'index' | 'groupId'> & Partial<Pick<TabSnap, 'index' | 'groupId'>>;

const A = 'https://a.com/x';
const B = 'https://b.com/x';
const OTHER = 'https://other.com/';
const DRAG = 'Tabs cannot be edited right now (user may be dragging a tab).';
const MUTATING = new Set([
  'group',
  'ungroup',
  'moveTabs',
  'moveGroup',
  'updateGroup',
  'closeTab',
  'createTab',
  'focusTab',
]);

const rule = (id: string, url: string, title: string, color: GroupColor): GroupRule => ({
  id,
  name: id,
  enabled: true,
  match: { url },
  group: { title, color },
});
const config: Config = withGroupRules([
  rule('a', 'https://a.com/**', 'A', 'red'),
  rule('b', 'https://b.com/**', 'B', 'blue'),
]);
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
const world = (windows: number[] = [1]): FakeBrowserPort => {
  const f = new FakeBrowserPort();
  for (const w of windows) f.addWindow(w);
  return f;
};
const order = (f: FakeBrowserPort, w = 1): number[] => {
  f.assertInvariants();
  return f.state.tabs
    .filter((t) => t.windowId === w)
    .sort((a, b) => a.index - b.index)
    .map((t) => t.id);
};
const groupTitles = (f: FakeBrowserPort, w = 1): string[] => {
  const ids: number[] = [];
  for (const t of f.state.tabs.filter((x) => x.windowId === w).sort((a, b) => a.index - b.index)) {
    if (t.groupId !== -1 && ids[ids.length - 1] !== t.groupId) ids.push(t.groupId);
  }
  return ids.map((id) => f.state.groups.find((g) => g.id === id)!.title);
};
const groupOf = (f: FakeBrowserPort, tabId: number): string | undefined => {
  const gid = f.state.tabs.find((t) => t.id === tabId)!.groupId;
  return f.state.groups.find((g) => g.id === gid)?.title;
};
const mutations = (f: FakeBrowserPort) => f.calls.filter((c) => MUTATING.has(c.method));
const count = (f: FakeBrowserPort, m: string) => f.calls.filter((c) => c.method === m).length;
const setUrl = (f: FakeBrowserPort, id: number, url: string) => {
  f.state.tabs.find((t) => t.id === id)!.url = url;
};

/** Mimic Chrome: fire tabs.onUpdated(groupId) for every tab whose group changes during a port call. */
function emitGroupEvents(f: FakeBrowserPort, r: Reconciler): void {
  for (const m of ['group', 'ungroup', 'moveTabs'] as const) {
    const orig = f[m].bind(f) as (...a: unknown[]) => Promise<unknown>;
    (f as unknown as Record<string, unknown>)[m] = async (...args: unknown[]) => {
      const before = new Map(f.state.tabs.map((t) => [t.id, t.groupId]));
      const res = await orig(...args);
      for (const t of f.state.tabs) if (before.get(t.id) !== t.groupId) void r.onTabGroupChanged(t.id, t.groupId);
      return res;
    };
  }
}

describe('Reconciler', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('awaits beforeRun before checking pause (pause state loaded late)', async () => {
    const f = world();
    f.addTab(tab(1, A));
    let paused = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = () => {
        paused = true;
        r();
      };
    });
    const r = new Reconciler(f, async () => programOf(config), { isPaused: () => paused, beforeRun: () => gate });
    const p = r.flush();
    release();
    await p;
    expect(count(f, 'snapshot')).toBe(0);
  });

  it('a tab the loading hold holds is grouped only once it has loaded', async () => {
    const f = world();
    f.addTab(tab(1, A, { status: 'loading' }));
    const r = new Reconciler(f, async () => programOf(config), { loading: (t) => t.status === 'loading' });
    await r.flush();
    expect(mutations(f)).toEqual([]);
    f.state.tabs[0]!.status = 'complete';
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
  });

  it('debounces: 5 schedule calls within 100 ms → a single snapshot', async () => {
    const f = world();
    f.addTab(tab(1, OTHER));
    const r = new Reconciler(f, async () => programOf(config));
    for (let i = 0; i < 5; i++) {
      r.schedule('test');
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(count(f, 'snapshot')).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(count(f, 'snapshot')).toBe(1);
  });

  it('flush orders groups per config and sets title/color; second flush is idempotent', async () => {
    const f = world();
    f.addTab(tab(1, B));
    f.addTab(tab(2, OTHER));
    f.addTab(tab(3, A));
    f.addTab(tab(4, B));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupTitles(f)).toEqual(['A', 'B']);
    expect(f.state.groups.find((g) => g.title === 'A')!.color).toBe('red');
    expect(f.state.groups.find((g) => g.title === 'B')!.color).toBe('blue');
    expect(order(f).at(-1)).toBe(2);
    f.calls = [];
    await r.flush();
    expect(mutations(f)).toEqual([]);
  });

  it('end-to-end: reverse-order tabs across 2 windows → config order in both; second flush zero mutations', async () => {
    const f = world([1, 2]);
    f.addTab(tab(1, B));
    f.addTab(tab(2, A));
    f.addTab(tab(3, B));
    f.addTab(tab(4, A));
    f.addTab(tab(10, OTHER, { windowId: 2 }));
    f.addTab(tab(11, B, { windowId: 2 }));
    f.addTab(tab(12, A, { windowId: 2 }));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupTitles(f, 1)).toEqual(['A', 'B']);
    expect(groupTitles(f, 2)).toEqual(['A', 'B']);
    expect(order(f, 2)).toEqual([12, 11, 10]);
    f.assertInvariants();
    f.calls = [];
    await r.flush();
    expect(mutations(f)).toEqual([]);
  });

  it('user ungroup is left alone until the URL changes', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, A));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
    // User drags tab 1 out of the group (not through the reconciler).
    f.state.tabs.find((t) => t.id === 1)!.groupId = -1;
    await r.onTabGroupChanged(1, -1);
    await r.flush();
    await r.flush();
    expect(groupOf(f, 1)).toBeUndefined();
    await r.onTabUrlChanged(1);
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
  });

  it('closing a grouped tab is not logged as the user moving it out (Chrome ungroups it just before onRemoved)', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, A));
    const entries: { tabId?: number; action: string; detail?: string }[] = [];
    const r = new Reconciler(f, async () => programOf(config), {
      log: {
        add: (e) => {
          entries.push(e);
        },
      },
    });
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
    entries.length = 0;
    // Any close (the user's or Tabchef's): by the time the groupId -1 update is handled, the tab is already gone.
    f.state.tabs = f.state.tabs.filter((t) => t.id !== 1);
    await r.onTabGroupChanged(1, -1);
    expect(entries.filter((e) => e.action === 'leave-alone')).toEqual([]);
    expect((await r.liveState()).leaveAlone.has(1)).toBe(false);
  });

  it('ungrouping done by Tabchef itself is not treated as a user drag', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, A));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    setUrl(f, 1, OTHER); // strict rule → Tabchef ungroups it (no onTabUrlChanged, to isolate the expectation path)
    await r.flush();
    expect(count(f, 'ungroup')).toBe(1);
    expect(groupOf(f, 1)).toBeUndefined();
    setUrl(f, 1, A);
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
  });

  it('drag retry exhaustion → re-schedules on the next onMoved/onAttached, then order is correct', async () => {
    const f = world();
    f.addTab(tab(1, B, { groupId: 50 }));
    f.addTab(tab(2, A, { groupId: 60 }));
    f.addGroup({ id: 50, windowId: 1, title: 'B', color: 'blue', collapsed: false });
    f.addGroup({ id: 60, windowId: 1, title: 'A', color: 'red', collapsed: false });
    f.failNext('moveGroup', DRAG, 99);
    const log = { add: vi.fn() };
    const r = new Reconciler(f, async () => programOf(config), { log });
    r.schedule('test');
    await vi.advanceTimersByTimeAsync(150 + 250 + 500 + 1000 + 2000 + 10);
    expect(count(f, 'moveGroup')).toBe(5);
    expect(log.add).toHaveBeenCalledWith(expect.objectContaining({ action: 'drag-retry-exhausted' }));
    expect(groupTitles(f)).toEqual(['B', 'A']);
    f.clearFailures();
    r.onTabMovedOrAttached();
    await vi.advanceTimersByTimeAsync(200);
    expect(groupTitles(f)).toEqual(['A', 'B']);
    f.calls = [];
    await vi.advanceTimersByTimeAsync(10_000); // fallback timer was cancelled
    expect(count(f, 'snapshot')).toBe(0);
  });

  it('drag retry exhaustion → 5 s fallback timer schedules once when no event arrives', async () => {
    const f = world();
    f.addTab(tab(1, B, { groupId: 50 }));
    f.addTab(tab(2, A, { groupId: 60 }));
    f.addGroup({ id: 50, windowId: 1, title: 'B', color: 'blue', collapsed: false });
    f.addGroup({ id: 60, windowId: 1, title: 'A', color: 'red', collapsed: false });
    f.failNext('moveGroup', DRAG, 5);
    const r = new Reconciler(f, async () => programOf(config));
    const p = r.flush();
    await vi.advanceTimersByTimeAsync(250 + 500 + 1000 + 2000 + 10);
    await expect(p).resolves.toBeUndefined(); // flush never rejects on drag exhaustion
    expect(groupTitles(f)).toEqual(['B', 'A']);
    expect(count(f, 'moveGroup')).toBe(5);
    f.calls = [];
    // no failures left: the fallback (5 s + debounce) fixes it
    await vi.advanceTimersByTimeAsync(5000 + 150 + 10);
    expect(groupTitles(f)).toEqual(['A', 'B']);
    const snaps = count(f, 'snapshot');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count(f, 'snapshot')).toBe(snaps);
  });

  it('paused → zero mutating calls', async () => {
    const f = world();
    f.addTab(tab(1, B));
    f.addTab(tab(2, A));
    const r = new Reconciler(f, async () => programOf(config), { isPaused: () => true });
    await r.flush();
    r.schedule('x');
    await vi.advanceTimersByTimeAsync(1000);
    expect(mutations(f)).toEqual([]);
  });

  it('never runs flush concurrently; schedule during a flush queues exactly one more', async () => {
    const f = world();
    f.addTab(tab(1, A));
    let inFlight = 0;
    let maxInFlight = 0;
    const getConfig = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((res) => setTimeout(res, 1000));
      inFlight--;
      return programOf(config);
    });
    const r = new Reconciler(f, getConfig);
    const p = r.flush();
    await vi.advanceTimersByTimeAsync(10);
    r.schedule('a');
    r.schedule('b');
    await vi.advanceTimersByTimeAsync(200); // debounce fires mid-flush
    void r.flush();
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    expect(maxInFlight).toBe(1);
    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  it('persists runtime state to storage.session "rt" and reloads it after a restart', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, B));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    f.state.tabs.find((t) => t.id === 1)!.groupId = -1;
    f.state.groups = f.state.groups.filter((g) => g.title !== 'A');
    await r.onTabGroupChanged(1, -1);
    const { rt } = (await browser.storage.session.get('rt')) as { rt: RuntimeState };
    expect(rt).toMatchObject({ leaveAlone: [1], expectedGroupChanges: [] });
    expect([...rt.managedTitles].sort()).toEqual(['A', 'B']);
    expect(rt.creationOrder).toEqual([
      ['1|A', 1],
      ['1|B', 2],
    ]);
    // service worker restart: new instance, same storage
    const r2 = new Reconciler(f, async () => programOf(config));
    f.calls = [];
    await r2.flush();
    expect(f.calls.filter((c) => c.method === 'group')).toEqual([]); // only a moveGroup (B left of the loose tab)
    expect(groupOf(f, 1)).toBeUndefined();
  });

  it('detects a drag-out after a service-worker restart (managed-tab membership is persisted)', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, A));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
    // Worker idles out; the drag event wakes a fresh instance before any flush.
    const r2 = new Reconciler(f, async () => programOf(config));
    f.state.tabs.find((t) => t.id === 1)!.groupId = -1;
    await r2.onTabGroupChanged(1, -1);
    const { rt } = (await browser.storage.session.get('rt')) as { rt: RuntimeState };
    expect(rt.leaveAlone).toEqual([1]);
    await r2.flush();
    expect(groupOf(f, 1)).toBeUndefined();
    expect(f.calls.filter((c) => c.method === 'group' && (c.args[0] as number[]).includes(1))).toHaveLength(1);
  });

  describe('expectations expire after 2 s', () => {
    const merged = (): { f: FakeBrowserPort; r: Reconciler } => {
      const f = world([1, 2]);
      const merge: Config = withGroupRules([{ ...rule('a', 'https://a.com/**', 'A', 'red'), merge: true }]);
      f.addTab(tab(1, A, { groupId: 70 }));
      f.addGroup({ id: 70, windowId: 1, title: 'A', color: 'red', collapsed: false });
      f.addTab(tab(2, A, { windowId: 2 }));
      return { f, r: new Reconciler(f, async () => programOf(merge)) };
    };
    const leaveAlone = async () => ((await browser.storage.session.get('rt')) as { rt: RuntimeState }).rt.leaveAlone;

    it('a late groupId=-1 event for a Tabchef move within 2 s is ignored', async () => {
      const { f, r } = merged();
      await r.flush(); // moveTabs + regroup of tab 2; events not delivered yet
      expect(groupOf(f, 2)).toBe('A');
      await vi.advanceTimersByTimeAsync(1500);
      await r.onTabGroupChanged(2, -1);
      expect(await leaveAlone()).toEqual([]);
    });

    it('the same event after 2 s is treated as a user drag', async () => {
      const { r } = merged();
      await r.flush();
      await vi.advanceTimersByTimeAsync(2001);
      await r.onTabGroupChanged(2, -1);
      expect(await leaveAlone()).toEqual([2]);
    });
  });

  it('logs reconcile-not-converged when ops remain after 3 passes', async () => {
    const f = world();
    f.addTab(tab(1, B, { groupId: 50 }));
    f.addTab(tab(2, A, { groupId: 60 }));
    f.addGroup({ id: 50, windowId: 1, title: 'B', color: 'blue', collapsed: false });
    f.addGroup({ id: 60, windowId: 1, title: 'A', color: 'red', collapsed: false });
    f.moveGroup = async () => {}; // the browser ignores the move: the planner can never converge
    const log = { add: vi.fn() };
    const r = new Reconciler(f, async () => programOf(config), { log });
    await r.flush();
    expect(log.add).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'reconcile-not-converged', detail: expect.stringContaining('1 op') }),
    );
  });

  it('applies merge moveTabs by moving then regrouping into the home group', async () => {
    const f = world([1, 2]);
    const merge: Config = withGroupRules([{ ...rule('a', 'https://a.com/**', 'A', 'red'), merge: true }]);
    f.addTab(tab(1, A, { groupId: 70 }));
    f.addGroup({ id: 70, windowId: 1, title: 'A', color: 'red', collapsed: false });
    f.addTab(tab(2, A, { windowId: 2 }));
    const r = new Reconciler(f, async () => programOf(merge));
    emitGroupEvents(f, r);
    await r.flush();
    expect(order(f, 1)).toEqual([1, 2]);
    expect(groupOf(f, 2)).toBe('A');
    f.calls = [];
    await r.flush();
    expect(mutations(f)).toEqual([]);
  });

  it('logs and swallows non-drag errors', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.failNext('group', 'No tab with id: 1');
    const log = { add: vi.fn() };
    const r = new Reconciler(f, async () => programOf(config), { log });
    await expect(r.flush()).resolves.toBeUndefined();
    expect(log.add).toHaveBeenCalledWith(expect.objectContaining({ action: 'reconcile-error' }));
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
  });
  describe('restored groups without Tabchef state (I2, I3)', () => {
    const repoCfg: Config = withGroupRules([
      { ...rule('gh', 'github.com/:org/:repo/*', '{repo}', 'blue'), name: 'Repos' },
    ]);
    const GH = (r: string) => `https://github.com/acme/${r}/pulls`;

    it('detects a drag-out of a restored, already-correct group (no managedTitles)', async () => {
      const f = world();
      f.addTab(tab(1, A, { groupId: 50 }));
      f.addTab(tab(2, A, { groupId: 50 }));
      f.addGroup({ id: 50, windowId: 1, title: 'A', color: 'red', collapsed: false });
      const r = new Reconciler(f, async () => programOf(config));
      await r.flush();
      expect(mutations(f)).toEqual([]);
      f.state.tabs.find((t) => t.id === 1)!.groupId = -1;
      await r.onTabGroupChanged(1, -1);
      const { rt } = (await browser.storage.session.get('rt')) as { rt: RuntimeState };
      expect(rt.leaveAlone).toEqual([1]);
      await r.flush();
      expect(groupOf(f, 1)).toBeUndefined();
    });

    it('a new templated group appends after restored groups; existing groups do not shift', async () => {
      const f = world();
      f.addTab(tab(1, GH('zeta'), { groupId: 20 }));
      f.addTab(tab(2, GH('alpha'), { groupId: 10 }));
      f.addGroup({ id: 20, windowId: 1, title: 'zeta', color: 'blue', collapsed: false });
      f.addGroup({ id: 10, windowId: 1, title: 'alpha', color: 'blue', collapsed: false });
      f.addTab(tab(3, GH('beta')));
      const r = new Reconciler(f, async () => programOf(repoCfg));
      emitGroupEvents(f, r);
      await r.flush();
      expect(groupTitles(f)).toEqual(['zeta', 'alpha', 'beta']);
      expect(count(f, 'moveGroup')).toBe(0);
      const { rt } = (await browser.storage.session.get('rt')) as { rt: RuntimeState };
      expect(rt.creationOrder).toEqual([
        ['1|zeta', 1],
        ['1|alpha', 2],
        ['1|beta', 3],
      ]);
      // A group that disappears loses its number.
      f.state.tabs = f.state.tabs.filter((t) => t.id !== 2);
      f.state.groups = f.state.groups.filter((g) => g.id !== 10);
      await r.flush();
      // Absent for one flush: kept (it may be briefly empty); absent for a second: dropped (CR#6).
      let after = ((await browser.storage.session.get('rt')) as { rt: RuntimeState }).rt;
      expect(after.creationOrder).toEqual([
        ['1|zeta', 1],
        ['1|alpha', 2],
        ['1|beta', 3],
      ]);
      await r.flush();
      after = ((await browser.storage.session.get('rt')) as { rt: RuntimeState }).rt;
      expect(after.creationOrder).toEqual([
        ['1|zeta', 1],
        ['1|beta', 3],
      ]);
    });
  });

  it('why-log: one entry per tab per real membership change, with the rule (I7)', async () => {
    const f = world();
    const named: Config = withGroupRules([{ ...rule('a', 'https://a.com/**', 'A', 'red'), name: 'Alpha rule' }]);
    f.addTab(tab(1, A));
    f.addTab(tab(2, A));
    const entries: { tabId?: number; ruleId?: string; action: string; detail: string }[] = [];
    const r = new Reconciler(f, async () => programOf(named), {
      log: {
        add: (e) => {
          entries.push(e);
        },
      },
    });
    emitGroupEvents(f, r);
    await r.flush();
    expect(entries.filter((e) => e.action === 'grouped')).toEqual([
      expect.objectContaining({ tabId: 1, ruleId: 'user/a', detail: 'Moved to A by rule Alpha rule' }),
      expect.objectContaining({ tabId: 2, ruleId: 'user/a', detail: 'Moved to A by rule Alpha rule' }),
    ]);
    await r.flush();
    expect(entries.filter((e) => e.action === 'grouped')).toHaveLength(2);
    setUrl(f, 1, OTHER);
    await r.flush();
    expect(entries.filter((e) => e.action === 'ungrouped')).toEqual([
      expect.objectContaining({ tabId: 1, ruleId: 'user/a', detail: 'Removed from A (no longer matches Alpha rule)' }),
    ]);
  });

  it('re-titles a group it created but could not title, on the next flush (M1)', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.failNext('updateGroup', 'Group busy');
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    expect(f.state.groups.map((g) => g.title)).toEqual(['']);
    await r.flush();
    expect(f.state.groups.map((g) => g.title)).toEqual(['A']);
    expect(f.state.groups.find((g) => g.title === 'A')!.color).toBe('red');
    expect(groupOf(f, 1)).toBe('A');
    expect(count(f, 'group')).toBe(1);
  });

  it('the expectation window starts again when the mutating call resolves (M2)', async () => {
    const f = world([1, 2]);
    const merge: Config = withGroupRules([{ ...rule('a', 'https://a.com/**', 'A', 'red'), merge: true }]);
    f.addTab(tab(1, A, { groupId: 70 }));
    f.addGroup({ id: 70, windowId: 1, title: 'A', color: 'red', collapsed: false });
    f.addTab(tab(2, A, { windowId: 2 }));
    f.failNext('moveTabs', DRAG, 3); // 250 + 500 + 1000 ms of drag retries before the move succeeds
    const r = new Reconciler(f, async () => programOf(merge));
    const p = r.flush();
    await vi.advanceTimersByTimeAsync(1800);
    await p;
    expect(groupOf(f, 2)).toBe('A');
    await vi.advanceTimersByTimeAsync(1500); // 3.3 s after the move was issued, 1.5 s after it resolved
    await r.onTabGroupChanged(2, -1); // Chrome's late echo of the move (tabs leave their group when moved)
    const { rt } = (await browser.storage.session.get('rt')) as { rt: RuntimeState };
    expect(rt.leaveAlone).toEqual([]);
  });

  it('a fragment-only URL change keeps leave-alone; a real navigation clears it (M3)', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, A));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    f.state.tabs.find((t) => t.id === 1)!.groupId = -1;
    await r.onTabGroupChanged(1, -1, A);
    setUrl(f, 1, `${A}#section`);
    await r.onTabUrlChanged(1, `${A}#section`);
    await r.flush();
    expect(groupOf(f, 1)).toBeUndefined();
    setUrl(f, 1, 'https://a.com/y');
    await r.onTabUrlChanged(1, 'https://a.com/y');
    await r.flush();
    expect(groupOf(f, 1)).toBe('A');
  });

  describe('code-review fixes', () => {
    const rt = async () => ((await browser.storage.session.get('rt')) as { rt: RuntimeState }).rt;

    it('a retitle that keeps failing never blocks planning; the entry is dropped after 3 failures (CR#5)', async () => {
      const f = world();
      f.addTab(tab(1, A));
      const failing = new Set<number>();
      const orig = f.updateGroup.bind(f);
      let created = true;
      f.updateGroup = async (gid, p) => {
        if (created) {
          created = false;
          failing.add(gid);
        }
        if (failing.has(gid)) throw new Error('No group with id: ' + gid);
        return orig(gid, p);
      };
      const log = { add: vi.fn() };
      const r = new Reconciler(f, async () => programOf(config), { log });
      emitGroupEvents(f, r);
      await r.flush(); // group created, title call fails: pending
      expect((await rt()).pendingTitles).toHaveLength(1);
      log.add.mockClear();
      f.addTab(tab(2, B));
      await r.flush();
      expect(groupOf(f, 2)).toBe('B'); // planning still ran
      expect(log.add).toHaveBeenCalledWith(expect.objectContaining({ action: 'retitle-failed' }));
      expect(log.add).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'reconcile-error' }));
      expect((await rt()).pendingTitles).toHaveLength(1);
      await r.flush();
      expect((await rt()).pendingTitles).toHaveLength(1);
      await r.flush(); // third consecutive failure
      expect((await rt()).pendingTitles).toEqual([]);
      expect(log.add.mock.calls.filter(([e]) => (e as { action: string }).action === 'retitle-failed')).toHaveLength(3);
    });

    it('a drag lock during retitle still waits for the drag (CR#5)', async () => {
      const f = world();
      f.addTab(tab(1, A));
      f.failNext('updateGroup', 'Group busy');
      const log = { add: vi.fn() };
      const r = new Reconciler(f, async () => programOf(config), { log });
      await r.flush();
      f.failNext('updateGroup', DRAG, 5); // 1 try + 4 retries (3.75 s): exhausted
      const p = r.flush();
      await vi.advanceTimersByTimeAsync(4000);
      await p;
      expect(log.add).toHaveBeenCalledWith(expect.objectContaining({ action: 'drag-retry-exhausted' }));
      expect((await rt()).pendingTitles).toHaveLength(1);
    });

    it('a group whose title is still pending keeps its creation number (CR#6)', async () => {
      const f = world();
      f.addTab(tab(1, A));
      f.failNext('updateGroup', 'Group busy');
      const r = new Reconciler(f, async () => programOf(config));
      emitGroupEvents(f, r);
      await r.flush();
      expect(f.state.groups.map((g) => g.title)).toEqual(['']);
      expect((await rt()).creationOrder).toEqual([['1|A', 1]]);
      await r.flush();
      expect(f.state.groups.map((g) => g.title)).toEqual(['A']);
      expect((await rt()).creationOrder).toEqual([['1|A', 1]]);
    });

    it('merge rule in window 1 and a non-merge rule with the same title in window 2 converge to one group (CR#9)', async () => {
      const f = world([1, 2]);
      const mixed: Config = withGroupRules([
        { ...rule('m', 'https://a.com/m*', 'api', 'blue'), merge: true },
        rule('n', 'https://a.com/n*', 'api', 'blue'),
      ]);
      f.addTab(tab(1, 'https://a.com/m'));
      f.addTab(tab(2, 'https://a.com/n', { windowId: 2 }));
      const log = { add: vi.fn() };
      const r = new Reconciler(f, async () => programOf(mixed), { log });
      emitGroupEvents(f, r);
      await r.flush();
      expect(f.state.groups.filter((g) => g.title === 'api')).toHaveLength(1);
      expect(log.add).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'reconcile-not-converged' }));
      f.calls = [];
      await r.flush();
      expect(mutations(f)).toEqual([]);
    });
  });
});

describe('Reconciler: compiled program (M2 T6)', () => {
  it('a color that renders outside Chrome colors groups grey and warns once per rule key, not per tab', async () => {
    const f = world();
    f.addTab(tab(1, 'https://a.com/1'));
    f.addTab(tab(2, 'https://a.com/2'));
    const c: Config = {
      ...withGroupRules([]),
      rules: [
        {
          id: 'c',
          name: 'c',
          enabled: true,
          match: { url: 'a.com/:x' },
          actions: [{ group: { title: 'A', color: '{x}' } }],
        },
      ],
    };
    const warn = vi.fn();
    const r = new Reconciler(f, async () => programOf(c), { warn });
    await r.flush();
    f.addTab(tab(3, 'https://a.com/3'));
    await r.flush();
    expect(f.state.groups.map((g) => [g.title, g.color])).toEqual([['A', 'grey']]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('user/c');
  });

  it('groups by age (R66, M3-R3): exact and lower-bound times past the threshold, never an unknown one', async () => {
    const now = Date.now();
    const f = world();
    f.addTab(tab(1, 'https://a.com/1', { created: { at: now - 2 * 86_400_000, exact: true } }));
    f.addTab(tab(2, 'https://a.com/2', { created: { at: now - 2 * 86_400_000, exact: false } }));
    f.addTab(tab(3, 'https://a.com/3', { created: { at: now - 60_000, exact: true } }));
    f.addTab(tab(4, 'https://a.com/4'));
    const c: Config = {
      ...withGroupRules([]),
      rules: [
        {
          id: 'old',
          name: 'Old',
          enabled: true,
          match: { age: { gt: '1d' } },
          actions: [{ group: { title: 'Old', color: 'grey' } }],
        },
      ],
    };
    const r = new Reconciler(f, async () => programOf(c), {});
    await r.flush();
    expect(groupTitles(f)).toEqual(['Old']);
    expect([1, 2, 3, 4].map((id) => groupOf(f, id))).toEqual(['Old', 'Old', undefined, undefined]);
  });

  it('names recipe rules in the why-log by their program rule name', async () => {
    const f = world();
    f.addTab(tab(1, 'https://github.com/acme/widgets'));
    const body = structuredClone(builtinRecipes()['github-prs']!);
    body.rules[0]!.enabled = true;
    const entries: { ruleId?: string; detail: string }[] = [];
    const r = new Reconciler(
      f,
      async () => programOf(withGroupRules([]), { ...builtinRecipes(), 'github-prs': body }),
      {
        log: {
          add: (e) => {
            entries.push(e);
          },
        },
      },
    );
    await r.flush();
    expect(entries).toContainEqual(
      expect.objectContaining({
        ruleId: 'github-prs/group-by-repo',
        detail: 'Moved to widgets by rule Group GitHub tabs by repository',
      }),
    );
  });
});

describe('Reconciler.planContext (M2 T13 preview)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it('returns copies of the planner state plus locked tabs and anchors at their URL; changing them changes nothing', async () => {
    const f = world();
    f.addTab(tab(1, A));
    f.addTab(tab(2, B));
    f.addTab(tab(3, 'https://anchor.example/'));
    const r = new Reconciler(f, async () => programOf(config), { extraLeaveAlone: () => [2] });
    const st = await r.liveState();
    st.leaveAlone.add(1);
    st.managedTitles.add('A');
    st.creationOrder.set('1|A', 1);
    st.anchorsDismissed.add('1|B');
    st.anchors.push({ tabId: 3, url: 'https://anchor.example/', windowId: 1, title: 'A' });
    const snap = await f.snapshot();
    const c = await r.planContext(snap, programOf(config));
    expect([...c.leaveAlone].sort()).toEqual([1, 2, 3]);
    expect([...c.managedTitles]).toEqual(['A']);
    expect([...c.creationOrder]).toEqual([['1|A', 1]]);
    expect([...c.anchorsDismissed!]).toEqual(['1|B']);
    c.leaveAlone.add(9);
    c.managedTitles.add('Z');
    c.creationOrder.set('1|Z', 2);
    c.anchorsDismissed!.add('x');
    expect(
      st.leaveAlone.has(9) || st.managedTitles.has('Z') || st.creationOrder.has('1|Z') || st.anchorsDismissed.has('x'),
    ).toBe(false);
    expect(mutations(f)).toEqual([]);
  });
});

describe('Reconciler: updateGroup {title} (M3-R41), through project overrides (T15)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });
  const target = (title: string, key = 'ABC-1'): GroupTarget => ({
    key: 'p/r',
    ruleId: 'p/r',
    index: 0,
    ruleIndex: 0,
    title,
    color: 'blue',
    collapsed: false,
    sortGroups: 'creation',
    strict: true,
    merge: false,
    dryRun: false,
    anchors: [],
    titleMatches: (t) => t === key || t.startsWith(`${key} · `),
  });
  const projectsOf = (m: Map<number, GroupTarget | null>) => ({
    targets: vi.fn(async () => m),
    previewTargets: vi.fn(async () => m),
  });

  // #299: after a browser restart or an extension update, storage.session is empty, so Tabchef knows a restored
  // project group only while a tab targets it. Once the project is gone, its group must still be Tabchef's, so its
  // tab moves on to the group of the rule it matches now, and is not left behind in what looks like a user's group.
  it("a restored project group is remembered while targeted, so its tab moves to its rule's group once the project is gone (#299)", async () => {
    const repoCfg: Config = withGroupRules([
      { ...rule('gh', 'github.com/:org/:repo/*', '{repo}', 'grey'), name: 'Repos' },
    ]);
    const f = world();
    f.addTab(tab(1, 'https://github.com/acme/api/issues/7', { groupId: 7 }));
    // Already as the project wants it (title and color), so the first pass changes nothing: no op adopts it.
    f.addGroup({ id: 7, windowId: 1, title: 'acme/api#7 · Fix login', color: 'blue', collapsed: false });
    // The project ranks above the repository rule, as github-issue/issue does above github-prs/group-by-repo.
    const targets = new Map<number, GroupTarget | null>([
      [1, { ...target('acme/api#7 · Fix login', 'acme/api#7'), ruleIndex: -1 }],
    ]);
    const r = new Reconciler(f, async () => programOf(repoCfg), { projects: projectsOf(targets) });
    const st = await r.liveState();
    expect(st.managedTitles.size).toBe(0); // nothing remembered: a fresh session
    await r.flush();
    expect(groupOf(f, 1)).toBe('acme/api#7 · Fix login');
    expect(mutations(f)).toEqual([]);

    // The tab goes to the repository's pull request list: it is no longer the issue, so the project is gone.
    setUrl(f, 1, 'https://github.com/acme/api/pulls');
    targets.clear();
    await r.flush();
    expect(groupOf(f, 1)).toBe('api');
    expect(f.state.groups.map((g) => g.title)).toEqual(['api']);
  });

  // #299: a project group restored after the first flush (a late session restore, a window reopened from history) or
  // targeted only on a later flush (its tab held while loading, Tabchef paused) is Tabchef's all the same.
  it('a project group that is first targeted on a later flush still moves its tab on once the project is gone (#299)', async () => {
    const repoCfg: Config = withGroupRules([
      { ...rule('gh', 'github.com/:org/:repo/*', '{repo}', 'grey'), name: 'Repos' },
    ]);
    const f = world();
    const targets = new Map<number, GroupTarget | null>();
    const r = new Reconciler(f, async () => programOf(repoCfg), { projects: projectsOf(targets) });
    await r.flush(); // the session state is made: no group is open yet
    f.addTab(tab(1, 'https://github.com/acme/api/issues/7', { groupId: 7 }));
    f.addGroup({ id: 7, windowId: 1, title: 'acme/api#7 · Fix login', color: 'blue', collapsed: false });
    targets.set(1, { ...target('acme/api#7 · Fix login', 'acme/api#7'), ruleIndex: -1 });
    await r.flush();
    expect(mutations(f)).toEqual([]); // already as the project wants it: no op adopts it

    setUrl(f, 1, 'https://github.com/acme/api/pulls');
    targets.clear();
    await r.flush();
    expect(groupOf(f, 1)).toBe('api');
    expect(f.state.groups.map((g) => g.title)).toEqual(['api']);
  });

  // M4 T8: a group the user saved as a Manual project stays theirs: once nothing targets it, its tabs stay.
  it('leaves a group saved as a Manual project, once its project no longer targets it (#299)', async () => {
    const f = world();
    f.addTab(tab(1, OTHER, { groupId: 7 }));
    f.addGroup({ id: 7, windowId: 1, title: 'Trip', color: 'blue', collapsed: false });
    const targets = new Map<number, GroupTarget | null>([
      [1, { ...target('Trip', 'manual-project:trip'), strict: false, unordered: true }],
    ]);
    const r = new Reconciler(f, async () => programOf(config), { projects: projectsOf(targets) });
    await r.flush();
    expect(mutations(f)).toEqual([]);
    targets.clear(); // e.g. the Manual projects recipe is turned off
    await r.flush();
    expect(mutations(f)).toEqual([]);
    expect(groupOf(f, 1)).toBe('Trip');
  });

  it('passes the title to the port, adopts the new title and re-keys its creation number', async () => {
    const f = world();
    f.addTab(tab(1, OTHER, { groupId: 7 }));
    f.addTab(tab(2, A, { groupId: 8 }));
    f.addGroup({ id: 7, windowId: 1, title: 'ABC-1', color: 'blue', collapsed: false });
    f.addGroup({ id: 8, windowId: 1, title: 'A', color: 'red', collapsed: false });
    const projects = projectsOf(new Map([[1, target('ABC-1 · Login fails')]]));
    const r = new Reconciler(f, async () => programOf(config), { projects });
    const st = await r.liveState();
    st.managedTitles.add('ABC-1');
    st.creationOrder.set('1|ABC-1', 1);
    st.creationOrder.set('1|A', 2);
    await r.flush();
    expect(projects.targets).toHaveBeenCalledWith(expect.objectContaining({ tabs: expect.any(Array) }));
    expect(f.calls.filter((c) => c.method === 'updateGroup').map((c) => c.args)).toEqual([
      [7, { title: 'ABC-1 · Login fails' }],
    ]);
    expect(f.state.groups.find((g) => g.id === 7)?.title).toBe('ABC-1 · Login fails');
    expect(st.managedTitles.has('ABC-1 · Login fails')).toBe(true);
    expect(st.managedTitles.has('ABC-1')).toBe(false);
    expect([...st.creationOrder].sort()).toEqual([
      ['1|A', 2],
      ['1|ABC-1 · Login fails', 1],
    ]);
  });

  it('renames the group in every window, drops the old managed title, and a joining tab logs the new title', async () => {
    const f = world([1, 2]);
    f.addTab(tab(1, OTHER, { groupId: 7 }));
    f.addTab(tab(2, OTHER, { windowId: 2, groupId: 9 }));
    f.addTab(tab(3, OTHER, { windowId: 2 }));
    f.addGroup({ id: 7, windowId: 1, title: 'ABC-1', color: 'blue', collapsed: false });
    f.addGroup({ id: 9, windowId: 2, title: 'ABC-1', color: 'blue', collapsed: false });
    const logs: { action: string; detail: string; tabId?: number }[] = [];
    const projects = projectsOf(new Map([1, 2, 3].map((id) => [id, target('ABC-1 · X')])));
    const r = new Reconciler(f, async () => programOf(config), { projects, log: { add: (e) => logs.push(e) } });
    const st = await r.liveState();
    st.managedTitles.add('ABC-1');
    await r.flush();
    expect(f.state.groups.map((g) => [g.id, g.title]).sort()).toEqual([
      [7, 'ABC-1 · X'],
      [9, 'ABC-1 · X'],
    ]);
    expect(groupOf(f, 3)).toBe('ABC-1 · X');
    expect(st.managedTitles.has('ABC-1')).toBe(false);
    expect(st.managedTitles.has('ABC-1 · X')).toBe(true);
    expect(logs.find((l) => l.tabId === 3)?.detail).toBe('Moved to ABC-1 · X by rule p/r');
  });

  it('global dry run logs would-rename and calls nothing', async () => {
    const f = world();
    f.addTab(tab(1, OTHER, { groupId: 7 }));
    f.addGroup({ id: 7, windowId: 1, title: 'ABC-1', color: 'blue', collapsed: false });
    const logs: { action: string; detail: string; dryRun?: true }[] = [];
    const projects = projectsOf(new Map([[1, target('ABC-1 · X')]]));
    const r = new Reconciler(f, async () => programOf({ ...config, dryRun: true }), {
      projects,
      log: { add: (e) => logs.push(e) },
    });
    (await r.liveState()).managedTitles.add('ABC-1');
    await r.flush();
    expect(mutations(f)).toEqual([]);
    expect(logs).toEqual([
      expect.objectContaining({
        action: 'would-group',
        detail: 'Would rename group ABC-1 to ABC-1 · X (dry run)',
        dryRun: true,
      }),
    ]);
    // R50: the side-effecting live targets() is never called under global dry run.
    expect(projects.targets).not.toHaveBeenCalled();
    expect(projects.previewTargets).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dryRun: true }));
  });

  it('a failing projects.targets is logged as a reconcile error, not thrown', async () => {
    const f = world();
    f.addTab(tab(1, A));
    const logs: { action: string; detail: string }[] = [];
    const projects = {
      targets: vi.fn(async () => {
        throw new Error('store down');
      }),
      previewTargets: vi.fn(async () => new Map()),
    };
    const r = new Reconciler(f, async () => programOf(config), { projects, log: { add: (e) => logs.push(e) } });
    await r.flush();
    expect(logs).toContainEqual(expect.objectContaining({ action: 'reconcile-error', detail: 'store down' }));
  });
});

describe('Reconciler.planContext: project overrides (T15 fix)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });
  it('carries the side-effect free project targets of the live Program, so a preview keeps project tabs in their group', async () => {
    const f = world();
    f.addTab(tab(1, OTHER, { groupId: 7 }));
    f.addGroup({ id: 7, windowId: 1, title: 'ABC-1', color: 'blue', collapsed: false });
    const target: GroupTarget = {
      key: 'p/r',
      ruleId: 'p/r',
      index: 0,
      ruleIndex: 0,
      title: 'ABC-1',
      color: 'blue',
      collapsed: false,
      sortGroups: 'creation',
      strict: true,
      merge: false,
      dryRun: false,
      anchors: [],
    };
    const projects = {
      targets: vi.fn(async () => new Map()),
      previewTargets: vi.fn(async () => new Map([[1, target]])),
    };
    const program = programOf(config);
    const r = new Reconciler(f, async () => program, { projects });
    (await r.liveState()).managedTitles.add('ABC-1');
    const snap = await f.snapshot();
    const ctx = await r.planContext(snap, program);
    expect(ctx.overrides?.get(1)).toBe(target);
    expect(projects.targets).not.toHaveBeenCalled();
    // A draft adding a later rule for the project tab's site: the project (rule index 0) still wins, so no move.
    const { previewChange } = await import('../../src/core/lang/preview');
    const after = programOf(withGroupRules([rule('x', 'https://other.com/**', 'X', 'red')], config));
    expect(previewChange(snap, program, after, () => ({}), ctx).moves).toEqual([]);
    // Without the overrides the preview would claim the project tab moves to X.
    expect(
      previewChange(snap, program, after, () => ({}), { ...ctx, overrides: undefined }).moves.map((m) => [
        m.tabId,
        m.to,
      ]),
    ).toEqual([[1, 'X']]);
  });
});

describe('Reconciler.previewOverrides (T15 fix, M3-R73)', () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });
  it('a failing previewTargets previews without project overrides and warns, rather than failing the preview', async () => {
    const f = world();
    f.addTab(tab(1, A));
    const warn = vi.fn();
    const projects = {
      targets: vi.fn(async () => new Map()),
      previewTargets: vi.fn(async () => {
        throw new Error('store down');
      }),
    };
    const r = new Reconciler(f, async () => programOf(config), { projects, warn });
    const ctx = await r.planContext(await f.snapshot(), programOf(config));
    expect(ctx.overrides).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('store down'));
  });
});

describe('Reconciler: source facts (M3 T11)', () => {
  // A source rule groups open PRs only: `source.state` is unknown until the SourceService has data.
  const prProgram = (): Program => {
    const p = programOf(withGroupRules([]));
    return {
      ...p,
      rules: [
        {
          key: 'rec/pr',
          recipeId: 'rec',
          index: 0,
          dryRun: false,
          rule: {
            id: 'pr',
            name: 'PR',
            enabled: true,
            source: {
              connection: 'github',
              query: 'github.pull_request',
              args: { owner: '{o}', repo: '{r}', number: '{n}' },
              fields: { state: 'state' },
            },
            match: {
              all: [{ url: 'github.com/:o/:r/pull/:n' }, { field: { field: 'source.state', op: '==', value: 'open' } }],
            },
            actions: [{ group: { title: 'Open PRs', color: 'green' } }],
          },
        },
      ],
    };
  };

  it('the planner reads TabFacts.source from the sources provider, for the tab at its current URL', async () => {
    const f = world();
    const url = 'https://github.com/acme/api/pull/7';
    f.addTab(tab(1, url));
    f.addTab(tab(2, 'https://github.com/acme/api/pull/8'));
    const factsFor = vi.fn((id: number, u?: string) =>
      id === 1 && u === url ? { 'rec/pr': { data: { state: 'open' } } } : undefined,
    );
    const r = new Reconciler(f, async () => prProgram(), { sources: { factsFor } });
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupOf(f, 1)).toBe('Open PRs');
    expect(groupOf(f, 2)).toBeUndefined();
    expect(factsFor).toHaveBeenCalledWith(1, url);
  });
});

describe('Reconciler: titles of groups that are gone (stale managedTitles)', () => {
  beforeEach(() => fakeBrowser.reset());

  const YT = 'https://youtube.com/watch';
  const MEDIA: Config = withGroupRules([rule('media', 'https://youtube.com/**', 'Media', 'blue')]);
  const rt = async () => ((await browser.storage.session.get('rt')) as { rt: RuntimeState }).rt;
  /** Tabchef groups a matching tab into "Media"; the user then closes that tab and Chrome removes the group. */
  const mediaGone = async (program: () => Program = () => programOf(MEDIA)) => {
    const f = world();
    f.addTab(tab(1, YT));
    const r = new Reconciler(f, async () => program());
    emitGroupEvents(f, r);
    await r.flush();
    expect(groupOf(f, 1)).toBe('Media');
    expect((await rt()).managedTitles).toContain('Media');
    f.state.tabs = [];
    f.state.groups = [];
    return { f, r };
  };
  /** The user groups two tabs no rule matches by hand and names the group "Media". */
  const userMedia = (f: FakeBrowserPort): void => {
    f.addTab(tab(2, OTHER, { groupId: 50 }));
    f.addTab(tab(3, B, { groupId: 50 }));
    f.addGroup({ id: 50, windowId: 1, title: 'Media', color: 'grey', collapsed: false });
  };

  it('keeps a title through one flush without its group and drops it after the next (across a restart)', async () => {
    const { f, r } = await mediaGone();
    await r.flush();
    expect((await rt()).managedTitles).toContain('Media');
    // The miss count is persisted: a restarted service worker picks it up.
    await new Reconciler(f, async () => programOf(MEDIA)).flush();
    expect((await rt()).managedTitles).not.toContain('Media');
  });

  it('a group back after one absent flush resets the count', async () => {
    const { f, r } = await mediaGone();
    await r.flush();
    f.addTab(tab(1, YT, { groupId: 60 }));
    f.addGroup({ id: 60, windowId: 1, title: 'Media', color: 'blue', collapsed: false });
    await r.flush();
    f.state.tabs = [];
    f.state.groups = [];
    await r.flush();
    expect((await rt()).managedTitles).toContain('Media');
  });

  it("leaves a hand-made group alone once the title of Tabchef's gone group is dropped (rule still present)", async () => {
    const { f, r } = await mediaGone();
    await r.flush();
    await r.flush();
    userMedia(f);
    const before = f.calls.length;
    await r.flush();
    expect(mutations({ calls: f.calls.slice(before) } as FakeBrowserPort)).toEqual([]);
    expect([groupOf(f, 2), groupOf(f, 3)]).toEqual(['Media', 'Media']);
  });

  // #299 must not claim a hand-made group: only a project's target claims a group, never a plain rule's.
  const LOOSE: Config = withGroupRules([
    { ...rule('media', 'https://youtube.com/**', 'Media', 'blue'), strict: false },
  ]);
  /** A hand-made "Media" group, the rule's color, with a tab the non-strict rule targets and one it does not. */
  const handMadeMedia = (f: FakeBrowserPort): void => {
    f.addTab(tab(2, YT, { groupId: 50 }));
    f.addTab(tab(3, OTHER, { groupId: 50 }));
    f.addGroup({ id: 50, windowId: 1, title: 'Media', color: 'blue', collapsed: false });
  };

  it("leaves a hand-made group the user's when a rule targets it but changes nothing, once the rule is removed (#299, #126)", async () => {
    const f = world();
    let cfg = LOOSE;
    const r = new Reconciler(f, async () => programOf(cfg));
    await r.flush(); // the session state is made: no group is open
    handMadeMedia(f);
    await r.flush();
    expect(mutations(f)).toEqual([]); // targeted, but nothing to change: no op adopts it
    expect((await rt()).managedTitles).not.toContain('Media');
    cfg = config; // the rule is removed: nothing targets "Media" any more
    await r.flush();
    expect(mutations(f)).toEqual([]);
    expect([groupOf(f, 2), groupOf(f, 3)]).toEqual(['Media', 'Media']);
  });

  it('leaves a hand-made group open at a browser restart that a rule targets, once the rule is removed (#299, #126)', async () => {
    const f = world();
    let cfg = LOOSE;
    handMadeMedia(f); // already open when the session state is made, as after a browser restart
    const r = new Reconciler(f, async () => programOf(cfg));
    await r.flush();
    expect(mutations(f)).toEqual([]); // targeted, but nothing to change: no op adopts it
    expect((await rt()).managedTitles).not.toContain('Media');
    cfg = config; // the rule is removed: nothing targets "Media" any more
    await r.flush();
    expect(mutations(f)).toEqual([]);
    expect([groupOf(f, 2), groupOf(f, 3)]).toEqual(['Media', 'Media']);
  });

  it("leaves a hand-made group the user's across a service-worker restart, once the rule that targeted it is removed (#299, #126)", async () => {
    const f = world();
    let cfg = LOOSE;
    await new Reconciler(f, async () => programOf(cfg)).flush();
    handMadeMedia(f);
    const r = new Reconciler(f, async () => programOf(cfg)); // the worker restarts: state comes from storage.session
    await r.flush();
    expect((await rt()).managedTitles).not.toContain('Media');
    cfg = config;
    await r.flush();
    expect(mutations(f)).toEqual([]);
    expect([groupOf(f, 2), groupOf(f, 3)]).toEqual(['Media', 'Media']);
  });

  it('keeps the title of a group created but not titled yet (pending retitle)', async () => {
    const f = world();
    f.addTab(tab(1, A));
    const r = new Reconciler(f, async () => programOf(config));
    emitGroupEvents(f, r);
    await r.flush();
    f.state.tabs = [];
    f.state.groups = [];
    f.addTab(tab(2, A));
    f.failNext('updateGroup', 'Group busy', 3); // the new group's title call, then two retitle attempts
    await r.flush();
    await r.flush();
    await r.flush();
    expect(f.state.groups.map((g) => g.title)).toEqual(['']);
    const st = await rt();
    expect(st.pendingTitles?.map(([, p]) => p.title)).toEqual(['A']);
    expect(st.managedTitles).toContain('A');
  });

  it('a live managed group keeps its title and stays strict', async () => {
    const f = world();
    f.addTab(tab(1, YT));
    const r = new Reconciler(f, async () => programOf(MEDIA));
    emitGroupEvents(f, r);
    await r.flush();
    await r.flush();
    await r.flush();
    expect((await rt()).managedTitles).toContain('Media');
    const gid = f.state.tabs.find((t) => t.id === 1)!.groupId;
    f.addTab(tab(2, OTHER, { groupId: gid }));
    await r.flush();
    expect(groupOf(f, 2)).toBeUndefined();
    expect(groupOf(f, 1)).toBe('Media');
  });
});

describe('Reconciler: what set a pass off, in the why-log (#276)', () => {
  type Entry = { tabId?: number; action: string; detail: string; trigger?: string[]; dryRun?: true };
  beforeEach(() => {
    fakeBrowser.reset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const setup = (getProgram: () => Promise<Program> = async () => programOf(config)) => {
    const f = world();
    const entries: Entry[] = [];
    const r = new Reconciler(f, getProgram, {
      log: {
        add: (e) => {
          entries.push(e);
        },
      },
    });
    return { f, entries, r };
  };

  it('a pass scheduled for two reasons logs both on the tab it groups, in the order they came, once each', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    r.schedule('tab-created');
    r.schedule('config');
    r.schedule('tab-created');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries).toEqual([
      expect.objectContaining({ tabId: 1, action: 'grouped', trigger: ['tab-created', 'config'] }),
    ]);
  });

  it('the next pass carries only its own reason, on grouped and ungrouped entries; a pass that changes nothing logs nothing', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    r.schedule('tab-created');
    await vi.advanceTimersByTimeAsync(200);
    f.addTab(tab(2, B));
    r.schedule('tab-updated');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries.map((e) => [e.tabId, e.action, e.trigger])).toEqual([
      [1, 'grouped', ['tab-created']],
      [2, 'grouped', ['tab-updated']],
    ]);
    r.schedule('age');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries).toHaveLength(2);
    setUrl(f, 1, OTHER);
    r.schedule('tab-loaded');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries.slice(2)).toEqual([
      expect.objectContaining({ tabId: 1, action: 'ungrouped', trigger: ['tab-loaded'] }),
    ]);
  });

  it('a reason scheduled while a pass runs belongs to the pass that follows it', async () => {
    const onlyA: Config = withGroupRules([rule('a', 'https://a.com/**', 'A', 'red')]);
    let calls = 0;
    const { f, entries, r } = setup(async () => {
      const first = calls++ === 0;
      await new Promise((res) => setTimeout(res, 1000));
      return programOf(first ? onlyA : config);
    });
    f.addTab(tab(1, A));
    f.addTab(tab(2, B));
    r.schedule('startup');
    await vi.advanceTimersByTimeAsync(200); // the first pass is waiting for its program
    r.schedule('config');
    await vi.advanceTimersByTimeAsync(5000);
    expect(entries.map((e) => [e.tabId, e.action, e.trigger])).toEqual([
      [1, 'grouped', ['startup']],
      [2, 'grouped', ['config']],
    ]);
  });

  it('flush() without schedule logs entries without the field', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    await r.flush();
    expect(entries).toEqual([expect.objectContaining({ tabId: 1, action: 'grouped' })]);
    expect(entries[0]).not.toHaveProperty('trigger');
  });

  it('stores at most five reasons per entry (the first five), then a marker that more came', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    for (const reason of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']) r.schedule(reason);
    await vi.advanceTimersByTimeAsync(200);
    expect(entries[0]!.trigger).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'more']);
  });

  it('five reasons are all stored, with no marker', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    for (const reason of ['r1', 'r2', 'r3', 'r4', 'r5']) r.schedule(reason);
    await vi.advanceTimersByTimeAsync(200);
    expect(entries[0]!.trigger).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
  });

  it('a cut list handed to a retry keeps one marker, last', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    f.failNext('group', DRAG, 99);
    for (const reason of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) r.schedule(reason);
    await vi.advanceTimersByTimeAsync(150 + 250 + 500 + 1000 + 2000 + 10);
    expect(entries.map((e) => e.action)).toEqual(['drag-retry-exhausted']);
    f.clearFailures();
    // No new reason: the five handed back are within the limit, and only their marker says the list was cut.
    await r.flush();
    expect(entries.at(-1)).toEqual(
      expect.objectContaining({ action: 'grouped', trigger: ['r1', 'r2', 'r3', 'r4', 'r5', 'more'] }),
    );
  });

  it('a pass a drag lock aborted hands its reasons to the retry, ahead of the reasons that came since', async () => {
    const { f, entries, r } = setup();
    f.addTab(tab(1, A));
    f.failNext('group', DRAG, 99);
    r.schedule('tab-created');
    await vi.advanceTimersByTimeAsync(150 + 250 + 500 + 1000 + 2000 + 10);
    expect(entries.map((e) => e.action)).toEqual(['drag-retry-exhausted']);
    f.clearFailures();
    r.schedule('config');
    r.onTabMovedOrAttached();
    r.schedule('tab-created');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries.slice(1)).toEqual([
      expect.objectContaining({ tabId: 1, action: 'grouped', trigger: ['tab-created', 'config', 'after-drag'] }),
    ]);
  });

  it('dry-run (would-*) entries carry the reasons of the pass that first planned them', async () => {
    const { f, entries, r } = setup(async () => programOf({ ...config, dryRun: true }));
    f.addTab(tab(1, A));
    r.schedule('config');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries).toEqual([
      expect.objectContaining({ tabId: 1, action: 'would-group', dryRun: true, trigger: ['config'] }),
    ]);
    // Still planned on a later pass: not logged again, so the entry keeps the first pass's reasons.
    r.schedule('age');
    await vi.advanceTimersByTimeAsync(200);
    expect(entries).toEqual([expect.objectContaining({ action: 'would-group', trigger: ['config'] })]);
  });
});
