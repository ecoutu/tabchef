// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/svelte';
import { tick } from 'svelte';
const send = vi.fn();
vi.mock('../../src/ui/send', () => ({ send: (r: unknown) => send(r) }));
import Rules from '../../src/entrypoints/options/Rules.svelte';
import { defaultConfig } from '../../src/core/config/defaults';
import type { Config, GroupRule, TabSnap } from '../../src/core/types';
import { withGroupRules } from '../helpers/config';
import { RECIPES_GUIDE_URL } from '../../src/ui/routes';

afterEach(cleanup);

const rule = (id: string, url: string | string[]): GroupRule => ({
  id,
  name: `Rule ${id}`,
  enabled: true,
  match: { url },
  group: { title: id, color: 'blue' },
});
const cfg = (...rules: GroupRule[]): Config => withGroupRules(rules);
const tab = (id: number, url: string): TabSnap => ({
  id,
  windowId: 1,
  index: id,
  url,
  title: '',
  pinned: false,
  groupId: -1,
  incognito: false,
  discarded: false,
  active: false,
  audible: false,
});
const props = (config: Config, over = {}) => ({
  config,
  saved: defaultConfig(),
  tabs: [] as TabSnap[],
  dirty: true,
  saving: false,
  serverErrors: [] as string[],
  onChange: vi.fn(),
  onSave: vi.fn(),
  ...over,
});

