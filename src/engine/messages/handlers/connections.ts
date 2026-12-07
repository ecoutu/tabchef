import { builtinConnectionDefs } from '../../../core/connections/builtin';
import { redact } from '../../../core/connections/redact';
import type { ConnectionDef } from '../../../core/connections/types';
import type { JiraTokenFields, Request, Response } from '../protocol';
import type { ConnectionsDeps, HandlerDeps } from './deps';
import { fail, ok } from './shared';

/** The test call per connection kind: a cheap authenticated GET. */
const TEST_PATHS: Partial<Record<ConnectionDef['kind'], string>> = { github: '/user', jira: '/rest/api/3/myself' };
const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,100}$/;
/** Jira's display name is free text: a string, trimmed, at most this long. Never the email (personal data). */
const MAX_DISPLAY_NAME = 100;
/** Shortest setToken candidate used as a redaction needle (as the manager's header values). */
const MIN_NEEDLE = 8;

/** A def as the UI sees it: the ConnectionDef fields only, so a stray field in storage never leaves the worker. */
function publicDef(d: ConnectionDef): ConnectionDef {
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const opt = <K extends 'revokeUrl' | 'login'>(k: K) => (typeof d[k] === 'string' ? { [k]: d[k] } : {});
  const j = d.jira;
  return {
    id: d.id,
    kind: d.kind,
    label: d.label,
    baseUrl: d.baseUrl,
    apiBaseUrl: d.apiBaseUrl,
    hosts: strs(d.hosts),
    auth: d.auth,
    scopes: strs(d.scopes),
    ...opt('revokeUrl'),
    ...opt('login'),
    ...(j &&
      typeof j === 'object' && {
        jira: {
          site: j.site,
          tokenKind: j.tokenKind,
          ...(typeof j.email === 'string' && { email: j.email }),
          ...(typeof j.cloudId === 'string' && { cloudId: j.cloudId }),
          ...(typeof j.tokenExpiresAt === 'number' && { tokenExpiresAt: j.tokenExpiresAt }),
        },
      }),
  };
}

/** Only the known Jira fields of a request (a stray field never reaches setJiraToken). */
const pickJira = (j: JiraTokenFields): JiraTokenFields => ({
  site: j.site,
  email: j.email,
  tokenKind: j.tokenKind,
  ...(j.expiresAt !== undefined && { expiresAt: j.expiresAt }),
});

/** Redacts every string in `v` (deep) against the stored tokens: the last guard on what a connections.* answer carries. */
function scrub<T>(v: T, secrets: string[]): T {
  if (typeof v === 'string') return redact(v, secrets) as T;
  if (Array.isArray(v)) return v.map((x) => scrub(x, secrets)) as T;
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, secrets)])) as T;
  return v;
}

async function runConnections(
  req: Extract<Request, { type: `connections.${string}` }>,
  c: ConnectionsDeps,
  deps: Pick<HandlerDeps, 'sources'>,
): Promise<Response> {
  switch (req.type) {
    case 'connections.list': {
      // The built-ins first (stored, or their template until saved), then any other stored connection.
      const stored = await c.manager.defs();
      const builtins = Object.values(builtinConnectionDefs()).map((b) => stored.find((d) => d.id === b.id) ?? b);
      const defs = [...builtins, ...stored.filter((d) => !builtins.includes(d))].map(publicDef);
      const status = (await Promise.all(defs.map((d) => c.manager.status(d.id)))).flat();
      const unreadable = deps.sources?.unreadableRepos?.() ?? [];
      const missingIssues = deps.sources?.missingIssuesPermission?.() === true;
      return ok({ defs, status, ...(unreadable.length && { unreadable }), ...(missingIssues && { missingIssues }) });
    }
    case 'connections.github.start': {
      const r = await c.github.start(builtinConnectionDefs().github);
      if (!r.ok) return fail(r.error);
      return ok({
        userCode: r.userCode,
        verificationUri: r.verificationUri,
        expiresAt: r.expiresAt,
        interval: r.interval,
      });
    }
    case 'connections.github.poll': {
      const r = await c.github.poll(builtinConnectionDefs().github);
      return ok({
        state: r.state,
        ...(r.interval !== undefined && { interval: r.interval }),
        ...(r.message !== undefined && { message: r.message }),
      });
    }
    case 'connections.setToken': {
      const r =
        req.id === 'jira'
          ? req.jira
            ? await c.setJiraToken({ ...pickJira(req.jira), token: req.token })
            : { ok: false as const, error: 'Missing the Jira site and email' }
          : await c.setGitHubToken(req.token);
      return r.ok ? ok(r.status) : fail(r.error);
    }
    case 'connections.setSession': {
      const r = await c.setJiraSession(req.site);
      return r.ok ? ok(r.status) : fail(r.error);
    }
    case 'connections.test': {
      const def = (await c.manager.defs()).find((d) => d.id === req.id);
      const path = def && TEST_PATHS[def.kind];
      if (!path) return fail(`Testing ${req.id} is not supported`);
      const r = await c.manager.fetch(req.id, { method: 'GET', path });
      if (!r.ok) return fail(r.message);
      const body = typeof r.data === 'object' && r.data !== null ? (r.data as Record<string, unknown>) : {};
      if (def.kind === 'jira') {
        const name = typeof body.displayName === 'string' ? body.displayName.trim().slice(0, MAX_DISPLAY_NAME) : '';
        return ok(name ? { displayName: name } : {});
      }
      const login = body.login;
      return ok(typeof login === 'string' && GITHUB_LOGIN.test(login) ? { login } : {});
    }
    case 'connections.disconnect':
      // The device flow is GitHub's own state (not the manager's): cancel it first, so a poll from this or another
      // options tab cannot store fresh credentials right after the user disconnected.
      if (req.id === 'github') await c.github.cancel();
      await c.manager.disconnect(req.id);
      return ok(null);
  }
}

/** connections.*: fails without the deps; every answer (also an error's text) is redacted against the stored tokens. */
export async function runConnectionsRequest(
  req: Extract<Request, { type: `connections.${string}` }>,
  deps: Pick<HandlerDeps, 'connections' | 'sources'>,
): Promise<Response> {
  const c = deps.connections;
  if (!c) return fail('connections unavailable');
  let r: Response;
  try {
    r = await runConnections(req, c, deps);
  } catch (e) {
    r = fail(e instanceof Error ? e.message : String(e));
  }
  // The candidate token of a setToken is not stored yet when it fails: redact it too, unless it is too short to
  // be a token (a 1-character needle would mangle the error text; token shapes are redacted anyway).
  // A Jira candidate is also redacted as `email:token` (and so its Basic header value).
  const candidate = req.type === 'connections.setToken' ? req.token.trim() : '';
  const needles =
    candidate.length >= MIN_NEEDLE
      ? [
          candidate,
          ...(req.type === 'connections.setToken' && req.jira ? [`${req.jira.email.trim()}:${candidate}`] : []),
        ]
      : [];
  return scrub(r, [...needles, ...(await c.knownSecrets())]);
}
