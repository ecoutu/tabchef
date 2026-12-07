// Per-PR complexity delta (#332), report only: compares a base tree with this one and prints a Markdown table of
// function complexity sums, boundary violations (this tree's .dependency-cruiser.cjs, run on both), source lines and
// the built-in recipes' YAML size. It flags a cognitive complexity rise over COGNITIVE_FLAG, a function over THRESHOLD
// that is new or grew, and a new boundary violation. It never fails: CI appends its output to the job summary, and
// reviewers judge the numbers. The gate itself is `npm run lint` (sonarjs/cognitive-complexity, eslint-suppressions.json).
// Usage: node scripts/run-ts.mjs scripts/complexity-delta.ts <base-dir>
// The base needs .wxt/tsconfig.json and node_modules for dependency-cruiser: CI copies and links this tree's.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ESLint } from 'eslint';
import sonarjs from 'eslint-plugin-sonarjs';
import svelte from 'eslint-plugin-svelte';
import tseslint from 'typescript-eslint';
import { parse } from 'yaml';

/** eslint.config.js's limit for sonarjs/cognitive-complexity. */
export const THRESHOLD = 15;
export const COGNITIVE_FLAG = 100;
const HEAD = resolve('.');

export interface Yaml {
  recipes: number;
  rules: number;
  params: number;
  nodes: number;
  maxDepth: number;
  maxKeysPerRule: number;
  lines: number;
}
const YAML_LABELS: Record<keyof Yaml, string> = {
  recipes: 'recipes',
  rules: 'rules',
  params: 'params',
  nodes: 'nodes under rules',
  maxDepth: 'max depth of a rule',
  maxKeysPerRule: 'max keys in a rule',
  lines: 'lines',
};
export interface Metrics {
  fns: Fns;
  violations: string[];
  files: number;
  lines: number;
  yaml: Yaml;
}

const lineCount = (text: string) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

/** Size of the recipe YAML files in `dir`: rules, params, nodes under `rules`, nesting depth, keys per rule, lines. */
export function yamlMetrics(dir: string): Yaml {
  const depth = (v: unknown): number =>
    v && typeof v === 'object' ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 0;
  const nodes = (v: unknown): number =>
    v && typeof v === 'object' ? 1 + Object.values(v).reduce((a: number, x) => a + nodes(x), 0) : 1;
  const m: Yaml = { recipes: 0, rules: 0, params: 0, nodes: 0, maxDepth: 0, maxKeysPerRule: 0, lines: 0 };
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.yaml'))) {
    const text = readFileSync(join(dir, f), 'utf8');
    const r = parse(text) as { rules?: object[]; params?: object } | null;
    const rules = r?.rules ?? [];
    m.recipes += 1;
    m.rules += rules.length;
    m.params += Object.keys(r?.params ?? {}).length;
    m.nodes += nodes(rules);
    m.maxDepth = Math.max(m.maxDepth, ...rules.map(depth));
    m.maxKeysPerRule = Math.max(m.maxKeysPerRule, ...rules.map((x) => Object.keys(x).length));
    m.lines += lineCount(text);
  }
  return m;
}

export interface Cognitive {
  file: string;
  line: number;
  score: number;
}
/** Every function's cyclomatic complexity, and the cognitive complexity of those above 0, as ESLint reports them. */
export interface Fns {
  cyclomatic: number[];
  cognitive: Cognitive[];
}

/** Runs only the two complexity rules, at 0, on `root`/src (inline disables ignored). */
export async function measure(root: string): Promise<Fns> {
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    allowInlineConfig: false,
    overrideConfig: [
      { ignores: ['**/*.d.ts', '**/*.generated.*'] },
      { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
      ...svelte.configs['flat/base'],
      { files: ['**/*.svelte'], languageOptions: { parserOptions: { parser: tseslint.parser } } },
      {
        files: ['**/*.ts', '**/*.svelte'],
        plugins: { sonarjs },
        rules: { complexity: ['warn', 0], 'sonarjs/cognitive-complexity': ['warn', 0] },
      },
    ],
  });
  const fns: Fns = { cyclomatic: [], cognitive: [] };
  for (const r of await eslint.lintFiles(['src/**/*.ts', 'src/**/*.svelte'])) {
    const file = r.filePath.slice(root.length + 1);
    for (const m of r.messages) {
      if (m.fatal) throw new Error(`${file}:${m.line}: ${m.message}`);
      const n = Number(/(?:complexity of|Complexity from) (\d+)/.exec(m.message)?.[1]);
      if (m.ruleId === 'complexity') fns.cyclomatic.push(n);
      else fns.cognitive.push({ file, line: m.line, score: n });
    }
  }
  return fns;
}

/**
 * Head functions over THRESHOLD that are new or more complex than in the base. Functions have no stable identity, so
 * those of one file are paired largest first: one that shrank lets a new one of up to its old score through.
 */
