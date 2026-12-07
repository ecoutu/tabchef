import type { Config } from '../core/types';

/** Identifies a stored config's content (FNV-1a over its JSON); used for optimistic concurrency. */
export function configRev(c: Config): string {
  const j = JSON.stringify(c);
  let h = 0x811c9dc5;
  for (let i = 0; i < j.length; i++) {
    h ^= j.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}-${j.length}`;
}