describe('Rules', () => {
  it('shows "invalid regex" for /(/ and disables Save', () => {
    render(Rules, props(cfg(rule('a', '/(/'))));
    expect(screen.getByText(/invalid regex/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('enables Save when valid and dirty, and calls onSave', async () => {
    const p = props(cfg(rule('a', 'a.com/*')));
    render(Rules, p);
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await fireEvent.click(save);
    expect(p.onSave).toHaveBeenCalled();
  });

  it('Save is disabled when nothing changed', () => {
    render(Rules, props(cfg(rule('a', 'a.com/*')), { dirty: false }));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the live match count', () => {
    render(
      Rules,
      props(cfg(rule('a', 'github.com/acme/*')), {
        tabs: [tab(1, 'https://github.com/acme/x'), tab(2, 'https://other.com/')],
      }),
    );
    expect(screen.getByText('Matches 1 open tab')).toBeTruthy();
  });

  it('the live match count includes the title pattern', () => {
    const titled = (id: number, url: string, title: string): TabSnap => ({ ...tab(id, url), title });
    const tabs = [
      titled(1, 'https://github.com/x', 'Pull request #1 - App'),
      titled(2, 'https://github.com/y', 'Issues - App'),
      titled(3, 'https://a.com/', 'Plain title'),
    ];
    const withMatch = (match: Config['rules'][number]['match']): Config => ({
      ...defaultConfig(),
      rules: [{ id: 'a', name: 'A', enabled: true, match, actions: [{ group: { title: 'a', color: 'blue' } }] }],
      order: ['user/a'],
    });
    render(Rules, props(withMatch({ title: '* - App' }), { tabs }));
    expect(screen.getByText('Matches 2 open tabs')).toBeTruthy();
    cleanup();
    render(Rules, props(withMatch({ all: [{ url: 'github.com/*' }, { title: '*Pull request*' }] }), { tabs }));
    expect(screen.getByText('Matches 1 open tab')).toBeTruthy();
  });

  it('Move down reorders via onChange; first Move up and last Move down are disabled', async () => {
    const p = props(cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')));
    render(Rules, p);
    const ups = screen.getAllByRole('button', { name: 'Move up' }) as HTMLButtonElement[];
    const downs = screen.getAllByRole('button', { name: 'Move down' }) as HTMLButtonElement[];
    expect(ups[0]!.disabled).toBe(true);
    expect(downs.at(-1)!.disabled).toBe(true); // the last row is a recipe rule (github-prs) since T15
    await fireEvent.click(downs[0]!);
    expect(p.onChange.mock.calls[0]![0].order).toEqual(['user/b', 'user/a']);
  });

  it('Add rule appends a rule', async () => {
    const p = props(cfg());
    render(Rules, p);
    await fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(p.onChange.mock.calls[0]![0].rules).toHaveLength(1);
  });

  it('Add sample appends the chosen sample and resets the picker; choosing alone adds nothing', async () => {
    const p = props(cfg());
    render(Rules, p);
    const picker = screen.getByRole('combobox', { name: 'Sample rule' }) as HTMLSelectElement;
    const add = screen.getByRole('button', { name: 'Add sample' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await fireEvent.change(picker, { target: { value: 'title-app' } });
    expect(p.onChange).not.toHaveBeenCalled();
    expect(add.disabled).toBe(false);
    await fireEvent.click(add);
    const added = p.onChange.mock.calls[0]![0].rules;
    expect(added).toHaveLength(1);
    expect(added[0].name).toBe('Group by the app name at the end of the title');
    expect(picker.value).toBe('');
    expect(add.disabled).toBe(true);
  });

  it('shows server errors inline next to the matching field', () => {
    render(
      Rules,
      props(cfg(rule('a', 'a.com/*')), {
        serverErrors: ['/rules/0/actions/0/group/color must be equal to one of the allowed values'],
      }),
    );
    expect(screen.getByText(/must be equal to one of the allowed values/)).toBeTruthy();
  });

  it('lists rules in order (priority), not array order', () => {
    render(Rules, props({ ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')), order: ['user/b', 'user/a'] }));
    const names = (screen.getAllByRole('textbox', { name: 'Rule name' }) as HTMLInputElement[]).map((x) => x.value);
    expect(names).toEqual(['Rule b', 'Rule a']);
  });

  it('shows a rule the form cannot express as a read-only summary with "Edit in YAML", still deletable (T1 minor)', async () => {
    const odd = {
      id: 'odd',
      name: 'Odd rule',
      enabled: true,
      match: { title: '*x*' },
      actions: [{ showInView: { view: 'v' } }],
    };
    const p = props({ ...defaultConfig(), rules: [odd], order: ['user/odd'] } as Config);
    render(Rules, p);
    expect(screen.getByText('Odd rule')).toBeTruthy();
    expect(screen.getByText('Match: title *x*')).toBeTruthy();
    expect(screen.getByText('Show in view v')).toBeTruthy();
    expect(document.body.textContent).not.toContain('"showInView"'); // no raw JSON
    expect(screen.queryByRole('textbox', { name: 'Rule name' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(p.onChange.mock.calls[0]![0].rules).toEqual([]);
  });

  it('"Edit in YAML" opens the YAML view; a valid edit changes the rule', async () => {
    const odd = {
      id: 'odd',
      name: 'Odd rule',
      enabled: true,
      match: { title: '*x*' },
      actions: [{ showInView: { view: 'v' } }],
    };
    const p = props({ ...defaultConfig(), rules: [odd], order: ['user/odd'] } as Config);
    render(Rules, p);
    await fireEvent.click(screen.getByRole('button', { name: 'Edit in YAML' }));
    const area = screen.getByRole('textbox', { name: 'Rule YAML' }) as HTMLTextAreaElement;
    await fireEvent.input(area, { target: { value: area.value.replace('name: Odd rule', 'name: Renamed') } });
    expect(p.onChange.mock.calls.at(-1)![0].rules[0].name).toBe('Renamed');
  });

  it('toggles a form rule to YAML and back; invalid YAML blocks Save', async () => {
    render(Rules, props(cfg(rule('a', 'a.com/*'))));
    await fireEvent.click(screen.getByRole('button', { name: 'YAML' }));
    const area = screen.getByRole('textbox', { name: 'Rule YAML' }) as HTMLTextAreaElement;
    await fireEvent.input(area, { target: { value: 'id: [' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Fix YAML errors to save.')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Form' }));
    expect(screen.getByRole('textbox', { name: 'Rule name' })).toBeTruthy();
  });

  it('the form edits title match, close, dry run (M2 T15 form fields)', async () => {
    const p = props(cfg(rule('a', 'a.com/*')));
    render(Rules, p);
    await fireEvent.input(screen.getByLabelText('Title pattern (optional)'), { target: { value: '*Inbox*' } });
    expect(p.onChange.mock.calls.at(-1)![0].rules[0].match).toEqual({
      all: [{ url: 'a.com/*' }, { title: '*Inbox*' }],
    });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Close tabs' }));
    expect(p.onChange.mock.calls.at(-1)![0].rules[0].actions).toEqual([
      { group: { title: 'a', color: 'blue' } },
      { close: { after: '3s', mode: 'suggest' } },
    ]);
    await fireEvent.click(screen.getByRole('checkbox', { name: /Dry run/ }));
    expect(p.onChange.mock.calls.at(-1)![0].rules[0].dryRun).toBe(true);
  });

  it('hints under URL patterns: exact path and open-ended host', () => {
    render(Rules, props(cfg(rule('a', ['https://github.com/:repo', 'https://github.com*']))));
    expect(
      screen.getByText('https://github.com/:repo: matches only exactly this path; add * to include deeper pages'),
    ).toBeTruthy();
    expect(screen.getByText(/look-alike hosts such as github\.com\.evil\.com/)).toBeTruthy();
  });

  it('help text states order is priority', () => {
    render(Rules, props(cfg()));
    expect(screen.getByText(/Order is priority and tab-bar order/)).toBeTruthy();
  });

  it('help text links to the guide to recipes and rules, in a new tab', () => {
    render(Rules, props(cfg()));
    const a = screen.getByRole('link', { name: 'Guide to recipes and rules' }) as HTMLAnchorElement;
    expect(a.href).toBe(RECIPES_GUIDE_URL);
    expect(a.target).toBe('_blank');
    expect(a.rel).toBe('noopener noreferrer');
  });
});

describe('Rules: test against my open tabs (M2 T13)', () => {
  it('sends preview.change for that rule and shows "N tabs would move · M would close" inline', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: {
        moves: [
          { tabId: 1, title: 'x', to: 'a' },
          { tabId: 2, title: 'y', to: 'a' },
        ],
        closes: [],
        groupsCreated: ['a'],
        unchanged: 0,
        anchorsOpened: 0,
        dryRun: false,
      },
    });
    const config = cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*'));
    render(Rules, props(config));
    await fireEvent.click(screen.getAllByRole('button', { name: 'Test against my open tabs' })[0]!);
    expect(await screen.findByText('2 tabs would move · 0 would close')).toBeTruthy();
    expect(send).toHaveBeenCalledWith({ type: 'preview.change', config, only: 'user/a' });
  });

  it('drops the result when the draft changes elsewhere (order, other rules) or after Save', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: {
        moves: [
          { tabId: 1, title: 'x', to: 'a' },
          { tabId: 2, title: 'y', to: 'a' },
          { tabId: 3, title: 'z', to: 'a' },
        ],
        closes: [],
        groupsCreated: ['a'],
        unchanged: 0,
        anchorsOpened: 0,
        dryRun: false,
      },
    });
    const config = cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*'));
    const testB = async () => {
      await fireEvent.click(
        screen
          .getByRole('group', { name: /Rule 2: Rule b|Rule 1: Rule b/ })
          .querySelector('button.test') as HTMLButtonElement,
      );
      return screen.findByText('3 tabs would move · 0 would close');
    };
    const r = render(Rules, props(config));
    await testB();
    // Rule a moves below b: b's rule is unchanged, but what it would move is not.
    await r.rerender({ config: { ...config, order: ['user/b', 'user/a'] } });
    expect(screen.queryByText('3 tabs would move · 0 would close')).toBeNull();
    await testB();
    const moved = { ...config, order: ['user/b', 'user/a'] };
    await r.rerender({ config: moved, saved: moved, dirty: false });
    expect(screen.queryByText('3 tabs would move · 0 would close')).toBeNull();
  });

  it('drops the result after a Save of other edits, even when the draft goes back to the tested one', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: {
        moves: [{ tabId: 1, title: 'x', to: 'a' }],
        closes: [],
        groupsCreated: [],
        unchanged: 0,
        anchorsOpened: 0,
        dryRun: false,
      },
    });
    const d = cfg(rule('a', 'a.com/*'));
    const e = cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*'));
    const r = render(Rules, props(d));
    await fireEvent.click(screen.getAllByRole('button', { name: 'Test against my open tabs' })[0]!);
    await screen.findByText('1 tabs would move · 0 would close');
    await r.rerender({ config: e });
    await r.rerender({ config: e, saved: e, dirty: false });
    await r.rerender({ config: d, dirty: true });
    expect(screen.queryByText('1 tabs would move · 0 would close')).toBeNull();
  });

  it('shows the error when the preview fails', async () => {
    send.mockReset();
    send.mockResolvedValue({ ok: false, error: 'unknown rule' });
    render(Rules, props(cfg(rule('a', 'a.com/*'))));
    await fireEvent.click(screen.getAllByRole('button', { name: 'Test against my open tabs' })[0]!);
    expect(await screen.findByText('Could not test: unknown rule')).toBeTruthy();
  });
});

describe('Rules: shadowed-rule warnings (M2 T14)', () => {
  it('asks rules.shadowed for the draft and shows "Likely" inline under the shadowed rule', async () => {
    const config = cfg(rule('a', 'x.com/*'), rule('b', 'x.com/b/*'));
    send.mockReset();
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'rules.shadowed'
        ? { ok: true, data: [{ key: 'user/b', shadowedBy: 'user/a', name: 'Rule a' }] }
        : { ok: false, error: 'x' },
    );
    render(Rules, props(config));
    const note = await screen.findByText('Likely never matches: rule "Rule a" above catches these first.');
    expect(send).toHaveBeenCalledWith({ type: 'rules.shadowed', config });
    expect(note.closest('[role="group"]')!.getAttribute('aria-label')).toBe('Rule 2: Rule b');
  });

  it('a project rule kept out of its project group gets the project wording', async () => {
    const config = {
      ...cfg(rule('a', 'github.com/*')),
      recipes: [{ id: 'github-issue', enabled: true, params: {}, source: 'builtin' as const }],
    };
    send.mockReset();
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'rules.shadowed'
        ? { ok: true, data: [{ key: 'github-issue/issue', shadowedBy: 'user/a', name: 'Rule a', project: true }] }
        : { ok: false, error: 'x' },
    );
    render(Rules, props(config));
    const h = (await screen.findByRole('button', {
      name: /GitHub issue projects · 2 rules · .* · 1 warning$/,
    })) as HTMLButtonElement;
    expect(h.disabled).toBe(false); // the warning doesn't lock the run open: it can be collapsed
    await fireEvent.click(h);
    const note = await screen.findByText(
      'Likely never reaches the project group: rule "Rule a" above groups these tabs first (they still join the project).',
    );
    expect(note.closest('[role="group"]')!.getAttribute('aria-label')).toMatch(/Issue tab$/);
  });

  it('shows nothing when the request fails', async () => {
    send.mockReset();
    send.mockResolvedValue({ ok: false, error: 'invalid config' });
    render(Rules, props(cfg(rule('a', 'x.com/*'))));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/Likely never matches/)).toBeNull();
  });
});

