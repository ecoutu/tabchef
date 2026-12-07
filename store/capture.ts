// Captures the real extension UI for the store images (npm run store:assets): the popup, the options page and the
// side panel of an e2e build (WXT_E2E_LOCALHOST=1, built into a temp dir, never .output), with demo tabs and the
// e2e:m3 mock GitHub and Jira services behind the connections. Nothing here is a real account: the tokens are the
// mock's dummies and every page the tabs open is answered in-process (Playwright routes), never fetched.
import { chromium, type BrowserContext, type Page, type Route, type Worker } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RecipeRef } from '../src/core/lang/types';
import type { Config } from '../src/core/types';
import { config, rule, send, setConfig, type Harness } from '../tests/e2e/helpers';
import { startMockServices, type MockServices } from '../tests/e2e/mock-services';
import { connectionItems, MOCK_LOGIN, mockGithubDef, mockJiraDef } from '../tests/helpers/demo';
import { DEMO_GH_ISSUES, DEMO_ISSUES, DEMO_PRS, JIRA_SITE, pageTitle, type DemoPage } from './demo';

/** One capture: a PNG of part of a real extension page, at 2x. */
export type Shot = Buffer;
export interface TabStripGroup {
  title: string;
  color: string;
  tabs: string[];
}
export interface Captures {
  duplicates: Shot;
  rules: Shot;
  strip: TabStripGroup[];
  projects: Shot;
  merged: Shot;
  preview: Shot;
  popupProjects: Shot;
}

const SCALE = 2;
const POPUP = { width: 520, height: 640 };
const WAIT_MS = 15_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The scene being captured, named in every timeout. */
let sceneName = 'setup';

