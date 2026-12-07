// M3 end-to-end: the Merged PRs flow and connection failures against a mock GitHub API on localhost.
// Needs the e2e build (`npm run e2e:m3`: WXT_E2E_LOCALHOST=1 adds host_permissions http://localhost/* and lets the
// connection layer use a localhost apiBaseUrl, M3-R35 / M3-R86). Under plain `npm run e2e` the mocked tests skip; the
// production-build guard (e) runs in both.
// (b) Jira ticket grouping at the Titles level (no connection), (b3) at Jira Cloud's /jira/browse/ path, (b2) the Done prompt with a Jira token connection on the mock.
import { expect, test, type Route } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ConnectionStatus } from '../../src/core/connections/types';
import type { Recipe, RecipeRef } from '../../src/core/lang/types';
import { RATE_KEY } from '../../src/engine/connections/rate-limiter';
import {
  config,
  groups,
  isE2eBuild,
  launch,
  openTab,
  reset,
  rule,
  send,
  setConfig,
  tabs,
  waitPastStartupGrace,
  type Harness,
} from './helpers';
import {
  connectionItems,
  issue,
  MOCK_LOGIN,
  mergedPr,
  mockGithubDef,
  mockJiraDef,
  openPr,
  prKey,
} from '../helpers/demo';
import { startMockServices, type MockServices } from './mock-services';

interface ViewRow {
  tabId: number;
  url: string;
  source?: { state?: string; mergedAt?: string };
  stale?: true;
}
interface WhyEntry {
  tabId?: number;
  ruleId?: string;
  action: string;
  detail: string;
}

const ROOT = resolve(import.meta.dirname, '../..');
const RECIPE_ID = 'merged-prs-e2e';
const JIRA_RECIPE_ID = 'jira-ticket-e2e';
const EPIC_RECIPE_ID = 'jira-ticket-title';
const GH_ISSUE_RECIPE_ID = 'github-issue';
const manifestOf = (dir: string) =>
  JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { host_permissions?: string[] };

/**
 * The shipped Merged PRs recipe as a user recipe for the mock: only its PR URL pattern changes, to the mock origin
 * (the tabs cannot be on github.com). Its needs are the shipped ones: needs-reauth keeps the connection level (M3-R89).
 */
function mergedPrsRecipe(origin: string, over: Pick<RecipeRef, 'params' | 'ruleEnabled'> = { params: {} }): RecipeRef {
  const shipped = parseYaml(readFileSync(join(ROOT, 'src/recipes/builtin/merged-prs.yaml'), 'utf8')) as Recipe;
  const host = new URL(origin).host;
  const body = JSON.parse(
    JSON.stringify(shipped).replaceAll('github.com/:owner/:repo/pull/', `${host}/:owner/:repo/pull/`),
  ) as Recipe;
  body.recipe = RECIPE_ID;
  return { id: RECIPE_ID, enabled: true, source: 'user', body, ...over };
}

/**
 * The shipped jira-ticket-either recipe (or another `variant`) as a user recipe for the mock: only its PR URL pattern
 * changes, to the mock origin (a user rule cannot assign a project, M3-R15, so the recipe's own rule is repointed, as for
 * Merged PRs). The Jira side is the shipped rule with `jiraSite` set to the mock host. Its `assignProject.rollUp`s are
 * dropped: only a built-in recipe may roll a key up (EG-R49), so the epic grouping tests use the shipped recipe itself.
 */
function jiraRecipe(origin: string, params: Record<string, unknown> = {}, variant = 'jira-ticket-either'): RecipeRef {
  const shipped = parseYaml(readFileSync(join(ROOT, `src/recipes/builtin/${variant}.yaml`), 'utf8')) as Recipe;
  const host = new URL(origin).host;
  const body = JSON.parse(
    JSON.stringify(shipped).replaceAll('github.com/:owner/:repo/pull/', `${host}/:owner/:repo/pull/`),
  ) as Recipe;
  body.recipe = JIRA_RECIPE_ID;
  for (const r of body.rules) for (const a of r.actions) if ('assignProject' in a) delete a.assignProject.rollUp;
  return { id: JIRA_RECIPE_ID, enabled: true, source: 'user', body, params: { jiraSite: host, ...params } };
}

