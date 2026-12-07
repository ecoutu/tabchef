// SourceService (M3 T11): collects the source lookups rules ask for (`Rule.source`), batches them through the
// ConnectionManager, caches results (SourceCache: storage.local `sourceCache`, LRU), falls back to the page adapters when there
// is no usable connection, and reports tabs whose data changed so rules re-evaluate.
//
// Resolution per lookup: 1. the cache (a `final` entry is never refetched, a fresh one (freshnessMs) not unless the
// tab's page shows another state, e.g. an issue closed there: then once per such page reading); 2. the
// API, when a rule asking for it runs at its connection alternative (`levelFor`, M3-R65) and the connection is `ok` or
// `error` (#297: an error is retried; within one refresh a connection found down is not asked again, and its lookups
// go on to 3); 3. the page adapter (`fallback`) of a loaded, live tab on a granted host, for rules whose level allows page access
// (connection or page); 4. `via: 'none'`. Failures keep the previous data with `stale: true` and `error`: good data never becomes unknown.
import { adapterOf } from '../core/adapters';
import type { AdapterId } from '../core/adapters';
import type { ApiRequest, ApiResult, ConnErrorKind } from '../core/connections/types';
import { issueKey, parseIssueKey, type IssueRef } from '../core/keys/github-issue';
import { evalCond } from '../core/lang/cond';
import { varsOf } from '../core/lang/evaluate';
import type { NeedsKind } from '../core/lang/needs';
import type { CompiledRule, Program, Rule, SourceQueryKind, TabFacts } from '../core/lang/types';
import { matchesPattern } from '../core/match/pattern';
import { renderTemplate } from '../core/match/template';
import {
  buildKeySearchQuery,
  buildPrStateQuery,
  parseKeySearchResponse,
  parsePrStateResponse,
  prKey,
  type PrRef,
} from '../core/sources/github';
import { buildIssueQuery, parseIssueResponse } from '../core/sources/github-issue';
import type { Hierarchy } from '../core/sources/hierarchy';
import type { IssueFailureDetail } from '../core/sources/jira';
import { pickFields, SOURCE_QUERIES } from '../core/sources/registry';
import type { GithubIssueInfo, JiraIssue, PrInfo, SourceEntry } from '../core/sources/types';
import type { Snapshot, TabSnap } from '../core/types';
import { isExemptUrl } from '../core/url/normalize';
import type { BrowserPort } from '../platform/browser-port';
import type { ConnectionManager } from './connections/manager';
import { resourceFor, type RateLimiter } from './connections/rate-limiter';
import type { KeyValueArea } from './connections/secret-store';
import type { PageFacts } from './page-facts';
import { hasData, publicOf, SourceCache, type CacheEntry } from './source-cache';
import {
  askable,
  cacheKey,
  chunks,
  detailOf,
  DOWN,
  heldAfterError,
  issueId,
  KEY_RE,
  NO_DATA,
  optimistic,
  optimisticOf,
  SERVER_ERROR_HOLD_MS,
  siteOf,
  stateError,
  type Target,
  targetOf,
  UNREACHABLE,
} from './sources/helpers';
import { DUE_SLACK_MS, freshnessMs, STATUS_QUERIES } from './sources/freshness';
import { fetchHierarchy, hierarchyData, type HierarchyHooks } from './sources/hierarchy-lookups';
import { searchIssues, type JiraSession } from './sources/jira-search';
import { epicTree } from './sources/children-lookups';
export { LISTING_ERROR_HOLD_MS, SERVER_ERROR_HOLD_MS } from './sources/helpers';

export { CACHE_MAX, SOURCE_CACHE_KEY } from './source-cache';
export const SOURCES_ALARM = 'sources.refresh';
export const POPUP_THROTTLE_MS = 30_000;
export {
  freshnessMs,
  refreshPeriodMinutes,
  SOURCES_MIN_PERIOD_MINUTES,
  SOURCES_PERIOD_MINUTES,
} from './sources/freshness';

/** The connection ids linkedFor / issues use (the built-in GitHub and Jira connections). */
const GITHUB = 'github';
const JIRA = 'jira';

export type RefreshReason = 'alarm' | 'popup' | 'tabs' | 'manual';
/** Refreshes whose requests count against the background budget. */
const BACKGROUND: ReadonlySet<RefreshReason> = new Set(['alarm', 'tabs']);
interface QueuedRefresh {
  reason: RefreshReason;
  keys?: Set<string>;
  p: Promise<void>;
}
/** One tab's lookup for one rule. `key` is the cache key (connection, query and the normalized target). */
export interface SourceRequest {
  tabId: number;
  url: string;
  ruleKey: string;
  connection: string;
  query: SourceQueryKind;
  key: string;
  target: Target;
  fields: Record<string, string>;
  fallback?: AdapterId;
  /** Not discarded and not frozen: only such a tab's page can be read. */
  live: boolean;
}
export type TabSourceFacts = Record<string /* ruleKey */, SourceEntry<Record<string, unknown>>>;

export interface SourceServiceDeps {
  conn: Pick<ConnectionManager, 'fetch' | 'status' | 'defs'>;
  /** The background budget check (RateLimiter.canSend): background batches are skipped while it says no. */
  limiter?: Pick<RateLimiter, 'canSend'>;
  getProgram: () => Program | Promise<Program>;
  /**
   * The kind of alternative a rule key runs at (PermissionsManager.levelFor); undefined while paused. `without`:
   * connections that cannot serve the lookup (an off-site Jira ticket, #30).
   */
  levelFor: (ruleKey: string, without?: readonly string[]) => Promise<NeedsKind | undefined>;
  port: Pick<BrowserPort, 'snapshot' | 'hasPermission'>;
  facts: Pick<PageFacts, 'get'>;
  local: Pick<KeyValueArea, 'get' | 'set'>;
  now?: () => number;
  onUpdated: (tabIds: number[]) => void;
}

