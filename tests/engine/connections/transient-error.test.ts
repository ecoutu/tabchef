// #297: a failed request (network error, 5xx; a timeout is the same kind of error) puts a connection in `error`. End
// to end, with the real ConnectionManager behind SourceService: the next refresh still asks the API, and its success
// takes the connection back to `ok`. Before the fix nothing was sent while in `error`, so nothing ever cleared it: rules
// stopped after a laptop slept until Test connection sent a request by hand.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { browser } from 'wxt/browser';
import { SecretStore } from '../../../src/engine/connections/secret-store';
import { RateLimiter } from '../../../src/engine/connections/rate-limiter';
import { ConnectionManager, type AuthProvider } from '../../../src/engine/connections/manager';
import { PermissionsManager, type WatchScripting } from '../../../src/engine/permissions';
import { ProgramCache } from '../../../src/engine/program-cache';
import { SourceService } from '../../../src/engine/sources';
import { builtinConnectionDefs } from '../../../src/core/connections/builtin';
import { defaultConfig } from '../../../src/core/config/defaults';
import { FakeBrowserPort } from '../../../src/platform/fake-port';
import type { AuthStyle } from '../../../src/core/connections/types';
import type { Recipe, RecipeRef } from '../../../src/core/lang/types';
import type { Config } from '../../../src/core/types';

const MIN = 60_000;
const recipe: Recipe = {
  recipe: 'prs',
  version: 1,
  name: 'prs',
  description: 'prs',
  rules: [
    {
      id: 'pr',
      name: 'PR',
      enabled: true,
      source: {
        connection: 'github',
        query: 'github.pull_request',
        args: { owner: '{owner}', repo: '{repo}', number: '{num}' },
        fields: { state: 'state' },
      },
      match: { url: 'github.com/:owner/:repo/pull/:num' },
      actions: [{ group: { title: 'PRs', color: 'blue' } }],
      needs: { anyOf: [{ connections: ['github'] }, {}] },
    },
  ],
};

/** A GraphQL answer giving every PR the query asks for the state `state`. */
function prAnswer(body: string, state: string): Response {
  const { query } = JSON.parse(body) as { query: string };
  const data: Record<string, Record<string, unknown>> = {};
  let repo = '';
  for (const m of query.matchAll(/(r\d+): repository\(|(p\d+): pullRequest\(/g)) {
    if (m[1]) data[(repo = m[1])] = {};
    else
      data[repo]![m[2]!] = {
        state,
        merged: state === 'MERGED',
        mergedAt: state === 'MERGED' ? '2026-10-01T00:00:00Z' : null,
        isDraft: false,
        url: 'https://github.com/acme/api/pull/1',
      };
  }
  return new Response(JSON.stringify({ data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function rig() {
  let now = Date.parse('2026-12-05T10:00:00Z');
  const port = new FakeBrowserPort();
  port.addWindow(1);
  const tab = port.addTab({
    id: 1,
    windowId: 1,
    url: 'https://github.com/acme/api/pull/1',
    title: 'PR',
    pinned: false,
    incognito: false,
    discarded: false,
    active: true,
    audible: false,
  });
  port.granted.add('https://github.com/*').add('https://api.github.com/*').add('scripting');
  const secrets = new SecretStore({ local: browser.storage.local, session: browser.storage.session });
  const provider: AuthProvider = { headers: async () => ({ Authorization: 'Bearer gho_token_value_123' }) };
  const auth = {
    'device-code': provider,
    token: provider,
    session: provider,
    'oauth-pkce': provider,
    'oauth-proxy': provider,
  } satisfies Record<AuthStyle, AuthProvider>;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => prAnswer(String(init?.body), 'OPEN'));
  const conn = new ConnectionManager({
    local: browser.storage.local,
    session: browser.storage.session,
    secrets,
    limiter: new RateLimiter(browser.storage.session),
    port,
    fetch,
    auth,
    now: () => now,
  });
  const cfg: Config = {
    ...defaultConfig(),
    recipes: [{ id: 'prs', enabled: true, params: {}, source: 'builtin' }] satisfies RecipeRef[],
  };
  const holder: { pm?: PermissionsManager } = {};
  const programs = new ProgramCache(async () => cfg, {
    builtins: { prs: recipe },
    paused: () => holder.pm?.paused() ?? [],
    warn: () => {},
  });
  const scripting: WatchScripting = { register: async () => [], unregister: async () => [], inject: async () => {} };
  const pm = new PermissionsManager(port, () => programs.get(), scripting, {
    onPausedChanged: () => {},
    connections: async () => (await conn.status()).map((s) => ({ id: s.id, label: 'GitHub', state: s.state })),
  });
  holder.pm = pm;
  const svc = new SourceService({
    conn,
    getProgram: () => programs.get(),
    levelFor: (k) => pm.levelFor(k),
    port,
    facts: { get: () => undefined },
    local: { get: async () => ({}), set: async () => {} },
    onUpdated: () => {},
    now: () => now,
  });
  return {
    conn,
    pm,
    svc,
    fetch,
    secrets,
    pr: () => svc.factsFor(tab.id)?.['prs/pr'],
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('#297: a connection in error recovers on its own', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  const failures: [string, () => Promise<Response>][] = [
    [
      'a network error (offline after sleep)',
      async () => {
        throw new TypeError('Failed to fetch');
      },
    ],
    ['a 5xx', async () => new Response('Bad gateway', { status: 502 })],
  ];
  it.each(failures)(
    'after %s, the next refresh asks the API again and its success puts the connection back to ok',
    async (_what, failure) => {
      const r = rig();
      await r.conn.save({ ...builtinConnectionDefs().github, auth: 'token' });
      await r.secrets.setSecret('github', { token: 'ghp_stored_token_value' });
      await r.pm.onChanged();

      await r.svc.refresh('alarm');
      expect(r.pr()).toMatchObject({ via: 'api', data: { state: 'open' }, stale: false });

      r.fetch.mockImplementationOnce(failure);
      r.advance(6 * MIN);
      await r.svc.refresh('alarm');
      expect((await r.conn.status('github'))[0]!.state).toBe('error');
      expect(r.pr()).toMatchObject({ data: { state: 'open' }, stale: true });
      await r.pm.onChanged();
      expect(await r.pm.levelFor('prs/pr')).toBe('connection'); // an error keeps the rule at its connection level

      r.fetch.mockImplementationOnce(async (_url, init) => prAnswer(String(init?.body), 'MERGED'));
      r.advance(6 * MIN);
      await r.svc.refresh('alarm');
      expect(r.fetch).toHaveBeenCalledTimes(3);
      expect((await r.conn.status('github'))[0]).toMatchObject({ state: 'ok' });
      expect((await r.conn.status('github'))[0]!.lastError).toBeUndefined();
      expect(r.pr()).toMatchObject({ via: 'api', data: { state: 'merged' }, stale: false });
    },
  );
});
