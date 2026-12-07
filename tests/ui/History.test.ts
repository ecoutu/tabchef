// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';
import type { WhyEntry } from '../../src/core/safety/why-log';

const send = vi.fn();
vi.mock('../../src/ui/send', () => ({ send: (r: unknown) => send(r) }));
import History from '../../src/entrypoints/options/History.svelte';

const why: WhyEntry[] = [
  { tabId: 1, ruleId: 'user/b', action: 'grouped', detail: 'Moved to B by rule B', at: 1000 },
  {
    tabId: 1,
    ruleId: 'user/a',
    action: 'would-group',
    detail: 'Would move to A by rule A (dry run)',
    at: 2000,
    dryRun: true,
  },
  // #276: what set the pass off. tab-title and tab-titled read the same, so they are shown once.
  {
    tabId: 2,
    ruleId: 'user/api',
    action: 'grouped',
    detail: 'Moved to api by rule API',
    at: 3000,
    trigger: ['tab-created', 'tab-title', 'tab-titled', 'config'],
  },
  {
    tabId: 3,
    action: 'ungrouped',
    detail: 'Removed from C (no longer matches any rule)',
    at: 4000,
    trigger: ['mystery-code'],
  },
];

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async (req: { type: string }) => {
    if (req.type === 'why.all') return { ok: true, data: why };
    if (req.type === 'recent.list') return { ok: true, data: [] };
    return { ok: true, data: null };
  });
});
afterEach(() => {
  cleanup();
});

describe('History (dry run, M2 T12)', () => {
  it('marks dry-run entries with a chip and filters to them', async () => {
    render(History);
    await screen.findByText(/Moved to B/);
    expect(screen.getAllByText('dry run')).toHaveLength(1);
    await fireEvent.click(screen.getByLabelText('Dry run only'));
    expect(screen.queryByText(/Moved to B/)).toBeNull();
    expect(screen.getByText(/Would move to A/)).toBeTruthy();
  });
});

describe('History → conflict view (M2 T14)', () => {
  it('links each tab row to #/explain/<tabId>', async () => {
    render(History);
    await screen.findByText(/Moved to B/);
    const links = screen.getAllByRole('link', { name: 'Why is this tab here? (tab 1)' }) as HTMLAnchorElement[];
    expect(links).toHaveLength(2);
    expect(links[0]!.getAttribute('href')).toBe('#/explain/1');
  });
});

describe('History: what set a regrouping off (#276)', () => {
  const at = (ms: number): string => new Date(ms).toLocaleString();

  it('shows the reasons in plain words after the detail, each wording once', async () => {
    render(History);
    const line = await screen.findByText(/Moved to api/);
    expect(line.textContent).toBe(
      `Moved to api by rule API · after a tab opened, a tab's title changed, settings changed · ${at(3000)}`,
    );
    expect(document.body.textContent).not.toMatch(/tab-created|tab-titled?|config/);
  });

  it('shows a reason it has no words for as it is', async () => {
    render(History);
    expect((await screen.findByText(/Removed from C/)).textContent).toBe(
      `Removed from C (no longer matches any rule) · after mystery-code · ${at(4000)}`,
    );
  });

  it('leaves an entry without reasons as it was', async () => {
    render(History);
    expect((await screen.findByText(/Moved to B/)).textContent).toBe(`Moved to B by rule B · ${at(1000)}`);
  });
});
