import { isMap, isScalar, isSeq, LineCounter, parseDocument, stringify, type Node as YamlNode } from 'yaml';
import type { Rule } from '../../core/lang/types';
import { validateRule } from '../../core/lang/schema';
import { userRuleProblems } from '../../core/config/rule-problems';

// ---- M2 T15: YAML view ----

/** The YAML text of a rule (the YAML view). */
export function ruleToYaml(r: Rule): string {
  return stringify(r, { lineWidth: 0 });
}

export type YamlRuleResult = { ok: true; rule: Rule } | { ok: false; errors: { line: number; message: string }[] };

const unescapePointer = (s: string): string => s.replace(/~1/g, '/').replace(/~0/g, '~');

/** Line of the deepest node along a JSON pointer (map keys point at the key's line). */
function lineOfPath(doc: ReturnType<typeof parseDocument>, segs: string[], lc: LineCounter): number {
  const lineOf = (n: YamlNode | null | undefined): number | undefined =>
    n?.range ? lc.linePos(n.range[0]).line : undefined;
  let node: unknown = doc.contents;
  let line = lineOf(doc.contents as YamlNode) ?? 1;
  for (const seg of segs) {
    if (isMap(node)) {
      const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === seg);
      if (!pair) break;
      line = lineOf(pair.key as YamlNode) ?? line;
      node = pair.value;
    } else if (isSeq(node)) {
      const item = node.items[Number(seg)] as YamlNode | undefined;
      if (!/^\d+$/.test(seg) || !item) break;
      line = lineOf(item) ?? line;
      node = item;
    } else break;
  }
  return line;
}

/**
 * Parses the YAML view: syntax errors, then validateRule (schema, then the pattern / regex / duration / template
 * post-checks), then the user-rule-only checks (userRuleProblems). Each error carries the line of the node its path names; an unknown key points at that key.
 */
export function yamlToRule(s: string): YamlRuleResult {
  const lc = new LineCounter();
  const doc = parseDocument(s, { lineCounter: lc, prettyErrors: false, uniqueKeys: true });
  if (doc.errors.length) {
    return {
      ok: false,
      errors: doc.errors.map((e) => ({ line: lc.linePos(e.pos[0]).line, message: e.message.split('\n')[0]! })),
    };
  }
  if (!isMap(doc.contents))
    return {
      ok: false,
      errors: [{ line: 1, message: 'A rule must be a mapping (id, name, enabled, match, actions)' }],
    };
  const r = validateRule(doc.toJS({ maxAliasCount: 100 }));
  const user = r.ok ? userRuleProblems(r.rule) : []; // EG-R20: a user rule never carries rollUp
  const v = r.ok && user.length ? { ok: false as const, errors: user } : r;
  if (v.ok) return { ok: true, rule: v.rule };
  return {
    ok: false,
    errors: v.errors.map((p) => {
      const segs = p.path
        .split('/')
        .slice(1)
        .filter((x) => x !== '')
        .map(unescapePointer);
      const extra = /additional propert(?:y|ies): (\S+)/.exec(p.message)?.[1];
      const at = p.path === '/' || p.path === '' ? '' : `${p.path.slice(1)}: `;
      return { line: lineOfPath(doc, extra ? [...segs, extra] : segs, lc), message: `${at}${p.message}` };
    }),
  };
}
