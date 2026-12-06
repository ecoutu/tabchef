// The worker's core wiring (core.ts): what it hands the reconciler. Its parts are tested on their own; this checks
// their composition, which no unit test of a part can see.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { TabSnap } from '../../../src/core/types';
import type { ReconcilerOptions } from '../../../src/engine/reconciler';
import type { ProjectService } from '../../../src/engine/projects';
import { setupCore } from '../../../src/entrypoints/background/core';
import { lateBound } from '../../../src/entrypoints/background/late';
import type { LateServices } from '../../../src/entrypoints/background/services';

// The options setupCore builds the reconciler with (the real reconciler keeps them private).
const built = vi.hoisted(() => ({ opts: undefined as ReconcilerOptions | undefined }));
vi.mock('../../../src/engine/reconciler', () => ({
  Reconciler: class {
    constructor(_port: unknown, _getProgram: unknown, opts: ReconcilerOptions) { built.opts = opts; }
    schedule(): void {}
    liveState(): Promise<undefined> { return Promise.resolve(undefined); }
  },
}));

const tab = (id: number, over: Partial<TabSnap> = {}): TabSnap => ({
  id, windowId: 1, index: 0, url: 'https://acme.atlassian.net/browse/ABC-8', title: 'ABC-8', pinned: false, groupId: -1,
  incognito: false, discarded: false, active: false, audible: false, status: 'complete', ...over,
});

describe('setupCore: the planner hold', () => {
  beforeEach(() => { fakeBrowser.reset(); built.opts = undefined; });

  it('holds a tab whose epic is being looked up (rollUpHeld), so no other group rule takes it meanwhile', () => {
    const late = lateBound<LateServices>('background service');
    setupCore(late);
    late.projects = { rollUpHeld: (id: number) => id === 8 } as unknown as ProjectService;
    const loading = built.opts?.loading;
    expect(loading).toBeTypeOf('function');
    expect(loading!(tab(8))).toBe(true); // loaded, but its epic's lookup is pending
    expect(loading!(tab(9))).toBe(false); // loaded, nothing pending
    expect(loading!(tab(10, { status: 'loading' }))).toBe(true); // still loading (LoadHold)
  });
});
