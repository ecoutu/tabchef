// #297: a connection error (network, timeout, 5xx) is not terminal: SourceService keeps asking through it, and the first
// success clears it. The regular sources alarm runs every few minutes, though, and a laptop waking from sleep runs it at
// once, often before its network is back. ErrorRetry retries sooner: 30 s after a connection turns error, then 1, 2
// and 4 min while one stays in error (never later than the refresh period, which the regular alarm covers anyway).
// Then only the regular alarm: an outage costs at most four extra refreshes per connection that turns error in it.
//
// The outage is kept per connection: the connections in it, the step, and when its alarm is due. A connection leaves
// it when its status is anything but error; the outage ends when none is left. Another connection turning error
// starts the steps again from 30 s for all of them (a retry pending sooner moves to 30 s), so one connection stuck in
// error (nothing asks it) never takes the fast retry from another. It lives in storage.session, not in the worker: an
// MV3 worker stops between retries and each start re-emits every connection's status
// (ConnectionManager.permissionsChanged), which must not restart it. Calls run one at a time. A retry pending in the
// outage with no alarm to match it was lost (the worker stopped during the retry, or between arming the next one and
// saving it): the next start's re-emit arms that step again. The lost alarm's event, if it is still on its way to this
// start, runs the retry all the same, so the re-arm never postpones a live retry. A retry is a background refresh: it
// obeys the background budget (RateLimiter) as the regular alarm does.
import type { ConnectionState } from '../../core/connections/types';
import type { KeyValueArea } from './secret-store';

export const ERROR_RETRY_ALARM = 'sources.retry';
/** storage.session: the Outage in progress; absent: none. */
export const ERROR_RETRY_KEY = 'sources.retry';
/** Minutes before each retry; Chrome's shortest alarm is 30 s. */
export const ERROR_RETRY_STEPS = [0.5, 1, 2, 4] as const;

interface ConnState {
  id: string;
  state: ConnectionState;
}
interface Outage {
  /** The connections in error it retries for. */
  ids: string[];
  /** Index into ERROR_RETRY_STEPS of the retry pending (or, past the last, used up). */
  step: number;
  /** scheduledTime of the pending retry alarm; absent when none is pending. */
  due?: number;
  /**
   * scheduledTime of a retry alarm that fired but was never run before the outage re-armed its step: its event, if
   * still on its way, runs the retry like the pending one.
   */
  missed?: number;
}

export interface ErrorRetryDeps {
  alarms: {
    create(name: string, info: { delayInMinutes: number }): Promise<unknown> | void;
    clear(name: string): Promise<unknown> | void;
    get(name: string): Promise<{ scheduledTime: number } | undefined>;
  };
  session: Pick<KeyValueArea, 'get' | 'set' | 'remove'>;
  /** Every connection's state now (ConnectionManager.status). */
  states(): Promise<ConnState[]>;
  /** A source refresh (SourceService.refresh). */
  refresh(): Promise<void>;
  /** The regular sources alarm's period, in minutes (refreshPeriodMinutes). */
  periodMinutes(): Promise<number>;
}

export class ErrorRetry {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ErrorRetryDeps) {}

  /** A connection's status changed, or was re-emitted at a worker start (ConnectionManager.onStatusChange). */
  statusChanged(s: ConnState): Promise<void> {
    return this.serial(async () => {
      const o = await this.load();
      if (s.state === 'error') {
        if (!o?.ids.includes(s.id)) return this.schedule([...(o?.ids ?? []), s.id], 0);
        // In the outage already: never restarted nor postponed. Only a pending retry that no alarm matches (lost) is
        // armed again, at the same step.
        if (o.due === undefined || (await this.deps.alarms.get(ERROR_RETRY_ALARM))?.scheduledTime === o.due) return;
        await this.schedule(o.ids, o.step, o.due);
        return;
      }
      if (!o?.ids.includes(s.id)) return;
      const ids = o.ids.filter((id) => id !== s.id);
      if (ids.length) await this.save({ ...o, ids });
      else await this.end();
    });
  }

  /**
   * The retry alarm fired (`scheduledTime`: the alarm's): refresh, then retry again later while a connection of the
   * outage is still in error. An alarm that is not the outage's pending one (it ended, or was replaced) nor the one it
   * re-armed after (`missed`) does nothing.
   * Rejects with the refresh's error.
   */
  onAlarm(scheduledTime: number): Promise<void> {
    return this.serial(async () => {
      const o = await this.load();
      if (!o || (o.due !== scheduledTime && o.missed !== scheduledTime)) return;
      let failure: { error: unknown } | undefined;
      try {
        await this.deps.refresh();
      } catch (error) {
        failure = { error };
      }
      try {
        let inError: Set<string>;
        try {
          inError = new Set((await this.deps.states()).filter((c) => c.state === 'error').map((c) => c.id));
        } catch (e) {
          await this.drop();
          throw e;
        }
        const ids = o.ids.filter((id) => inError.has(id));
        if (ids.length) await this.schedule(ids, o.step + 1);
        else await this.end();
      } catch (e) {
        if (!failure) throw e;
        console.warn('[tabchef] connection retry: could not schedule the next one', e);
      }
      if (failure) throw failure.error;
    });
  }

  /**
   * Arms the retry of `step` (none past the last step or beyond the refresh period) and saves the outage. A failure
   * drops the outage instead of leaving one with no retry behind: the next error starts again. `missed`: the lost
   * alarm a re-arm replaces, still run if its event comes.
   */
  private async schedule(ids: string[], step: number, missed?: number): Promise<void> {
    try {
      const delay = ERROR_RETRY_STEPS[step];
      if (delay === undefined || delay > (await this.deps.periodMinutes())) {
        await this.deps.alarms.clear(ERROR_RETRY_ALARM);
        await this.save({ ids, step });
        return;
      }
      await this.deps.alarms.create(ERROR_RETRY_ALARM, { delayInMinutes: delay });
      const due = (await this.deps.alarms.get(ERROR_RETRY_ALARM))?.scheduledTime;
      // Without its scheduledTime no alarm would match the outage (onAlarm): it would never be retried nor restarted.
      if (due === undefined) throw new Error('connection retry: the alarm just created is not there');
      await this.save({ ids, step, due, ...(missed !== undefined && { missed }) });
    } catch (e) {
      await this.drop();
      throw e;
    }
  }

  /** Ends the outage after a failure, which the caller reports; a failure of its own is logged, not thrown over it. */
  private async drop(): Promise<void> {
    await this.end().catch((e: unknown) => console.warn('[tabchef] connection retry: could not clear the outage', e));
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  /** The outage stored; an unreadable store counts as none (an error then arms a retry rather than none) and is logged. */
  private async load(): Promise<Outage | undefined> {
    let v: unknown;
    try {
      v = (await this.deps.session.get(ERROR_RETRY_KEY))[ERROR_RETRY_KEY];
    } catch (e) {
      console.warn('[tabchef] connection retry: could not read the outage', e);
      return undefined;
    }
    if (typeof v !== 'object' || v === null) return undefined;
    const { ids, step, due, missed } = v as Record<string, unknown>;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string') || typeof step !== 'number') return undefined;
    return { ids, step, ...(typeof due === 'number' && { due }), ...(typeof missed === 'number' && { missed }) };
  }

  private save(o: Outage): Promise<void> {
    return this.deps.session.set({ [ERROR_RETRY_KEY]: o });
  }

  private async end(): Promise<void> {
    await this.deps.alarms.clear(ERROR_RETRY_ALARM);
    await this.deps.session.remove(ERROR_RETRY_KEY);
  }
}
