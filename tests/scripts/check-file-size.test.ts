import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = 'scripts/check-file-size.mjs';
const BUDGET = 800;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const lines = (n: number): string => 'x\n'.repeat(n);

/** Writes `files` (relative path -> content) into a fresh temp dir and runs the guard on it. */
function run(files: Record<string, string>, exceptions: Record<string, number> = {}): { code: number; err: string } {
  const dir = mkdtempSync(join(tmpdir(), 'filesize-'));
  dirs.push(dir);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const r = spawnSync('node', [SCRIPT, dir, '--exceptions', JSON.stringify(exceptions)], { encoding: 'utf8' });
  return { code: r.status ?? -1, err: r.stderr };
}

describe('check-file-size', () => {
  it('passes a file at the budget', () => {
    expect(run({ 'a.ts': lines(BUDGET), 'ui/B.svelte': lines(10) }).code).toBe(0);
  });
  it('counts a last line without a newline', () => {
    expect(run({ 'a.ts': `${lines(BUDGET - 1)}x` }).code).toBe(0);
    expect(run({ 'a.ts': `${lines(BUDGET)}x` }).code).toBe(1);
  });
  it('fails a file over the budget and names it', () => {
    const r = run({ 'engine/big.ts': lines(BUDGET + 1) });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`engine/big.ts: ${BUDGET + 1} lines, over the budget of ${BUDGET}`);
  });
  it.each(['ui/Big.svelte', 'ui/tokens.css', 'lib/v.js', 'lib/v.mjs'])('checks %s too', (file) => {
    expect(run({ [file]: lines(BUDGET + 1) }).code).toBe(1);
  });
  it('skips generated files, type declarations and other file types', () => {
    const big = lines(BUDGET + 500);
    expect(run({ 'v.generated.js': big, 'types.d.ts': big, 'schema.json': big, 'r.yaml': big }).code).toBe(0);
  });
  it('lets an excepted file stay at or under its ceiling, not grow past it', () => {
    expect(run({ 'big.ts': lines(1000) }, { 'big.ts': 1000 }).code).toBe(0);
    expect(run({ 'big.ts': lines(900) }, { 'big.ts': 1000 }).code).toBe(0);
    const r = run({ 'big.ts': lines(1001) }, { 'big.ts': 1000 });
    expect(r.code).toBe(1);
    expect(r.err).toContain('over its ceiling of 1000');
  });
  it('fails an exception that is no longer needed', () => {
    const fits = run({ 'engine/big.ts': lines(BUDGET) }, { 'engine/big.ts': 1000 });
    expect(fits.code).toBe(1);
    expect(fits.err).toContain('engine/big.ts: 800 lines, within the budget now. Remove its exception');
    const gone = run({ 'a.ts': lines(1) }, { 'gone.ts': 1000 });
    expect(gone.code).toBe(1);
    expect(gone.err).toContain('no such file');
  });
  it('passes on this repository', () => {
    const r = spawnSync('node', [SCRIPT], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
