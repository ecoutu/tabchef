import { browser } from 'wxt/browser';
import { GitHubDeviceAuth } from '../../engine/connections/github-auth';
import { JiraAuth, JiraSessionAuth, setJiraSession, setJiraToken } from '../../engine/connections/jira-auth';
import { ErrorRetry } from '../../engine/connections/error-retry';
import { ConnectionManager } from '../../engine/connections/manager';
import { RateLimiter } from '../../engine/connections/rate-limiter';
import { SecretStore, type KeyValueArea } from '../../engine/connections/secret-store';
import { setGitHubToken, TokenAuth } from '../../engine/connections/token-auth';
import type { HandlerDeps } from '../../engine/messages/handlers/deps';
import type { ConnectionsChangedMessage } from '../../engine/messages/protocol';
import { refreshPeriodMinutes, SourceService, SOURCES_ALARM } from '../../engine/sources';
import type { SafetyAndCloses } from './closes';
import type { Core } from './core';
import type { LateServices } from './services';

export type Connections = ReturnType<typeof setupConnections>;

/**
 * The connection services, the SourceService and its alarm. Services built by a later setup function are read
 * through `late` (late.ts).
 */
export function setupConnections(late: LateServices, deps: Core & SafetyAndCloses) {
  const { port, getProgram, whyLog, warn, permissions, pageFacts, reconciler, closeExecutor } = deps;
  // Connections (M3): one ConnectionManager, SecretStore and limiter shared by every consumer. The e2e-only
  // build flag allows http://localhost APIs (M3-R35); it is read here only, never in core or the engine.
  // It stays a local constant of this function, used only in this function's object literals: the bundler then
  // inlines it at each `allowLocalhost:` property, which scripts/check-no-secrets.mjs requires of a production build.
  const allowLocalhost = import.meta.env.WXT_E2E_LOCALHOST === '1';
  const localArea = browser.storage.local as unknown as KeyValueArea;
  const sessionArea = browser.storage.session as unknown as KeyValueArea;
  const secrets = new SecretStore({ local: localArea, session: sessionArea });
  // Restrict storage.local to trusted contexts at every worker start, not only before a write (M3-R46): a token stored
  // in an earlier session is protected before anything else runs. Idempotent; it warns once where unsupported.
  secrets.init().catch(warn('secret store init'));
  const limiter = new RateLimiter(sessionArea);
  const connFetch: typeof fetch = (input, init) => fetch(input, init);
  const githubAuth: GitHubDeviceAuth = new GitHubDeviceAuth({
    fetch: connFetch,
    secrets,
    session: sessionArea,
    port,
    // Lazy, through `late`: the manager is built below with this provider in its auth map.
    manager: () => late.connections,
  });
  // Jira tokens (scoped / classic, Basic email:token) and session mode (read-only, the browser's cookies).
  // setJiraToken / setJiraSession (connections.setToken / setSession) take these instances.
  const jiraAuth = new JiraAuth({ fetch: connFetch, secrets, now: Date.now });
  const tokenAuth = new TokenAuth({ jira: jiraAuth });
  const jiraSession = new JiraSessionAuth();
  const connections: ConnectionManager = new ConnectionManager({
    local: localArea,
    session: sessionArea,
    secrets,
    limiter,
    port,
    fetch: connFetch,
    log: whyLog,
    // oauth-* sign-in is not implemented yet: their defs never reach the manager.
    auth: {
      'device-code': githubAuth,
      token: tokenAuth,
      session: jiraSession,
      'oauth-pkce': tokenAuth,
      'oauth-proxy': tokenAuth,
    },
    allowLocalhost,
  });
  late.connections = connections;
  // Tell open extension pages (Connections) a status changed; they re-list. "No receiver" rejections are expected.
  // The capability levels follow (M3 T12): a rule that gains or loses its last alternative pauses / resumes, which
  // recompiles the Program through onPausedChanged.
  // #297: a connection error (e.g. a laptop waking before its network is back) is retried sooner than the next sources
  // alarm: 30 s, then 1, 2 and 4 min while a connection stays in error, once per outage of each connection (kept in
  // storage.session). Its alarm is routed in worker-events.ts.
  const errorRetry = new ErrorRetry({
    alarms: browser.alarms,
    session: sessionArea,
    states: () => connections.status(),
    refresh: () => late.sources.refresh('alarm'),
    periodMinutes: async () => refreshPeriodMinutes(await getProgram()),
  });
  connections.onStatusChange((s) => {
    const m: ConnectionsChangedMessage = { type: 'connections.changed', id: s.id };
    Promise.resolve(browser.runtime.sendMessage(m)).catch(() => {});
    void permissions.onChanged();
    // #190: lookups the API answered without data (not found, refused) may succeed now: ask again at once. A worker
    // start re-emits every connection (syncPermissions), so it clears the back-off too: one request per failing batch
    // per wake, not a loop (a polling view keeps the worker awake).
    late.sources.connectionChanged(s.id).catch(warn('source back-off'));
    errorRetry.statusChanged(s).catch(warn('connection retry'));
  });
  // Source lookups of recipe rules (M3 T11), cached in storage.local. Changed data re-plans, re-evaluates closes of
  // the changed tabs and recounts the badge (list views may show source fields).
  const sources: SourceService = new SourceService({
    conn: connections,
    limiter,
    getProgram,
    port,
    facts: pageFacts,
    local: localArea,
    levelFor: (...a) => permissions.levelFor(...a),
    onUpdated: (tabIds) => {
      reconciler.schedule('sourceUpdated');
      for (const id of tabIds) void closeExecutor.evaluate(id);
      late.scheduleBadge();
    },
  });
  late.sources = sources;
  // M3-R75: the period is the smallest `refreshEvery` of the enabled recipes (default 5 min); the alarm is re-created
  // only when it is missing or its period differs, so config changes never postpone its next tick. Without a rule that
  // has a `source` (enabled and not paused) nothing can make a request: the alarm is cleared (as syncAgeTick does).
  const startSourcesAlarm = () => {
    (async () => {
      const p = await getProgram();
      if (!p.rules.some((r) => r.rule.source)) {
        await browser.alarms.clear(SOURCES_ALARM);
        return;
      }
      const period = refreshPeriodMinutes(p);
      if ((await browser.alarms.get(SOURCES_ALARM))?.periodInMinutes !== period) {
        await browser.alarms.create(SOURCES_ALARM, { periodInMinutes: period });
      }
    })().catch(warn('source alarm'));
  };
  late.startSourcesAlarm = startSourcesAlarm;
  // connections.* (M3 T7): the shared instances; setToken validates and stores a GitHub PAT or a Jira API
  // token, setSession switches Jira to session mode. Built here, for setupMessages' createHandler, because of the flag.
  const connectionRequests: HandlerDeps['connections'] = {
    manager: connections,
    github: githubAuth,
    setGitHubToken: (token) =>
      setGitHubToken({ manager: connections, secrets, port, fetch: connFetch, allowLocalhost }, token),
    setJiraToken: (input) =>
      setJiraToken({ manager: connections, secrets, port, fetch: connFetch, allowLocalhost, jira: jiraAuth }, input),
    setJiraSession: (site) =>
      setJiraSession(
        { manager: connections, secrets, port, fetch: connFetch, allowLocalhost, jira: jiraAuth },
        { site },
      ),
    knownSecrets: () => secrets.knownSecrets(),
  };

  return { localArea, sessionArea, connections, connectionRequests, sources, startSourcesAlarm, errorRetry };
}
