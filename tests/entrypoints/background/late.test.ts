// The late-binding registry of the worker's wiring (#274): a service read before it is built fails with its name.
import { describe, expect, it } from 'vitest';
import { lateBound } from '../../../src/entrypoints/background/late';

interface Services {
  safety: { isPaused: () => boolean };
  scheduleBadge: () => void;
}

describe('lateBound', () => {
  it('throws an error naming the service when it is read before it is built', () => {
    const late = lateBound<Services>('background service');
    expect(() => late.safety).toThrow('[tabchef] background service "safety" was read before it was built');
    // As the wiring uses it: the closure is created early and only fails if it runs early.
    const isPaused = () => late.safety.isPaused();
    expect(isPaused).toThrow(/"safety" was read before it was built/);
  });

  it('returns the service once it is built, also to closures created before', () => {
    const late = lateBound<Services>('background service');
    const isPaused = () => late.safety.isPaused();
    const safety = { isPaused: () => true };
    late.safety = safety;
    expect(late.safety).toBe(safety);
    expect(isPaused()).toBe(true);
    expect(() => late.scheduleBadge).toThrow(/"scheduleBadge" was read before it was built/); // the others stay unbuilt
  });

  it('refuses to build a service twice', () => {
    const late = lateBound<Services>('background service');
    late.scheduleBadge = () => {};
    expect(() => {
      late.scheduleBadge = () => {};
    }).toThrow('[tabchef] background service "scheduleBadge" was built twice');
  });
});
