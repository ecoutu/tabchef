import type { Config, DedupeMode, GroupRule } from '../../core/types';
import type { CloseMode, Cond, GroupAction, Rule } from '../../core/lang/types';
import { asGroupRule } from '../../core/config/group-view';
import { COLORS } from '../../core/config/schema';
import { ruleIndex } from './crud';
import { own } from './shared';

/** The form view of a rule, or null when the form cannot edit it. */
export const formRule = (r: Rule): GroupRule | null => asGroupRule(r);

// ---- M2 T15: the rule form ----

/**
 * What the rule form edits. `url` '' / `title` '' = no such condition (`url` [] is a URL condition that matches no tab);
 * a null action = the rule has none.
 */
export interface RuleForm {
  name: string;
  enabled: boolean;
  dryRun: boolean;
  url: string | string[];
  title: string;
  group: GroupAction | null;
  dedupe: DedupeMode | null;
  close: { after?: string; mode?: CloseMode } | null;
}

const FORM_RULE_KEYS = new Set(['id', 'name', 'enabled', 'dryRun', 'match', 'actions']);
const FORM_GROUP_KEYS = new Set(['title', 'color', 'collapsed', 'sortGroups', 'strict', 'merge']);
const keysIn = (o: object, allowed: Set<string>): boolean => Object.keys(o).every((k) => allowed.has(k));
const keysAre = (o: object, ...keys: string[]): boolean =>
  Object.keys(o).length === keys.length && keys.every((k) => own(o, k));

function matchForm(m: Cond): { url: string | string[]; title: string } | null {
  if (keysAre(m, 'url')) return { url: (m as { url: string | string[] }).url, title: '' };
  if (keysAre(m, 'title')) return { url: '', title: (m as { title: string }).title };
  if (keysAre(m, 'all')) {
    const all = (m as { all: Cond[] }).all;
    if (all.length === 2 && keysAre(all[0]!, 'url') && keysAre(all[1]!, 'title')) {
      return { url: (all[0] as { url: string | string[] }).url, title: (all[1] as { title: string }).title };
    }
  }
  return null;
}

/**
 * The form view of a rule, or null when the form cannot show all of it: a match other than url, title or
 * all[url, title]; more than one action of a kind; showInView; a templated color or anchors; dedupe options other
 * than mode; close options other than after/mode; trigger, extract or needs.
 */
export function ruleForm(r: Rule): RuleForm | null {
  if (!keysIn(r, FORM_RULE_KEYS)) return null;
  const m = matchForm(r.match);
  if (!m) return null;
  const f: RuleForm = {
    name: r.name,
    enabled: r.enabled,
    dryRun: r.dryRun === true,
    ...m,
    group: null,
    dedupe: null,
    close: null,
  };
  for (const a of r.actions) {
    if ('group' in a) {
      if (f.group || !keysIn(a.group, FORM_GROUP_KEYS) || !COLORS.has(a.group.color)) return null;
      f.group = a.group;
    } else if ('dedupe' in a) {
      if (f.dedupe || !keysAre(a.dedupe, 'mode') || a.dedupe.mode === undefined) return null;
      f.dedupe = a.dedupe.mode;
    } else if ('close' in a) {
      if (f.close || !keysIn(a.close, new Set(['after', 'mode']))) return null;
      f.close = a.close;
    } else return null;
  }
  return f;
}

/**
 * `r` with the form values: match rebuilt; actions replaced in place, removed, or appended (group, dedupe, close). Only
 * a URL of '' is no URL condition: an empty URL list (from YAML) matches no tab, so it is kept, not dropped (#240).
 */
export function applyRuleForm(r: Rule, f: RuleForm): Rule {
  const match: Cond =
    f.title === '' ? { url: f.url } : f.url === '' ? { title: f.title } : { all: [{ url: f.url }, { title: f.title }] };
  const actions: Rule['actions'] = [];
  const seen = new Set<string>();
  for (const a of r.actions) {
    if ('group' in a) {
      seen.add('group');
      if (f.group) actions.push({ group: f.group });
    } else if ('dedupe' in a) {
      seen.add('dedupe');
      if (f.dedupe) actions.push({ dedupe: { mode: f.dedupe } });
    } else if ('close' in a) {
      seen.add('close');
      if (f.close) actions.push({ close: f.close });
    } else actions.push(a);
  }
  if (f.group && !seen.has('group')) actions.push({ group: f.group });
  if (f.dedupe && !seen.has('dedupe')) actions.push({ dedupe: { mode: f.dedupe } });
  if (f.close && !seen.has('close')) actions.push({ close: f.close });
  return { id: r.id, name: f.name, enabled: f.enabled, ...(f.dryRun && { dryRun: true }), match, actions };
}

