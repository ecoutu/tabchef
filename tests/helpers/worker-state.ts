// Fakes for state an MV3 worker keeps outside itself so it survives a restart: storage.session and chrome.alarms.
// A restart is a fresh service instance over the same fake. Values are cloned on the way in and out, as Chrome does,
// so a service that mutates what it read or wrote cannot pass by accident. Every method is a vi.fn: make the next
// call fail with `mockRejectedValueOnce`.
import { vi } from 'vitest';
import type { KeyValueArea } from '../../src/engine/connections/secret-store';

/**
 * storage.session as a `get(k)` / `set(k, v)` port (PageFacts, TabAges, CloseExecutor). `data` holds what is stored:
 * seed it with `init`, assert on it directly.
 */
export function sessionKv(init: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = structuredClone(init);
  return {
    data,
    get: vi.fn(async (k: string): Promise<unknown> => structuredClone(data[k])),
    set: vi.fn(async (k: string, v: unknown): Promise<void> => {
      data[k] = structuredClone(v);
    }),
  };
}

/** storage.session as a KeyValueArea (`get(keys)` answers a record of the keys stored). */
export function sessionArea(init: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = structuredClone(init);
  const keys = (k: string | string[]) => [k].flat();
  return {
    data,
    get: vi.fn(async (k: string | string[]) =>
      Object.fromEntries(
        keys(k)
          .filter((x) => Object.hasOwn(data, x))
          .map((x) => [x, structuredClone(data[x])]),
      ),
    ),
    set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
      Object.assign(data, structuredClone(items));
    }),
    remove: vi.fn(async (k: string | string[]): Promise<void> => {
      for (const x of keys(k)) delete data[x];
    }),
  } satisfies KeyValueArea & { data: Record<string, unknown> };
}

export interface FakeAlarm {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
  delayInMinutes?: number;
}

/**
 * chrome.alarms on a test clock: `create` with `when` or `delayInMinutes` (one alarm per name: creating replaces it),
 * `clear`, `get`, `getAll`. `at` is the absolute-time seam some services take (`create(name, whenMs)`). `take(name)`
 * is Chrome firing it: a one-shot alarm is gone before the onAlarm listeners run; hand the result to them.
 */
export function fakeAlarms(now: () => number) {
  const alarms = new Map<string, FakeAlarm>();
  const create = vi.fn(
    async (name: string, info: { when?: number; delayInMinutes?: number; periodInMinutes?: number }) => {
      const scheduledTime = info.when ?? now() + (info.delayInMinutes ?? info.periodInMinutes ?? 0) * 60_000;
      alarms.set(name, {
        name,
        scheduledTime,
        ...(info.periodInMinutes !== undefined && { periodInMinutes: info.periodInMinutes }),
        ...(info.delayInMinutes !== undefined && { delayInMinutes: info.delayInMinutes }),
      });
    },
  );
  const clear = vi.fn(async (name: string) => alarms.delete(name));
  const view = (a: FakeAlarm) => ({
    name: a.name,
    scheduledTime: a.scheduledTime,
    ...(a.periodInMinutes !== undefined && { periodInMinutes: a.periodInMinutes }),
  });
  return {
    alarms,
    create,
    clear,
    get: vi.fn(async (name: string) => {
      const a = alarms.get(name);
      return a && view(a);
    }),
    getAll: vi.fn(async () => [...alarms.values()].map(view)),
    at: { create: vi.fn((name: string, when: number) => create(name, { when })), clear },
    take(name: string): { name: string; scheduledTime: number } {
      const a = alarms.get(name);
      if (!a) throw new Error(`no alarm ${name} pending`);
      if (a.periodInMinutes === undefined) alarms.delete(name);
      else alarms.set(name, { ...a, scheduledTime: a.scheduledTime + a.periodInMinutes * 60_000 });
      return { name, scheduledTime: a.scheduledTime };
    },
  };
}