export function grown(base: Cognitive[], head: Cognitive[]): (Cognitive & { was?: number })[] {
  const over = (cs: Cognitive[]) =>
    Map.groupBy(
      cs.filter((c) => c.score > THRESHOLD).sort((a, b) => b.score - a.score),
      (c) => c.file,
    );
  const was = over(base);
  return [...over(head).values()].flatMap((cs) =>
    cs.flatMap((c, i) => {
      const w = was.get(c.file)?.[i]?.score;
      return w === undefined || c.score > w ? [{ ...c, was: w }] : [];
    }),
  );
}

const sums = (f: Fns) => ({
  functions: f.cyclomatic.length,
  cyclomatic: f.cyclomatic.reduce((a, n) => a + n, 0),
  cognitive: f.cognitive.reduce((a, c) => a + c.score, 0),
  overThreshold: f.cognitive.filter((c) => c.score > THRESHOLD).length,
});

/** Boundary violations in `root`, by this tree's rules, as `rule: from → to`. */
export function violations(root: string): string[] {
  const r = spawnSync(
    join(HEAD, 'node_modules/.bin/depcruise'),
    ['src', '--config', join(HEAD, '.dependency-cruiser.cjs'), '--no-ignore-known', '-T', 'json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 },
  );
  if (!r.stdout) throw new Error(`dependency-cruiser failed in ${root}: ${r.stderr}`);
  const out = JSON.parse(r.stdout) as {
    summary: { violations: { rule: { name: string }; from: string; to: string }[] };
  };
  return out.summary.violations.map((v) => `${v.rule.name}: ${v.from} → ${v.to}`).sort();
}

export async function collect(root: string): Promise<Metrics> {
  const sources = walk(join(root, 'src')).filter(
    (p) => /\.(ts|js|mjs|svelte|css)$/.test(p) && !p.endsWith('.d.ts') && !/\.generated\./.test(p),
  );
  return {
    fns: await measure(root),
    violations: violations(root),
    files: sources.length,
    lines: sources.reduce((a, p) => a + lineCount(readFileSync(p, 'utf8')), 0),
    yaml: yamlMetrics(join(root, 'src/recipes/builtin')),
  };
}

/** The Markdown report: flags first, then one table row per metric. */
export function report(base: Metrics, head: Metrics): string {
  const [b, h] = [sums(base.fns), sums(head.fns)];
  const added = head.violations.filter((v) => !base.violations.includes(v));
  const flags = [
    ...(h.cognitive - b.cognitive > COGNITIVE_FLAG
      ? [`Cognitive complexity rose by ${h.cognitive - b.cognitive} (flag: over +${COGNITIVE_FLAG}).`]
      : []),
    ...grown(base.fns.cognitive, head.fns.cognitive).map((c) =>
      c.was === undefined
        ? `New function over cognitive ${THRESHOLD}: \`${c.file}:${c.line}\` (${c.score}).`
        : `Grew: \`${c.file}:${c.line}\`, cognitive ${c.was} → ${c.score}.`,
    ),
    ...added.map((v) => `New boundary violation: \`${v}\`.`),
  ];
  const rows: [string, number, number][] = [
    ['Functions', b.functions, h.functions],
    ['Cyclomatic complexity (sum)', b.cyclomatic, h.cyclomatic],
    ['Cognitive complexity (sum)', b.cognitive, h.cognitive],
    [`Functions over cognitive ${THRESHOLD}`, b.overThreshold, h.overThreshold],
    ['Boundary violations', base.violations.length, head.violations.length],
    ['Source files', base.files, head.files],
    ['Source lines', base.lines, head.lines],
    ...(Object.entries(YAML_LABELS) as [keyof Yaml, string][]).map(([k, label]): [string, number, number] => [
      `Recipe YAML: ${label}`,
      base.yaml[k],
      head.yaml[k],
    ]),
  ];
  const delta = (d: number) => (d > 0 ? `+${d}` : d === 0 ? '0' : `${d}`);
  return [
    '## Complexity delta',
    '',
    ...(flags.length > 0 ? flags.map((f) => `- :warning: ${f}`) : ['No flags.']),
    '',
    '| Metric | Base | Head | Delta |',
    '|---|---:|---:|---:|',
    ...rows.map(([name, x, y]) => `| ${name} | ${x} | ${y} | ${delta(y - x)} |`),
    '',
  ].join('\n');
}

export default async function main(args: string[]): Promise<number> {
  if (!args[0]) {
    console.error('usage: node scripts/run-ts.mjs scripts/complexity-delta.ts <base-dir>');
    return 0;
  }
  try {
    console.log(report(await collect(resolve(args[0])), await collect(HEAD)));
  } catch (e) {
    console.log(`## Complexity delta\n\nThe report failed: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  return 0;
}
