// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { within, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Config } from '../../src/core/types';
import { withGroupRules } from '../helpers/config';

const send = vi.fn();
vi.mock('../../src/ui/send', () => ({ send: (r: unknown) => send(r) }));
import App from '../../src/entrypoints/options/App.svelte';

const withRule = (name = 'Alpha'): Config =>
  withGroupRules([{ id: 'a', name, enabled: true, match: { url: 'a.com/*' }, group: { title: 'A', color: 'blue' } }]);
let stored: Config;
let rev: string;
let status: { syncing: boolean; warning?: string };
const changed = (r: string) =>
  (fakeBrowser.runtime.onMessage as unknown as { trigger: (m: unknown) => Promise<unknown> }).trigger({
    type: 'config.changed',
    rev: r,
  });

beforeEach(() => {
  window.location.hash = '#/rules';
  stored = withRule();
  rev = 'r1';
  status = { syncing: false };
  send.mockReset();
  send.mockImplementation(async (req: { type: string; config?: Config; baseRev?: string }) => {
    if (req.type === 'config.get') return { ok: true, data: { config: stored, rev } };
    if (req.type === 'tabs.list') return { ok: true, data: [] };
    if (req.type === 'config.status') return { ok: true, data: status };
    if (req.type === 'explain.tab')
      return {
        ok: true,
        data: { tab: { id: 12, title: 'T', url: 'https://t.example/' }, hasPageFacts: false, rules: [] },
      };
    if (req.type === 'config.set') {
      if (req.baseRev !== undefined && req.baseRev !== rev) return { ok: false, error: 'conflict' };
      stored = req.config!;
      rev = 'r-saved';
      return { ok: true, data: null };
    }
    return { ok: true, data: [] };
  });
});
afterEach(cleanup);

const gets = () => send.mock.calls.filter((c) => c[0].type === 'config.get').length;
const edit = async () => {
  await fireEvent.input(await screen.findByLabelText('Rule name'), { target: { value: 'Edited' } });
};

describe('App config concurrency', () => {
  it('reloads silently when a remote change arrives and nothing is dirty', async () => {
    render(App);
    await screen.findByDisplayValue('Alpha');
    stored = withRule('Remote');
    rev = 'r2';
    await changed('r2');
    await screen.findByDisplayValue('Remote');
    expect(screen.queryByText('Settings changed elsewhere.')).toBeNull();
  });

  it('shows a banner when dirty; Reload discards edits', async () => {
    render(App);
    await edit();
    rev = 'r2';
    stored = withRule('Remote');
    await changed('r2');
    await screen.findByText('Settings changed elsewhere.');
    await fireEvent.click(screen.getByRole('button', { name: 'Reload (discard my edits)' }));
    await screen.findByDisplayValue('Remote');
    expect(screen.queryByText('Settings changed elsewhere.')).toBeNull();
  });

  it('Keep my edits makes the next Save send the new rev', async () => {
    render(App);
    await edit();
    rev = 'r2';
    await changed('r2');
    await fireEvent.click(await screen.findByRole('button', { name: 'Keep my edits' }));
    await waitFor(() => expect(screen.queryByText('Settings changed elsewhere.')).toBeNull());
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    const set = send.mock.calls.map((c) => c[0]).filter((r) => r.type === 'config.set');
    expect(set).toHaveLength(1);
    expect(set[0].baseRev).toBe('r2');
    expect(set[0].config.rules[0].name).toBe('Edited');
  });

  it('Save sends baseRev, and a conflict response shows the banner', async () => {
    render(App);
    await edit();
    rev = 'r9'; // changed behind our back, no broadcast received
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Settings changed elsewhere.');
    const set = send.mock.calls.map((c) => c[0]).find((r) => r.type === 'config.set');
    expect(set.baseRev).toBe('r1');
    expect(gets()).toBe(1);
  });
});

describe('App sync status (I5)', () => {
  it('shows the sync warning banner from config.status, and refreshes it when the config changes', async () => {
    status = { syncing: false, warning: 'Could not sync config; saved on this device and will retry.' };
    render(App);
    expect(
      (await screen.findByText('Could not sync config; saved on this device and will retry.')).closest(
        '[role="alert"]',
      ),
    ).not.toBeNull();
    status = {
      syncing: false,
      warning: 'Synced settings were found and loaded; your change on this device was saved as a backup.',
    };
    rev = 'r2';
    await changed('r2');
    await screen.findByText('Synced settings were found and loaded; your change on this device was saved as a backup.');
  });

  it('shows no banner without a warning', async () => {
    render(App);
    await screen.findByDisplayValue('Alpha');
    await waitFor(() => expect(send.mock.calls.some((c) => c[0].type === 'config.status')).toBe(true));
    expect(screen.queryByTestId('sync-warning')).toBeNull();
  });
});

