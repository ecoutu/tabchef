import type { Config, Section } from '../../core/types';
import type { Recipe } from '../../core/lang/types';
import { sanitizeRuleId, userKey } from '../../core/config/migrate';
import { builtinRecipes } from '../../recipes/load';
import { moveBlock, ruleRows } from './rows';

// ---- M4: rule sections (display only; priority stays `order`) ----

/** The section id of each user rule id, or undefined (no section). */
export function sectionOf(c: Config): (ruleId: string) => string | undefined {
  const of = new Map<string, string>();
  for (const s of c.sections ?? []) for (const id of s.rules) if (!of.has(id)) of.set(id, s.id);
  return (ruleId) => of.get(ruleId);
}

/** A new empty section named `name` (trimmed, max 80); its id comes from the name, suffixed like rule ids. */
export function addSection(c: Config, name: string): Config {
  const n = name.trim().slice(0, 80);
  if (n === '') return c;
  const id = sanitizeRuleId(n, new Set((c.sections ?? []).map((s) => s.id)));
  return { ...c, sections: [...(c.sections ?? []), { id, name: n, rules: [] }] };
}

const withSection = (c: Config, id: string, f: (s: Section) => Section): Config =>
  c.sections?.some((s) => s.id === id) ? { ...c, sections: c.sections.map((s) => (s.id === id ? f(s) : s)) } : c;

/** Renames section `id` (trimmed, max 80). Unknown id or an empty name → `c`. */
export function renameSection(c: Config, id: string, name: string): Config {
  const n = name.trim().slice(0, 80);
  return n === '' ? c : withSection(c, id, (s) => ({ ...s, name: n }));
}

/** Deletes section `id`; its rules stay where they are, without a section (`order` is untouched). */
export function deleteSection(c: Config, id: string): Config {
  return c.sections?.some((s) => s.id === id) ? { ...c, sections: c.sections.filter((s) => s.id !== id) } : c;
}

/**
 * Puts user rule `ruleId` into section `sectionId` (leaving any other): the section's rules are gathered into one
 * block at its first rule's place (gatherBlock) and the rule moves to the block's end. A section with no rules yet
 * leaves it in place. `null` only
 * removes membership. Unknown rule or section → `c`.
 */
export function assignSection(
  c: Config,
  ruleId: string,
  sectionId: string | null,
  builtins: Record<string, Recipe> = builtinRecipes(),
): Config {
  if (!c.rules.some((r) => r.id === ruleId) || (sectionId !== null && !c.sections?.some((s) => s.id === sectionId)))
    return c;
  if (sectionOf(c)(ruleId) === (sectionId ?? undefined)) return c;
  const sections = (c.sections ?? []).map((s) => {
    const rules = s.rules.filter((x) => x !== ruleId);
    return s.id === sectionId
      ? { ...s, rules: [...rules, ruleId] }
      : rules.length === s.rules.length
        ? s
        : { ...s, rules };
  });
  const out = { ...c, sections };
  if (sectionId === null) return out;
  const key = userKey(ruleId);
  const members = sections
    .find((s) => s.id === sectionId)!
    .rules.filter((x) => x !== ruleId)
    .map(userKey);
  const gathered = gatherBlock(out, members, builtins);
  const shown = ruleRows(gathered, builtins).map((r) => r.key);
  const last = shown.reduce((at, k, i) => (members.includes(k) ? i : at), -1);
  if (last < 0) return gathered;
  return moveBlock(gathered, [key], shown.slice(last + 1).find((k) => k !== key) ?? null, builtins);
}

/** moveBlock of `keys` to the place of the first of them that is shown: a split block becomes one, where it starts. */
export function gatherBlock(c: Config, keys: string[], builtins: Record<string, Recipe> = builtinRecipes()): Config {
  const set = new Set(keys);
  const shown = ruleRows(c, builtins).map((r) => r.key);
  const first = shown.findIndex((k) => set.has(k));
  if (first < 0) return c;
  return moveBlock(c, keys, shown.slice(first).find((k) => !set.has(k)) ?? null, builtins);
}
