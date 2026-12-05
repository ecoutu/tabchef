import { defineConfig } from '@playwright/test';

// CI=true is what GitHub sets. CI=false or CI=0 on a laptop is not CI: no retries, and no four Chromiums at once.
const ci = ['true', '1', 'yes'].includes((process.env.CI ?? '').toLowerCase());

/** TABCHEF_E2E_WORKERS (a count, or a percentage of the cores as Playwright takes it), else 4 in CI and 1 locally. */
function workers(): number | string {
  const v = process.env.TABCHEF_E2E_WORKERS;
  if (!v) return ci ? 4 : 1;
  if (/^[1-9]\d*%?$/.test(v)) return v.endsWith('%') ? v : Number(v);
  throw new Error(`TABCHEF_E2E_WORKERS must be a positive count or a percentage like 50%, got "${v}"`);
}

// The extension is loaded from .output/chrome-mv3: run via `npm run e2e` (builds first).
export default defineConfig({
  testDir: 'tests/e2e',
  // Each spec file is serial (one shared browser), but files are independent: every test gets its own temp profile
  // and a port-0 server, so files run side by side. 4 workers halves a pass; more gives nothing, as the longest file
  // sets the floor. Checked on CI's size (pinned to 4 CPUs, and to 2): no failures over repeated passes with retries
  // off. The tightest wait (dedupe's 1.5 s in extension.spec) acted within 0.25 s, and within 0.9 s with m3.spec's
  // production build looping beside it on 2 CPUs. Locally 1: four Chromiums at once run a small shared machine out of
  // memory. TABCHEF_E2E_WORKERS overrides both (e.g. on a remote runner).
  fullyParallel: false,
  workers: workers(),
  timeout: 60_000,
  retries: ci ? 1 : 0,
  // A failed test keeps a trace and screenshots in test-results/ (CI uploads it): open with `npx playwright show-trace`.
  // The runner also traces the persistent context helpers.ts launches, one chunk per test. The m3 build's run writes to
  // test-results-m3/ instead, however it's started: each run empties its output folder first.
  outputDir: process.env.WXT_E2E_LOCALHOST === '1' ? 'test-results-m3' : 'test-results',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  reporter: ci ? [['list'], ['github']] : 'list',
});
