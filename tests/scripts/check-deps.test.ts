import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// #332: `npm run check:deps` runs dependency-cruiser with the repo's rules and baseline. This runs the same command on a
// small tree in a temp dir, so a rule or the baseline that stops catching a new forbidden import fails here.
const REPO = resolve('.');
const DEPCRUISE = join(REPO, 'node_modules/.bin/depcruise');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The arguments of a package.json script after `depcruise src`, so the tests run the real commands. */
const SCRIPTS = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> })
  .scripts;
const argsOf = (script: string) => SCRIPTS[script]!.split(' ').slice(2);
const KNOWN = '.dependency-cruiser-known-violations.json';
/** The temp tree's own baseline (one known violation), so fixing a violation in the repo doesn't break these tests. */
// Every field the stale check compares (`--baseline` writes them all), or the entry reads as stale while it still applies.
const BASELINE = [
  {
    type: 'dependency',
    from: 'src/core/projects/resolve.ts',
    to: 'src/core/keys/github-issue.ts',
    unresolvedTo: '../keys/github-issue',
    dependencyTypes: ['local', 'import'],
    rule: { severity: 'error', name: 'generic-projects-no-connector-imports' },
  },
];

/** Writes `files` (path under the temp root -> content) and `known`, and runs `script` there with the repo's config. */
function run(
  files: Record<string, string>,
  script = 'check:deps',
  known: object[] = [],
): { code: number; out: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'check-deps-'));
  dirs.push(dir);
  for (const [p, c] of Object.entries({ 'tsconfig.json': '{}', [KNOWN]: JSON.stringify(known), ...files })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const r = spawnSync(DEPCRUISE, ['src', '--config', join(REPO, '.dependency-cruiser.cjs'), ...argsOf(script)], {
    cwd: dir,
    encoding: 'utf8',
  });
  return { code: r.status ?? -1, out: r.stdout + r.stderr, dir };
}

const JIRA_TICKET = { 'src/core/url/jira-ticket.ts': 'export const ticket = 1;\n' };
const GITHUB_ISSUE = { 'src/core/keys/github-issue.ts': 'export const key = 1;\n' };

// Each test spawns depcruise (~0.7-1.6 s each): the 5 s default is too tight on a loaded machine.
describe('check:deps', { timeout: 30_000 }, () => {
  it('fails a new import of a connector module from generic project code', () => {
    const r = run({
      ...JIRA_TICKET,
      'src/engine/projects/roll-up.ts':
        "import { ticket } from '../../core/url/jira-ticket';\nexport const x = ticket;\n",
    });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('generic-projects-no-connector-imports: src/engine/projects/roll-up.ts');
  });
  it('lets a type-only import of a connector module through', () => {
    const r = run({
      ...JIRA_TICKET,
      'src/engine/projects/roll-up.ts':
        "import type { ticket } from '../../core/url/jira-ticket';\nexport type X = typeof ticket;\n",
    });
    expect(r.code).toBe(0);
  });
  it('ignores a violation listed in the baseline', () => {
    const r = run(
      {
        ...GITHUB_ISSUE,
        'src/core/projects/resolve.ts': "import { key } from '../keys/github-issue';\nexport const x = key;\n",
      },
      'check:deps',
      BASELINE,
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('known violations ignored');
  });
  it('fails a listed violation that was fixed, so it cannot come back unseen', () => {
    const r = run({ ...GITHUB_ISSUE, 'src/core/projects/resolve.ts': 'export const x = 1;\n' }, 'check:deps', BASELINE);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('1 stale known violations');
  });
  it('fails core importing the engine, and recipes importing the UI', () => {
    const r = run({
      'src/engine/a.ts': 'export const a = 1;\n',
      'src/core/b.ts': "import { a } from '../engine/a';\nexport const b = a;\n",
      'src/ui/c.ts': 'export const c = 1;\n',
      'src/recipes/d.ts': "import { c } from '../ui/c';\nexport const d = c;\n",
    });
    expect(r.out).toContain('core-pure: src/core/b.ts');
    expect(r.out).toContain('recipes-engine-free: src/recipes/d.ts');
  });
  it('fails a runtime import cycle, not one closed by a type-only import', () => {
    const cycle = run({
      'src/core/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/core/b.ts': "import { a } from './a';\nexport const b = () => a;\n",
    });
    expect(cycle.out).toContain('no-runtime-cycles');
    const typeOnly = run({
      'src/core/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/core/b.ts': "import type { a } from './a';\nexport const b = 1 as unknown as typeof a;\n",
    });
    expect(typeOnly.code).toBe(0);
  });
  it('fails an import that does not resolve, since it would slip past every path rule', () => {
    const r = run({
      'src/engine/projects/roll-up.ts':
        "import { ticket } from '../../core/url/jira-tickte';\nexport const x = ticket;\n",
    });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('no-unresolvable: src/engine/projects/roll-up.ts');
  });
  it('check:deps:baseline drops a fixed violation but never adds a new one', () => {
    const r = run(
      {
        ...JIRA_TICKET,
        'src/engine/projects/roll-up.ts':
          "import { ticket } from '../../core/url/jira-ticket';\nexport const x = ticket;\n",
      },
      'check:deps:baseline',
      BASELINE,
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(r.dir, KNOWN), 'utf8'))).toEqual([]);
  });
});
