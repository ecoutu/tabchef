// The SourceService's cache (M3 T11): source entries by cache key, persisted in storage.local (`sourceCache`) with
// LRU eviction above CACHE_MAX. Failures keep the previous data with `stale: true` and `error`. Nothing is written
// before the stored cache loaded (a failed load is retried), nor when no entry changed.
import type { ConnErrorKind } from '../core/connections/types';
import type { IssueFailureDetail } from '../core/sources/jira';
import type { JiraIssue, SourceEntry } from '../core/sources/types';
import type { KeyValueArea } from './connections/secret-store';

export const SOURCE_CACHE_KEY = 'sourceCache';
export const CACHE_MAX = 2000;

/**
 * `usedAt`: LRU bookkeeping. `triedAt`: when the API last answered a lookup of this key without its data (#190); a
 * listing does not ask again for a freshness window from then. Neither is part of the entry rules read.
 */
export type CacheEntry = SourceEntry & { usedAt: number; triedAt?: number };
const VIA = new Set(['api', 'page', 'none']);

/** Has data a rule can read (a `none` entry's placeholder data does not count). */
export const hasData = (e: CacheEntry | undefined): boolean => !!e && e.via !== 'none' && e.data !== undefined;
/** The entry without its bookkeeping (LRU, back-off). */
export function publicOf(e: CacheEntry): SourceEntry {
  const out: SourceEntry & { usedAt?: number; triedAt?: number } = { ...e };
  delete out.usedAt;
  delete out.triedAt;
  return out;
}
/** The Jira hierarchy fields an API answer carries (none when it has no `hierarchyKnown`). */
function hierarchyOf(e: CacheEntry | undefined): Partial<JiraIssue> {
  const d = hasData(e) ? (e!.data as JiraIssue) : undefined;
  return d?.hierarchyKnown
    ? { hierarchyKnown: true, ...(d.parent && { parent: d.parent }), ...(d.level !== undefined && { level: d.level }) }
    : {};
}
const sameDetail = (e: CacheEntry, error: ConnErrorKind, d: IssueFailureDetail): boolean =>
  e.error === error && e.retryAt === d.retryAt && JSON.stringify(e.sso) === JSON.stringify(d.sso);

export class SourceCache {
  private readonly entries = new Map<string, CacheEntry>();
  /** The stored cache loaded. Until then nothing is saved (it would replace the stored cache). */
  private loaded = false;
  /** Entries changed since the last save. */
  private dirty = false;

  constructor(private readonly local: Pick<KeyValueArea, 'get' | 'set'>) {}

  get(key: string): CacheEntry | undefined {
    return this.entries.get(key);
  }

  /** The entries whose cache key starts with `prefix`. */
  *startingWith(prefix: string): Generator<[string, CacheEntry]> {
    for (const x of this.entries) if (x[0].startsWith(prefix)) yield x;
  }

  /** The entry, marked used at `now` (LRU). */
  touch(key: string, now: number): CacheEntry | undefined {
    const e = this.entries.get(key);
    if (e) e.usedAt = now;
    return e;
  }

  /** Reads the stored cache; entries this worker set since (a retried load) win. On failure `loaded` stays false. */
  async load(): Promise<void> {
    try {
      const raw = (await this.local.get(SOURCE_CACHE_KEY))[SOURCE_CACHE_KEY];
      for (const x of Array.isArray(raw) ? raw : []) {
        const [k, e] = Array.isArray(x) ? (x as [unknown, Partial<CacheEntry>]) : [];
        if (
          typeof k !== 'string' ||
          typeof e !== 'object' ||
          e === null ||
          typeof e.fetchedAt !== 'number' ||
          !VIA.has(e.via as string)
        )
          continue;
        if (this.entries.has(k)) continue;
        this.entries.set(k, {
          ...e,
          final: e.final === true,
          stale: e.stale === true,
          usedAt: typeof e.usedAt === 'number' ? e.usedAt : 0,
        } as CacheEntry);
      }
      this.loaded = true;
    } catch (e) {
      console.warn('[tabchef] source cache load failed; retrying before the next write', e);
    }
  }

