// The rule up front (docs/launch.md): one small rule shown everywhere Tabchef is presented. The README, the launch
// copy and the store description show it as text; store screenshot 1 and both promo tiles render it from the store's
// demo rule (store/demo.ts GROUP_RULES[0]). They must all be the same rule, and it must be a rule Tabchef accepts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { compileProgram } from '../../src/core/lang/compile';
import { defaultConfig } from '../../src/core/config/defaults';
import { groupRuleToRule } from '../../src/core/config/migrate';
import type { Rule } from '../../src/core/lang/types';
import { builtinRecipes } from '../../src/recipes/load';
import { marqueeRule, smallTileRule } from '../../store/art';
import { GROUP_RULES } from '../../store/demo';

const ROOT = join(__dirname, '../..');
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

/** The first ```yaml block after `after` in `md`, parsed. */
function yamlBlock(md: string, after = ''): unknown {
  const m = /^```yaml\n([\s\S]*?)^```$/m.exec(md.slice(md.indexOf(after)));
  if (!m) throw new Error(`no yaml block after "${after}"`);
  return parse(m[1]!) as unknown;
}

const demo = GROUP_RULES[0]!;
/** The demo rule as the Rules page shows it (screenshot 1): the store's capture saves it through the e2e helper's shape. */
const shown: Rule = groupRuleToRule({
  id: demo.id,
  name: demo.title,
  enabled: true,
  match: { url: demo.url },
  group: { title: demo.title, color: demo.color },
});
const excerpt = { match: shown.match, actions: shown.actions };

describe('the rule up front', () => {
  it('is the rule screenshot 1 shows, in the README and the launch copy', () => {
    expect(yamlBlock(read('README.md'))).toEqual(shown);
    expect(yamlBlock(read('docs/launch.md'), '## The rule up front')).toEqual(shown);
  });

  it('compiles as a rule of your own', () => {
    const config = { ...defaultConfig(), rules: [shown], order: [`user/${shown.id}`] };
    const { program, errors } = compileProgram(config, builtinRecipes());
    expect(errors).toEqual([]);
    expect(program.rules.some((r) => r.key === `user/${shown.id}`)).toBe(true);
  });

  it('is the excerpt the marquee and small tiles render', () => {
    expect(parse(marqueeRule(demo))).toEqual(excerpt);
    expect(smallTileRule(demo).split('\n')).toHaveLength(2);
    expect(parse(smallTileRule(demo))).toEqual(excerpt);
  });

  it("is the small tile's two lines that the launch copy quotes", () => {
    const launch = read('docs/launch.md');
    const section = launch.slice(
      launch.indexOf('## The rule up front'),
      launch.indexOf('\n## ', launch.indexOf('## The rule up front') + 3),
    );
    for (const line of smallTileRule(demo).split('\n')) expect(section).toContain(`\`${line}\``);
  });

  it('cannot be shown on the small tile when a value would change the rule', () => {
    expect(() => smallTileRule({ ...demo, url: 'github.com/acme/{api,web}*' })).toThrow(/small tile/);
    expect(() => smallTileRule({ ...demo, title: 'api, web' })).toThrow(/small tile/);
  });

  it('opens the store description, and the social posts and Show HN text show its excerpt', () => {
    const listing = read('docs/store/listing.md');
    const description = listing.slice(listing.indexOf('Tabchef manages your tabs'));
    const lines = marqueeRule(demo).split('\n');
    const at = (text: string, indent = '') => {
      const i = text.indexOf(`${indent}${lines[0]}\n`);
      expect(i, `the excerpt is missing from:\n${text.slice(0, 200)}`).toBeGreaterThanOrEqual(0);
      return text
        .slice(i)
        .split('\n')
        .slice(0, lines.length)
        .map((l) => l.slice(indent.length));
    };
    expect(at(description)).toEqual(lines);
    const launch = read('docs/launch.md');
    const section = (h: string) =>
      launch.slice(launch.indexOf(`## ${h}`), launch.indexOf('\n## ', launch.indexOf(`## ${h}`) + 3));
    expect(at(section('Social post'))).toEqual(lines);
    expect(at(section('Longer social post'))).toEqual(lines);
    // HN shows lines indented by two spaces as code.
    expect(at(section('Show HN text'), '  ')).toEqual(lines);
  });
});
