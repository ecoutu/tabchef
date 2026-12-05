// #297: after a connection error (network, timeout, 5xx; e.g. a laptop waking before its network is back) source
// lookups are retried sooner than the next sources alarm: 30 s, 1, 2 and 4 min (capped at the refresh period), then
// the regular alarm alone, once per connection outage. The outage lives in storage.session, not in the worker: an MV3
// worker stops between retries and every start re-emits each connection's status. It ends per connection when that
// connection leaves error, so one connection stuck in error never takes the fast retry from another.
import { describe, expect, it, vi } from 'vitest';
import { ERROR_RETRY_ALARM, ErrorRetry } from '../../../src/engine/connections/error-retry';
import type { ConnectionState } from '../../../src/core/connections/types';

type Status = { id: string; state: ConnectionState };

/** Alarms, storage.session and connection states outlive a worker; each `worker()` is a fresh ErrorRetry over them. */
function rig(o: { period?: number } = {}) {
  let clock = Date.parse('2026-12-05T10:00:00Z');
  const states: Record<string, ConnectionState> = { github: 'error', jira: 'ok' };
  const alarms = new Map<string, { delay: number; scheduledTime: number }>();
  const session: Record<string, unknown> = {};
  const create = vi.fn(async (name: string, info: { delayInMinutes: number }) => {
    alarms.set(name, { delay: info.delayInMinutes, scheduledTime: clock + info.delayInMinutes * 60_000 });
  });
  const clear = vi.fn(async (name: string) => alarms.delete(name));
  const get = vi.fn(async (name: string) => { const a = alarms.get(name); return a && { name, scheduledTime: a.scheduledTime }; });
  const sessionGet = vi.fn(async (k: string | string[]) => (typeof k === 'string' && k in session ? { [k]: structuredClone(session[k]) } : {}));
  const refresh = vi.fn(async () => {});
  const statesFn = vi.fn(async (): Promise<Status[]> => Object.entries(states).map(([id, state]) => ({ id, state })));
  const periodMinutes = vi.fn(async () => o.period ?? 5);
  const worker = () => new ErrorRetry({
    alarms: { create, clear, get },
    session: {
      get: sessionGet,
      set: async (items) => { Object.assign(session, structuredClone(items)); },
      remove: async (k) => { for (const x of [k].flat()) delete session[x]; },
    },
    states: statesFn,
    refresh,
    periodMinutes,
  });
  const status = (id: string): Status => ({ id, state: states[id]! });
  const pending = () => alarms.get(ERROR_RETRY_ALARM)?.delay;
  /**
   * The retry alarm fires: Chrome removes it, then (in a fresh worker by default) the startup re-emit of every
   * connection and the alarm event. Returns the next retry's delay.
   */
  const fire = async (w = worker(), reemit: 'before' | 'during' | 'none' = 'before') => {
    const a = alarms.get(ERROR_RETRY_ALARM)!;
    expect(a).toBeDefined();
    clock = a.scheduledTime;
    alarms.delete(ERROR_RETRY_ALARM);
    const all = Object.keys(states).map(status);
    if (reemit === 'before') for (const s of all) await w.statusChanged(s);
    if (reemit === 'during') refresh.mockImplementationOnce(async () => { for (const s of all) void w.statusChanged(s); });
    await w.onAlarm(a.scheduledTime);
    return pending();
  };
  return { worker, fire, status, pending, states, alarms, session, create, clear, get, refresh, statesFn, sessionGet, periodMinutes };
}

