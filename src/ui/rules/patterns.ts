import type { Config, GroupRule, TabSnap } from '../../core/types';
import type { Cond, Rule } from '../../core/lang/types';
import { compilePattern, compileTextPattern, type Matcher } from '../../core/match/pattern';

/** JSON pointers (under /rules/<i>) of the form's group and dedupe actions of a rule. */
export function actionPaths(r: Rule): { group: string; dedupe: string } {
  const g = r.actions.findIndex((a) => 'group' in a);
  const d = r.actions.findIndex((a) => 'dedupe' in a);
  return { group: `actions/${g < 0 ? 0 : g}/group`, dedupe: `actions/${d < 0 ? r.actions.length : d}/dedupe` };
}

const patterns = (rule: GroupRule): string[] => (Array.isArray(rule.match.url) ? rule.match.url : [rule.match.url]);

/**
 * The open tabs `rule` matches, with `title` ('' = none) as the rule's title pattern. As in the engine (cond.ts): a
 * URL of '' is no URL condition (any URL, the form's "none"), but an empty URL list matches nothing; a loading tab is
 * matched by its pending URL; a rule with neither condition matches nothing. A pattern that does not compile matches
 * nothing.
 */
export function previewMatches(rule: GroupRule, tabs: TabSnap[], title = ''): TabSnap[] {
  const anyUrl = rule.match.url === '';
  if (anyUrl && title === '') return [];
  const matchers = patterns(rule)
    .filter((p) => p !== '')
    .flatMap((p) => {
      try {
        return [compilePattern(p)];
      } catch {
        return [];
      }
    });
  let titleMatcher: Matcher | undefined;
  try {
    titleMatcher = title === '' ? undefined : compileTextPattern(title);
  } catch {
    return [];
  }
  return tabs.filter(
    (t) =>
      (anyUrl || matchers.some((m) => m(t.pendingUrl ?? t.url) !== null)) &&
      (!titleMatcher || titleMatcher(t.title) !== null),
  );
}