/** Applies a form patch to user rule `id`; rules the form cannot show and unknown ids leave `c` unchanged. */
export function patchRuleForm(c: Config, id: string, patch: Partial<RuleForm>): Config {
  const i = ruleIndex(c, id);
  const f = i < 0 ? null : ruleForm(c.rules[i]!);
  if (!f) return c;
  const rules = c.rules.slice();
  rules[i] = applyRuleForm(c.rules[i]!, { ...f, ...patch });
  return { ...c, rules };
}

// ---- M2 T15: read-only summary ----

const list = (x: string | string[]): string => (Array.isArray(x) ? x.join(', ') : x);

/** A `field` condition's value: `{ago: d}` reads "d ago". */
const valueText = (v: unknown): string =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && 'ago' in v
    ? `${String((v as { ago: unknown }).ago)} ago`
    : JSON.stringify(v);

function condText(c: Cond): string {
  if ('url' in c) return `url ${list(c.url)}`;
  if ('title' in c) return `title ${c.title}`;
  if ('all' in c) return `all of (${c.all.map(condText).join('; ')})`;
  if ('any' in c) return `any of (${c.any.map(condText).join('; ')})`;
  if ('not' in c) return `not (${condText(c.not)})`;
  if ('opener' in c) return `opened from (${condText(c.opener)})`;
  if ('group' in c) return `in group ${c.group}`;
  if ('pinned' in c) return c.pinned ? 'pinned' : 'not pinned';
  if ('audible' in c) return c.audible ? 'playing audio' : 'not playing audio';
  if ('age' in c) return `age${c.age.gt ? ` over ${c.age.gt}` : ''}${c.age.lt ? ` under ${c.age.lt}` : ''}`;
  if ('pageText' in c)
    return `page text ${(Array.isArray(c.pageText) ? c.pageText : [c.pageText]).map((t) => `"${t}"`).join(', ')}`;
  if ('field' in c) return `${c.field.field} ${c.field.op} ${valueText(c.field.value)}`;
  return JSON.stringify(c);
}

/** One line per part of a rule, for rules the form cannot show (and locked recipe rows). */
export function ruleSummary(r: Rule): string[] {
  const out = [`Match: ${condText(r.match)}`];
  if (r.trigger) out.push(`Runs on: ${r.trigger.on.join(', ')}${r.trigger.every ? ` every ${r.trigger.every}` : ''}`);
  if (r.source) out.push(`Source: ${r.source.query} via the ${r.source.connection} connection`);
  if (r.extract) out.push(`Extracts: ${Object.keys(r.extract).join(', ')}`);
  for (const a of r.actions) {
    if ('group' in a)
      out.push(
        `Group into "${a.group.title}" (${a.group.color})${a.group.anchors?.length ? ` with ${a.group.anchors.length} anchor tabs` : ''}`,
      );
    else if ('dedupe' in a) out.push(`De-duplicate${a.dedupe.mode ? `: ${a.dedupe.mode}` : ''}`);
    else if ('close' in a)
      out.push(`Close${a.close.after ? ` after ${a.close.after}` : ''}${a.close.mode ? ` (${a.close.mode})` : ''}`);
    else if ('showInView' in a) out.push(`Show in view ${a.showInView.view}`);
    else if ('assignProject' in a) {
      const or = a.assignProject.fallbackKey !== undefined ? `, else ${a.assignProject.fallbackKey}` : '';
      out.push(
        `Assign to project ${a.assignProject.key}${or}${a.assignProject.create ? ' (create it if missing)' : ''}`,
      );
    } else out.push(JSON.stringify(a));
  }
  if (r.dryRun) out.push('Dry run: logged only');
  return out;
}