describe('App: preview before Save (M2 T13)', () => {
  const effects = {
    moves: [{ tabId: 1, title: 'A tab', to: 'A' }],
    closes: [],
    groupsCreated: ['A'],
    unchanged: 0,
    anchorsOpened: 0,
    dryRun: false,
  };
  const withPreview = (data: unknown) => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'preview.change' ? { ok: true, data } : base(req),
    );
  };
  const types = () => send.mock.calls.map((c) => c[0].type);

  it('a change with effects opens the dialog; Cancel sends no config.set and keeps the edits', async () => {
    withPreview(effects);
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('1 tabs would move, 0 would close.');
    const prev = send.mock.calls.map((c) => c[0]).find((r) => r.type === 'preview.change');
    expect(prev.config.rules[0].name).toBe('Edited');
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(types()).not.toContain('config.set');
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('Apply sends config.set with baseRev', async () => {
    withPreview(effects);
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await screen.findByText('Saved.');
    const set = send.mock.calls.map((c) => c[0]).filter((r) => r.type === 'config.set');
    expect(set).toHaveLength(1);
    expect(set[0].baseRev).toBe('r1');
    expect(types().indexOf('preview.change')).toBeLessThan(types().indexOf('config.set'));
  });

  it('a no-op change: no dialog, Save goes straight through', async () => {
    withPreview({ moves: [], closes: [], groupsCreated: [], unchanged: 2, anchorsOpened: 0, dryRun: false });
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(types()).toContain('preview.change');
    expect(types()).toContain('config.set');
  });

  it('a change with only dry-run entries saves without opening the dialog (R52)', async () => {
    withPreview({
      moves: [{ tabId: 1, title: 'A tab', to: 'A', dryRun: true }],
      closes: [],
      groupsCreated: [],
      unchanged: 0,
      anchorsOpened: 0,
      dryRun: false,
    });
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(types()).toContain('config.set');
  });

  it('a failed preview saves nothing, keeps the edits and shows the error', async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'preview.change' ? { ok: false, error: 'boom' } : base(req),
    );
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Could not preview: boom');
    expect(types()).not.toContain('config.set');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
    await edit();
    expect(screen.queryByText('Could not preview: boom')).toBeNull();
  });

  it('an invalid config still reaches config.set, which reports the errors', async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'preview.change') return { ok: false, error: 'invalid config', errors: ['bad config'] };
      if (req.type === 'config.set') return { ok: false, error: 'invalid config', errors: ['bad config'] };
      return base(req);
    });
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Could not save:');
    expect(types()).toContain('config.set');
  });
});

describe("App: a failed Save's errors after later edits (#244)", () => {
  it("a rule's error goes once that rule is edited; an error without a path stays", async () => {
    const base = send.getMockImplementation()!;
    const err = {
      ok: false,
      error: 'invalid config',
      errors: ['/rules/0/match/url/0 must match pattern', 'something else wrong'],
    };
    send.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'preview.change' || req.type === 'config.set') return err;
      return base(req);
    });
    render(App);
    await edit();
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/must match pattern/)).toBeTruthy();
    expect(screen.getByText('something else wrong')).toBeTruthy();
    await fireEvent.input(screen.getByLabelText('Rule name'), { target: { value: 'Edited again' } });
    expect(screen.queryByText(/must match pattern/)).toBeNull();
    expect(screen.getByText('something else wrong')).toBeTruthy();
  });
});

describe('App: recipe rule toggle saves (R56)', () => {
  it('turning a locked recipe row off saves a ruleEnabled override through Save → preview → config.set', async () => {
    stored = {
      ...withRule(),
      recipes: withRule().recipes.map((r) => (r.id === 'finished' ? { ...r, enabled: true } : r)),
    };
    render(App);
    await fireEvent.click(await screen.findByRole('button', { name: /Finished · 3 rules/ }));
    const row = await screen.findByRole('group', { name: /Close OAuth callback tabs/ });
    await fireEvent.click(row.querySelector('input[type="checkbox"]')!);
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    const types = send.mock.calls.map((c) => c[0].type);
    expect(types.indexOf('preview.change')).toBeLessThan(types.indexOf('config.set'));
    const set = send.mock.calls.map((c) => c[0]).find((r) => r.type === 'config.set');
    expect(set.config.recipes.find((r: { id: string }) => r.id === 'finished').ruleEnabled).toEqual({
      'oauth-callback': false,
    });
  });
});

