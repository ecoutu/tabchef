// Demo data for the store images: a made-up "acme" shop with two repositories (acme/api, acme/web) and a Jira site
// (acme.atlassian.net, project SHOP): the scenes' tabs. The mock services answer the pull requests and tickets; the
// pages the tabs open are answered in-process by capture.ts. Nothing here is a real account, repository or ticket.
import type { GroupColor } from '../src/core/types';

// The pull requests and tickets (and their shapes, shared with the e2e mock services): tests/helpers/demo.ts.
export { DEMO_GH_ISSUES, DEMO_ISSUES, DEMO_PRS } from '../tests/helpers/demo';

export const JIRA_SITE = 'acme.atlassian.net';

export interface DemoPage {
  url: string;
}
const gh = (path: string): DemoPage => ({ url: `https://github.com/${path}` });
const jira = (key: string): DemoPage => ({ url: `https://${JIRA_SITE}/browse/${key}` });

/** Titles for the pages that are not pull requests or tickets (those come from the mock). */
const TITLES: Record<string, string> = {
  '/acme/web': 'acme/web: The Acme shop storefront',
  '/acme/api': 'acme/api: Orders, carts and payments API',
  '/acme/api/issues': 'Issues · acme/api',
  '/acme/web/actions': 'Actions · acme/web',
  '/acme/api/pulls': 'Pull requests · acme/api',
  '/en-US/docs/Web/API/URL_Pattern_API': 'URL Pattern API - Web APIs | MDN',
  '/callback': 'Signed in. You can close this tab.',
};
export function pageTitle(url: URL): string {
  return TITLES[url.pathname] ?? `${url.host}${url.pathname}`;
}

/** Screenshot 2: opened during the startup grace, so the duplicates stay open for the popup to list. */
export const DUPLICATE_TABS: DemoPage[] = [
  gh('acme/api/pull/412'),
  gh('acme/web'),
  gh('acme/api/pull/412/files'),
  gh('acme/api/issues'),
  gh('acme/api/pull/412'),
  gh('acme/web'),
  gh('acme/api/issues'),
  gh('acme/api/pull/412/commits'),
];

/** The sets the popup lists: the pull request (4 copies), acme/web and the issues page (2 each). */
export const DUPLICATE_SETS = 3;

/** Screenshots 1 and 5: the user's own group rules, in their order. */
export const GROUP_RULES: { id: string; url: string; title: string; color: GroupColor }[] = [
  { id: 'api', url: 'github.com/acme/api*', title: 'api', color: 'blue' },
  { id: 'web', url: 'github.com/acme/web*', title: 'web', color: 'green' },
  { id: 'docs', url: 'developer.mozilla.org/*', title: 'docs', color: 'purple' },
];

/**
 * Screenshots 3 and 4: Jira tickets and a GitHub issue with their pull requests, and the merged pull requests.
 * Issue acme/web#57's pull requests join it both ways: acme/web#93 by its branch (feat/57-dark-mode), acme/api#421
 * by closing it.
 */
export const PROJECT_TABS: DemoPage[] = [
  gh('acme/web/issues/57'),
  gh('acme/web/pull/93'),
  gh('acme/api/pull/421'),
  jira('SHOP-142'),
  gh('acme/api/pull/412'),
  gh('acme/web/pull/88'),
  jira('SHOP-139'),
  gh('acme/web/pull/91'),
  gh('acme/api/pull/405'),
  gh('acme/api/pull/398'),
  gh('acme/web/pull/86'),
];
export const MERGED_COUNT = 4;
export const PROJECT_COUNT = 3;
/** The popup's Finished count once the tickets' statuses have loaded: SHOP-139's project, whose ticket is done. */
export const FINISHED_COUNT = 1;
/** What the Projects view shows once every lookup has answered: the tickets' status and the pull requests' state. */
export const PROJECT_PILLS: [text: string, count: number][] = [
  ['Done', 1],
  ['In Progress', 1],
  ['Open', 1],
  ['merged', 1],
  ['open', 4],
];

/**
 * Screenshots 5 and 1 share their tabs. The preview (5) reports on PREVIEW_TABS with the group rules off; then the
 * tabs only the preview needs close, GROUP_EXTRA_TABS open, and the rules go on, grouping the tabs of screenshot 1.
 */
export const PREVIEW_TABS: DemoPage[] = [
  gh('acme/api/pull/412'),
  gh('acme/web/pull/88'),
  gh('acme/api/issues'),
  { url: 'http://localhost:3000/callback?code=demo' },
  gh('acme/web'),
];
/** The preview's moves: every tab but the callback page joins a group. */
export const PREVIEW_MOVES = 4;
/** Closed after the preview: screenshot 1's tab strip does not show them. */
export const PREVIEW_ONLY_TABS: DemoPage[] = [PREVIEW_TABS[3]!, PREVIEW_TABS[4]!];
export const GROUP_EXTRA_TABS: DemoPage[] = [
  { url: 'https://developer.mozilla.org/en-US/docs/Web/API/URL_Pattern_API' },
  gh('acme/web/actions'),
  gh('acme/api/pull/417'),
];
/** The tabs screenshot 1 groups: api (412, issues, 417), web (88, actions) and docs (MDN). */
export const GROUP_TAB_COUNT = PREVIEW_TABS.length - PREVIEW_ONLY_TABS.length + GROUP_EXTRA_TABS.length;