describe('Rules: recipe rules as locked rows (M2 T15)', () => {
  const withFinished = (c: Config): Config => ({
    ...c,
    recipes: c.recipes.map((r) => (r.id === 'finished' ? { ...r, enabled: true } : r)),
  });
  /** Finished's three rules start collapsed under their recipe header. */
  const expand = () => fireEvent.click(screen.getByRole('button', { name: /Finished · 3 rules/ }));

  it('lists recipe rules after user rules, read-only: summary, no editor, no Delete', async () => {
    render(Rules, props(withFinished(cfg(rule('a', 'a.com/*')))));
    await expand();
    const rows = screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'));
    expect(rows).toEqual([
      'Rule 1: Rule a',
      'Rule 2: Group GitHub tabs by repository',
      'Rule 3: Close OAuth callback tabs',
      'Rule 4: Close Meet tabs after the call ends',
      'Rule 5: Close redirect landing tabs',
    ]);
    const oauth = screen.getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' });
    // "Locked" is the tab lock (popup, menu); a recipe rule is labelled by where it comes from.
    expect(oauth.textContent).toContain('From recipe · Finished');
    expect(oauth.textContent).not.toMatch(/lock/i);
    expect(oauth.textContent).toContain('Close after 3s (auto)');
    expect(oauth.querySelector('textarea, input[aria-label="Rule name"]')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1);
  });

  it('a recipe row can be moved above a user rule (order)', async () => {
    const p = props(withFinished(cfg(rule('a', 'a.com/*'))));
    render(Rules, p);
    await expand();
    const row = screen.getByRole('group', { name: 'Rule 2: Group GitHub tabs by repository' });
    await fireEvent.click(row.querySelector('button[aria-label="Move up"]')!);
    const order = p.onChange.mock.calls.at(-1)![0].order as string[];
    expect(order.indexOf('github-prs/group-by-repo')).toBeLessThan(order.indexOf('user/a'));
  });

  it('Customize copies the rule into a user rule just above it', async () => {
    const p = props(withFinished(cfg(rule('a', 'a.com/*'))));
    render(Rules, p);
    await expand();
    const row = screen.getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' });
    await fireEvent.click(row.querySelector('button.customize')!);
    const c = p.onChange.mock.calls.at(-1)![0] as Config;
    expect(c.rules.map((r) => r.id)).toEqual(['a', 'finished-oauth-callback']);
    expect(c.order.indexOf('user/finished-oauth-callback')).toBe(c.order.indexOf('finished/oauth-callback') - 1);
  });

  it('once customized, the button reads Edit copy: it adds nothing and moves focus to the copy', async () => {
    const { customizeRule } = await import('../../src/ui/rules/customize');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const once = customizeRule(withFinished(cfg(rule('a', 'a.com/*'))), 'finished/oauth-callback', builtinRecipes());
    const p = props(once);
    render(Rules, p);
    await expand();
    const row = screen.getByRole('group', { name: /Close OAuth callback tabs$/ });
    const btn = row.querySelector('button.customize') as HTMLButtonElement;
    expect(btn.textContent).toBe('Edit copy');
    await fireEvent.click(btn);
    expect(p.onChange).not.toHaveBeenCalled();
    const copy = screen.getByRole('group', { name: /Close OAuth callback tabs \(custom\)$/ });
    expect(document.activeElement).toBe(copy.querySelector('input.name'));
  });

  it('Test on a recipe row passes a config that enables its recipe (only mode, R53)', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: {
        moves: [],
        closes: [{ tabId: 1, title: 'cb', ruleKey: 'finished/oauth-callback', afterMs: 3000 }],
        groupsCreated: [],
        unchanged: 0,
        anchorsOpened: 0,
        dryRun: false,
      },
    });
    const config = withFinished(cfg(rule('a', 'a.com/*')));
    render(Rules, props(config));
    await expand();
    const row = screen.getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' });
    await fireEvent.click(row.querySelector('button.test')!);
    expect(await screen.findByText('0 tabs would move · 1 would close')).toBeTruthy();
    const req = send.mock.calls.map((c) => c[0]).find((r) => r.type === 'preview.change');
    expect(req.only).toBe('finished/oauth-callback');
    expect(req.config.recipes.find((r: { id: string }) => r.id === 'finished').enabled).toBe(true);
  });

  it('R56: the On toggle of a locked row writes a ruleEnabled override; back to the default deletes it', async () => {
    const p = props(withFinished(cfg(rule('a', 'a.com/*'))));
    const r = render(Rules, p);
    await expand();
    const toggle = () =>
      screen
        .getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' })
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(toggle().checked).toBe(true);
    await fireEvent.click(toggle());
    const off = p.onChange.mock.calls.at(-1)![0] as Config;
    expect(off.recipes.find((x) => x.id === 'finished')!.ruleEnabled).toEqual({ 'oauth-callback': false });
    await r.rerender({ config: off });
    expect(toggle().checked).toBe(false);
    await fireEvent.click(toggle());
    expect((p.onChange.mock.calls.at(-1)![0] as Config).recipes.find((x) => x.id === 'finished')).not.toHaveProperty(
      'ruleEnabled',
    );
  });

  it('R56: github-prs group-by-repo (off by default) can be turned on: the toggle works', async () => {
    const p = props(cfg(rule('a', 'a.com/*')));
    render(Rules, p);
    const box = screen
      .getByRole('group', { name: 'Rule 2: Group GitHub tabs by repository' })
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.disabled).toBe(false);
    expect(box.checked).toBe(false);
    await fireEvent.click(box);
    expect(
      (p.onChange.mock.calls.at(-1)![0] as Config).recipes.find((x) => x.id === 'github-prs')!.ruleEnabled,
    ).toEqual({ 'group-by-repo': true });
  });

  it('R56: Test on a default-off recipe rule turns it on in the config it sends', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: { moves: [], closes: [], groupsCreated: [], unchanged: 0, anchorsOpened: 0, dryRun: false },
    });
    render(Rules, props(cfg(rule('a', 'a.com/*'))));
    const btn = screen
      .getByRole('group', { name: 'Rule 2: Group GitHub tabs by repository' })
      .querySelector('button.test') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await fireEvent.click(btn);
    await screen.findByText('0 tabs would move · 0 would close');
    const req = send.mock.calls.map((x) => x[0]).find((x) => x.type === 'preview.change');
    expect(req.config.recipes.find((x: { id: string }) => x.id === 'github-prs').ruleEnabled).toEqual({
      'group-by-repo': true,
    });
  });

  it('a recipe with several rules sits under one collapsed header with counts; expanding shows its rows', async () => {
    render(Rules, props(withFinished(cfg(rule('a', 'a.com/*')))));
    const header = screen.getByRole('button', { name: /Finished · 3 rules · 3 on · 1 inactive/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('group', { name: /Close OAuth callback tabs/ })).toBeNull();
    expect(screen.getByRole('group', { name: 'Rule 2: Group GitHub tabs by repository' })).toBeTruthy(); // a 1-rule recipe: no header
    await fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'Rule 1: Rule a',
      'Rule 2: Group GitHub tabs by repository',
      'Rule 3: Close OAuth callback tabs',
      'Rule 4: Close Meet tabs after the call ends',
      'Rule 5: Close redirect landing tabs',
    ]);
  });

  /** Renders Rules with onChange feeding the new config back in, as the options page does. */
  function live(c: Config) {
    const p = props(c);
    const r = render(Rules, p);
    p.onChange.mockImplementation((next: Config) => {
      void r.rerender({ config: next });
    });
    return p;
  }
  const header = () => screen.getByRole('button', { name: /Finished · \d rules/ });

  it('a Move down on the first row of an open run keeps the run open', async () => {
    live(withFinished(cfg(rule('a', 'a.com/*'))));
    expect((header() as HTMLButtonElement).disabled).toBe(false);
    expect(header().title).toBe('');
    await expand();
    const oauth = screen.getByRole('group', { name: /Close OAuth callback tabs$/ });
    await fireEvent.click(oauth.querySelector('button[aria-label="Move down"]')!);
    await tick();
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(
      screen
        .getAllByRole('group')
        .map((g) => g.getAttribute('aria-label'))
        .slice(2),
    ).toEqual([
      'Rule 3: Close Meet tabs after the call ends',
      'Rule 4: Close OAuth callback tabs',
      'Rule 5: Close redirect landing tabs',
    ]);
  });

  it('Customize inside an open run keeps the rest of the run open', async () => {
    live(withFinished(cfg(rule('a', 'a.com/*'))));
    await expand();
    const meet = screen.getByRole('group', { name: /Close Meet tabs after the call ends$/ });
    await fireEvent.click(meet.querySelector('button.customize')!);
    await tick();
    // [oauth] [copy] [meet, redirect]: the fragment after the copy stays open.
    expect(screen.getByRole('group', { name: /Close Meet tabs after the call ends$/ })).toBeTruthy();
    expect(screen.getByRole('group', { name: /Close redirect landing tabs$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Finished · 2 rules/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('a collapsed run with a rule whose params fail is shown open, its header counts the errors', async () => {
    const body = {
      recipe: 'two',
      version: 1,
      name: 'Two',
      description: 'two rules',
      rules: [
        { id: 'ok', name: 'Fine rule', enabled: true, match: { url: 'a.com/*' }, actions: [{ close: {} }] },
        { id: 'bad', name: 'Broken rule', enabled: true, match: { url: '{params.nope}' }, actions: [{ close: {} }] },
      ],
    };
    const c = cfg(rule('a', 'a.com/*'));
    render(
      Rules,
      props({
        ...c,
        recipes: [...c.recipes, { id: 'two', enabled: true, params: {}, source: 'user', body }],
      } as Config),
    );
    const h = screen.getByRole('button', { name: /Two · 2 rules · 2 on · 1 with errors/ }) as HTMLButtonElement;
    expect(h.getAttribute('aria-expanded')).toBe('true');
    expect(h.disabled).toBe(true); // forced open: collapsing would hide the error
    expect(h.title).toBe('Kept open while a rule here has an error');
    expect(screen.getByRole('group', { name: /Broken rule$/ }).querySelector('[role="alert"]')).toBeTruthy();
  });

  it('a run with shadowed ("Likely") rules stays collapsible; its header counts the warnings', async () => {
    send.mockReset();
    send.mockImplementation(async (req: { type: string }) =>
      req.type === 'rules.shadowed'
        ? {
            ok: true,
            data: [
              { key: 'finished/meet-ended', shadowedBy: 'user/a', name: 'Rule a' },
              { key: 'finished/redirect', shadowedBy: 'user/a', name: 'Rule a' },
            ],
          }
        : { ok: false, error: 'x' },
    );
    render(Rules, props(withFinished(cfg(rule('a', 'a.com/*')))));
    const h = (await screen.findByRole('button', {
      name: /Finished · 3 rules · 3 on · 1 inactive · 2 warnings$/,
    })) as HTMLButtonElement;
    expect(h.disabled).toBe(false); // a warning is only likely: it never locks the run open
    expect(h.title).toBe('');
    expect(h.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('note')).toBeNull();
    await fireEvent.click(h);
    expect(h.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('note').map((n) => n.closest('.rule')!.getAttribute('data-key'))).toEqual([
      'finished/meet-ended',
      'finished/redirect',
    ]);
    await fireEvent.click(h);
    expect(h.getAttribute('aria-expanded')).toBe('false');
    send.mockReset();
  });

  it('row numbers count only the rows shown: a collapsed run leaves no gap', async () => {
    const c = withFinished(cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')));
    render(
      Rules,
      props({
        ...c,
        order: ['user/a', 'finished/oauth-callback', 'finished/meet-ended', 'finished/redirect', 'user/b'],
      }),
    );
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'Rule 1: Rule a',
      'Rule 2: Rule b',
      'Rule 3: Group GitHub tabs by repository',
    ]);
  });

  it('a Meet rule whose page texts were cleared is marked inactive ("no patterns")', async () => {
    const c = withFinished(cfg(rule('a', 'a.com/*')));
    render(
      Rules,
      props({
        ...c,
        recipes: c.recipes.map((r) => (r.id === 'finished' ? { ...r, params: { meetEndedTexts: [] } } : r)),
      }),
    );
    expect(screen.getByRole('button', { name: /Finished · 3 rules · 3 on · 2 inactive/ })).toBeTruthy();
    await expand();
    expect(screen.getByRole('group', { name: /Close Meet tabs after the call ends$/ }).textContent).toContain(
      'Inactive · no patterns',
    );
  });

  it('a user rule that only shares the copy id is not taken for a copy: the recipe row still offers Customize', async () => {
    const mine = { ...rule('github-prs-group-by-repo', 'x.com/*'), name: 'My thing' };
    render(Rules, props(cfg(mine)));
    const row = screen.getByRole('group', { name: /Group GitHub tabs by repository$/ });
    expect(row.querySelector('button.customize')!.textContent).toBe('Customize');
  });

  it('a recipe rule that can never match (redirect patterns left empty) is marked inactive, with a link to Recipes', async () => {
    render(Rules, props(withFinished(cfg(rule('a', 'a.com/*')))));
    await expand();
    const redirect = screen.getByRole('group', { name: 'Rule 5: Close redirect landing tabs' });
    expect(redirect.textContent).toContain('Inactive · no URL patterns');
    expect(within(redirect).getByRole('link', { name: 'Add them in Recipes' }).getAttribute('href')).toBe(
      '#/recipes?open=finished',
    );
    expect(screen.getByRole('link', { name: 'Recipe settings' }).getAttribute('href')).toBe('#/recipes?open=finished');
    expect(screen.getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' }).textContent).not.toContain(
      'Inactive',
    );
  });

  it('a customized copy is a user row: it splits the recipe run and stays visible above its original', async () => {
    const { customizeRule } = await import('../../src/ui/rules/customize');
    const { builtinRecipes } = await import('../../src/recipes/load');
    const base = withFinished(cfg(rule('a', 'a.com/*')));
    const once = customizeRule(base, 'finished/meet-ended', builtinRecipes());
    render(Rules, props(once));
    // OAuth alone (no header), then the copy, then Meet + redirect under a collapsed 2-rule header.
    expect(screen.getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Rule 4: Close Meet tabs after the call ends (custom)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Finished · 2 rules/ }).getAttribute('aria-expanded')).toBe('false');
  });

  it('R56: Test on a user-disabled recipe rule re-enables it in the config it sends', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: { moves: [], closes: [], groupsCreated: [], unchanged: 0, anchorsOpened: 0, dryRun: false },
    });
    const c = withFinished(cfg(rule('a', 'a.com/*')));
    const config = {
      ...c,
      recipes: c.recipes.map((x) => (x.id === 'finished' ? { ...x, ruleEnabled: { 'oauth-callback': false } } : x)),
    };
    render(Rules, props(config));
    await expand();
    await fireEvent.click(
      screen.getByRole('group', { name: 'Rule 3: Close OAuth callback tabs' }).querySelector('button.test')!,
    );
    await screen.findByText('0 tabs would move · 0 would close');
    const req = send.mock.calls.map((x) => x[0]).find((x) => x.type === 'preview.change');
    expect(req.config.recipes.find((x: { id: string }) => x.id === 'finished').ruleEnabled ?? {}).toEqual({});
  });

  it('Test on a read-only (non-form) user rule (R53)', async () => {
    send.mockReset();
    send.mockResolvedValue({
      ok: true,
      data: { moves: [], closes: [], groupsCreated: [], unchanged: 0, anchorsOpened: 0, dryRun: false },
    });
    const odd = {
      id: 'odd',
      name: 'Odd rule',
      enabled: true,
      match: { title: '*x*' },
      actions: [{ showInView: { view: 'v' } }],
    };
    render(Rules, props({ ...defaultConfig(), rules: [odd], order: ['user/odd'] } as Config));
    const row = screen.getByRole('group', { name: 'Rule 1: Odd rule' });
    await fireEvent.click(row.querySelector('button.test')!);
    expect(await screen.findByText('0 tabs would move · 0 would close')).toBeTruthy();
    expect(send.mock.calls.map((c) => c[0]).find((r) => r.type === 'preview.change').only).toBe('user/odd');
  });

  describe('moving a run as one block (M4 rule sections T2)', () => {
    const order = ['finished/oauth-callback', 'finished/meet-ended', 'finished/redirect', 'user/a'];
    const block = () => screen.getByRole('button', { name: /Finished · 3 rules/ }).closest('.run')!;

    it('"Move rules down" moves the whole Finished run past the next row; "Move rules up" is disabled on the first run', async () => {
      const p = props({ ...withFinished(cfg(rule('a', 'a.com/*'))), order });
      render(Rules, p);
      const up = screen.getByRole('button', { name: 'Move rules up' }) as HTMLButtonElement;
      expect(up.disabled).toBe(true);
      expect(screen.getByRole('button', { name: 'About Move rules' })).toBeTruthy();
      await fireEvent.click(screen.getByRole('button', { name: 'Move rules down' }));
      expect(p.onChange.mock.calls[0]![0].order).toEqual([
        'user/a',
        'finished/oauth-callback',
        'finished/meet-ended',
        'finished/redirect',
      ]);
    });

    it('"Move rules up" moves the run past one whole unit and keeps it collapsed', async () => {
      live({ ...withFinished(cfg(rule('a', 'a.com/*'))), order: ['user/a', ...order.slice(0, 3)] });
      // rows: a, Finished ×3, github-prs (appended)
      expect((screen.getByRole('button', { name: 'Move rules down' }) as HTMLButtonElement).disabled).toBe(false);
      await fireEvent.click(screen.getByRole('button', { name: 'Move rules up' }));
      await tick();
      expect(header().getAttribute('aria-expanded')).toBe('false');
      // Finished is collapsed and now sits first.
      expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
        'Rule 1: Rule a',
        'Rule 2: Group GitHub tabs by repository',
      ]);
      expect(block().nextElementSibling?.getAttribute('aria-label')).toBe('Rule 1: Rule a');
    });

    it('dragging a run header onto a row moves the whole run there', async () => {
      const p = props({ ...withFinished(cfg(rule('a', 'a.com/*'))), order });
      render(Rules, p);
      await fireEvent.dragStart(block().querySelector('.handle')!);
      await fireEvent.drop(screen.getByRole('group', { name: /Group GitHub tabs by repository$/ }));
      expect(p.onChange.mock.calls[0]![0].order).toEqual(['user/a', 'github-prs/group-by-repo', ...order.slice(0, 3)]);
    });

    it("a row dropped on a run's interior lands beside the whole run, not inside it; within its own run it still reorders", async () => {
      const p = props({ ...withFinished(cfg(rule('a', 'a.com/*'))), order: ['user/a', ...order.slice(0, 3)] });
      render(Rules, p);
      await expand();
      const row = (name: RegExp) => screen.getByRole('group', { name });
      await fireEvent.dragStart(row(/Rule a$/).querySelector('.handle')!);
      await fireEvent.drop(row(/Close Meet tabs after the call ends$/));
      expect(p.onChange.mock.calls[0]![0].order).toEqual([...order.slice(0, 3), 'user/a']);
      await fireEvent.dragStart(row(/Close OAuth callback tabs$/).querySelector('.handle')!);
      await fireEvent.drop(row(/Close Meet tabs after the call ends$/));
      expect(p.onChange.mock.calls[1]![0].order).toEqual([
        'user/a',
        'finished/meet-ended',
        'finished/oauth-callback',
        'finished/redirect',
      ]);
    });
  });
});

