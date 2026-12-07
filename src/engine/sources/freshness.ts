// SourceService freshness rules (sources.ts): the `sources.refresh` period and how long a lookup's answer is reused.
import { DURATION, parseDuration } from '../../core/lang/duration';
import type { Program, SourceQueryKind } from '../../core/lang/types';
import { SOURCE_QUERIES } from '../../core/sources/registry';

export const SOURCES_PERIOD_MINUTES = 5;
/** The shortest `sources.refresh` period, as the `refreshEvery` params' `min` (M3-R75). */
export const SOURCES_MIN_PERIOD_MINUTES = 1;

/**
 * The `sources.refresh` alarm period (M3-R75): the smallest `refreshEvery` among the enabled recipes that declare it
 * as a duration param (Program.refreshEvery, M3-R78), in minutes; SOURCES_PERIOD_MINUTES when none does. Never below 1 minute.
 */
export function refreshPeriodMinutes(p: Program): number {
  const periods = Object.values(p.refreshEvery ?? {}).flatMap((d) =>
    DURATION.test(d) ? [parseDuration(d) / 60_000] : [],
  );
  return periods.length ? Math.max(SOURCES_MIN_PERIOD_MINUTES, Math.min(...periods)) : SOURCES_PERIOD_MINUTES;
}
/** The lookups whose answer is a status the `refreshEvery` setting checks (#198): their reuse is capped by its period. */
export const STATUS_QUERIES: ReadonlySet<SourceQueryKind> = new Set([
  'github.pull_request',
  'github.issue',
  'jira.issue',
]);
/**
 * How early a status entry counts as due (#198): an alarm firing a moment sooner after the last one than that one did
 * after its own alarm still refetches what the last one fetched, instead of skipping a whole period.
 */
export const DUE_SLACK_MS = 5_000;

/**
 * How long a `query` answer from the API is reused (#198): a status lookup (PR, GitHub issue, Jira ticket) for at most
 * the `sources.refresh` period, so a shorter "check every" setting really checks that often; never longer than the
 * query's own TTL. The key search (linked PRs) and Jira projects are no statuses and keep their TTL.
 */
export function freshnessMs(query: SourceQueryKind, p: Program): number {
  const ttl = SOURCE_QUERIES[query].ttlMs;
  return STATUS_QUERIES.has(query) ? Math.min(ttl, refreshPeriodMinutes(p) * 60_000) : ttl;
}
