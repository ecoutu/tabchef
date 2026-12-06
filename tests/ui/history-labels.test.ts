// @vitest-environment jsdom
// #40 (subset, M4 T9): History names project closes in plain words, not the raw reason / action codes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { WhyEntry } from '../../src/core/safety/why-log';
import { MORE_TRIGGERS } from '../../src/engine/reconciler';
import type { RecentlyClosedItem } from '../../src/core/safety/recently-closed';

const send = vi.fn();
vi.mock('../../src/ui/send', () => ({ send: (r: unknown) => send(r) }));
import History from '../../src/entrypoints/options/History.svelte';
import { actionLabel, reasonLabel, triggerLabel, triggersLabel } from '../../src/ui/history-labels';

const why: WhyEntry[] = [{ tabId: 4, action: 'project-leave', detail: 'Removed from ABC-1 manually', at: 1000 }];
const recent: RecentlyClosedItem[] = [{ id: 'rc1', url: 'https://a.example/', title: 'A', windowId: 1, reason: 'project-closed', at: 1000 }];

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async (req: { type: string }) => {
    if (req.type === 'why.all') return { ok: true, data: why };
    if (req.type === 'recent.list') return { ok: true, data: recent };
    return { ok: true, data: null };
  });
});
afterEach(() => { cleanup(); });

describe('history labels (#40)', () => {
  it('maps the two project codes to plain words and leaves the rest as they are', () => {
    expect(reasonLabel('project-closed')).toBe('closed with its project');
    expect(actionLabel('project-leave')).toBe('removed from its project');
    expect(actionLabel('project-merge')).toBe("joined its epic's project");
    expect(actionLabel('project-unmerge')).toBe('restored from a merge');
    expect(reasonLabel('rule')).toBe('rule');
    expect(actionLabel('grouped')).toBe('grouped');
  });

  it('Recently closed and the Why log show them, never the raw codes', async () => {
    render(History);
    expect((await screen.findByText(/closed with its project/)).textContent).not.toContain('project-closed');
    expect(screen.getByText(/removed from its project/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/project-closed|project-leave/);
  });

  it('says what set a regrouping off in plain words (#276)', () => {
    expect(triggerLabel('tab-created')).toBe('a tab opened');
    expect(triggerLabel('config')).toBe('settings changed');
    expect(triggerLabel('sourceUpdated')).toBe('a connection got new data');
    expect(triggerLabel('rollup-hold')).toBe('an epic lookup timed out');
    expect(triggerLabel('nope')).toBe('nope');
    expect(triggerLabel('constructor')).toBe('constructor');
    expect(triggersLabel(['tab-created', 'config'])).toBe('after a tab opened, settings changed');
    // Codes that read the same are listed once, where the first one stood.
    expect(triggersLabel(['tab-moved', 'config', 'tab-attached', 'after-drag'])).toBe('after a tab moved, settings changed, a drag ended');
    expect(triggersLabel(['nope'])).toBe('after nope');
    expect(triggersLabel([])).toBe('');
    expect(triggersLabel(undefined)).toBe('');
  });

  it('has words for every reason the engine schedules a pass with (#276)', () => {
    const codes = ['tab-created', 'tab-updated', 'tab-title', 'tab-titled', 'tab-loaded', 'tab-removed', 'tab-moved', 'tab-attached',
      'group-updated', 'group-removed', 'window-created', 'startup', 'installed', 'config', 'permissions', 'pageFacts', 'pageFacts-hold',
      'load-hold', 'rollup-hold', 'sourceUpdated', 'age', 'after-drag', 'after-drag-fallback', 'project', 'resume', 'undo', MORE_TRIGGERS];
    for (const code of codes) {
      expect(triggerLabel(code), code).not.toBe(code);
      expect(triggerLabel(code).trim(), code).not.toBe('');
    }
    expect(triggersLabel(['tab-created', 'config', MORE_TRIGGERS])).toBe('after a tab opened, settings changed, and other events');
  });
});