/**
 * Polls `fn` (every 50 ms) until it returns a truthy value. Every wait in a scene goes through here, so each has a
 * bound: after `ms` it fails with the scene and what it waited for.
 */
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = WAIT_MS): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end)
      throw new Error(`store:assets: scene "${sceneName}": timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(50);
  }
}

/** Waits until `n` elements match `selector` on `p` (exactly, or at least with `atLeast`). */
const count = (p: Page, what: string, selector: string, n: number) =>
  until(`${n} × ${what}`, async () => (await p.locator(selector).count()) === n);
/** Waits until `p` shows `text` (exact, whole element text) `n` times. */
const texts = (p: Page, text: string, n: number) =>
  until(`${n} × "${text}"`, async () => (await p.getByText(text, { exact: true }).count()) === n);
/** Waits until the page's fonts and images (the tabs' favicons) have loaded, so the capture is final. */
const painted = (p: Page) =>
  until('the fonts and favicons to load', () =>
    p.evaluate(
      () => document.fonts.status === 'loaded' && [...document.images].every((i) => i.complete && i.naturalWidth > 0),
    ),
  );

// A neutral favicon per site (not the services' logos): a dark disc for github.com, a blue tile for Jira.
const FAVICONS: Record<string, string> = {
  'github.com':
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.5" fill="#24292f"/><circle cx="8" cy="8" r="3" fill="#fff"/></svg>',
  [JIRA_SITE]:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#1868db"/><path d="M5 4h6v6a3 3 0 0 1-6 0" fill="none" stroke="#fff" stroke-width="1.8"/></svg>',
  'developer.mozilla.org':
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#1b1b1b"/><path d="M4 12V4l4 5 4-5v8" fill="none" stroke="#fff" stroke-width="1.6"/></svg>',
};

/** Answers every page a demo tab opens: PR pages and Jira tickets from the mock services, the rest from demo.ts. */
async function answer(route: Route, mock: MockServices): Promise<void> {
  const url = new URL(route.request().url());
  if (url.pathname === '/favicon.ico') {
    await route.fulfill({ status: 404, body: '' });
    return;
  }
  const svg = FAVICONS[url.host];
  const icon = svg ? `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(svg)}">` : '';
  // The mock titles PR and issue pages and /browse/<key> like the real sites; the API calls go to the mock directly.
  if (/^\/[^/]+\/[^/]+\/(pull|issues)\/\d+$/.test(url.pathname) || url.pathname.startsWith('/browse/')) {
    const r = await fetch(`${mock.origin}${url.pathname}`);
    await route.fulfill({
      status: r.status,
      contentType: 'text/html; charset=utf-8',
      body: (await r.text()).replace('<title>', `${icon}<title>`),
    });
    return;
  }
  const title = pageTitle(url);
  await route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html>${icon}<title>${title.replace(/[<>&]/g, '')}</title><p>demo</p>`,
  });
}

interface Session extends Harness {
  mock: MockServices;
  page: (path: string, viewport?: { width: number; height: number }) => Promise<Page>;
}

/** The e2e:m3 mock services, answering the demo pull requests and tickets. Also used by `npm run e2e:open --demo`. */
export async function startDemoServices(): Promise<MockServices> {
  const mock = await startMockServices();
  for (const [key, pr] of Object.entries(DEMO_PRS)) mock.github.setPr(key, pr);
  for (const [key, issue] of Object.entries(DEMO_GH_ISSUES)) mock.github.setIssue(key, issue);
  for (const [key, issue] of Object.entries(DEMO_ISSUES)) mock.jira.setIssue(key, issue);
  return mock;
}

/** Answers the demo tabs' pages in-process (answer()), for the pages Playwright loads in `context`. */
export async function routeDemoPages(context: BrowserContext, mock: MockServices): Promise<void> {
  await context.route(/^https:\/\/(github\.com|[a-z0-9-]+\.atlassian\.net|developer\.mozilla\.org)\//, (r) =>
    answer(r, mock),
  );
  await context.route(/^http:\/\/localhost:3000\//, (r) => answer(r, mock));
}

async function session(extPath: string): Promise<Session> {
  const mock = await startDemoServices();
  const userDataDir = mkdtempSync(join(tmpdir(), 'tabchef-store-'));
  const context: BrowserContext = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    colorScheme: 'light',
    // 2x captures: the composed images downscale them, so text stays crisp at 1280×800.
    deviceScaleFactor: SCALE,
    locale: 'en-US',
    timezoneId: 'America/Chicago',
    // No network: every demo page is answered by a route, and anything else fails to resolve (never a real site).
    args: [
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`,
      '--hide-scrollbars',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    ],
  });
  for (const p of context.pages()) await p.close();
  await routeDemoPages(context, mock);
  const sw: Worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 15_000 }));
  const extensionId = new URL(sw.url()).host;
  const ui = await context.newPage();
  await ui.goto(`chrome-extension://${extensionId}/options.html`);
  const page = async (path: string, viewport = POPUP) => {
    const p = await context.newPage();
    await p.setViewportSize(viewport);
    await p.goto(`chrome-extension://${extensionId}/${path}`);
    return p;
  };
  return {
    context,
    sw,
    extensionId,
    ui,
    port: mock.port,
    mock,
    page,
    close: async () => {
      await context.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Opens a demo tab in the background: chrome.tabs.create (the extension sees a new tab in the same window), then the
 * page loads through Playwright, so its routes answer it (they do not see a navigation the extension starts itself).
 */
export async function open(h: Pick<Session, 'context' | 'sw'>, p: DemoPage): Promise<Page> {
  const [page] = await Promise.all([
    h.context.waitForEvent('page'),
    h.sw.evaluate(async () => {
      await chrome.tabs.create({ url: 'about:blank', active: false });
    }),
  ]);
  await page.goto(p.url);
  return page;
}

const webTabs = (h: Pick<Session, 'sw'>) =>
  h.sw.evaluate(async () =>
    (await chrome.tabs.query({}))
      .filter((t) => !/^(chrome-extension:|about:)/.test(t.url ?? t.pendingUrl ?? ''))
      .map((t) => ({
        id: t.id!,
        windowId: t.windowId,
        url: t.url ?? '',
        title: t.title ?? '',
        status: t.status,
        groupId: t.groupId,
        index: t.index,
        favIconUrl: t.favIconUrl,
      })),
  );

/** Waits until every web tab has loaded, has its title and (where the site has one) its favicon. */
export async function settle(h: Pick<Session, 'sw'>, n: number): Promise<void> {
  await until(`${n} demo tabs to load with their titles and favicons`, async () => {
    const ts = await webTabs(h);
    return (
      ts.length === n &&
      ts.every(
        (t) =>
          t.status === 'complete' &&
          t.title !== '' &&
          !t.title.startsWith('http') &&
          (!(new URL(t.url).host in FAVICONS) || !!t.favIconUrl),
      )
    );
  });
}

/** The github and jira connections on the mock, stored the way the e2e:m3 tests store them (setToken validates against the real hosts). */
export async function connect(h: Pick<Harness, 'sw' | 'ui'> & { mock: MockServices }): Promise<void> {
  // The pull request tabs are on github.com (the recipes' patterns); only the API calls go to the mock.
  const items = connectionItems([
    mockGithubDef(h.mock.origin, 'https://github.com'),
    mockJiraDef(h.mock.origin, JIRA_SITE),
  ]);
  await h.sw.evaluate(async (i) => {
    await chrome.storage.local.set(i);
  }, items);
  const login = await send<{ login?: string }>(h, { type: 'connections.test', id: 'github' });
  if (login.login !== MOCK_LOGIN) throw new Error('store:assets: the github connection did not reach the mock');
}

export const recipes = (c: Config, over: Record<string, Partial<RecipeRef>>): Config => ({
  ...c,
  recipes: c.recipes.map((r) => (over[r.id] ? { ...r, ...over[r.id] } : r)),
});

/**
 * Ends a scene: closes every tab but the worker's own options page (closing a tab drops it from its group, and an
 * empty group goes away), puts back the default config and removes both connections, so the next scene sees none of
 * this one's tabs, groups, rules or connections.
 */
async function scene(h: Session): Promise<void> {
  for (const p of h.context.pages()) if (p !== h.ui) await p.close();
  await setConfig(h, config([]));
  for (const id of ['github', 'jira']) await send(h, { type: 'connections.disconnect', id });
  await until(
    'the scene to end',
    async () => (await webTabs(h)).length === 0 && (await h.sw.evaluate(() => chrome.tabGroups.query({}))).length === 0,
  );
}

/** The web tabs in tab-bar order, as runs of their groups: what the tab strip shows. */
const tabStrip = (h: Session) =>
  h.sw.evaluate(async () => {
    const tabs = (await chrome.tabs.query({}))
      .filter((t) => !/^(chrome-extension:|about:)/.test(t.url ?? ''))
      .sort((a, b) => a.index - b.index);
    const gs = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g]));
    const strip: { title: string; color: string; tabs: string[] }[] = [];
    for (const t of tabs) {
      const g = gs.get(t.groupId);
      const title = g?.title ?? '';
      const last = strip[strip.length - 1];
      if (last && last.title === title && g) last.tabs.push(t.title ?? '');
      else strip.push({ title, color: g?.color ?? '', tabs: [t.title ?? ''] });
    }
    return strip;
  });