describe('App routing (R28, M2 T14)', () => {
  it('#/explain/<tabId> opens the conflict view for that tab, and is not in the nav', async () => {
    window.location.hash = '#/explain/12';
    render(App);
    await screen.findByText('No rule applies to this tab.');
    expect(send.mock.calls.some((c) => c[0].type === 'explain.tab' && c[0].tabId === 12)).toBe(true);
    expect(screen.queryByRole('link', { name: /explain/i })).toBeNull();
  });

  it('#/recipes opens the Recipes page (M2 T15) from the nav', async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'recipes.list'
        ? {
            ok: true,
            data: {
              rev,
              recipes: [
                {
                  id: 'duplicates',
                  source: 'builtin',
                  enabled: true,
                  params: {},
                  name: 'Duplicates',
                  description: 'Lists duplicate tabs.',
                  paramDefs: {},
                  needs: { origins: [], permissions: [] },
                  status: { ok: true, missing: { origins: [], permissions: [] } },
                  rules: {},
                },
              ],
            },
          }
        : base(req),
    );
    window.location.hash = '#/recipes';
    render(App);
    expect((screen.getByRole('link', { name: 'Recipes' }) as HTMLAnchorElement).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(await screen.findByRole('region', { name: 'Duplicates' })).toBeTruthy();
  });

  it("#/recipes?open=<id> opens that recipe's card, with the nav still on Recipes (#248)", async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'recipes.list'
        ? {
            ok: true,
            data: {
              rev,
              recipes: [
                {
                  id: 'duplicates',
                  source: 'builtin',
                  enabled: true,
                  params: {},
                  name: 'Duplicates',
                  description: 'Lists duplicate tabs.',
                  paramDefs: {},
                  needs: { origins: [], permissions: [] },
                  status: { ok: true, missing: { origins: [], permissions: [] } },
                  rules: {},
                },
              ],
            },
          }
        : base(req),
    );
    window.location.hash = '#/recipes?open=duplicates';
    render(App);
    expect((screen.getByRole('link', { name: 'Recipes' }) as HTMLAnchorElement).getAttribute('aria-current')).toBe(
      'page',
    );
    const c = await screen.findByRole('region', { name: 'Duplicates' });
    expect(within(c).getByRole('button', { name: 'Duplicates' }).getAttribute('aria-expanded')).toBe('true');
  });
});

describe('App: #/project/<id>', () => {
  it('#180: a project shows breadcrumbs, Projects › <project>, whose Projects goes back to the list', async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'projects.home'
        ? {
            ok: true,
            data: {
              id: 'repo:acme/web',
              key: 'acme/web',
              title: 'acme/web',
              done: false,
              tabs: [],
              linked: [],
              groups: [],
            },
          }
        : base(req),
    );
    window.location.hash = '#/project/repo%3Aacme%2Fweb';
    render(App);
    expect(await screen.findByRole('heading', { level: 2, name: 'acme/web' })).toBeTruthy();
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    const back = within(crumbs).getByRole('link', { name: 'Projects' }) as HTMLAnchorElement;
    expect(back.getAttribute('href')).toBe('#/projects');
    expect(crumbs.querySelector('[aria-current="page"]')!.textContent).toBe('acme/web');
  });
});

describe('App: Projects card order (#217)', () => {
  const at = (n: number, lastAccessed: number) => ({
    id: `jira:ABC-${n}`,
    key: `ABC-${n}`,
    title: `ABC-${n}`,
    done: false,
    linked: [],
    tabs: [
      {
        tabId: n,
        windowId: 1,
        title: `ABC-${n} ticket`,
        url: `https://acme.atlassian.net/browse/ABC-${n}`,
        lastAccessed,
      },
    ],
  });
  const go = (hash: string) => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  };
  const order = async () =>
    within(await screen.findByRole('region', { name: 'Open' }))
      .getAllByRole('link')
      .map((a) => a.textContent!.trim());

  it('a project home and back keeps the Open order, though activity changed meanwhile', async () => {
    let cards = [at(1, 10), at(2, 30), at(3, 20)];
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string; id?: string }) => {
      if (req.type === 'projects.list') return { ok: true, data: cards };
      if (req.type === 'projects.home')
        return { ok: true, data: { ...cards.find((c) => c.id === req.id)!, groups: [] } };
      return base(req);
    });
    window.location.hash = '#/projects';
    render(App);
    await waitFor(async () => expect(await order()).toEqual(['ABC-2', 'ABC-3', 'ABC-1']));
    go('#/project/jira%3AABC-1');
    expect(await screen.findByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
    cards = [at(1, 99), at(2, 30), at(3, 20)]; // ABC-1 is now the most recent
    const n = send.mock.calls.filter((c) => c[0].type === 'projects.list').length;
    go('#/projects');
    await waitFor(() => expect(send.mock.calls.filter((c) => c[0].type === 'projects.list').length).toBeGreaterThan(n));
    await new Promise((r) => setTimeout(r, 0));
    expect(await order()).toEqual(['ABC-2', 'ABC-3', 'ABC-1']);
  });
});

