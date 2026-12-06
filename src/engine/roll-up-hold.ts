// Jira epic grouping (spec "Pending lookups"): a tab with no sticky membership whose candidate's root is still pending
// waits where it is (ungrouped, or in the group Chrome opened it in) for up to ROLL_UP_HOLD_MS, so it joins its epic's
// group directly instead of its own key's first. A resolver-output hold the planner honours (its `loading` predicate),
// modelled on LoadHold. Memory only.
import { TabHolds } from './tab-holds';

/** How long a tab waits for its root's lookup before it joins its own key's group. */
export const ROLL_UP_HOLD_MS = 3_000;

export class RollUpHold {
  private readonly holds: TabHolds;

  /** `onExpired`: a hold ran out with the root still pending, so the tab joins its own key (background: reconciler.schedule). */
  constructor(onExpired: () => void, now?: () => number) {
    this.holds = new TabHolds(ROLL_UP_HOLD_MS, onExpired, now);
  }

  /**
   * The resolver's `rollUp.hold`: starts the tab's hold on its first ask and arms its expiry; true while it has not
   * expired. An expired hold stays known (false) until it ends, so a tab is held once.
   */
  hold(tabId: number): boolean {
    if (!this.holds.has(tabId)) this.holds.start(tabId);
    return this.holds.held(tabId);
  }

  /** For the planner: the tab's hold has not expired. Starts nothing. */
  held(tabId: number): boolean {
    return this.holds.live(tabId);
  }

  /** The tab joined a project, or is gone (tabs.onRemoved / onReplaced): a later pending root holds it afresh. */
  end(tabId: number): void {
    this.holds.end(tabId);
  }
}
