import type { Config, GroupRule } from '../../core/types';
import type { Rule } from '../../core/lang/types';
import { asGroupRule, orderedUserRules } from '../../core/config/group-view';
import { groupRuleToRule, sanitizeRuleId, userKey } from '../../core/config/migrate';

export { orderedUserRules } from '../../core/config/group-view';

/** Index of the rule in `c.rules` (server error paths use it), or -1. */
export const ruleIndex = (c: Config, id: string): number => c.rules.findIndex((r) => r.id === id);

/**
 * Moves the user rule at display position `from` to `to` (positions in orderedUserRules). Only `order` changes:
 * the slots user keys hold in it are refilled in the new sequence; recipe keys keep their places.
 */
export function reorderRules(c: Config, from: number, to: number): Config {
  const keys = orderedUserRules(c).map((r) => userKey(r.id));
  const n = keys.length;
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return c;
  const [moved] = keys.splice(from, 1);
  keys.splice(to, 0, moved!);
  const userKeys = new Set(keys);
  const queue = [...keys];
  const order = c.order.map((k) => (userKeys.has(k) ? queue.shift()! : k));
  return { ...c, order: [...order, ...queue] };
}

export function addRule(c: Config, partial: Partial<GroupRule> = {}): Config {
  const id = sanitizeRuleId(crypto.randomUUID(), new Set(c.rules.map((r) => r.id)));
  const g: GroupRule = {
    id,
    name: 'New rule',
    enabled: true,
    match: { url: '' },
    group: { title: 'New group', color: 'blue' },
    ...partial,
  };
  const rule = groupRuleToRule(g, id);
  return { ...c, rules: [...c.rules, rule], order: [...c.order.filter((k) => k !== userKey(id)), userKey(id)] };
}

/** Applies a form patch (M1 fields) to a form-editable rule; other rules and unknown ids leave `c` unchanged. */
export function updateRule(c: Config, id: string, patch: Partial<GroupRule>): Config {
  const i = ruleIndex(c, id);
  const g = i < 0 ? null : asGroupRule(c.rules[i]!);
  if (!g) return c;
  const rules = c.rules.slice();
  rules[i] = groupRuleToRule({ ...g, ...patch, id }, id);
  return { ...c, rules };
}

export function removeRule(c: Config, id: string): Config {
  const out = { ...c, rules: c.rules.filter((r) => r.id !== id), order: c.order.filter((k) => k !== userKey(id)) };
  return c.sections
    ? {
        ...out,
        sections: c.sections.map((s) => (s.rules.includes(id) ? { ...s, rules: s.rules.filter((x) => x !== id) } : s)),
      }
    : out;
}

/** Replaces user rule `id` with `rule` (from the YAML view); a new id renames its `order` key. */
export function replaceRule(
  c: Config,
  id: string,
  rule: Rule,
): { ok: true; config: Config } | { ok: false; error: string } {
  if (rule.id !== id && c.rules.some((r) => r.id === rule.id))
    return { ok: false, error: `Another rule already has id "${rule.id}"` };
  const rules = c.rules.map((r) => (r.id === id ? rule : r));
  const order = c.order.map((k) => (k === userKey(id) ? userKey(rule.id) : k));
  const out = { ...c, rules, order };
  if (rule.id !== id && c.sections)
    out.sections = c.sections.map((s) =>
      s.rules.includes(id) ? { ...s, rules: s.rules.map((x) => (x === id ? rule.id : x)) } : s,
    );
  return { ok: true, config: out };
}