export class SourceService {
  private readonly cache: SourceCache;
  private byTab = new Map<number, { url: string; tab: TabSnap; reqs: SourceRequest[] }>();
  /** The program the tabs were last indexed with: factsFor re-derives a navigated tab's lookups with it. */
  private program?: Program;
  private lastPopup = -Infinity;
  /** Per indexed tab, the picked data last reported through onUpdated (or seen at load): what rules have read. */
  private reported = new Map<number, string>();
  /**
   * `owner/repo` → why the API answered a PR there without it (not-found / sso-required: the token or the
   * App installation does not cover the repo). In memory only; a PR read there clears it. The Connections page shows it.
   */
  private unreadable = new Map<string, ConnErrorKind>();
  /**
   * The API refused an issue, or a PR's closing issues, for lack of the GitHub App's Issues permission; an issue or a
   * PR's closing issues read since clears it. In memory only; the Connections page shows it.
   */
  private issuesForbidden = false;
  /**
   * Per cache key, the page reading that last sent a fresh API entry back to the API (see `pageDisagrees`): the same
   * reading does not ask again, so a page the API does not follow (yet, or a misread) costs one request, not one per
   * refresh. Cleared when the page agrees. In memory only.
   */
  private challenged = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  /** #297: per connection, the UNREACHABLE answer it gave in the serialized task running now; later sends reuse it. */
  private down = new Map<string, ApiResult & { ok: false }>();
  /** #297: per connection, when its last 5xx answer came (SERVER_ERROR_HOLD_MS); a success clears it. In memory only. */
  private serverErrorAt = new Map<string, number>();
  /**
   * #297: the refresh waiting behind the running task, per slot: background (alarm, tabs: one budget class), popup and
   * manual. A later refresh of that slot joins it instead of queueing its own. Popup and manual wait apart: a popup run
   * is held right after an error (heldAfterError), a manual one asks. An alarm joining a queued tabs refresh makes it
   * an alarm one, which asks: a retry right after an error is not spent held.
   */
  private queued: Partial<Record<RefreshReason | 'background', QueuedRefresh>> = {};
  /** The program last read (getProgram): its `refreshEvery` caps how long a status is reused (freshnessMs). */
  private latest?: Program;
  private readonly now: () => number;
  /** The cache loaded and the open tabs indexed (no network): factsFor answers from here on. */
  readonly ready: Promise<void>;

  constructor(private readonly deps: SourceServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.cache = new SourceCache(deps.local);
    this.ready = this.load();
  }

  private async load(): Promise<void> {
    await this.cache.load();
    try {
      this.index(await this.deps.port.snapshot(), await this.readProgram());
      this.reported = this.dataByTab();
    } catch (e) {
      console.warn('[tabchef] source index failed; the next refresh indexes', e);
    }
  }

  /** Awaits the first load and retries a failed one. */
  private async ensureLoaded(): Promise<void> {
    await this.ready;
    await this.cache.ensureLoaded();
  }