/** Error message for a pattern that does not compile, else undefined. */
export function patternError(p: string): string | undefined {
  try {
    compilePattern(p);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export interface PathError {
  path: string;
  message: string;
}

/** Client-side pattern errors for every pattern field, keyed by JSON path. */
export function configPatternErrors(c: Config): PathError[] {
  const out: PathError[] = [];
  const check = (path: string, p: string): void => {
    const m = patternError(p);
    if (m) out.push({ path, message: m });
  };
  const checkText = (path: string, p: string): void => {
    try {
      compileTextPattern(p);
    } catch (e) {
      out.push({ path, message: e instanceof Error ? e.message : String(e) });
    }
  };
  const walk = (m: Cond, path: string): void => {
    if ('url' in m) {
      if (Array.isArray(m.url)) m.url.forEach((p, j) => check(`${path}/url/${j}`, p));
      else check(`${path}/url`, m.url);
    } else if ('title' in m) checkText(`${path}/title`, m.title);
    else if ('all' in m) m.all.forEach((x, j) => walk(x, `${path}/all/${j}`));
    else if ('any' in m) m.any.forEach((x, j) => walk(x, `${path}/any/${j}`));
    else if ('not' in m) walk(m.not, `${path}/not`);
    else if ('opener' in m) walk(m.opener, `${path}/opener`);
  };
  c.rules.forEach((r, i) => walk(r.match, `/rules/${i}/match`));
  c.dedupe.allowDuplicates.forEach((p, i) => check(`/dedupe/allowDuplicates/${i}`, p));
  c.dedupe.alwaysSwitchSites.forEach((p, i) => check(`/dedupe/alwaysSwitchSites/${i}`, p));
  for (const field of ['fragmentOverrides', 'titleOverrides'] as const) {
    c.dedupe[field].forEach((e, i) => {
      if (e.pattern === '') out.push({ path: `/dedupe/${field}/${i}/pattern`, message: 'must not be empty' });
      else check(`/dedupe/${field}/${i}/pattern`, e.pattern);
    });
  }
  return out;
}

/**
 * Server errors look like "/rules/2/actions/0/group/color must be ...".
 * Exact path -> the message; deeper path -> "rest message".
 */
export function errorsForPath(errors: string[], path: string): string[] {
  const out: string[] = [];
  for (const e of errors) {
    const sp = e.indexOf(' ');
    const p = sp < 0 ? e : e.slice(0, sp);
    const msg = sp < 0 ? '' : e.slice(sp + 1);
    if (p === path) out.push(msg);
    else if (p.startsWith(`${path}/`)) out.push(`${p.slice(path.length + 1)} ${msg}`);
  }
  return out;
}

/**
 * #244: the errors of a failed Save (`errors`, checked against `checked`) that still apply to `current`, the draft
 * being edited since. A rule's errors follow the rule (by id) to its current index, and go once it is edited or
 * deleted; an error elsewhere (`/dedupe/...`) goes once that part of the config changes. Errors without a path stay.
 */
export function liveErrors(errors: string[], checked: Config, current: Config): string[] {
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const out: string[] = [];
  for (const e of errors) {
    const sp = e.indexOf(' ');
    const path = sp < 0 ? e : e.slice(0, sp);
    const [top, index] = path.split('/').slice(1);
    if (!path.startsWith('/') || top === undefined || !(top in checked)) {
      out.push(e);
      continue;
    }
    if (top === 'rules' && index !== undefined && /^\d+$/.test(index)) {
      const rule = checked.rules[Number(index)];
      // A rule whose id isn't unique (the error may be that) can't be followed: its error stays as it is.
      if (!rule || checked.rules.findIndex((r) => r.id === rule.id) !== Number(index)) {
        out.push(e);
        continue;
      }
      const now = current.rules.findIndex((r) => r.id === rule.id);
      if (now >= 0 && same(current.rules[now], rule)) out.push(`/rules/${now}${e.slice(`/rules/${index}`.length)}`);
      continue;
    }
    if (same(current[top as keyof Config], checked[top as keyof Config])) out.push(e);
  }
  return out;
}

const FIELD_PATH = new RegExp(
  '^/(rules/\\d+/(name|enabled|dryRun|match/(all/0/)?url(/\\d+)?|match/(all/1/)?title|actions/\\d+/group/(title|color|collapsed|sortGroups|strict|merge)' +
    '|actions/\\d+/dedupe(/mode)?|actions/\\d+/close(/(after|mode))?)' +
    '|dedupe/(mode|scope|stripFragment|ignoreTrailingSlash|followFragment|includeIncognito|matchTitle|(stripParams|allowDuplicates|alwaysSwitchSites)(/\\d+)?' +
    '|(fragmentOverrides|titleOverrides)(/\\d+(/(pattern|keepFragment|matchTitle))?)?))$',
);

/** Server errors that no form field displays inline (shown in the summary instead). */
export function unclaimedErrors(errors: string[]): string[] {
  return errors.filter((e) => {
    const sp = e.indexOf(' ');
    return !FIELD_PATH.test(sp < 0 ? e : e.slice(0, sp));
  });
}

// ---- M2 T15: editor hints ----

/** URL patterns anywhere in a rule's match (for editor hints). */
export function ruleUrlPatterns(r: Rule): string[] {
  const out: string[] = [];
  const walk = (c: Cond): void => {
    if ('url' in c) out.push(...(Array.isArray(c.url) ? c.url : [c.url]));
    else if ('all' in c) c.all.forEach(walk);
    else if ('any' in c) c.any.forEach(walk);
    else if ('not' in c) walk(c.not);
    else if ('opener' in c) walk(c.opener);
  };
  walk(r.match);
  return out;
}

/**
 * Editor hints (not errors) for a URL glob: a pattern ending in a param or literal path segment matches only that
 * exact path (T15/T16 follow-up), and a `*` inside the host also matches look-alike hosts (R32: kept for
 * compatibility, so warned about, not refused). Regex patterns get none.
 */
export function patternHints(p: string): string[] {
  if (p.startsWith('/') || p === '') return [];
  const out: string[] = [];
  const rest = p.replace(/^[a-z*]+:\/\//i, '');
  const slash = rest.search(/[/?#]/);
  const host = slash < 0 ? rest : rest.slice(0, slash);
  const sub = host.startsWith('*.') ? 2 : 0;
  const star = host.indexOf('*', sub);
  if (rest[slash] === '/' && !/[*/]$/.test(rest) && !/[?#]/.test(rest))
    out.push('matches only exactly this path; add * to include deeper pages');
  const lit = star > sub ? host.slice(sub, star) : '';
  if (lit !== '') {
    const name = lit.replace(/\.$/, '');
    out.push(
      `also matches look-alike hosts such as ${name}.evil.com${lit.endsWith('.') ? '' : `; use ${lit}/* to match only ${lit}`}`,
    );
  }
  return out;
}
