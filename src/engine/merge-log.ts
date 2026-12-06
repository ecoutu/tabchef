// The merge log in storage.local (epic grouping, Task 11): local only, never synced. Rules live in
// core/projects/merge-log.ts.
import { evictable, MERGE_LOG_GRACE_MS, MERGE_LOG_KEY, MERGE_LOG_MAX_BYTES, MergeLogFull, pruneMergeLog, type MergeEntry } from '../core/projects/merge-log';
import type { KeyValueArea } from './tab-ages';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isProject = (v: unknown): boolean => isObj(v) && typeof v.id === 'string';

function isEntry(e: unknown): e is MergeEntry {
  if (!isObj(e)) return false;
  const why = e.why;
  return (
    typeof e.id === 'string' &&
    typeof e.at === 'number' &&
    Number.isFinite(e.at) &&
    typeof e.recipeId === 'string' &&
    typeof e.intoId === 'string' &&
    isProject(e.from) &&
    (e.into === undefined || isProject(e.into)) &&
    isObj(why) &&
    typeof why.source === 'string' &&
    Array.isArray(why.path) &&
    why.path.every((p) => typeof p === 'string') &&
    (e.restoredAt === undefined || typeof e.restoredAt === 'number')
  );
}

export class MergeLog {
  private readonly now: () => number;
  /** Writes run one after another, so two merges in one pass don't overwrite each other. */
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * Set when add() was refused with MergeLogFull: the size of the log without the refused entry (all of it under a day
   * old) and when its oldest entry becomes evictable. Until then an add() that would not fit rejects without reading
   * the log again, so a full log costs no 2 MiB read per pass. remove() and markRestored() clear it (R5-LOGFULL).
   */
  private full?: { until: number; bytes: number };

  constructor(private readonly local: Pick<KeyValueArea, 'get' | 'set'>, now?: () => number) {
    this.now = now ?? Date.now;
  }

  /** Newest first; expired and malformed entries are left out. */
  async list(): Promise<MergeEntry[]> {
    return pruneMergeLog(await this.read(), this.now());
  }

  async add(e: MergeEntry): Promise<void> {
    const f = this.full;
    if (f && this.now() < f.until && f.bytes + JSON.stringify(e).length + 1 > MERGE_LOG_MAX_BYTES) throw new MergeLogFull();
    this.full = undefined;
    await this.update((all) => [...all.filter((x) => x.id !== e.id), e], e.id);
  }

  /** Takes entry `id` out (a merge that was logged but could not be applied). Never MergeLogFull (see update). */
  async remove(id: string): Promise<void> {
    this.full = undefined;
    await this.update((all) => all.filter((x) => x.id !== id));
  }

  /** Never MergeLogFull: the mark is written even if it takes the log over the bound (see update). */
  async markRestored(id: string, at: number): Promise<void> {
    this.full = undefined;
    await this.update((all) => all.map((e) => (e.id === id ? { ...e, restoredAt: at } : e)));
  }

  private async read(): Promise<MergeEntry[]> {
    const stored = await this.local.get(MERGE_LOG_KEY);
    return Array.isArray(stored) ? stored.filter(isEntry) : [];
  }

  /**
   * Writes `change` of the stored log, pruned. Over MERGE_LOG_MAX_BYTES, the oldest entries over a day old go first.
   * If it is still over: for an add (`adding` is the new entry's id) nothing is written, the `full` guard is set and it
   * rejects with MergeLogFull; a remove or a mark is written anyway, past the bound (R5-RESTOREMSG). A mark adds a few
   * bytes once per entry, and add() still refuses, so the log stays near the bound.
   */
  private update(change: (all: MergeEntry[]) => MergeEntry[], adding?: string): Promise<void> {
    const run = async () => {
      const now = this.now();
      const next = pruneMergeLog(change(await this.read()), now);
      while (JSON.stringify(next).length > MERGE_LOG_MAX_BYTES) {
        const oldest = next.findLastIndex((e) => evictable(e, now));
        if (oldest < 0) {
          if (adding === undefined) break;
          // Newest first, so the last of the rest is the oldest young entry. A log of only the new entry is over the
          // bound on its own: no guard, each pass retries as before.
          const rest = next.filter((x) => x.id !== adding);
          if (rest.length) this.full = { until: rest[rest.length - 1]!.at + MERGE_LOG_GRACE_MS, bytes: JSON.stringify(rest).length };
          throw new MergeLogFull();
        }
        next.splice(oldest, 1);
      }
      await this.local.set(MERGE_LOG_KEY, next);
    };
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => {});
    return result;
  }
}
