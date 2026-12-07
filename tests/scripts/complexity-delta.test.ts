import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import main, {
  COGNITIVE_FLAG,
  measure,
  report,
  THRESHOLD,
  violations,
  yamlMetrics,
  type Fns,
  type Metrics,
} from '../../scripts/complexity-delta';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fns = (...cognitive: number[]): Fns => ({
  cyclomatic: cognitive.map(() => 1),
  cognitive: cognitive.map((score, i) => ({ file: 'src/a.ts', line: i + 1, score })),
});
const YAML = { recipes: 1, rules: 1, params: 0, nodes: 3, maxDepth: 1, maxKeysPerRule: 2, lines: 5 };
const metrics = (over: Partial<Metrics> = {}): Metrics => ({
  fns: fns(2),
  violations: [],
  files: 1,
  lines: 10,
  yaml: YAML,
  ...over,
});

describe('complexity delta report', () => {
  it('has no flags and zero deltas for an unchanged tree', () => {
    const r = report(metrics(), metrics());
    expect(r).toContain('No flags.');
    expect(r).toContain('| Cognitive complexity (sum) | 2 | 2 | 0 |');
  });
  it('flags a cognitive rise over the limit, a new or grown function over the threshold, and a new violation', () => {
    const base = metrics({ fns: fns(THRESHOLD + 1), violations: ['core-pure: src/core/a.ts → src/engine/b.ts'] });
    const head = metrics({
      fns: fns(THRESHOLD + 2, COGNITIVE_FLAG + 1),
      violations: ['core-pure: src/core/a.ts → src/engine/b.ts', 'core-pure: src/core/c.ts → src/ui/d.ts'],
      lines: 25,
    });
    const r = report(base, head);
    expect(r).toContain(`Cognitive complexity rose by ${COGNITIVE_FLAG + 2}`);
    // Paired largest first: the new 101 takes the old 16's place, the 17 is new.
    expect(r).toContain(`Grew: \`src/a.ts:2\`, cognitive ${THRESHOLD + 1} → ${COGNITIVE_FLAG + 1}.`);
    expect(r).toContain(`New function over cognitive ${THRESHOLD}: \`src/a.ts:1\` (${THRESHOLD + 2}).`);
    expect(r).toContain('New boundary violation: `core-pure: src/core/c.ts → src/ui/d.ts`.');
    expect(r).not.toContain('New boundary violation: `core-pure: src/core/a.ts');
    expect(r).toContain('| Boundary violations | 1 | 2 | +1 |');
    expect(r).toContain('| Source lines | 10 | 25 | +15 |');
  });
});

describe('recipe YAML metrics', () => {
  it('counts recipes, rules, params, nodes, depth, keys per rule and lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yaml-metrics-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'a.yaml'),
      'recipe: a\nparams:\n  p: 1\n  q: 2\nrules:\n  - when: { url: x }\n    group: y\n',
    );
    writeFileSync(join(dir, 'b.yaml'), 'recipe: b\nrules: []\n');
    writeFileSync(join(dir, 'notes.md'), 'not a recipe\n');
    // a's rules: the list, the rule, when, url and group are 5 nodes, b's empty list 1; the rule nests when > url: depth 2.
    expect(yamlMetrics(dir)).toEqual({
      recipes: 2,
      rules: 1,
      params: 2,
      nodes: 6,
      maxDepth: 2,
      maxKeysPerRule: 2,
      lines: 9,
    });
  });
});

describe('complexity delta inputs', () => {
  it(
    'measures every function in .ts and .svelte, and each cognitive score above 0 where its function is',
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'delta-'));
      dirs.push(dir);
      mkdirSync(join(dir, 'src'));
      writeFileSync(
        join(dir, 'src/a.ts'),
        [
          'export function outer(x: number) { if (x) { if (x) { return 1; } } return 0; }',
          'export const t = { run: (x: number, done = (q: number) => (q ? 1 : 2)) => (x ? done(x) : 0) };',
          'export class K { on = (a: number) => (a ? 1 : 2); }',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'src/C.svelte'),
        '<script lang="ts">\n  const f = (x: number) => (x > 1 ? 1 : 2);\n</script>\n',
      );
      const m = await measure(dir);
      // f, outer, run and its default `done`, on and its class field initializer: one cyclomatic number each.
      expect(m.cyclomatic).toEqual([2, 3, 3, 2, 2, 1]);
      expect(m.cognitive.map((c) => `${c.file}:${c.line}:${c.score}`)).toEqual([
        'src/C.svelte:2:1',
        'src/a.ts:1:3',
        'src/a.ts:2:1',
        'src/a.ts:2:1',
        'src/a.ts:3:1',
      ]);
    },
  );
  it('reads boundary violations from dependency-cruiser as rule: from → to', { timeout: 30_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'delta-'));
    dirs.push(dir);
    for (const [p, c] of Object.entries({
      'tsconfig.json': '{}',
      'src/engine/a.ts': 'export const a = 1;\n',
      'src/core/b.ts': "import { a } from '../engine/a';\nexport const b = a;\n",
    })) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    expect(violations(dir)).toEqual(['core-pure: src/core/b.ts → src/engine/a.ts']);
  });
  it('prints the failure into the report instead of failing the job', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main([join(tmpdir(), 'no-such-base')])).toBe(0);
    expect(log.mock.calls.flat().join('\n')).toContain('The report failed: ENOENT');
    log.mockRestore();
  });
});
