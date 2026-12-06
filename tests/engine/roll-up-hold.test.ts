import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RollUpHold, ROLL_UP_HOLD_MS } from '../../src/engine/roll-up-hold';

describe('RollUpHold', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => vi.useRealTimers());

  it('holds for 3 s from the first ask; expiry calls onExpired once and the hold is not started again', async () => {
    expect(ROLL_UP_HOLD_MS).toBe(3_000);
    const onExpired = vi.fn();
    const h = new RollUpHold(onExpired);
    expect(h.held(1)).toBe(false); // the planner's read starts nothing
    expect(h.hold(1)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(h.hold(1)).toBe(true);
    expect(h.held(1)).toBe(true);
    expect(onExpired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(h.hold(1)).toBe(false);
    expect(h.held(1)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it('end drops the hold and its timer; a later ask holds afresh', async () => {
    const onExpired = vi.fn();
    const h = new RollUpHold(onExpired);
    h.hold(1);
    h.end(1);
    expect(h.held(1)).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onExpired).not.toHaveBeenCalled();
    expect(h.hold(1)).toBe(true);
  });
});