describe('ErrorRetry', () => {
  it('a connection turning error arms a retry in 30 s', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it.each(['before', 'during'] as const)('across worker restarts (statuses re-emitted %s the retry) it backs off 1, 2, 4 min, then stops: 4 retries per outage', async (reemit) => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    const delays: (number | undefined)[] = [];
    for (let i = 0; i < 4; i++) delays.push(await r.fire(r.worker(), reemit));
    expect(delays).toEqual([1, 2, 4, undefined]);
    const armed = r.create.mock.calls.length; // 'before': each start also re-arms the step whose event is on its way
    for (const s of ['github', 'jira']) await r.worker().statusChanged(r.status(s)); // later wakes
    expect(r.create).toHaveBeenCalledTimes(armed);
    expect(r.refresh).toHaveBeenCalledTimes(4);
  });

  it('once the retries are used up, the same connection erring again (a new message) arms nothing until it recovers', async () => {
    const r = rig();
    const w = r.worker();
    await w.statusChanged(r.status('github'));
    for (let i = 0; i < 4; i++) await r.fire(w, 'none');
    await w.statusChanged(r.status('github'));
    expect(r.create).toHaveBeenCalledTimes(4);
  });

  it('one connection stuck in error does not take the fast retry from another: a new GitHub outage starts at 30 s', async () => {
    const r = rig();
    r.states.jira = 'error'; // e.g. failed in a listing; no tab asks it again
    await r.worker().statusChanged(r.status('github'));
    await r.worker().statusChanged(r.status('jira'));
    r.refresh.mockImplementationOnce(async () => { r.states.github = 'ok'; });
    for (let i = 0; i < 4; i++) await r.fire();
    expect(r.pending()).toBeUndefined(); // jira's retries are used up
    await r.worker().statusChanged(r.status('github')); // github ok: leaves the outage
    r.states.github = 'error'; // the next sleep and wake
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('a second connection turning error while a later retry is pending brings it forward to 30 s; a repeat of the first changes nothing', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    await r.fire();
    await r.fire();
    expect(r.pending()).toBe(2);
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(2);
    r.states.jira = 'error';
    await r.worker().statusChanged(r.status('jira'));
    expect(r.pending()).toBe(0.5);
  });

  it('no retry is ever further away than the refresh period', async () => {
    const r = rig({ period: 1 });
    await r.worker().statusChanged(r.status('github'));
    expect(await r.fire()).toBe(1);
    expect(await r.fire()).toBeUndefined(); // the regular alarm (every minute) is as soon
  });

  it('a retry that brings every connection back ends the outage: the next error starts again at 30 s', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    await r.fire();
    r.refresh.mockImplementationOnce(async () => { r.states.github = 'ok'; });
    expect(await r.fire(r.worker(), 'none')).toBeUndefined();
    expect(r.session).toEqual({});
    r.states.github = 'error';
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('a connection back to ok (any refresh, or Test connection) ends the outage once none in it is in error', async () => {
    const r = rig();
    const w = r.worker();
    await w.statusChanged(r.status('github'));
    r.states.github = 'ok';
    await w.statusChanged(r.status('github'));
    expect(r.clear).toHaveBeenCalledWith(ERROR_RETRY_ALARM);
    expect(r.pending()).toBeUndefined();
    expect(r.session).toEqual({});
  });

  it('another connection still in error keeps the outage and its pending retry', async () => {
    const r = rig();
    r.states.jira = 'error';
    const w = r.worker();
    await w.statusChanged(r.status('github'));
    await w.statusChanged(r.status('jira'));
    r.states.github = 'ok';
    await w.statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('an alarm left over from an outage that ended (or replaced) does nothing: no refresh, the new 30 s retry stays', async () => {
    const r = rig();
    const w = r.worker();
    await w.statusChanged(r.status('github'));
    const old = [...r.alarms.values()][0]!.scheduledTime;
    r.states.github = 'ok';
    await w.statusChanged(r.status('github'));
    await w.onAlarm(old); // no outage
    r.states.github = 'error';
    r.alarms.clear();
    await w.statusChanged(r.status('github')); // a new outage, armed later
    const fresh = r.alarms.get(ERROR_RETRY_ALARM)!.scheduledTime;
    await w.onAlarm(fresh - 1000); // the old event, delivered late
    expect(r.refresh).not.toHaveBeenCalled();
    expect(r.pending()).toBe(0.5);
  });

  it('a failed alarms.create starts no outage: the next error tries again', async () => {
    const r = rig();
    r.create.mockRejectedValueOnce(new Error('too many alarms'));
    const w = r.worker();
    await expect(w.statusChanged(r.status('github'))).rejects.toThrow('too many alarms');
    expect(r.session).toEqual({});
    await w.statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('a retry whose next step cannot be scheduled leaves no outage behind: the next error starts at 30 s', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    r.periodMinutes.mockRejectedValueOnce(new Error('config unreadable'));
    await expect(r.fire(r.worker(), 'none')).rejects.toThrow('config unreadable');
    expect(r.session).toEqual({});
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('a retry whose connection states cannot be read leaves no outage behind: the next error starts at 30 s', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    r.statesFn.mockRejectedValueOnce(new Error('status read failed'));
    await expect(r.fire()).rejects.toThrow('status read failed');
    expect(r.session).toEqual({});
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('an alarm that cannot be read back once created starts no outage that no alarm would match', async () => {
    const r = rig();
    r.get.mockResolvedValueOnce(undefined);
    await expect(r.worker().statusChanged(r.status('github'))).rejects.toThrow();
    expect(r.session).toEqual({});
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it('an unreadable session store at a retry is logged, not silent', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    r.sessionGet.mockRejectedValueOnce(new Error('session unavailable'));
    await r.fire(r.worker(), 'none');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection retry'), expect.any(Error));
    warn.mockRestore();
  });

  it('an unreadable session store still arms the retry', async () => {
    const r = rig();
    r.sessionGet.mockRejectedValueOnce(new Error('session unavailable'));
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
  });

  it("a failing refresh still re-arms, and onAlarm rejects with the refresh's own error", async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    r.refresh.mockRejectedValueOnce(new Error('storage'));
    await expect(r.fire(r.worker(), 'none')).rejects.toThrow('storage');
    expect(r.pending()).toBe(1);
    r.refresh.mockRejectedValueOnce(new Error('storage again'));
    r.statesFn.mockRejectedValueOnce(new Error('status read failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(r.fire(r.worker(), 'none')).rejects.toThrow('storage again'); // the re-arm's own failure is logged, not thrown over it
  });

  it('a worker stopped during a retry, before it armed the next one: its next start arms that step again', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    await r.fire(); // 1 min pending
    r.refresh.mockImplementationOnce(() => new Promise<never>(() => {})); // e.g. several lookup timeouts; the worker stops
    void r.fire(r.worker(), 'none');
    await vi.waitFor(() => expect(r.refresh).toHaveBeenCalledTimes(2));
    expect(r.pending()).toBeUndefined();
    await r.worker().statusChanged(r.status('github')); // the next start's re-emit
    expect(r.pending()).toBe(1);
    expect(await r.fire(r.worker(), 'none')).toBe(2);
    expect(r.refresh).toHaveBeenCalledTimes(3);
  });

  it('a retry whose outage could not be read (logged) is armed again at the next start', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    r.sessionGet.mockRejectedValueOnce(new Error('session unavailable'));
    await r.fire(r.worker(), 'none'); // the alarm is spent, no refresh
    warn.mockRestore();
    expect(r.refresh).not.toHaveBeenCalled();
    await r.worker().statusChanged(r.status('github'));
    expect(r.pending()).toBe(0.5);
    expect(await r.fire(r.worker(), 'none')).toBe(1);
    expect(r.refresh).toHaveBeenCalledTimes(1);
  });

  it('a worker stopped between arming the next retry and saving it: its next start makes the outage match an alarm again', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    r.get.mockImplementationOnce(() => new Promise<never>(() => {})); // stops after alarms.create, before the save
    void r.fire(r.worker(), 'none');
    await vi.waitFor(() => expect(r.pending()).toBe(1));
    await r.worker().statusChanged(r.status('github'));
    expect(await r.fire(r.worker(), 'none')).toBe(1); // the saved step again (one extra retry), then on
    expect(r.refresh).toHaveBeenCalledTimes(2);
  });

  it('a start whose re-emit comes before the alarm event runs the retry at once, once: never postponed by the re-arm', async () => {
    const r = rig();
    await r.worker().statusChanged(r.status('github'));
    expect(await r.fire(r.worker(), 'before')).toBe(1);
    expect(r.refresh).toHaveBeenCalledTimes(1);
    expect(r.session['sources.retry']).not.toHaveProperty('missed');
  });

  it('other states (needs-reauth, rate-limited, not-configured) arm nothing: they wait for the user or their retryAt', async () => {
    const r = rig();
    const w = r.worker();
    for (const state of ['needs-reauth', 'rate-limited', 'not-configured'] as const) await w.statusChanged({ id: 'github', state });
    expect(r.create).not.toHaveBeenCalled();
  });
});