describe('Rules: sections (M4 rule sections T4)', () => {
  const work = (rules: string[]) => [{ id: 'work', name: 'Work', rules }];
  const groups = () => screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'));
  const sectionHeader = () => screen.getByRole('button', { name: /Work \(\d rules?\)/ });

  it('a section of 2 rules starts collapsed under "Work (2 rules)"; clicking shows its rows', async () => {
    render(
      Rules,
      props({ ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*'), rule('c', 'c.com/*')), sections: work(['a', 'b']) }),
    );
    expect(sectionHeader().textContent).toContain('Work (2 rules)');
    expect(sectionHeader().getAttribute('aria-expanded')).toBe('false');
    expect(groups()[0]).toBe('Rule 1: Rule c');
    await fireEvent.click(sectionHeader());
    expect(groups().slice(0, 3)).toEqual(['Rule 1: Rule a', 'Rule 2: Rule b', 'Rule 3: Rule c']);
  });

  it('"Move section down" moves the section past the next unit', async () => {
    const p = props({
      ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*'), rule('c', 'c.com/*')),
      sections: work(['a', 'b']),
    });
    render(Rules, p);
    expect((screen.getByRole('button', { name: 'Move section up' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(screen.getByRole('button', { name: 'Move section down' }));
    expect(p.onChange.mock.calls[0]![0].order).toEqual(['user/c', 'user/a', 'user/b']);
  });

  it('a section split by order renders two fragments sharing one open state; "Move section up" gathers them', async () => {
    const c = {
      ...cfg(rule('p', 'p.com/*'), rule('a', 'a.com/*'), rule('x', 'x.com/*'), rule('b', 'b.com/*')),
      sections: work(['a', 'b']),
    };
    const p = props(c);
    render(Rules, p);
    const headers = screen.getAllByRole('button', { name: /Work \(2 rules\)/ });
    expect(headers).toHaveLength(2);
    expect(headers.map((h) => h.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
    await fireEvent.click(headers[0]!);
    expect(
      screen.getAllByRole('button', { name: /Work \(2 rules\)/ }).map((h) => h.getAttribute('aria-expanded')),
    ).toEqual(['true', 'true']);
    await fireEvent.click(screen.getAllByRole('button', { name: 'Move section up' })[0]!);
    expect(p.onChange.mock.calls[0]![0].order).toEqual(['user/p', 'user/a', 'user/b', 'user/x']);
  });

  it('a section holding a shadowed rule stays collapsible; its header counts the warning', async () => {
    send.mockReset();
    send.mockImplementation(async (r: { type: string }) =>
      r.type === 'rules.shadowed'
        ? { ok: true, data: [{ key: 'user/b', shadowedBy: 'user/a', name: 'Rule a' }] }
        : { ok: true, data: null },
    );
    render(Rules, props({ ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')), sections: work(['a', 'b']) }));
    const h = (await screen.findByRole('button', { name: /Work \(2 rules · 1 warning\)/ })) as HTMLButtonElement;
    expect(h.disabled).toBe(false);
    expect(h.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(h);
    expect(h.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('note').closest('.rule')!.getAttribute('data-key')).toBe('user/b');
    send.mockReset();
  });

  it('a row\'s "Section" select calls assignSection; recipe rows get none', async () => {
    const p = props({
      ...cfg(rule('a', 'a.com/*'), rule('x', 'x.com/*'), rule('c', 'c.com/*')),
      sections: work(['a']),
    });
    render(Rules, p);
    const row = screen.getByRole('group', { name: /Rule c$/ });
    const select = row.querySelector('select[aria-label="Section"], select') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['No section', 'Work']);
    expect(row.querySelector('button[aria-label="About Section"]')).toBeTruthy();
    await fireEvent.change(select, { target: { value: 'work' } });
    const next = p.onChange.mock.calls[0]![0] as Config;
    expect(next.sections).toEqual(work(['a', 'c']));
    expect(next.order).toEqual(['user/a', 'user/c', 'user/x']);
    expect(screen.getByRole('group', { name: /Group GitHub tabs by repository$/ }).querySelector('select')).toBeNull();
  });

  it('"New section" and "Rename section" ask for a name; "Delete section" confirms and leaves order unchanged', async () => {
    const c = { ...cfg(rule('a', 'a.com/*')), sections: work(['a']) };
    const p = props(c);
    render(Rules, p);
    const ask = vi.spyOn(window, 'prompt').mockReturnValue('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'New section' }));
    expect(p.onChange.mock.calls[0]![0].sections).toEqual([...work(['a']), { id: 'home', name: 'Home', rules: [] }]);
    await fireEvent.click(screen.getByRole('button', { name: 'Rename section' }));
    expect(p.onChange.mock.calls[1]![0].sections).toEqual([{ id: 'work', name: 'Home', rules: ['a'] }]);
    ask.mockRestore();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await fireEvent.click(screen.getByRole('button', { name: 'Delete section' }));
    expect(confirm.mock.calls[0]![0]).toBe('Delete section Work? Its rules stay, without a section.');
    expect(p.onChange.mock.calls[2]![0].sections).toEqual([]);
    expect(p.onChange.mock.calls[2]![0].order).toBe(c.order);
    confirm.mockRestore();
  });

  describe('a section holding a rule with an error stays open (#239)', () => {
    const locked = (h: HTMLButtonElement): void => {
      expect(h.disabled).toBe(true);
      expect(h.getAttribute('aria-expanded')).toBe('true');
      expect(h.title).toBe('Kept open while a rule here has an error');
    };

    it('an invalid pattern keeps the section open and its header counts the error; fixing it frees the header', async () => {
      const bad = { ...cfg(rule('a', '/(/'), rule('b', 'b.com/*')), sections: work(['a', 'b']) };
      const { rerender } = render(Rules, props(bad));
      locked(screen.getByRole('button', { name: /Work \(2 rules · 1 with errors\)/ }) as HTMLButtonElement);
      expect(screen.getByText(/invalid regex/)).toBeTruthy();
      await rerender({ config: { ...bad, rules: cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')).rules } });
      const freed = screen.getByRole('button', { name: /Work \(2 rules\)/ }) as HTMLButtonElement;
      expect(freed.disabled).toBe(false);
      expect(freed.getAttribute('aria-expanded')).toBe('true'); // fixing the rule doesn't collapse it under the user
      await fireEvent.click(freed);
      expect(freed.getAttribute('aria-expanded')).toBe('false');
    });

    it('a server error on one of its rules keeps the section open', () => {
      render(
        Rules,
        props(
          { ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')), sections: work(['a', 'b']) },
          { serverErrors: ['/rules/1/actions/0/group/color must be a color'] },
        ),
      );
      locked(screen.getByRole('button', { name: /Work \(2 rules · 1 with errors\)/ }) as HTMLButtonElement);
      expect(screen.getByText(/must be a color/)).toBeTruthy();
    });

    it('invalid YAML keeps the section open until the YAML is valid again', async () => {
      render(Rules, props({ ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*')), sections: work(['a', 'b']) }));
      await fireEvent.click(screen.getByRole('button', { name: /Work \(2 rules\)/ }));
      await fireEvent.click(screen.getAllByRole('button', { name: 'YAML' })[0]!);
      const area = screen.getByRole('textbox', { name: 'Rule YAML' }) as HTMLTextAreaElement;
      const valid = area.value;
      await fireEvent.input(area, { target: { value: 'id: [' } });
      locked(screen.getByRole('button', { name: /Work \(2 rules · 1 with errors\)/ }) as HTMLButtonElement);
      await fireEvent.input(area, { target: { value: valid } });
      const freed = screen.getByRole('button', { name: /Work \(2 rules\)/ }) as HTMLButtonElement;
      expect(freed.disabled).toBe(false);
      await fireEvent.click(freed);
      expect(freed.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('textbox', { name: 'Rule YAML' })).toBeNull();
    });

    it('a section with both an error and a warning stays locked and counts both', async () => {
      send.mockReset();
      send.mockImplementation(async (r: { type: string }) =>
        r.type === 'rules.shadowed'
          ? { ok: true, data: [{ key: 'user/b', shadowedBy: 'user/a', name: 'Rule a' }] }
          : { ok: true, data: null },
      );
      try {
        render(
          Rules,
          props({ ...cfg(rule('a', ['a.com/*', '/(/']), rule('b', 'b.com/*')), sections: work(['a', 'b']) }),
        );
        locked(
          (await screen.findByRole('button', {
            name: /Work \(2 rules · 1 with errors · 1 warning\)/,
          })) as HTMLButtonElement,
        );
      } finally {
        send.mockReset();
      }
    });

    it('a server error finds its rule by config index, not by display position', () => {
      // Config index 0 is rule a, shown second; shown first is c, outside the section.
      const c = {
        ...cfg(rule('a', 'a.com/*'), rule('b', 'b.com/*'), rule('c', 'c.com/*')),
        order: ['user/c', 'user/a', 'user/b'],
        sections: work(['a', 'b']),
      };
      render(Rules, props(c, { serverErrors: ['/rules/0/actions/0/group/color must be a color'] }));
      locked(screen.getByRole('button', { name: /Work \(2 rules · 1 with errors\)/ }) as HTMLButtonElement);
      expect(
        screen
          .getByText(/must be a color/)
          .closest('.rule')!
          .getAttribute('data-key'),
      ).toBe('user/a');
    });

    it('a section split by order locks every fragment', () => {
      const c = {
        ...cfg(rule('p', 'p.com/*'), rule('a', '/(/'), rule('x', 'x.com/*'), rule('b', 'b.com/*')),
        sections: work(['a', 'b']),
      };
      render(Rules, props(c));
      const headers = screen.getAllByRole('button', {
        name: /Work \(2 rules · 1 with errors\)/,
      }) as HTMLButtonElement[];
      expect(headers).toHaveLength(2);
      headers.forEach(locked);
    });
  });

  it('an empty section is still listed, so it can be renamed or deleted', () => {
    render(Rules, props({ ...cfg(rule('a', 'a.com/*')), sections: [{ id: 'empty', name: 'Later', rules: [] }] }));
    expect(screen.getByText('Later (0 rules)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete section' })).toBeTruthy();
  });
});