  /**
   * Runs `fn`, then settles, also when `fn` failed midway (what changed is saved and reported). `fn`'s own error wins:
   * a settle failing after it is logged, not thrown over it.
   */
  private async settling<T>(fn: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await fn();
    } catch (e) {
      await this.settle().catch((s: unknown) => {
        console.warn('[tabchef] source save failed after a failed refresh', s);
      });
      throw e;
    }
    await this.settle();
    return result;
  }

  /** Saves, then reports the indexed tabs whose picked data differs from what was last reported. */
  private async settle(): Promise<void> {
    await this.cache.save();
    const now = this.dataByTab();
    const changed = [...now].filter(([id, d]) => (this.reported.get(id) ?? NO_DATA) !== d).map(([id]) => id);
    this.reported = now;
    if (changed.length) this.deps.onUpdated(changed);
  }

  /**
   * Every rule with a `source`, on every tab whose URL is not exempt (discarded and frozen tabs too: only the URL is
   * needed): the match with `field` conditions taken as true gives the captures that render the `args`.
   */
  requestsFor(snap: Snapshot, p: Program): SourceRequest[] {
    const rules = p.rules.filter(
      (r): r is CompiledRule & { rule: { source: NonNullable<Rule['source']> } } => !!r.rule.source,
    );
    const out: SourceRequest[] = [];
    if (!rules.length) return out;
    const byId = new Map(snap.tabs.map((t) => [t.id, t]));
    const titles = new Map(snap.groups.map((g) => [g.id, g.title]));
    for (const t of snap.tabs) {
      const url = t.pendingUrl || t.url;
      if (isExemptUrl(url)) continue;
      const live = !t.discarded && !t.frozen;
      const page = live ? this.deps.facts.get(t.id) : undefined;
      const opener = t.openerTabId !== undefined ? byId.get(t.openerTabId) : undefined;
      const groupTitle = t.groupId !== -1 ? titles.get(t.groupId) : undefined;
      const f: TabFacts = {
        tab: t,
        ...(opener && { opener }),
        ...(groupTitle !== undefined && { groupTitle }),
        ...(page && { page }),
      };
      for (const r of rules) {
        let cond = optimisticOf.get(r.rule);
        if (!cond) optimisticOf.set(r.rule, (cond = optimistic(r.rule.match)));
        const c = evalCond(cond, f, this.now());
        if (!c.ok) continue;
        const { vars } = varsOf(r, c.captures, f);
        const s = r.rule.source;
        const args = Object.fromEntries(Object.entries(s.args).map(([k, v]) => [k, renderTemplate(v, vars, p.tables)]));
        const tg = targetOf(s.query, args, url);
        if (!tg) continue;
        out.push({
          tabId: t.id,
          url,
          ruleKey: r.key,
          connection: s.connection,
          query: s.query,
          key: cacheKey(s.connection, s.query, tg.id),
          target: tg.target,
          fields: s.fields,
          live,
          ...(s.fallback && { fallback: s.fallback.adapter }),
        });
      }
    }
    return out;
  }

  private index(snap: Snapshot, p: Program): SourceRequest[] {
    const reqs = this.requestsFor(snap, p);
    const tabs = new Map(snap.tabs.map((t) => [t.id, t]));
    this.program = p;
    this.byTab = new Map();
    for (const r of reqs) {
      const tab = tabs.get(r.tabId)!;
      const e = this.byTab.get(r.tabId) ?? { url: tab.pendingUrl || tab.url, tab, reqs: [] };
      e.reqs.push(r);
      this.byTab.set(r.tabId, e);
    }
    return reqs;
  }

  /**
   * The tab's source entries per rule key, `data` projected to the rule's `fields` (pickFields: PrState 'unknown' is
   * never a value, M3-R45). Undefined when nothing is known. When `url` differs from the URL the tab was indexed at
   * (it navigated since), only the lookups the tab would also make at `url` count: a same-document move to a PR's
   * Files changed tab keeps the PR's data until the next refresh re-indexes the tab; another page's data is dropped.
   */
  factsFor(tabId: number, url?: string): TabSourceFacts | undefined {
    const t = this.byTab.get(tabId);
    if (!t) return undefined;
    const reqs = url === undefined || url === t.url ? t.reqs : this.reqsAt(t.tab, t.reqs, url);
    const out: TabSourceFacts = {};
    for (const r of reqs) {
      const e = this.cache.get(r.key);
      if (!e) continue;
      const { data, ...rest } = publicOf(e);
      out[r.ruleKey] = { ...rest, ...(data !== undefined && { data: pickFields(data, r.fields) }) };
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** Those of `reqs` (made for `tab`) that `tab` would also make at `url`: same rule, same lookup. */
  private reqsAt(tab: TabSnap, reqs: SourceRequest[], url: string): SourceRequest[] {
    if (!this.program) return [];
    const moved: TabSnap = { ...tab, url };
    delete moved.pendingUrl;
    const at = new Set(
      this.requestsFor({ tabs: [moved], groups: [], windows: [] }, this.program).map((r) => `${r.ruleKey}|${r.key}`),
    );
    return reqs.filter((r) => at.has(`${r.ruleKey}|${r.key}`));
  }

  /** Repos of open PR tabs the GitHub API cannot read (see `unreadable`), sorted. */
  unreadableRepos(): { repo: string; error: ConnErrorKind }[] {
    const open = new Set<string>();
    for (const { reqs } of this.byTab.values()) {
      for (const r of reqs) if ('pr' in r.target) open.add(`${r.target.pr.owner}/${r.target.pr.repo}`.toLowerCase());
    }
    return [...this.unreadable]
      .filter(([repo]) => open.has(repo))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repo, error]) => ({ repo, error }));
  }

  /**
   * A connection's status changed (re-auth, reconnect, hosts granted or revoked, SSO list): its failed lookups may be
   * asked again at once (`due()`'s back-off), after those in flight; then re-plans, so a waiting ticket tab asks again.
   */
  connectionChanged(id: string): Promise<void> {
    return this.serial(async () => {
      await this.ensureLoaded();
      this.cache.clearTried(id);
      await this.cache.save();
      this.deps.onUpdated([]);
    });
  }

  /** Whether GitHub issue data is missing because the GitHub App lacks the Issues permission (see `issuesForbidden`). */
  missingIssuesPermission(): boolean {
    return this.issuesForbidden;
  }

  /**
   * Popup refreshes run at most once per POPUP_THROTTLE_MS; refreshes run one at a time. `needsKeys`: look up only the
   * rules of these needs keys (rule keys, or recipe ids for all their rules), e.g. those whose level kind changed
   * (M3-R107); every other cache entry, stale ones included, is left as it is.
   */
  refresh(reason: RefreshReason, needsKeys?: readonly string[]): Promise<void> {
    if (reason === 'popup') {
      if (this.now() - this.lastPopup < POPUP_THROTTLE_MS) return Promise.resolve();
      this.lastPopup = this.now();
    }
    // #297: one refresh per slot waits at most (3 in all). A later one of its slot joins it with the widest scope (no
    // keys: every rule). A slot keeps one budget class, and popup and manual one reason each, so whose budget its
    // requests use never changes by joining. In the background slot an alarm wins: tabs refreshes are held right after
    // an error, alarm ones (the sources alarm, ErrorRetry) are not, and both are unscoped, so the alarm run covers both.
    const slot = BACKGROUND.has(reason) ? 'background' : reason;
    const q = this.queued[slot];
    if (q) {
      if (!needsKeys) delete q.keys;
      else if (q.keys) for (const k of needsKeys) q.keys.add(k);
      if (reason === 'alarm') q.reason = 'alarm';
      return q.p;
    }
    const next: QueuedRefresh = { reason, ...(needsKeys && { keys: new Set(needsKeys) }), p: Promise.resolve() };
    next.p = this.serial(() => {
      if (this.queued[slot] === next) delete this.queued[slot];
      return this.run(next.reason, next.keys && [...next.keys]);
    });
    this.queued[slot] = next;
    return next.p;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() => {
      this.down.clear();
      return fn();
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private async run(reason: RefreshReason, needsKeys?: readonly string[]): Promise<void> {
    await this.ensureLoaded();
    const [p, snap] = [await this.readProgram(), await this.deps.port.snapshot()];
    const reqs = this.index(snap, p);
    const only =
      needsKeys && reqs.filter((r) => needsKeys.some((k) => r.ruleKey === k || r.ruleKey.startsWith(`${k}/`)));
    await this.settling(() => this.resolve(only ?? reqs, reason));
  }

  private async resolve(reqs: SourceRequest[], reason: RefreshReason): Promise<void> {
    const now = this.now();
    const background = BACKGROUND.has(reason);
    const statuses = new Map((await this.deps.conn.status()).map((s) => [s.id, s]));
    const states = new Map([...statuses].map(([id, s]) => [id, s.state]));
    const kinds = new Map<string, NeedsKind | undefined>();
    for (const r of reqs) if (!kinds.has(r.ruleKey)) kinds.set(r.ruleKey, await this.deps.levelFor(r.ruleKey));
    const byKey = new Map<string, SourceRequest[]>();
    for (const r of reqs) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
    const apiGroups = new Map<string, SourceRequest[]>(); // `${connection}|${query}` -> one request per key
    const challenged = new Map<string, CacheEntry>(); // keys sent back to the API by their page, with the entry then
    for (const [key, rs] of byKey) {
      const r = rs[0]!;
      const e = this.cache.touch(key, now);
      const state = states.get(r.connection);
      const blocked = (e?.retryAt ?? 0) > now;
      // #297: the popup waits on its refresh, and the Projects list queues behind every refresh: right after a network
      // error or timeout, popup and tab refreshes do not ask, as listings do not (the alarms do); what they hold stays
      // as it is, the rest reads its page. Tab refreshes also wait SERVER_ERROR_HOLD_MS after a 5xx.
      const st = statuses.get(r.connection);
      const held =
        ((reason === 'popup' || reason === 'tabs') && heldAfterError(st, now)) ||
        (reason === 'tabs' &&
          st?.state === 'error' &&
          now - (this.serverErrorAt.get(r.connection) ?? -Infinity) < SERVER_ERROR_HOLD_MS);
      // M3-R65: the API only for a rule at its connection alternative; the page for one whose level allows page access.
      const api = !held && askable(state) && rs.some((x) => kinds.get(x.ruleKey) === 'connection');
      // #193: a fresh API entry the tab's page contradicts (closed or reopened there) is asked again at once.
      const recheck =
        api &&
        !blocked &&
        e !== undefined &&
        !e.final &&
        this.fresh(e, r.query, now) &&
        (await this.pageDisagrees(key, e, rs, kinds));
      if (recheck) challenged.set(key, e);
      else if (e && (e.final || this.fresh(e, r.query, now))) {
        // Held: left as it is (the connection may be back; nothing says this data is wrong).
        if (!held && !api) this.cache.markStale(e, stateError(state));
        else if (!held) this.cache.unstale(e); // a final entry, usable again
        continue;
      }
      if (api && !blocked) {
        const g = `${r.connection}|${r.query}`;
        apiGroups.set(g, [...(apiGroups.get(g) ?? []), r]);
        continue;
      }
      await this.fallBack(
        key,
        rs,
        kinds,
        blocked ? 'rate-limited' : stateError(state),
        blocked ? { retryAt: e!.retryAt! } : {},
        now,
      );
    }
    for (const rs of apiGroups.values()) {
      const { connection, query } = rs[0]!;
      if (query === 'github.pull_request') {
        // A PR the API cannot read (a repo the token or App installation does not cover) reads its page instead.
        await this.fetchPrs(connection, rs, background, now, (r, kind, d) =>
          this.fallBack(r.key, byKey.get(r.key)!, kinds, kind, d, now),
        );
        continue;
      }
      if (query === 'github.issue') {
        // As for PRs: an issue the API cannot read reads its page instead (the rule's fallback adapter), else fails.
        const reqOf = new Map(rs.map((r) => [issueKey((r.target as { ghIssue: IssueRef }).ghIssue), r]));
        await this.fetchGhIssues(
          connection,
          [...reqOf.values()].map((r) => (r.target as { ghIssue: IssueRef }).ghIssue),
          background,
          now,
          (ref, kind, d) => {
            const r = reqOf.get(issueKey(ref))!;
            return this.fallBack(r.key, byKey.get(r.key)!, kinds, kind, d, now);
          },
        );
        continue;
      }
      // M3-R110: the API answers for its own site only; a same-key issue on another site is another ticket. Such a
      // ticket's rules run at their level without this connection (#30): its page where granted, else titles. Without a
      // page read it is not-found (M4-R3): the connection cannot see that ticket, as for an unreadable PR repo.
      const site = siteOf((await this.deps.conn.defs()).find((d) => d.id === connection));
      const on = rs.filter((r) => (r.target as { site: string }).site === site);
      const offKinds = new Map<string, NeedsKind | undefined>();
      for (const r of rs) {
        if (on.includes(r)) continue;
        const all = byKey.get(r.key)!;
        for (const x of all)
          if (!offKinds.has(x.ruleKey)) offKinds.set(x.ruleKey, await this.deps.levelFor(x.ruleKey, [connection]));
        await this.fallBack(r.key, all, offKinds, 'not-found', {}, now);
      }
      if (site && on.length) {
        const keyOf = (k: string) => cacheKey(connection, 'jira.issue', issueId(site, k));
        await this.fetchIssues(
          connection,
          site,
          on.map((r) => (r.target as { issue: string }).issue),
          background,
          now,
          false,
          (k, kind, d) => this.fallBack(keyOf(k), byKey.get(keyOf(k))!, kinds, kind, d, now),
        );
      }
    }
    // Not sent (the background budget said no): the entry is as it was, so the next refresh asks again.
    for (const [key, e] of challenged) if (this.cache.get(key) === e && !e.stale) this.challenged.delete(key);
  }

  /**
   * Whether the page reading of `rs`'s tabs contradicts the API entry `e` on the state a page shows (a PR's `state`, a
   * GitHub issue's `statusCategory`, a Jira ticket's `status` name), and that reading has not already sent `key` back
   * to the API. A page that agrees, or none, never asks.
   */
  private async pageDisagrees(
    key: string,
    e: CacheEntry,
    rs: SourceRequest[],
    kinds: Map<string, NeedsKind | undefined>,
  ): Promise<boolean> {
    const page = (await this.readPage(
      rs.filter((x) => {
        const k = kinds.get(x.ruleKey);
        return k === 'connection' || k === 'page';
      }),
    )) as Record<string, unknown> | undefined;
    const api = e.data as Record<string, unknown> | undefined;
    if (!page || !api) return false;
    const target = rs[0]!.target;
    const field = 'pr' in target ? 'state' : 'ghIssue' in target ? 'statusCategory' : 'status';
    const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : undefined);
    const shown = norm(page[field]);
    if (shown === undefined || shown === norm(api[field])) {
      this.challenged.delete(key);
      return false;
    }
    if (this.challenged.get(key) === shown) return false;
    this.challenged.set(key, shown);
    return true;
  }

  /** The page adapter's reading for `rs` (rules whose level allows page access), else a failed lookup. */
  private async fallBack(
    key: string,
    rs: SourceRequest[],
    kinds: Map<string, NeedsKind | undefined>,
    error: ConnErrorKind,
    d: IssueFailureDetail,
    now: number,
  ): Promise<void> {
    const page = await this.readPage(
      rs.filter((x) => {
        const k = kinds.get(x.ruleKey);
        return k === 'connection' || k === 'page';
      }),
    );
    if (page) this.cache.putPage(key, page, now);
    else this.fail(key, rs[0]!.target, error, d, now);
  }

  /**
   * Per indexed tab, its picked data and whether it is stale (JSON; NO_DATA when none): what rules and closes read. A
   * stale flag flipping is a change (M3-R92): a close never acts on stale data (M3-R90), so fresh -> stale must cancel a
   * pending close and stale -> fresh (same data, e.g. after a re-auth) must re-arm it. The error kind alone is no change.
   */
  private dataByTab(): Map<number, string> {
    const out = new Map<number, string>();
    for (const id of this.byTab.keys()) {
      const f = this.factsFor(id) ?? {};
      out.set(
        id,
        JSON.stringify(
          Object.entries(f)
            .filter(([, e]) => e.data && Object.keys(e.data).length)
            .map(([k, e]) => (e.stale ? [k, e.data, 'stale'] : [k, e.data])),
        ),
      );
    }
    return out;
  }

  private async readProgram(): Promise<Program> {
    this.latest = await this.deps.getProgram();
    return this.latest;
  }

  /** Whether `e` is young enough to reuse for `query` (freshnessMs, less DUE_SLACK_MS for a status): every check goes here. */
  private young(e: CacheEntry, query: SourceQueryKind, now: number): boolean {
    const window = this.latest ? freshnessMs(query, this.latest) : SOURCE_QUERIES[query].ttlMs;
    return now - e.fetchedAt < window - (STATUS_QUERIES.has(query) ? DUE_SLACK_MS : 0);
  }

  private fresh(e: CacheEntry, query: SourceQueryKind, now: number): boolean {
    return e.via === 'api' && !e.stale && this.young(e, query, now);
  }

  /**
   * A failed lookup (SourceCache.fail); a PR's or GitHub issue's `none` entry holds it with state 'unknown'. `tried`:
   * an answer to a listing's request (`due()`), which then backs off.
   */
  private fail(
    key: string,
    target: Target | undefined,
    error: ConnErrorKind,
    d: IssueFailureDetail,
    now: number,
    tried = false,
  ): void {
    const data =
      target && 'pr' in target
        ? {
            ...target.pr,
            state: 'unknown',
            url: `https://github.com/${target.pr.owner}/${target.pr.repo}/pull/${target.pr.number}`,
          }
        : target && 'ghIssue' in target
          ? {
              ...target.ghIssue,
              state: 'unknown',
              url: `https://github.com/${target.ghIssue.owner}/${target.ghIssue.repo}/issues/${target.ghIssue.number}`,
            }
          : undefined;
    this.cache.fail(key, error, d, now, data, tried);
  }

  /** The page adapter's reading of a loaded, live tab on a granted host (the first usable one), or undefined. */
  private async readPage(rs: SourceRequest[]): Promise<object | undefined> {
    for (const r of rs) {
      const a = r.fallback !== undefined ? adapterOf(r.fallback) : undefined;
      if (!a || !r.live || !matchesPattern(a.urlPattern, r.url)) continue;
      const page = this.deps.facts.get(r.tabId);
      if (!page || !(await this.deps.port.hasPermission({ origins: [`${new URL(r.url).origin}/*`] }))) continue;
      const parsed = a.parse(page.extracts) as Partial<PrInfo & JiraIssue>;
      if ('pr' in r.target) {
        if (parsed.state !== undefined && parsed.state !== 'unknown') return { ...r.target.pr, url: r.url, ...parsed };
      } else if ('ghIssue' in r.target) {
        if (parsed.statusCategory !== undefined) return { ...r.target.ghIssue, url: r.url, ...parsed }; // as for PRs: an unrecognized page is no result
      } else if (Object.keys(parsed).length) return { key: r.target.issue, url: r.url, ...parsed };
    }
    return undefined;
  }

  private async send(connection: string, req: ApiRequest, background: boolean): Promise<ApiResult | undefined> {
    if (
      background &&
      this.deps.limiter &&
      !(await this.deps.limiter.canSend(connection, true, resourceFor(req.path))).ok
    )
      return undefined;
    const known = this.down.get(connection);
    if (known) return known;
    let res: ApiResult;
    try {
      res = await this.deps.conn.fetch(connection, { ...req, background });
    } catch (e) {
      // ConnectionManager answers every network failure: a throw is a local fault it never recorded. It fails this
      // lookup only: it says nothing of whether the connection is reachable.
      console.warn(`[tabchef] source lookup through ${connection} threw`, e);
      return { ok: false, kind: 'network', message: e instanceof Error ? e.message : String(e) };
    }
    if (!res.ok && UNREACHABLE.has(res.kind)) this.down.set(connection, res);
    if (res.ok) this.serverErrorAt.delete(connection);
    else if (res.kind === 'server') this.serverErrorAt.set(connection, this.now());
    return res;
  }

  /** `failed`: what a PR the API answered for without its data becomes (default: a failed lookup). */
  private async fetchPrs(
    connection: string,
    rs: SourceRequest[],
    background: boolean,
    now: number,
    failed: (r: SourceRequest, kind: ConnErrorKind, d: IssueFailureDetail) => Promise<void> = async (r, kind, d) =>
      this.fail(r.key, r.target, kind, d, now),
  ): Promise<void> {
    const prOf = (r: SourceRequest) => (r.target as { pr: PrRef }).pr;
    const post = async (prs: PrRef[], closing: boolean) => {
      const q = buildPrStateQuery(prs, { closing });
      const res = await this.send(
        connection,
        { method: 'POST', path: '/graphql', json: { query: q.query, variables: q.variables } },
        background,
      );
      return res?.ok ? { res, parsed: parsePrStateResponse(res.data, q.aliases) } : { res };
    };
    for (const batch of chunks(rs, SOURCE_QUERIES['github.pull_request'].batch)) {
      const { res, parsed } = await post(batch.map(prOf), true);
      if (!res) return; // background budget spent: leave the rest as they are
      if (!res.ok) {
        // Down: each PR reads its page where it may (#297). Refused: a failed lookup (keeps retryAt, rate limits).
        for (const r of batch) {
          if (DOWN.has(res.kind)) await failed(r, res.kind, detailOf(res));
          else this.fail(r.key, r.target, res.kind, detailOf(res), now);
        }
        continue;
      }
      if (!parsed) continue; // never: an ok answer is parsed
      // GitHub may null a PR (or all data) for its refused closingIssuesReferences rather than the field alone: without
      // the Issues permission PR state must still be read, so the PRs it lost are asked once more without that field.
      // The PRs read the first time keep that answer (and their closingIssues).
      const skip = new Set<string>();
      if (parsed.closingLost) {
        const lost = new Set(parsed.closingLost);
        const again = await post(
          batch.map(prOf).filter((p) => lost.has(prKey(p))),
          false,
        );
        if (!again.res || !again.res.ok) {
          for (const r of batch) {
            if (!lost.has(prKey(prOf(r)))) continue;
            skip.add(r.key); // refused: left as they are; failed: a failed lookup (keeps retryAt)
            if (again.res && !again.res.ok) {
              if (DOWN.has(again.res.kind)) await failed(r, again.res.kind, detailOf(again.res));
              else this.fail(r.key, r.target, again.res.kind, detailOf(again.res), now);
            }
          }
        } else if (again.parsed) {
          for (const [k, info] of again.parsed.prs) parsed.prs.set(k, info);
          parsed.errors = [...parsed.errors.filter((e) => !lost.has(e.key)), ...again.parsed.errors];
          // a PR read: the refusal counts
          if (parsed.closingFailed === 'forbidden' && again.parsed.prs.size > again.parsed.errors.length)
            parsed.issuesForbidden = true;
        }
      }
      if (parsed.issuesForbidden) this.issuesForbidden = true;
      else if ([...parsed.prs.values()].some((p) => p.closingIssues !== undefined)) this.issuesForbidden = false;
      const errors = new Map(parsed.errors.map((e) => [e.key, e]));
      for (const r of batch) {
        if (skip.has(r.key)) continue;
        const id = prKey((r.target as { pr: PrRef }).pr);
        const err = errors.get(id);
        const info = parsed.prs.get(id);
        const repo = `${(r.target as { pr: PrRef }).pr.owner}/${(r.target as { pr: PrRef }).pr.repo}`.toLowerCase();
        if (err || !info) {
          const kind = err?.kind ?? 'not-found';
          if (kind === 'not-found' || kind === 'sso-required') this.unreadable.set(repo, kind);
          await failed(r, kind, detailOf(err ?? {}));
        } else {
          this.unreadable.delete(repo);
          this.cache.put(
            r.key,
            {
              data: info,
              via: 'api',
              fetchedAt: now,
              final: SOURCE_QUERIES['github.pull_request'].final(info),
              stale: false,
            },
            now,
          );
        }
      }
    }
  }

  /**
   * github.issue lookups of `refs` in batches; stops when the background budget is spent. `failed`: what an issue the API answered for without its data becomes (default: a failed lookup).
   * `tried`: a listing's lookups (`due()`): a failed answer backs off.
   */
  private async fetchGhIssues(
    connection: string,
    refs: IssueRef[],
    background: boolean,
    now: number,
    failed: (ref: IssueRef, kind: ConnErrorKind, d: IssueFailureDetail) => Promise<void> = async (ref, kind, d) =>
      this.fail(cacheKey(connection, 'github.issue', issueKey(ref)), { ghIssue: ref }, kind, d, now),
    tried = false,
  ): Promise<void> {
    for (const batch of chunks(refs, SOURCE_QUERIES['github.issue'].batch)) {
      const q = buildIssueQuery(batch);
      const res = await this.send(
        connection,
        { method: 'POST', path: '/graphql', json: { query: q.query, variables: q.variables } },
        background,
      );
      if (!res) return; // background budget spent: leave the rest as they are
      const key = (ref: IssueRef) => cacheKey(connection, 'github.issue', issueKey(ref));
      if (!res.ok) {
        // Down: as an issue the API answered without (its page where it may, #297). Refused: a failed lookup (keeps retryAt).
        for (const ref of batch) {
          if (DOWN.has(res.kind)) await failed(ref, res.kind, detailOf(res));
          else this.fail(key(ref), { ghIssue: ref }, res.kind, detailOf(res), now, tried);
        }
        continue;
      }
      const parsed = parseIssueResponse(res.data, q.aliases);
      if (parsed.issuesForbidden) this.issuesForbidden = true;
      else if (parsed.issues.size > parsed.errors.length) this.issuesForbidden = false;
      const errors = new Map(parsed.errors.map((e) => [e.key, e]));
      for (const ref of batch) {
        const err = errors.get(issueKey(ref));
        const info = parsed.issues.get(issueKey(ref));
        if (err || !info) await failed(ref, err?.kind ?? 'not-found', detailOf(err ?? {}));
        else
          this.cache.put(
            key(ref),
            { data: info, via: 'api', fetchedAt: now, final: SOURCE_QUERIES['github.issue'].final(info), stale: false },
            now,
          );
      }
    }
  }

  /**
   * jira.issue lookups of `keys` on `site` (the connection's) in batches (bad requests bisected, M3-R31); stops when the
   * background budget is spent (false if no batch was answered, EG-R95; else true). `tried`: a listing's lookups (`due()`): a failed answer backs off.
   * `down`: what a key becomes when the connection is down (DOWN; default: a failed lookup), e.g. its page reading (#297).
   */
  private async fetchIssues(
    connection: string,
    site: string,
    keys: string[],
    background: boolean,
    now: number,
    tried = false,
    down?: (k: string, kind: ConnErrorKind, d: IssueFailureDetail) => Promise<void>,
  ): Promise<boolean> {
    const session: JiraSession = {};
    for (const [i, batch] of chunks(keys, SOURCE_QUERIES['jira.issue'].batch).entries()) {
      const r = await searchIssues(batch, site, (req) => this.send(connection, req, background), session);
      if (!r) return i > 0;
      for (const k of batch) {
        const key = cacheKey(connection, 'jira.issue', issueId(site, k));
        const issue = r.issues.get(k);
        const kind = r.errors.get(k) ?? 'not-found';
        if (issue) this.cache.put(key, { data: issue, via: 'api', fetchedAt: now, final: false, stale: false }, now);
        else if (down && DOWN.has(kind)) await down(k, kind, r.details.get(k) ?? {});
        else this.fail(key, { issue: k, site }, kind, r.details.get(k) ?? {}, now, tried);
      }
    }
    return true;
  }

  /**
   * Keys whose entry is due a fetch on an askable (`ok` or `error`) connection (not fresh, final, before its retryAt, or
   * backing off; none while the connection's error is under LISTING_ERROR_HOLD_MS old);
   * touches them. #190: a key the API answered for without its data (`triedAt`) waits a freshness window, as a found
   * one does, so a list view polling every few seconds does not ask again each time (these calls skip the limiter).
   */
  private async due(
    connection: string,
    keys: string[],
    query: SourceQueryKind,
    key: (k: string) => string,
    now: number,
  ): Promise<string[]> {
    const [st] = await this.deps.conn.status(connection);
    const hold = heldAfterError(st, now);
    const out: string[] = [];
    for (const k of keys) {
      const e = this.cache.touch(key(k), now);
      const backingOff = e?.triedAt !== undefined && this.young({ ...e, fetchedAt: e.triedAt }, query, now);
      if (
        !hold &&
        askable(st?.state) &&
        !(e && (e.final || this.fresh(e, query, now) || (e.retryAt ?? 0) > now || backingOff))
      )
        out.push(k);
    }
    return out;
  }

  /**
   * Linked PRs per Jira key (github.search_prs_by_key, 10 keys per query, 15 min TTL): searched in `orgs` (none =
   * `involves:@me`). Keys without results known yet are absent; a failed search keeps the previous results.
   */
  linkedFor(projectKeys: string[], orgs: string[]): Promise<Map<string, PrInfo[]>> {
    return this.serial(async () => {
      await this.ensureLoaded();
      const now = this.now();
      const o = [...new Set(orgs.map((x) => x.toLowerCase()))].sort();
      const keys = [...new Set(projectKeys)];
      const key = (k: string) => cacheKey(GITHUB, 'github.search_prs_by_key', `${k}|${o.join(',')}`);
      await this.settling(async () => {
        for (const batch of chunks(
          await this.due(GITHUB, keys, 'github.search_prs_by_key', key, now),
          SOURCE_QUERIES['github.search_prs_by_key'].batch,
        )) {
          const q = buildKeySearchQuery(batch, o);
          const res = (await this.send(
            GITHUB,
            { method: 'POST', path: '/graphql', json: { query: q.query, variables: q.variables } },
            false,
          ))!;
          const parsed = res.ok ? parseKeySearchResponse(res.data, q.aliases, {}, o) : undefined; // orgs: the SSO org (T8 carry)
          for (const k of batch) {
            const err = parsed ? parsed.errors.find((e) => e.key === k) : (res as ApiResult & { ok: false });
            if (err) this.fail(key(k), undefined, err.kind, detailOf(err), now, true);
            else
              this.cache.put(
                key(k),
                { data: parsed!.byKey.get(k) ?? [], via: 'api', fetchedAt: now, final: false, stale: false },
                now,
              );
          }
        }
      });
      const out = new Map<string, PrInfo[]>();
      for (const k of keys) {
        const e = this.cache.get(key(k));
        if (e && hasData(e)) out.set(k, e.data as PrInfo[]);
      }
      return out;
    });
  }

  /** The host of the Jira connection's site (e.g. 'acme.atlassian.net'), or undefined while none is set up. */
  async jiraSite(): Promise<string | undefined> {
    return siteOf((await this.deps.conn.defs()).find((d) => d.id === JIRA));
  }

  /**
   * jira.issue entries per key on the Jira connection's site (shared with that site's tabs' lookups; reused for freshnessMs).
   * Malformed keys are skipped; nothing is known without a site.
   */
  issues(keys: string[]): Promise<Map<string, SourceEntry<JiraIssue>>> {
    return this.serial(async () => {
      await this.ensureLoaded();
      await this.readProgram();
      const now = this.now();
      const site = await this.jiraSite();
      if (!site) return new Map<string, SourceEntry<JiraIssue>>();
      const valid = [...new Set(keys)].filter((k) => KEY_RE.test(k));
      const key = (k: string) => cacheKey(JIRA, 'jira.issue', issueId(site, k));
      // Settled: tab rules read these entries too.
      await this.settling(async () =>
        this.fetchIssues(
          JIRA,
          site,
          await this.due(JIRA, valid, 'jira.issue', key, now),
          false,
          now,
          true,
          this.jiraDown(site, now),
        ),
      );
      const out = new Map<string, SourceEntry<JiraIssue>>();
      for (const k of valid) {
        const e = this.cache.get(key(k));
        if (e) out.set(k, publicOf(e) as SourceEntry<JiraIssue>);
      }
      return out;
    });
  }

  /** As githubIssues: a down API leaves a page reading as it is (no stale flip, M3-R92), backing off (#190, #297). */
  private jiraDown(site: string, now: number) {
    return async (k: string, kind: ConnErrorKind, d: IssueFailureDetail) => {
      const key = cacheKey(JIRA, 'jira.issue', issueId(site, k));
      const e = this.cache.get(key);
      if (e?.via === 'page' && !e.stale) this.cache.tried(e, now);
      else this.fail(key, { issue: k, site }, kind, d, now, true);
    };
  }

  /** Epic grouping: the roll-up over the whole jira.issue cache of the connection's site (EG-R6); no request. */
  async hierarchy(): Promise<Hierarchy> {
    await this.ensureLoaded();
    return hierarchyData(await this.hierarchyHooks());
  }

  /**
   * Fetches the walks' keys lacking a hierarchy answer, or due (EG-R5), as background traffic (R5-FOREGROUND). True
   * if it asked Jira (else no re-plan: no loop). Waits behind refreshes: never call it under ProjectContext.serial.
   */
  queueHierarchy(keys: readonly string[]): Promise<boolean> {
    return this.serial(async () => {
      await this.ensureLoaded();
      await this.readProgram();
      const h = await this.hierarchyHooks();
      let sent = false;
      await this.settling(async () =>
        fetchHierarchy(keys, h, async (site, ks) => {
          sent = await this.fetchIssues(JIRA, site, ks, true, h.now, true, this.jiraDown(site, h.now));
        }),
      );
      return sent;
    });
  }

  /** Epic grouping (#324): the tree under `epic` (children-lookups.ts), cached per epic; undefined while none is known. */
  treeOf(epic: string): Promise<JiraIssue[] | undefined> {
    return this.serial(async () => {
      await this.ensureLoaded();
      const h = await this.hierarchyHooks();
      return this.settling(() => epicTree(epic, h, (req) => this.send(JIRA, req, false)));
    });
  }

  private async hierarchyHooks(): Promise<HierarchyHooks> {
    const [site, [status], now] = [await this.jiraSite(), await this.deps.conn.status(JIRA), this.now()];
    return {
      cache: this.cache,
      site,
      status,
      now,
      young: (e, at) => this.young({ ...e, fetchedAt: at }, 'jira.issue', now),
    };
  }

  /**
   * github.issue entries per issue key (`owner/repo#N`; shared with issue tabs' lookups; reused for freshnessMs), keyed as given.
   * Keys that do not parse are skipped.
   */
  githubIssues(keys: string[]): Promise<Map<string, SourceEntry<GithubIssueInfo>>> {
    return this.serial(async () => {
      await this.ensureLoaded();
      await this.readProgram();
      const now = this.now();
      const given = new Map<string, string>(); // key as given -> issueKey (lower-cased)
      const refs = new Map<string, IssueRef>();
      for (const k of keys) {
        const ref = parseIssueKey(k);
        if (!ref) continue;
        given.set(k, issueKey(ref));
        refs.set(issueKey(ref), ref);
      }
      const key = (id: string) => cacheKey(GITHUB, 'github.issue', id);
      // A fresh page reading (an issue tab the API cannot read) is as good as an API one here: failing it would mark it
      // stale until the tab's next lookup reads the page again, and each flip cancels or re-arms close prompts (M3-R92).
      const freshPage = (e: CacheEntry | undefined) =>
        e?.via === 'page' && !e.stale && this.young(e, 'github.issue', now);
      // A refusal leaves a page reading as it is, but backs off as any failed answer does (#190).
      const failed = async (ref: IssueRef, kind: ConnErrorKind, d: IssueFailureDetail) => {
        const e = this.cache.get(key(issueKey(ref)));
        if (e?.via === 'page' && !e.stale) this.cache.tried(e, now);
        else this.fail(key(issueKey(ref)), { ghIssue: ref }, kind, d, now, true);
      };
      // Settled: tab rules read these entries too.
      await this.settling(async () => {
        const due = (await this.due(GITHUB, [...refs.keys()], 'github.issue', key, now)).filter(
          (id) => !freshPage(this.cache.get(key(id))),
        );
        await this.fetchGhIssues(
          GITHUB,
          due.map((id) => refs.get(id)!),
          false,
          now,
          failed,
          true,
        );
      });
      const out = new Map<string, SourceEntry<GithubIssueInfo>>();
      for (const [k, id] of given) {
        const e = this.cache.get(key(id));
        if (e) out.set(k, publicOf(e) as SourceEntry<GithubIssueInfo>);
      }
      return out;
    });
  }
}