test.describe('M3 with mocked services', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(
    !isE2eBuild && process.env.WXT_E2E_LOCALHOST !== '1',
    'needs the WXT_E2E_LOCALHOST=1 build: run npm run e2e:m3',
  );
  let h: Harness;
  let mock: MockServices;

  test.beforeAll(async () => {
    // e2e:m3 asked for the e2e build: a build without the localhost grant is a failure here, not a skip.
    expect(isE2eBuild, '.output/chrome-mv3 is not the WXT_E2E_LOCALHOST=1 build').toBe(true);
    mock = await startMockServices();
    h = await launch();
  });
  test.afterAll(async () => {
    await h?.close();
    await mock?.close();
  });
  test.beforeEach(async () => {
    await reset(h);
  });

  const prUrl = (n: number) => `${mock.origin}/acme/api/pull/${n}`;
  const tabById = async (id: number) => (await tabs(h)).find((t) => t.id === id);
  const github = async () =>
    (await send<{ status: ConnectionStatus[] }>(h, { type: 'connections.list' })).status.find((s) => s.id === 'github');
  const mergedRows = async () => (await send<{ rows: ViewRow[] }>(h, { type: 'view.data', viewId: 'merged' })).rows;
  const recentUrls = async () => (await send<{ url: string }[]>(h, { type: 'recent.list' })).map((r) => r.url);

  const withRecipe = (ref: RecipeRef) => ({ ...config([]), recipes: [...config([]).recipes, ref] });
  /**
   * The shipped jira-ticket-title recipe as it is, enabled with `jiraSite` set to the mock host: the epic grouping tests'
   * (EG-R49: a user copy cannot roll up). Its PR rule only knows github.com, so a PR tab there is answered by the
   * browser context (prPage), as in (j).
   */
  const withEpicRecipe = (params: Record<string, unknown>) => {
    const base = config([]);
    const jiraSite = new URL(mock.origin).host;
    return {
      ...base,
      recipes: base.recipes.map((r) =>
        r.id === EPIC_RECIPE_ID ? { ...r, enabled: true, params: { jiraSite, ...params } } : r,
      ),
    };
  };
  const prPage = (title: string) => (route: Route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><title>${title}</title><p>tabchef e2e mock</p>`,
    });

  /**
   * The github connection on the mock: a PAT connection whose apiBaseUrl is the mock, stored in the shape setToken
   * stores (CONNECTIONS_KEY def + SecretStore's secretKey('github')); setToken itself always validates against
   * api.github.com, so it cannot target the mock (M3-R91). Each test starts from a clean connection, so the tests do not
   * depend on their order: `connections.disconnect` clears an earlier test's runtime status (needs-reauth), and the
   * limiter's state (RATE_KEY: an earlier 403's block) is removed. `connections.test` (GET /user through the
   * ConnectionManager) proves the def reaches the mock. Then the recipe is enabled, whose config change re-evaluates the
   * capability levels with the connection in place.
   */
  async function connectAndEnable(ref: RecipeRef = mergedPrsRecipe(mock.origin)): Promise<void> {
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [connectionItems([mockGithubDef(mock.origin)]), RATE_KEY] as const,
    );
    expect(await send<{ login?: string }>(h, { type: 'connections.test', id: 'github' })).toEqual({
      login: MOCK_LOGIN,
    });
    expect((await github())?.state).toBe('ok');
    await setConfig(h, withRecipe(ref));
    await expect
      .poll(async () => (await send<{ id: string }[]>(h, { type: 'views.list' })).map((v) => v.id), { timeout: 5000 })
      .toContain('merged');
  }

  test('(a) a merged PR tab is listed by the Merged view within 5 s; close-all closes it into Recently closed', async () => {
    mock.github.setPr(prKey('acme/api', 1), mergedPr('Add login', '2026-11-01T12:00:00Z'));
    await connectAndEnable();
    const id = await openTab(h, prUrl(1));

    await expect
      .poll(
        async () =>
          (await mergedRows())
            .filter((r) => r.tabId === id)
            .map((r) => ({ url: r.url, state: r.source?.state, stale: r.stale })),
        { timeout: 5000 },
      )
      .toEqual([{ url: prUrl(1), state: 'merged', stale: undefined }]);

    const rows = await mergedRows();
    expect(
      await send(h, { type: 'view.close', viewId: 'merged', tabs: rows.map((r) => ({ tabId: r.tabId, url: r.url })) }),
    ).toEqual({ closed: 1, skipped: 0 });
    await expect.poll(() => tabById(id), { timeout: 5000 }).toBeUndefined();
    expect(await recentUrls()).toContain(prUrl(1));
  });

  test('(b) Titles level, no connection: a Jira ticket tab and a PR tab naming its key share one ABC-1 group', async () => {
    mock.jira.setIssue('ABC-1', issue('Login', 'In Progress'));
    mock.github.setPr(prKey('acme/api', 1), openPr('ABC-1 fix'));
    // No connections: an earlier test's github connection would lift the PR rule above the Titles level.
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    const jiraRequests = mock.jira.requests;
    const githubRequests = mock.github.requests;
    const ticket = await openTab(h, `${mock.origin}/browse/ABC-1`);
    const pr = await openTab(h, prUrl(1));

    const state = async () => {
      const gs = await groups(h);
      const ts = (await tabs(h)).filter((t) => t.id === ticket || t.id === pr);
      return {
        groups: gs.map((g) => g.title),
        members: ts.map((t) => gs.find((g) => g.id === t.groupId)?.title ?? null),
      };
    };
    await expect.poll(state, { timeout: 10_000 }).toEqual({ groups: ['ABC-1'], members: ['ABC-1', 'ABC-1'] });
    const groupIds = (await tabs(h)).filter((t) => t.id === ticket || t.id === pr).map((t) => t.groupId);
    expect(new Set(groupIds).size).toBe(1);

    const cards = await send<{ id: string; title: string; tabs: { tabId: number }[] }[]>(h, { type: 'projects.list' });
    expect(cards.map((c) => ({ id: c.id, title: c.title, tabs: c.tabs.map((t) => t.tabId).sort() }))).toEqual([
      { id: `${JIRA_RECIPE_ID}:ABC-1`, title: 'ABC-1', tabs: [ticket, pr].sort() },
    ]);
    // Titles level: neither a Jira nor a GitHub request went out.
    expect(mock.jira.requests).toBe(jiraRequests);
    expect(mock.github.requests).toBe(githubRequests);
  });

  test("(b3) #300: a ticket tab at Jira Cloud's /jira/browse/<KEY> makes its project, and the PR naming its key joins its group", async () => {
    mock.jira.setIssue('ABC-9', issue('Cloud path', 'In Progress'));
    mock.github.setPr(prKey('acme/api', 9), openPr('ABC-9 fix'));
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    const ticket = await openTab(h, `${mock.origin}/jira/browse/ABC-9`);
    const pr = await openTab(h, prUrl(9));

    const members = async () => {
      const gs = await groups(h);
      return (await tabs(h))
        .filter((t) => t.id === ticket || t.id === pr)
        .map((t) => gs.find((g) => g.id === t.groupId)?.title ?? null);
    };
    await expect.poll(members, { timeout: 10_000 }).toEqual(['ABC-9', 'ABC-9']);
    expect(new Set((await tabs(h)).filter((t) => t.id === ticket || t.id === pr).map((t) => t.groupId)).size).toBe(1);
    const cards = await send<{ id: string; tabs: { tabId: number }[] }[]>(h, { type: 'projects.list' });
    expect(cards.map((c) => ({ id: c.id, tabs: c.tabs.map((t) => t.tabId).sort() }))).toEqual([
      { id: `${JIRA_RECIPE_ID}:ABC-9`, tabs: [ticket, pr].sort() },
    ]);
  });

  test('(b2) with a Jira token connection on the mock, a Done ticket shows the close prompt data', async () => {
    // The source cache keeps an issue for 5 minutes, so each status is set before its ticket tab opens.
    mock.jira.setIssue('ABC-2', issue('Logout', 'Done'));
    mock.jira.setIssue('ABC-3', issue('Signup', 'In Progress'));
    // Same shape setJiraToken stores (classic token: apiBaseUrl is the site); setJiraToken validates against Atlassian hosts.
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [connectionItems([mockJiraDef(mock.origin, new URL(mock.origin).host)]), RATE_KEY] as const,
    );
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));

    const id = await openTab(h, `${mock.origin}/browse/ABC-2`);
    await openTab(h, `${mock.origin}/browse/ABC-3`);
    const cards = async () =>
      new Map(
        (
          await send<{ id: string; done: boolean; status?: { name: string; via: string } }[]>(h, {
            type: 'projects.list',
          })
        ).map((c) => [
          c.id.slice(JIRA_RECIPE_ID.length + 1),
          { name: c.status?.name, via: c.status?.via, done: c.done },
        ]),
      );
    await expect
      .poll(async () => [...(await cards())].sort(), { timeout: 10_000 })
      .toEqual([
        ['ABC-2', { name: 'Done', via: 'api', done: true }],
        ['ABC-3', { name: 'In Progress', via: 'api', done: false }],
      ]);
    expect(await tabById(id)).toBeDefined(); // prompting only: nothing is closed
    // #195: the Finished view (the finished recipe is off) lists the done project; Keep there takes it off the list and
    // off the card's prompt.
    const finished = async () =>
      (await send<{ id: string; count: number }[]>(h, { type: 'views.list' })).find((v) => v.id === 'finished');
    const doneIds = async () =>
      ((await send<{ projects?: { id: string }[] }>(h, { type: 'view.data', viewId: 'finished' })).projects ?? []).map(
        (p) => p.id,
      );
    await expect.poll(finished, { timeout: 10_000 }).toMatchObject({ count: 1 });
    expect(await doneIds()).toEqual([`${JIRA_RECIPE_ID}:ABC-2`]);
    await send(h, { type: 'projects.keepDone', projectId: `${JIRA_RECIPE_ID}:ABC-2` });
    expect(await doneIds()).toEqual([]);
    const kept = (await send<{ id: string; doneKept?: boolean }[]>(h, { type: 'projects.list' })).find(
      (c) => c.id === `${JIRA_RECIPE_ID}:ABC-2`,
    );
    expect(kept?.doneKept).toBe(true);
    expect(await tabById(id)).toBeDefined();
  });

  test('(j) a GitHub issue tab and a PR whose branch names it share one acme/api#7 group', async () => {
    // The shipped, off-by-default recipe as it is. Its URL conditions and key extraction only know https://github.com, so
    // the tabs are on github.com and the browser context answers those pages itself (no request leaves the machine).
    // The PR's branch comes from the mock API (the connection); the PR title names no issue. PR 8: nothing cached for it.
    const page = (title: string) => (route: Route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><title>${title}</title><p>tabchef e2e mock</p>`,
      });
    await h.context.route('https://github.com/acme/api/issues/7', page('Fix login · Issue #7 · acme/api · GitHub'));
    await h.context.route(
      'https://github.com/acme/api/pull/8',
      page('Repair sign-in by Someone · Pull Request #8 · acme/api · GitHub'),
    );
    try {
      mock.github.setPr(prKey('acme/api', 8), openPr('Repair sign-in', 'fix/7-x'));
      const base = config([]);
      const recipes = base.recipes.some((r) => r.id === GH_ISSUE_RECIPE_ID)
        ? base.recipes.map((r) => (r.id === GH_ISSUE_RECIPE_ID ? { ...r, enabled: true } : r))
        : [...base.recipes, { id: GH_ISSUE_RECIPE_ID, enabled: true, params: {}, source: 'builtin' as const }];
      await send(h, { type: 'connections.disconnect', id: 'github' });
      await h.sw.evaluate(
        async ([items, rateKey]) => {
          await chrome.storage.session.remove(rateKey);
          await chrome.storage.local.set(items);
        },
        [connectionItems([mockGithubDef(mock.origin)]), RATE_KEY] as const,
      );
      expect(await send<{ login?: string }>(h, { type: 'connections.test', id: 'github' })).toEqual({
        login: MOCK_LOGIN,
      });
      await setConfig(h, { ...base, recipes });
      const issueTab = await openTab(h, 'https://github.com/acme/api/issues/7');
      const pr = await openTab(h, 'https://github.com/acme/api/pull/8');

      const state = async () => {
        const gs = await groups(h);
        const ts = (await tabs(h)).filter((t) => t.id === issueTab || t.id === pr);
        return {
          groups: gs.map((g) => g.title),
          members: ts.map((t) => gs.find((g) => g.id === t.groupId)?.title ?? null),
        };
      };
      // The default title is acme/api#7 · <summary>, or acme/api#7 while the summary is not known yet.
      const isTitle = (t: string | null | undefined) => t === 'acme/api#7' || (t ?? '').startsWith('acme/api#7 · ');
      await expect
        .poll(
          async () => {
            const s = await state();
            return s.groups.length === 1 && isTitle(s.groups[0]) && s.members.every((m) => m === s.groups[0]);
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      const cards = await send<{ id: string; title: string; tabs: { tabId: number }[] }[]>(h, {
        type: 'projects.list',
      });
      expect(cards.map((c) => ({ id: c.id, tabs: c.tabs.map((t) => t.tabId).sort() }))).toEqual([
        { id: `${GH_ISSUE_RECIPE_ID}:acme/api#7`, tabs: [issueTab, pr].sort() },
      ]);
      expect(isTitle(cards[0]!.title)).toBe(true);
    } finally {
      await h.context.unroute('https://github.com/acme/api/issues/7');
      await h.context.unroute('https://github.com/acme/api/pull/8');
    }
  });

  test('(g) the popup project card opens the project home, which shows the ticket and PR tabs and follows a tab closing', async () => {
    // PR 7, not 1: the source cache keeps (a)'s merged PR 1 for 5 minutes.
    mock.jira.setIssue('SCRUM-1', issue('Login', 'In Progress'));
    mock.github.setPr(prKey('acme/api', 7), openPr('SCRUM-1 fix'));
    // Independent of the Jira connection (b2) leaves: SCRUM-1 is grouped from its URL and the PR title, and only github is read.
    // The github connection supplies the PR pill (connectAndEnable waits for the Merged view, which this recipe has not).
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [connectionItems([mockGithubDef(mock.origin)]), RATE_KEY] as const,
    );
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    const ticket = await openTab(h, `${mock.origin}/browse/SCRUM-1`);
    const pr = await openTab(h, prUrl(7));
    await expect
      .poll(
        async () =>
          (await send<{ id: string; tabs: unknown[] }[]>(h, { type: 'projects.list' })).map((c) => [
            c.id,
            c.tabs.length,
          ]),
        { timeout: 10_000 },
      )
      .toEqual([[`${JIRA_RECIPE_ID}:SCRUM-1`, 2]]);

    // The popup, in a page of its own: its project card title opens the dashboard at #/project/<id>.
    const popup = await h.context.newPage();
    await popup.goto(`chrome-extension://${h.extensionId}/popup.html`);
    await popup.getByRole('tab', { name: /^Projects/ }).click();
    const opened = h.context.waitForEvent('page', { timeout: 10_000 });
    await popup.getByRole('link', { name: 'SCRUM-1' }).click();
    const home = await opened;
    await home.waitForLoadState();
    try {
      expect(home.url()).toContain(`/options.html#/project/${encodeURIComponent(`${JIRA_RECIPE_ID}:SCRUM-1`)}`);
      await expect(home.getByRole('heading', { name: 'SCRUM-1', level: 2 })).toBeVisible();
      await expect(home.getByText('1 open', { exact: true })).toBeVisible({ timeout: 10_000 });
      const tabButtons = home.getByRole('region', { name: 'Open tabs' }).getByRole('button');
      await expect(tabButtons).toHaveCount(2);

      // Closing the PR tab: first wait until the worker no longer reports it, then the page re-fetches (5 s timer) and drops the row.
      await h.sw.evaluate((id) => chrome.tabs.remove(id), pr);
      await expect.poll(() => tabById(pr), { timeout: 5000 }).toBeUndefined();
      // Product target: one 5 s poll plus processing; 10 s leaves CI headroom.
      await expect(tabButtons).toHaveCount(1, { timeout: 10_000 });
      await expect(home.getByText('1 open', { exact: true })).toHaveCount(0, { timeout: 10_000 });
      expect(await tabById(ticket)).toBeDefined();
    } finally {
      await home.close();
      await popup.close().catch(() => undefined);
    }
  });

  test('(h) a project card collapsed in the popup stays collapsed when the popup opens again, and in the side panel', async () => {
    // Titles level, no connection: the card comes from the ticket URL alone.
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    await openTab(h, `${mock.origin}/browse/SCRUM-5`);
    await expect
      .poll(async () => (await send<{ id: string }[]>(h, { type: 'projects.list' })).map((c) => c.id), {
        timeout: 10_000,
      })
      .toEqual([`${JIRA_RECIPE_ID}:SCRUM-5`]);

    const openProjects = async (path: string) => {
      const page = await h.context.newPage();
      await page.goto(`chrome-extension://${h.extensionId}/${path}`);
      if (path === 'popup.html') await page.getByRole('tab', { name: /^Projects/ }).click();
      await expect(page.getByRole('heading', { name: 'SCRUM-5' })).toBeVisible({ timeout: 10_000 });
      return page;
    };
    const popup = await openProjects('popup.html');
    const disclosure = popup.getByRole('button', { name: 'SCRUM-5', exact: true });
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    await expect(
      popup.locator(`[id="${await disclosure.getAttribute('aria-controls')}"]`).getByRole('listitem'),
    ).toHaveCount(1);
    await disclosure.click();
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    const body = popup.locator(`[id="${await disclosure.getAttribute('aria-controls')}"]`);
    await expect(body).toBeHidden(); // the tab rows
    await expect(popup.getByRole('button', { name: 'Expand all' })).toBeVisible();
    await popup.close();

    const again = await openProjects('popup.html');
    await expect(again.getByRole('button', { name: 'SCRUM-5', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await again.close();
    const panel = await openProjects('panel.html');
    try {
      await expect(panel.getByRole('button', { name: 'SCRUM-5', exact: true })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await panel.getByRole('button', { name: 'Expand all' }).click();
      await expect(panel.getByRole('button', { name: 'SCRUM-5', exact: true })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
    } finally {
      await panel.close();
    }
  });

  test('(i) #179: a second copy of the ticket from a shared link (?atlOrigin=) closes into the ticket tab in its group', async () => {
    mock.jira.setIssue('ABC-1', issue('Login', 'In Progress'));
    mock.github.setPr(prKey('acme/api', 1), openPr('ABC-1 fix'));
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    await waitPastStartupGrace(h);
    const ticketUrl = `${mock.origin}/browse/ABC-1`;
    const ticket = await openTab(h, ticketUrl);
    const pr = await openTab(h, prUrl(1));
    await expect
      .poll(
        async () =>
          (await tabs(h))
            .filter((t) => t.id === ticket || t.id === pr)
            .map((t) => t.groupId)
            .filter((g) => g >= 0).length,
        { timeout: 10_000 },
      )
      .toBe(2);
    await new Promise((r) => setTimeout(r, 11_000)); // both tabs older than NEW_TAB_AGE_MS: only the copy is new

    const copy = await openTab(h, `${ticketUrl}?atlOrigin=eyJpIjoiMTIzIn0`);
    await expect.poll(() => tabById(copy), { timeout: 8000 }).toBeUndefined();
    const kept = await h.sw.evaluate(async (id) => {
      const t = await chrome.tabs.get(id);
      return { url: t.url, active: t.active };
    }, ticket);
    expect(kept).toEqual({ url: ticketUrl, active: true }); // focused, its URL unchanged
    expect(await recentUrls()).toContain(`${ticketUrl}?atlOrigin=eyJpIjoiMTIzIn0`);
  });

  test('(i2) #303: a copy of a /jira/browse/<KEY> ticket opened at /browse/<KEY> closes into the ticket tab', async () => {
    mock.jira.setIssue('ABC-8', issue('Two paths', 'In Progress'));
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    await waitPastStartupGrace(h);
    const ticketUrl = `${mock.origin}/jira/browse/ABC-8`;
    const ticket = await openTab(h, ticketUrl);
    await expect
      .poll(async () => (await tabById(ticket))?.groupId ?? -1, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(0);
    await new Promise((r) => setTimeout(r, 11_000)); // the ticket older than NEW_TAB_AGE_MS: only the copy is new

    const copyUrl = `${mock.origin}/browse/ABC-8?atlOrigin=eyJpIjoiMTIzIn0`;
    const copy = await openTab(h, copyUrl);
    await expect.poll(() => tabById(copy), { timeout: 8000 }).toBeUndefined();
    const kept = await h.sw.evaluate(async (id) => {
      const t = await chrome.tabs.get(id);
      return { url: t.url, active: t.active };
    }, ticket);
    expect(kept).toEqual({ url: ticketUrl, active: true });
    expect(await recentUrls()).toContain(copyUrl);
  });

  test('(j) #179: a board copy from a shared link (&atlOrigin=) closes into the board tab, before Jira strips the param', async () => {
    mock.jira.setIssue('SCRUM-1', issue('Login', 'In Progress'));
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin, { boardPopups: true }))); // the board joins SCRUM-1's group
    await waitPastStartupGrace(h);
    const boardUrl = `${mock.origin}/jira/software/projects/SCRUM/boards/1?filter=&groupBy=none&selectedIssue=SCRUM-1`;
    const board = await openTab(h, boardUrl);
    await expect.poll(async () => (await tabById(board))?.groupId ?? -1, { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
    await new Promise((r) => setTimeout(r, 11_000)); // the board tab is older than NEW_TAB_AGE_MS: only the copy is new

    const sharedUrl = `${boardUrl}&atlOrigin=test`;
    const copy = await openTab(h, sharedUrl);
    await expect.poll(() => tabById(copy), { timeout: 8000 }).toBeUndefined(); // the mock strips &atlOrigin= only at 12 s
    const kept = await h.sw.evaluate(async (id) => {
      const t = await chrome.tabs.get(id);
      return { url: t.url, active: t.active };
    }, board);
    expect(kept).toEqual({ url: boardUrl, active: true });
    expect(await recentUrls()).toContain(sharedUrl);
  });

  test('(k) #194: a board showing a ticket stays out of its group by default, and joins it with boardPopups on', async () => {
    mock.jira.setIssue('BRD-1', issue('Board popup', 'In Progress'));
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    await waitPastStartupGrace(h);
    const ticket = await openTab(h, `${mock.origin}/browse/BRD-1`);
    const board = await openTab(h, `${mock.origin}/jira/software/projects/BRD/boards/1?selectedIssue=BRD-1`);
    const titleOf = async (id: number) => {
      const t = await tabById(id);
      return t && t.groupId >= 0 ? ((await groups(h)).find((g) => g.id === t.groupId)?.title ?? null) : null;
    };
    await expect.poll(() => titleOf(ticket), { timeout: 10_000 }).toBe('BRD-1');
    await new Promise((r) => setTimeout(r, 2000)); // a reconcile pass that would have grouped the board has run
    expect(await titleOf(board)).toBeNull();

    await setConfig(h, withRecipe(jiraRecipe(mock.origin, { boardPopups: true })));
    await expect.poll(() => titleOf(board), { timeout: 10_000 }).toBe('BRD-1');
  });

  test('(l) the side panel project home does not scroll sideways at 320 px: its actions row wraps (#157)', async () => {
    // Titles level, no connection: the project comes from the ticket URL alone. Open in tab bar, Close group, Close and
    // save and Save project are wider than 320 px together.
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await setConfig(h, withRecipe(jiraRecipe(mock.origin)));
    await openTab(h, `${mock.origin}/browse/SCRUM-9`);
    const id = `${JIRA_RECIPE_ID}:SCRUM-9`;
    await expect
      .poll(async () => (await send<{ id: string }[]>(h, { type: 'projects.list' })).map((c) => c.id), {
        timeout: 10_000,
      })
      .toEqual([id]);

    const panel = await h.context.newPage();
    try {
      await panel.setViewportSize({ width: 320, height: 600 });
      await panel.goto(`chrome-extension://${h.extensionId}/panel.html#/project/${encodeURIComponent(id)}`);
      await expect(panel.getByRole('heading', { name: 'SCRUM-9', level: 2 })).toBeVisible({ timeout: 10_000 });
      await expect(panel.getByRole('button', { name: 'Save project' })).toBeVisible();
      const widths = await panel.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(widths.client).toBe(320);
      expect(widths.scroll).toBeLessThanOrEqual(widths.client);
    } finally {
      await panel.close();
    }
  });

  test("(m) epic grouping: an epic, a story, a subtask and a PR naming the subtask share the epic's group", async () => {
    // Nothing of the hierarchy is cached when the ticket tabs open: the worker holds each new ticket tab where it is
    // while it looks the keys up. The subtask's answer names its story without the story's level (as real Jira is expected
    // to), so the walk asks for the story, then reaches the epic. The PR tab opens once the tickets share the epic's
    // group, by which time the cache knows the subtask it names. It is on github.com (the shipped recipe's PR rule),
    // answered by the browser context: in a page Playwright opens, since context.route misses the first load of a tab
    // chrome.tabs.create opens (CI run 47640602674: real GitHub's "Page not found", whose title names no key).
    const prUrl21 = 'https://github.com/acme/api/pull/21';
    mock.jira.setIssue('SCRUM-5', { ...issue('Checkout', 'In Progress'), level: 1 });
    mock.jira.setIssue('SCRUM-6', { ...issue('Saved carts', 'In Progress'), level: 0, parent: 'SCRUM-5' });
    mock.jira.setIssue('SCRUM-8', {
      ...issue('Saved carts API', 'In Progress'),
      level: -1,
      parent: 'SCRUM-6',
      parentLevel: false,
    });
    mock.github.setPr(prKey('acme/api', 21), openPr('SCRUM-8 fix'));
    // Never opened: the epic's card lists it, found by the story's key.
    mock.github.setPr(prKey('acme/api', 22), openPr('SCRUM-6 saved carts page'));
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [
        connectionItems([mockGithubDef(mock.origin), mockJiraDef(mock.origin, new URL(mock.origin).host)]),
        RATE_KEY,
      ] as const,
    );
    expect(await send<{ login?: string }>(h, { type: 'connections.test', id: 'github' })).toEqual({
      login: MOCK_LOGIN,
    });
    // The mock answers the linked PR search for this test only: other tests' cards would list their PRs as linked.
    mock.github.answerSearch(true);
    await h.context.route(prUrl21, prPage('SCRUM-8 fix by Someone · Pull Request #21 · acme/api · GitHub'));
    try {
      // User rules grouping every tab on the mock host (the tickets) and on github.com/acme (the PR), ranked after the
      // recipe. jira-site must never take a ticket tab that waits for its epic; github-site: a PR whose key Tabchef
      // already knows joins the epic at once; the github.com rule never takes it.
      const site = config([
        rule('jira-site', `${new URL(mock.origin).host}/*`, 'Jira', 'grey'),
        rule('github-site', 'github.com/acme/*', 'GitHub', 'grey'),
      ]);
      const withSiteRule = (params: Record<string, unknown>) => ({
        ...withEpicRecipe(params),
        rules: site.rules,
        order: [`${EPIC_RECIPE_ID}/ticket`, `${EPIC_RECIPE_ID}/pr`, ...site.order],
      });
      await setConfig(h, withSiteRule({ groupByEpic: true }));
      const jiraRequests = mock.jira.requests;
      // Every title a group takes: a held tab waits for its root, so no group is ever titled after a ticket's own key.
      type Seen = { epicTitles?: string[]; epicSeen?: (g: { title?: string }) => void };
      await h.sw.evaluate(() => {
        const g = globalThis as Seen;
        g.epicTitles = [];
        g.epicSeen = (x) => {
          g.epicTitles!.push(x.title ?? '');
        };
        chrome.tabGroups.onCreated.addListener(g.epicSeen);
        chrome.tabGroups.onUpdated.addListener(g.epicSeen);
      });
      const titles = () => h.sw.evaluate(() => [...new Set((globalThis as Seen).epicTitles)].sort());

      const subtask = await openTab(h, `${mock.origin}/browse/SCRUM-8`);
      const story = await openTab(h, `${mock.origin}/browse/SCRUM-6`);
      const epic = await openTab(h, `${mock.origin}/browse/SCRUM-5`);
      const stateOf = (ids: number[]) => async () => {
        const gs = await groups(h);
        const byId = new Map((await tabs(h)).map((t) => [t.id, t]));
        return {
          groups: gs.map((g) => g.title).sort(),
          members: ids.map((id) => gs.find((g) => g.id === byId.get(id)?.groupId)?.title ?? null),
        };
      };
      await expect
        .poll(stateOf([subtask, story, epic]), { timeout: 15_000 })
        .toEqual({ groups: ['SCRUM-5'], members: ['SCRUM-5', 'SCRUM-5', 'SCRUM-5'] });
      expect(mock.jira.requests).toBeGreaterThan(jiraRequests); // looked up after the tabs opened
      const prTab = await h.context.newPage();
      await prTab.goto(prUrl21);
      expect(await prTab.title()).toBe('SCRUM-8 fix by Someone · Pull Request #21 · acme/api · GitHub');
      // In the tickets' window, so one SCRUM-5 group can hold all four.
      const pr = await h.sw.evaluate(
        async ([u, w]) => {
          const [t] = await chrome.tabs.query({ url: u });
          if (t!.windowId !== w) await chrome.tabs.move(t!.id!, { windowId: w, index: -1 });
          return t!.id!;
        },
        [prUrl21, (await tabById(subtask))!.windowId] as const,
      );
      const all = [subtask, story, epic, pr];
      const state = stateOf(all);
      await expect
        .poll(state, { timeout: 15_000 })
        .toEqual({ groups: ['SCRUM-5'], members: ['SCRUM-5', 'SCRUM-5', 'SCRUM-5', 'SCRUM-5'] });
      expect((await titles()).filter((t) => t !== '')).toEqual(['SCRUM-5']);
      // The epic's card: its four tabs, and the linked PRs searched by the epic's and its members' keys (PR 21, found by
      // the subtask's key, is open in a tab of the project, so only PR 22 is listed).
      const card = async () =>
        (
          await send<{ id: string; tabs: { tabId: number }[]; linked: { url: string }[] }[]>(h, {
            type: 'projects.list',
          })
        ).map((c) => ({
          id: c.id,
          tabs: c.tabs.map((t) => t.tabId).sort(),
          linked: c.linked.map((l) => l.url).sort(),
        }));
      await expect.poll(card, { timeout: 10_000 }).toEqual([
        {
          id: `${EPIC_RECIPE_ID}:SCRUM-5`,
          tabs: [...all].sort(),
          linked: ['https://github.com/acme/api/pull/22'],
        },
      ]);

      // Off: each ticket keeps its own group, and the PR joins the subtask it names.
      await setConfig(h, withSiteRule({ groupByEpic: false }));
      await expect
        .poll(state, { timeout: 15_000 })
        .toEqual({ groups: ['SCRUM-5', 'SCRUM-6', 'SCRUM-8'], members: ['SCRUM-8', 'SCRUM-6', 'SCRUM-5', 'SCRUM-8'] });
    } finally {
      await h.context.unroute(prUrl21);
      mock.github.answerSearch(false);
      await h.sw.evaluate(() => {
        const g = globalThis as { epicSeen?: (x: { title?: string }) => void };
        if (g.epicSeen) {
          chrome.tabGroups.onCreated.removeListener(g.epicSeen);
          chrome.tabGroups.onUpdated.removeListener(g.epicSeen);
        }
      });
    }
  });

  test("(q) Revision 4: while Jira fails, a new ticket tab waits ungrouped (never in its own key's group), then joins its epic once Jira answers", async () => {
    test.setTimeout(90_000);
    // Its own keys: the worker's source cache outlives reset(). The subtask's answer names its story without its level,
    // so the story is looked up after Jira is back: the walk's own lookups recover too, not only the tab's.
    mock.jira.setIssue('SCRUM-60', { ...issue('Gift cards', 'In Progress'), level: 1 });
    mock.jira.setIssue('SCRUM-61', { ...issue('Balance', 'In Progress'), level: 0, parent: 'SCRUM-60' });
    mock.jira.setIssue('SCRUM-62', {
      ...issue('Balance API', 'In Progress'),
      level: -1,
      parent: 'SCRUM-61',
      parentLevel: false,
    });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [connectionItems([mockJiraDef(mock.origin, new URL(mock.origin).host)]), RATE_KEY] as const,
    );
    const jira = async () =>
      (await send<{ status: ConnectionStatus[] }>(h, { type: 'connections.list' })).status.find((s) => s.id === 'jira');
    // Every group title the worker sets: the waiting tab never makes a SCRUM-62 group.
    type Seen = { waitTitles?: string[]; waitSeen?: (g: { title?: string }) => void };
    await h.sw.evaluate(() => {
      const g = globalThis as Seen;
      g.waitTitles = [];
      g.waitSeen = (x) => {
        g.waitTitles!.push(x.title ?? '');
      };
      chrome.tabGroups.onCreated.addListener(g.waitSeen);
      chrome.tabGroups.onUpdated.addListener(g.waitSeen);
    });
    mock.jira.failAll(503);
    try {
      // A user rule ranked after the recipe groups every tab on the mock host: it must not take the waiting ticket.
      const site = config([rule('jira-site', `${new URL(mock.origin).host}/*`, 'Jira', 'grey')]);
      await setConfig(h, {
        ...withEpicRecipe({ groupByEpic: true }),
        rules: site.rules,
        order: [`${EPIC_RECIPE_ID}/ticket`, `${EPIC_RECIPE_ID}/pr`, ...site.order],
      });
      const sent = mock.jira.requests;
      const subtask = await openTab(h, `${mock.origin}/browse/SCRUM-62`);
      await expect.poll(async () => (await jira())?.state, { timeout: 15_000 }).toBe('error');
      expect(mock.jira.requests).toBeGreaterThan(sent);
      // Longer than the old 3 s hold: still where it opened, ungrouped.
      await new Promise((r) => setTimeout(r, 6000));
      expect((await tabById(subtask))?.groupId).toBe(-1);
      expect(await groups(h)).toEqual([]);
      // Jira answers again: the retry after the error (30 s) recovers the connection, and the tab moves once.
      mock.jira.failAll(undefined);
      await expect
        .poll(
          async () => {
            const groupId = (await tabById(subtask))?.groupId;
            return (await groups(h)).find((x) => x.id === groupId)?.title ?? null;
          },
          { timeout: 60_000, intervals: [1000] },
        )
        .toBe('SCRUM-60');
      expect(
        await h.sw.evaluate(() => [...new Set((globalThis as Seen).waitTitles)].filter((t) => t !== '').sort()),
      ).toEqual(['SCRUM-60']);
    } finally {
      mock.jira.failAll(undefined);
      await h.sw.evaluate(() => {
        const g = globalThis as Seen;
        if (g.waitSeen) {
          chrome.tabGroups.onCreated.removeListener(g.waitSeen);
          chrome.tabGroups.onUpdated.removeListener(g.waitSeen);
        }
      });
      await send(h, { type: 'connections.disconnect', id: 'jira' });
    }
  });

  test("(r) Revision 5: a PR naming a story no tab has opened waits ungrouped, then joins its epic's group", async () => {
    // Its own keys: the worker's source cache outlives reset(), and (o) answers SCRUM-7 under another epic. SCRUM is a
    // confirmed prefix (the recipe's projectPrefixes), so the PR's key is looked up and the tab waits for its root.
    const prUrl = 'https://github.com/acme/api/pull/71';
    mock.jira.setIssue('SCRUM-70', { ...issue('Loyalty points', 'In Progress'), level: 1 });
    mock.jira.setIssue('SCRUM-71', { ...issue('Points balance', 'In Progress'), level: 0, parent: 'SCRUM-70' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [connectionItems([mockJiraDef(mock.origin, new URL(mock.origin).host)]), RATE_KEY] as const,
    );
    // Every group title the worker sets: the waiting PR never makes a SCRUM-71 group, nor joins the github.com rule's.
    type Seen = { prTitles?: string[]; prSeen?: (g: { title?: string }) => void };
    await h.sw.evaluate(() => {
      const g = globalThis as Seen;
      g.prTitles = [];
      g.prSeen = (x) => {
        g.prTitles!.push(x.title ?? '');
      };
      chrome.tabGroups.onCreated.addListener(g.prSeen);
      chrome.tabGroups.onUpdated.addListener(g.prSeen);
    });
    await h.context.route(prUrl, prPage('SCRUM-71 points balance by Someone · Pull Request #71 · acme/api · GitHub'));
    try {
      // A user rule ranked after the recipe groups every tab on github.com/acme: it must not take the waiting PR.
      const site = config([rule('github-site', 'github.com/acme/*', 'GitHub', 'grey')]);
      await setConfig(h, {
        ...withEpicRecipe({ groupByEpic: true, projectPrefixes: ['SCRUM'] }),
        rules: site.rules,
        order: [`${EPIC_RECIPE_ID}/ticket`, `${EPIC_RECIPE_ID}/pr`, ...site.order],
      });
      const sent = mock.jira.requests;
      const page = await h.context.newPage();
      await page.goto(prUrl);
      const pr = await h.sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]!.id!, prUrl);
      await expect
        .poll(
          async () => {
            const groupId = (await tabById(pr))?.groupId;
            return (await groups(h)).find((x) => x.id === groupId)?.title ?? null;
          },
          { timeout: 15_000 },
        )
        .toBe('SCRUM-70');
      expect(mock.jira.requests).toBeGreaterThan(sent); // the PR's key was looked up: no ticket tab asked for it
      expect(
        await h.sw.evaluate(() => [...new Set((globalThis as Seen).prTitles)].filter((t) => t !== '').sort()),
      ).toEqual(['SCRUM-70']);
    } finally {
      await h.context.unroute(prUrl);
      await h.sw.evaluate(() => {
        const g = globalThis as Seen;
        if (g.prSeen) {
          chrome.tabGroups.onCreated.removeListener(g.prSeen);
          chrome.tabGroups.onUpdated.removeListener(g.prSeen);
        }
      });
      await send(h, { type: 'connections.disconnect', id: 'jira' });
    }
  });

  test("(p) turning epic grouping on moves an open story tab into its epic's group; the story's project keeps its manual page", async () => {
    // Its own keys: the worker's source cache outlives reset(). Nothing is merged when the toggle turns on: the story's
    // tab re-resolves to its epic's project, and the story's own project keeps the page added to it by hand.
    mock.jira.setIssue('SCRUM-50', { ...issue('Wish lists', 'In Progress'), level: 1 });
    mock.jira.setIssue('SCRUM-51', { ...issue('Saved carts', 'In Progress'), level: 0, parent: 'SCRUM-50' });
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [
        connectionItems([mockGithubDef(mock.origin), mockJiraDef(mock.origin, new URL(mock.origin).host)]),
        RATE_KEY,
      ] as const,
    );
    expect(await send<{ login?: string }>(h, { type: 'connections.test', id: 'github' })).toEqual({
      login: MOCK_LOGIN,
    });
    try {
      await setConfig(h, withEpicRecipe({ groupByEpic: false }));
      const story = await openTab(h, `${mock.origin}/browse/SCRUM-51`);
      const state = (ids: number[]) => async () => {
        const gs = await groups(h);
        const byId = new Map((await tabs(h)).map((t) => [t.id, t]));
        return {
          groups: gs.map((g) => g.title).sort(),
          members: ids.map((id) => gs.find((g) => g.id === byId.get(id)?.groupId)?.title ?? null),
        };
      };
      await expect.poll(state([story]), { timeout: 15_000 }).toEqual({ groups: ['SCRUM-51'], members: ['SCRUM-51'] });
      const notes = await openTab(h, `${mock.origin}/notes/saved-carts`);
      await send(h, { type: 'projects.addTab', tabId: notes, projectId: `${EPIC_RECIPE_ID}:SCRUM-51` });
      await expect
        .poll(state([story, notes]), { timeout: 15_000 })
        .toEqual({ groups: ['SCRUM-51'], members: ['SCRUM-51', 'SCRUM-51'] });

      // On: the story moves to its epic's group; the manual page keeps the story's project (and its group) alive.
      await setConfig(h, withEpicRecipe({ groupByEpic: true }));
      await expect
        .poll(state([story, notes]), { timeout: 15_000, message: 'story in SCRUM-50' })
        .toEqual({ groups: ['SCRUM-50', 'SCRUM-51'], members: ['SCRUM-50', 'SCRUM-51'] });
      const cards = await send<{ id: string; tabs: { tabId: number }[] }[]>(h, { type: 'projects.list' });
      expect(cards.find((c) => c.id === `${EPIC_RECIPE_ID}:SCRUM-51`)?.tabs.map((t) => t.tabId)).toEqual([notes]);

      // Off: the story returns to its own project's group.
      await setConfig(h, withEpicRecipe({ groupByEpic: false }));
      await expect
        .poll(state([story, notes]), { timeout: 15_000 })
        .toEqual({ groups: ['SCRUM-51'], members: ['SCRUM-51', 'SCRUM-51'] });
    } finally {
      await send(h, { type: 'connections.disconnect', id: 'jira' });
    }
  });

  test('(o) #324: an epic card lists a pull request of a child ticket that was never opened', async () => {
    // Its own epic: the worker's source cache outlives reset(), and (m) cached SCRUM-5's tree without these children.
    // Only the epic's tab is open. Its tree (`key = SCRUM-40 OR parent = SCRUM-40`, then `parent in (SCRUM-7,SCRUM-41)`) names the open
    // story SCRUM-7 and its subtask SCRUM-43, whose PRs the card lists, and the done story SCRUM-41, whose PR it doesn't.
    mock.jira.setIssue('SCRUM-40', { ...issue('Payments', 'In Progress'), level: 1 });
    mock.jira.setIssue('SCRUM-7', { ...issue('Card payments', 'In Progress'), level: 0, parent: 'SCRUM-40' });
    mock.jira.setIssue('SCRUM-41', { ...issue('Payment provider', 'Done'), level: 0, parent: 'SCRUM-40' });
    mock.jira.setIssue('SCRUM-43', { ...issue('Card form', 'To Do'), level: -1, parent: 'SCRUM-7' });
    mock.github.setPr(prKey('acme/api', 31), openPr('SCRUM-7 card payments'));
    mock.github.setPr(prKey('acme/api', 32), openPr('SCRUM-41 provider setup'));
    mock.github.setPr(prKey('acme/api', 33), openPr('SCRUM-43 card form'));
    await send(h, { type: 'connections.disconnect', id: 'github' });
    await send(h, { type: 'connections.disconnect', id: 'jira' });
    await h.sw.evaluate(
      async ([items, rateKey]) => {
        await chrome.storage.session.remove(rateKey);
        await chrome.storage.local.set(items);
      },
      [
        connectionItems([mockGithubDef(mock.origin), mockJiraDef(mock.origin, new URL(mock.origin).host)]),
        RATE_KEY,
      ] as const,
    );
    expect(await send<{ login?: string }>(h, { type: 'connections.test', id: 'github' })).toEqual({
      login: MOCK_LOGIN,
    });
    mock.github.answerSearch(true);
    try {
      await setConfig(h, withEpicRecipe({ groupByEpic: true }));
      const epic = await openTab(h, `${mock.origin}/browse/SCRUM-40`);
      const card = async () =>
        (
          await send<{ id: string; tabs: { tabId: number }[]; linked: { url: string }[]; unsearched?: number }[]>(h, {
            type: 'projects.list',
          })
        ).map((c) => ({
          id: c.id,
          tabs: c.tabs.map((t) => t.tabId),
          linked: c.linked.map((l) => l.url).sort(),
          unsearched: c.unsearched,
        }));
      await expect.poll(card, { timeout: 15_000 }).toEqual([
        {
          id: `${EPIC_RECIPE_ID}:SCRUM-40`,
          tabs: [epic],
          linked: ['https://github.com/acme/api/pull/31', 'https://github.com/acme/api/pull/33'],
          unsearched: undefined,
        },
      ]);
    } finally {
      mock.github.answerSearch(false);
    }
  });

  test('(c) a 401 marks the connection needs-reauth; the merged row stays, stale, and its due auto-close is skipped', async () => {
    // Auto-close on, falling due 15 s after the merge: the merge is "now", so the close is not due until after the 401.
    const AFTER_MS = 15_000;
    const auto = { params: { autoCloseAfter: '15s' }, ruleEnabled: { 'auto-close-merged': true } };
    await connectAndEnable(mergedPrsRecipe(mock.origin, auto));
    const mergedAt = Date.now();
    mock.github.setPr(prKey('acme/api', 2), mergedPr('Fix logout', new Date(mergedAt)));
    mock.github.setPr(prKey('acme/api', 3), openPr('Refactor session'));
    const merged = await openTab(h, prUrl(2));
    await expect
      .poll(async () => (await mergedRows()).filter((r) => r.tabId === merged).map((r) => r.stale ?? false), {
        timeout: 5000,
      })
      .toEqual([false]);

    // A merged PR is final (never refetched): the next lookup that goes out is the new open PR's, which gets the 401.
    mock.github.failNext(401);
    const open = await openTab(h, prUrl(3));
    await expect.poll(async () => (await github())?.state, { timeout: 5000 }).toBe('needs-reauth');
    expect(Date.now()).toBeLessThan(mergedAt + AFTER_MS); // the 401 came before the close was due

    // Wait until the close is due. Nothing re-evaluates the merged tab meanwhile (no event of its own, data unchanged).
    await expect
      .poll(() => Date.now(), { timeout: AFTER_MS + 5000, intervals: [500] })
      .toBeGreaterThan(mergedAt + AFTER_MS + 500);

    // The next refresh (any tab change) sees needs-reauth: the final entry is kept and marked stale, nothing is sent.
    // The shipped needs keep pr-state at its connection level (M3-R89), so the row stays listed. The stale flip is a
    // reported change (M3-R92): the merged tab is re-evaluated, its now-due auto-close matches on the stale entry, and
    // is skipped and logged (M3-R90) instead of executed. No config change or age tick is needed.
    const sent = mock.github.requests;
    await openTab(h, `${mock.origin}/after-401`);
    await expect
      .poll(
        async () =>
          (await mergedRows())
            .filter((r) => r.tabId === merged)
            .map((r) => ({ state: r.source?.state, stale: r.stale })),
        { timeout: 5000 },
      )
      .toEqual([{ state: 'merged', stale: true }]);
    await expect
      .poll(
        async () =>
          (await send<WhyEntry[]>(h, { type: 'why.all' }))
            .filter((e) => e.tabId === merged && e.action === 'close-skipped')
            .map((e) => ({ ruleId: e.ruleId, detail: e.detail })),
        { timeout: 5000 },
      )
      .toEqual([{ ruleId: `${RECIPE_ID}/auto-close-merged`, detail: 'Not closed: its source data is stale' }]);
    expect(mock.github.requests).toBe(sent);
    expect(await tabById(merged)).toMatchObject({ url: prUrl(2) });
    expect(await tabById(open)).toMatchObject({ url: prUrl(3) });
    const recent = await recentUrls();
    expect(recent).not.toContain(prUrl(2));
    expect(recent).not.toContain(prUrl(3));
  });

  test('(d) a 403 with retry-after: 60 blocks the connection; a refresh within 60 s sends no request', async () => {
    mock.github.setPr(prKey('acme/api', 4), openPr('Add metrics'));
    mock.github.setPr(prKey('acme/api', 5), openPr('Add tracing'));
    await connectAndEnable();
    mock.github.failNext(403, { 'retry-after': '60' });
    const startedAt = Date.now();
    await openTab(h, prUrl(4));
    await expect.poll(async () => (await github())?.state, { timeout: 5000 }).toBe('rate-limited');
    expect((await github())?.blockedUntil).toBeGreaterThan(startedAt + 55_000);

    // A new PR tab is due a lookup, and its refresh runs (its cache entry records the block), but sends nothing.
    const sent = mock.github.requests;
    await openTab(h, prUrl(5));
    const entry = () =>
      h.sw.evaluate(async (k) => {
        const raw = ((await chrome.storage.local.get('sourceCache')).sourceCache ?? []) as [
          string,
          { via: string; error?: string },
        ][];
        return raw.find(([key]) => key === k)?.[1];
      }, 'github|github.pull_request|acme/api#5');
    await expect.poll(entry, { timeout: 5000 }).toMatchObject({ via: 'none', error: 'rate-limited' });
    expect(mock.github.requests).toBe(sent);
    expect(Date.now() - startedAt).toBeLessThan(60_000);
  });

  test('(f) #297: a 5xx puts the connection in error, arms a retry in 30 s, and the retry recovers it without Test connection', async () => {
    test.setTimeout(75_000);
    mock.github.setPr(prKey('acme/api', 6), openPr('Add retries'));
    await connectAndEnable();
    const alarmAt = (name: string) => h.sw.evaluate(async (n) => (await chrome.alarms.get(n))?.scheduledTime, name);
    // Every request fails until the retry is due: no tab refresh can recover the connection, and `error` cannot be missed.
    mock.github.failAll(502);
    try {
      const startedAt = Date.now();
      await openTab(h, prUrl(6));
      await expect.poll(async () => (await github())?.state, { timeout: 10_000 }).toBe('error');
      // Armed when the status turned error: 30 s out.
      const at = await alarmAt('sources.retry');
      expect(at).toBeDefined();
      expect(at!).toBeGreaterThan(startedAt + 25_000);
      expect(at!).toBeLessThanOrEqual(Date.now() + 31_000);
      // The regular sources alarm (5 min period, re-created by connectAndEnable) is not due in this window.
      expect((await alarmAt('sources.refresh')) ?? Infinity).toBeGreaterThan(at! + 15_000);
      // Still error just before the retry: tab refreshes (debounced, at most 5 s after the tab's events) did not recover it.
      await expect.poll(() => Date.now(), { timeout: 35_000, intervals: [500] }).toBeGreaterThan(at! - 2000);
      expect((await github())?.state).toBe('error');
      mock.github.failAll(undefined);
      // Only the retry alarm sends now: it recovers the connection and, back to ok, the retry is cleared.
      await expect
        .poll(async () => (await github())?.state, { timeout: at! - Date.now() + 10_000, intervals: [500] })
        .toBe('ok');
      expect(Date.now()).toBeGreaterThanOrEqual(at! - 500);
      expect((await github())?.lastError).toBeUndefined();
      await expect.poll(() => alarmAt('sources.retry'), { timeout: 5000 }).toBeUndefined();
    } finally {
      mock.github.failAll(undefined);
    }
  });
});

test.describe('production build', () => {
  test('(e) a plain build has no host_permissions and the e2e flag off', async () => {
    test.setTimeout(120_000);
    // `npm run build` (wxt build) without WXT_E2E_LOCALHOST, into a temp dir so the loaded e2e build is left alone.
    const out = mkdtempSync(join(tmpdir(), 'tabchef-prod-'));
    try {
      const env = { ...process.env };
      delete env.WXT_E2E_LOCALHOST;
      execFileSync(
        process.execPath,
        ['--input-type=module', '-e', 'import { build } from "wxt"; await build({ outDir: process.argv[1] });', out],
        {
          cwd: ROOT,
          env,
          stdio: 'pipe',
        },
      );
      const dir = join(out, 'chrome-mv3');
      const manifest = manifestOf(dir);
      expect(manifest).not.toHaveProperty('host_permissions');
      // The worker bundle passes the flag as a literal (`allowLocalhost:!1`); the e2e build has `!0`.
      const js = readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(dir, f), 'utf8'))
        .join('\n');
      expect(js).toContain('allowLocalhost:!1');
      expect(js).not.toContain('allowLocalhost:!0');
      expect(js).not.toContain('WXT_E2E_LOCALHOST');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