  /** Retries a failed load. */
  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  markStale(e: CacheEntry, error: ConnErrorKind): void {
    if (e.stale && e.error === error) return;
    e.stale = true;
    e.error = error;
    this.dirty = true;
  }

  /** A stale final entry whose connection is usable again. */
  unstale(e: CacheEntry): void {
    if (!e.stale) return;
    e.stale = false;
    delete e.error;
    this.dirty = true;
  }

  put(key: string, e: SourceEntry, now: number): void {
    this.entries.delete(key);
    this.entries.set(key, { ...e, usedAt: now });
    this.dirty = true;
  }

  /**
   * A page reading: never final (it lacks fields such as mergedAt); unchanged data is left as it is. A retryAt still
   * ahead is kept, so the API is not asked again before it. #327: a Jira ticket's parent and level, which no page
   * shows, are kept from the entry it replaces (the roll-up and an epic's tree read them).
   */
  putPage(key: string, page: object, now: number): void {
    const e = this.entries.get(key);
    const data = { ...page, ...hierarchyOf(e) };
    if (e?.via === 'page' && !e.stale && JSON.stringify(e.data) === JSON.stringify(data)) return;
    const retryAt = e?.retryAt !== undefined && e.retryAt > now ? e.retryAt : undefined;
    this.put(
      key,
      { data, via: 'page', fetchedAt: now, final: false, stale: false, ...(retryAt !== undefined && { retryAt }) },
      now,
    );
  }

  /**
   * A failed lookup: the previous data stays (stale, with the error); without any, a `none` entry with `noneData`.
   * `tried`: the API answered this lookup without its data, so its back-off starts now (see `tried()`).
   */
  fail(key: string, error: ConnErrorKind, d: IssueFailureDetail, now: number, noneData?: object, tried = false): void {
    const e = this.entries.get(key);
    if (e && hasData(e)) {
      this.markStale(e, error);
      if (tried) this.tried(e, now);
      if (
        (d.retryAt !== undefined && e.retryAt !== d.retryAt) ||
        (d.sso && JSON.stringify(e.sso) !== JSON.stringify(d.sso))
      ) {
        Object.assign(e, d);
        this.dirty = true;
      }
      return;
    }
    if (e?.via === 'none' && sameDetail(e, error, d)) {
      // the same failure again: nothing to write but the back-off
      if (tried) this.tried(e, now);
      return;
    }
    this.put(
      key,
      { ...(noneData && { data: noneData }), via: 'none', fetchedAt: now, final: false, stale: false, error, ...d },
      now,
    );
    if (tried) this.entries.get(key)!.triedAt = now;
  }

  /** The API was asked about `e` and gave no data (also a refusal that leaves a page reading as it is): back off from `now`. */
  tried(e: CacheEntry, now: number): void {
    if (e.triedAt === now) return;
    e.triedAt = now;
    this.dirty = true;
  }

  /** Forgets the back-off of `connection`'s entries: its status changed (re-auth, reconnect, hosts granted or revoked). */
  clearTried(connection: string): void {
    for (const [k, e] of this.entries) {
      if (e.triedAt === undefined || !k.startsWith(`${connection}|`)) continue;
      delete e.triedAt;
      this.dirty = true;
    }
  }

  /**
   * Evicts the least recently used entries above CACHE_MAX, then writes the cache when an entry changed (LRU touches
   * alone are not written: they ride along with the next change). Never before the stored cache loaded.
   */
  async save(): Promise<void> {
    if (!this.loaded || !this.dirty) return;
    if (this.entries.size > CACHE_MAX) {
      const old = [...this.entries].sort(([, a], [, b]) => a.usedAt - b.usedAt).slice(0, this.entries.size - CACHE_MAX);
      for (const [k] of old) this.entries.delete(k);
    }
    await this.local.set({ [SOURCE_CACHE_KEY]: [...this.entries] });
    this.dirty = false;
  }
}
