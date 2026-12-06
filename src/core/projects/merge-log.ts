// The merge log's record and rules (epic grouping, Task 11). Pure: the storage side is src/engine/merge-log.ts.
// Each merge of a ticket's project (K) into its epic's (R) is recorded before it is applied, so Backups can undo it.
// Kept 30 days; the count cap (50) and the byte bound only ever drop entries over a day old, so a merge just applied
// always keeps its record: when there is no room, the merge waits (MergeLogFull) instead.
import type { Project } from './types';

export interface MergeEntry {
  /** `${at}:${from.id}`. */
  id: string;
  at: number;
  recipeId: string;
  /** K as stored before the merge. */
  from: Project;
  /**
   * R before the merge, its lists cut to the entries K also has (mergeRecord): all a restore reads. Absent when the
   * merge created R.
   */
  into?: Project;
  intoId: string;
  /** The walk that led from K to R, e.g. `{ source: 'jira.parent', path: ['STORY-5', 'EPIC-1'] }`. */
  why: { source: string; path: string[] };
  /** Set when the user restored K from this entry. */
  restoredAt?: number;
}

/** A merge as Backups' "Merged projects" lists it (`projects.merges`): K's and R's keys. */
export interface MergeSummary {
  id: string;
  at: number;
  from: string;
  into: string;
  restoredAt?: number;
  /** K was merged again since (a newer entry): this one offers neither Restore nor Merge again. */
  superseded?: true;
}

/** Local only (storage.local), never synced. */
export const MERGE_LOG_KEY = 'projectMerges';
/** At most 50 entries over a day old: a merge's record is never dropped within a day of it, however many there are. */
export const MERGE_LOG_MAX = 50;
export const MERGE_LOG_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MERGE_LOG_GRACE_MS = DAY_MS;
/** The stored log (JSON length) stays under 2 MiB, about a fifth of storage.local's quota. */
export const MERGE_LOG_MAX_BYTES = 2 * 1024 * 1024;

/** The log has no room for another entry without dropping one under a day old: the merge waits for a later pass. */
export class MergeLogFull extends Error {
  constructor() {
    super('merge log full');
    this.name = 'MergeLogFull';
  }
}

/** Newest first: by time, then by id (entries of one pass often share a time). */
export const newestFirst = (a: MergeEntry, b: MergeEntry): number => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Whether `e` may be dropped to keep the log small: over a day old. */
export const evictable = (e: MergeEntry, now: number): boolean => now - e.at >= MERGE_LOG_GRACE_MS;

/**
 * Drops entries older than 30 days, then keeps every entry under a day old and the newest 50 of the older ones.
 * Returns them newest first.
 */
export function pruneMergeLog(entries: MergeEntry[], now: number): MergeEntry[] {
  let older = 0;
  return entries
    .filter((e) => now - e.at <= MERGE_LOG_DAYS * DAY_MS)
    .sort(newestFirst)
    .filter((e) => !evictable(e, now) || ++older <= MERGE_LOG_MAX);
}

/** "rolled up via jira.parent: STORY-5 → EPIC-1". */
export function mergeReason(e: MergeEntry): string {
  return `rolled up via ${e.why.source}: ${e.why.path.join(' → ')}`;
}