describe('App: #/connections (M3 T7)', () => {
  it('opens the Connections page from the nav', async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'connections.list'
        ? {
            ok: true,
            data: {
              defs: [
                {
                  id: 'github',
                  kind: 'github',
                  label: 'GitHub',
                  baseUrl: 'https://github.com',
                  apiBaseUrl: 'https://api.github.com',
                  hosts: [],
                  auth: 'device-code',
                  scopes: [],
                },
              ],
              status: [{ id: 'github', state: 'not-configured', ssoRequired: [], scopes: [] }],
            },
          }
        : base(req),
    );
    window.location.hash = '#/connections';
    render(App);
    expect((screen.getByRole('link', { name: 'Connections' }) as HTMLAnchorElement).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(await screen.findByRole('button', { name: 'Connect GitHub' })).toBeTruthy();
  });
});

describe('App: #/rules/new (M2 T16, R28)', () => {
  const effects = {
    moves: [{ tabId: 1, title: 'A tab', to: 'API' }],
    closes: [],
    groupsCreated: ['API'],
    unchanged: 0,
    anchorsOpened: 0,
    dryRun: false,
  };
  const NEW = `#/rules/new?url=${encodeURIComponent('https://github.com/acme/api/pull/1')}&kind=group`;
  const types = () => send.mock.calls.map((c) => c[0].type);
  const withPreview = (data: unknown) => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) => (req.type === 'preview.change' ? data : base(req)));
  };

  it('renders NewRule, not the Rules list, and is not in the nav', async () => {
    window.location.hash = NEW;
    render(App);
    expect(await screen.findByRole('radio', { name: 'github.com/acme/api/*' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add rule' })).toBeNull();
    expect(screen.queryByRole('link', { name: /new rule/i })).toBeNull();
  });

  it('Save → preview → Apply → config.set {baseRev}, then back to the Rules list', async () => {
    withPreview({ ok: true, data: effects });
    window.location.hash = NEW;
    render(App);
    await fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await screen.findByText('Saved.');
    const set = send.mock.calls.map((c) => c[0]).filter((r) => r.type === 'config.set');
    expect(set).toHaveLength(1);
    expect(set[0].baseRev).toBe('r1');
    expect(
      set[0].config.rules.some(
        (r: { match: unknown }) => JSON.stringify(r.match) === '{"url":"github.com/acme/api/pull/*"}',
      ),
    ).toBe(true);
    expect(types().indexOf('preview.change')).toBeLessThan(types().indexOf('config.set'));
    await waitFor(() => expect(window.location.hash).toBe('#/rules'));
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('Cancel in the preview saves nothing and keeps the form', async () => {
    withPreview({ ok: true, data: effects });
    window.location.hash = NEW;
    render(App);
    await fireEvent.click(await screen.findByRole('radio', { name: 'github.com/acme/*' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(types()).not.toContain('config.set');
    expect(window.location.hash).toBe(NEW);
    expect((screen.getByRole('radio', { name: 'github.com/acme/*' }) as HTMLInputElement).checked).toBe(true);
  });

  it('a failed preview shows the error, saves nothing and keeps the form', async () => {
    withPreview({ ok: false, error: 'boom' });
    window.location.hash = NEW;
    render(App);
    await screen.findByRole('radio', { name: 'github.com/acme/api/*' });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Could not preview: boom');
    expect(types()).not.toContain('config.set');
    expect(window.location.hash).toBe(NEW);
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('field errors from config.set are listed (NewRule shows none inline)', async () => {
    const base = send.getMockImplementation()!;
    send.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'preview.change') return { ok: false, error: 'invalid config', errors: [] };
      if (req.type === 'config.set')
        return { ok: false, error: 'invalid config', errors: ['/rules/1/name must be string'] };
      return base(req);
    });
    window.location.hash = NEW;
    render(App);
    await screen.findByRole('radio', { name: 'github.com/acme/api/*' });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('/rules/1/name must be string');
    expect(window.location.hash).toBe(NEW);
  });

  it('a conflict shows the banner and stays on the form', async () => {
    withPreview({ ok: true, data: effects });
    window.location.hash = NEW;
    render(App);
    await screen.findByRole('radio', { name: 'github.com/acme/api/*' });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    rev = 'r2';
    await fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    await screen.findByText('Settings changed elsewhere.');
    expect(window.location.hash).toBe(NEW);
  });
});