/** Waits until the Projects view shows every card with its ticket status and its pull requests' state pills. */
async function projectsShown(p: Page, demo: typeof import('./demo')): Promise<void> {
  await count(p, 'project card', 'article.card', demo.PROJECT_COUNT);
  for (const [text, n] of demo.PROJECT_PILLS) await texts(p, text, n);
}

/** A popup capture: popup.html with `view` open, as tall as its content. */
async function popup(h: Session, view: string, ready: (p: Page) => Promise<unknown>): Promise<Shot> {
  await h.sw.evaluate(async (v) => {
    await chrome.storage.local.set({ 'popup.lastTab': v });
  }, view);
  const p = await h.page('popup.html');
  await ready(p);
  await painted(p);
  const shot = await p.locator('main').screenshot({ animations: 'disabled' });
  await p.close();
  return shot;
}

export async function capture(extPath: string, demo: typeof import('./demo'), keep?: string): Promise<Captures> {
  const out = new Proxy({} as Partial<Captures>, {
    set(t, k: string, v: Shot | TabStripGroup[]) {
      if (keep) {
        mkdirSync(keep, { recursive: true });
        writeFileSync(
          join(keep, Buffer.isBuffer(v) ? `${k}.png` : `${k}.json`),
          Buffer.isBuffer(v) ? v : JSON.stringify(v, null, 2),
        );
      }
      return Reflect.set(t, k, v);
    },
  });
  // One browser for all scenes; each scene starts from a clean slate (scene()). The duplicates scene goes first:
  // it needs the startup grace of a freshly started worker.
  const launched = Date.now();
  const h = await session(extPath);
  console.log(`store:assets:   browser and mock services: ${((Date.now() - launched) / 1000).toFixed(1)} s`);
  const run = async (name: string, fn: (h: Session) => Promise<void>) => {
    sceneName = name;
    const started = Date.now();
    await fn(h);
    sceneName = `${name} (cleanup)`;
    await scene(h);
    console.log(`store:assets:   ${name}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  };
  try {
    // 2. Duplicates: tabs opened during the startup grace stay open as duplicates; the popup lists each set once.
    await run('duplicates', async (h) => {
      for (const p of demo.DUPLICATE_TABS) await open(h, p);
      await settle(h, demo.DUPLICATE_TABS.length);
      out.duplicates = await popup(h, 'duplicates', async (p) => {
        await count(p, 'duplicate set with a close button', 'li.row button.close', demo.DUPLICATE_SETS);
        await count(p, '"Close all duplicates" button', 'button.all', 1);
      });
    });

    // 3 and 4. Merged PRs, the Jira ticket projects and GitHub issue projects, on the mock GitHub and Jira connections.
    await run('merged and projects', async (h) => {
      await connect(h);
      await setConfig(
        h,
        recipes(config([]), {
          'merged-prs': { enabled: true },
          'github-issue': { enabled: true, params: { titleFormat: '{repo}#{num} · {summary}' } },
          'jira-ticket-either': { enabled: true, params: { jiraSite: JIRA_SITE, titleFormat: '{key} · {summary}' } },
        }),
      );
      for (const p of demo.PROJECT_TABS) await open(h, p);
      await settle(h, demo.PROJECT_TABS.length);
      await until(
        'the merged pull requests',
        async () =>
          (await send<{ rows: unknown[] }>(h, { type: 'view.data', viewId: 'merged' })).rows.length ===
          demo.MERGED_COUNT,
      );
      // Projects first: it waits for every ticket's status. The Merged capture's Finished count and badge include the
      // done ticket's project, so it also waits for that count itself.
      out.popupProjects = await popup(h, 'projects', (p) => projectsShown(p, demo));
      out.merged = await popup(h, 'merged', async (p) => {
        await texts(p, 'merged', demo.MERGED_COUNT);
        await count(p, '"Close all" button', 'button:text-is("Close all")', 1);
        await until(
          `the Finished tab to count ${demo.FINISHED_COUNT}`,
          async () =>
            (
              await p
                .getByRole('tab', { name: /^Finished/ })
                .locator('.badge')
                .textContent()
            )?.trim() === String(demo.FINISHED_COUNT),
        );
      });
      const panel = await h.page('panel.html', { width: 400, height: 760 });
      await projectsShown(panel, demo);
      await painted(panel);
      const end = await panel
        .locator('article.card')
        .last()
        .evaluate((e) => e.getBoundingClientRect().bottom);
      out.projects = await panel.screenshot({ clip: { x: 0, y: 0, width: 400, height: Math.ceil(end) + 8 } });
      await panel.close();
    });

    // 5, then 1: the preview of turning the group rules on, then the groups they make, on the same tabs.
    await run('preview and groups', async (h) => {
      // 5. Preview before apply: the group rules are there but off; turning them on and saving opens the preview.
      const off = demo.GROUP_RULES.map((g) => ({ ...rule(g.id, g.url, g.title, g.color), enabled: false }));
      await setConfig(h, config(off));
      for (const p of demo.PREVIEW_TABS) await open(h, p);
      await settle(h, demo.PREVIEW_TABS.length);
      const p = await h.page('options.html#/rules', { width: 900, height: 760 });
      const boxes = p.getByRole('checkbox', { name: 'Enabled' });
      await until('the rule cards', async () => (await boxes.count()) === demo.GROUP_RULES.length);
      for (let i = 0; i < demo.GROUP_RULES.length; i++) await boxes.nth(i).check();
      await p.getByRole('button', { name: 'Save', exact: true }).click();
      await count(p, 'move listed in the Preview dialog', '.dialog li', demo.PREVIEW_MOVES);
      await until('the Preview dialog to show its Apply button', () =>
        p.getByRole('button', { name: 'Apply' }).isVisible(),
      );
      // The crop is the dialog's box, whose edges fall between device pixels: make the backdrop opaque white (the
      // card the image sits on), so no sliver of the page behind it shows at the edges or rounded corners.
      await p.addStyleTag({ content: '.backdrop { background: #fff !important; }' });
      await until('the white backdrop', () =>
        p.evaluate(
          () => getComputedStyle(document.querySelector('.backdrop')!).backgroundColor === 'rgb(255, 255, 255)',
        ),
      );
      await painted(p);
      out.preview = await p.locator('.dialog').screenshot();
      await p.close();

      // 1. A rule and its group: drop the tabs only the preview needed, open the rest, and turn the rules on (the preview
      // was never applied). Then the tab strip they produced, read from chrome.tabGroups, and the rules as YAML.
      for (const t of h.context.pages()) if (demo.PREVIEW_ONLY_TABS.some((d) => d.url === t.url())) await t.close();
      for (const t of demo.GROUP_EXTRA_TABS) await open(h, t);
      await settle(h, demo.GROUP_TAB_COUNT);
      await setConfig(h, config(demo.GROUP_RULES.map((g) => rule(g.id, g.url, g.title, g.color))));
      const order = demo.GROUP_RULES.map((g) => g.title).join(',');
      out.strip = await until(`every tab grouped, groups in the order ${order}`, async () => {
        const strip = await tabStrip(h);
        const grouped =
          strip.every((g) => g.title !== '') && strip.reduce((n, g) => n + g.tabs.length, 0) === demo.GROUP_TAB_COUNT;
        return grouped && strip.map((g) => g.title).join(',') === order && strip;
      });
      // Narrow, so the YAML box shown is small enough to be scaled up and read at store size.
      const rules = await h.page('options.html#/rules', { width: 480, height: 900 });
      const yaml = rules.getByRole('button', { name: 'YAML', exact: true });
      await until('the rule cards', async () => (await yaml.count()) === demo.GROUP_RULES.length);
      for (let i = demo.GROUP_RULES.length - 1; i >= 0; i--) await yaml.nth(i).click();
      await count(rules, 'rule shown as YAML', 'div.rule textarea', demo.GROUP_RULES.length);
      await until('the YAML of each rule', () =>
        rules.evaluate(
          (n) =>
            [...document.querySelectorAll('div.rule textarea')]
              .slice(0, n)
              .every((t) => (t as HTMLTextAreaElement).value.includes('color:')),
          demo.GROUP_RULES.length,
        ),
      );
      await painted(rules);
      // The first rule (the api group) as YAML: the rule the tab strip's first group comes from.
      const box = await rules
        .locator('div.rule label.yaml')
        .nth(0)
        .evaluate((e) => {
          const a = e.getBoundingClientRect();
          return { x: a.left - 12, y: a.top + window.scrollY - 4, width: a.width + 24, height: a.height + 14 };
        });
      out.rules = await rules.screenshot({ fullPage: true, clip: box });
      await rules.close();
    });
  } finally {
    await h.close();
  }
  return out as Captures;
}
