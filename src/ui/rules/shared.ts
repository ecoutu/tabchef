import type { Config } from '../../core/types';

// Helpers that more than one module of the Rules page model uses.

export const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** `order` with every shown key in it: the existing entries, then the shown keys it lacks (in display order). */
export function fullOrder(c: Config, shown: string[]): string[] {
  const have = new Set(c.order);
  return [...c.order, ...shown.filter((k) => !have.has(k))];
}
