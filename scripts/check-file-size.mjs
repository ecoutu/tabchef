// File-size budget (#278): fail if a source file under src/ has more lines than BUDGET. Long files grow unnoticed;
// this points at one when it crosses the line, while it is still cheap to split.
// It checks .ts, .js, .mjs, .svelte and .css files. Generated files (*.generated.*) and type declarations (*.d.ts) are
// exempt. A file that was already over the budget
// is listed in EXCEPTIONS with a ceiling: it may shrink but not grow, and its entry must go once it fits the budget.
// Usage: node scripts/check-file-size.mjs [root=src] [--exceptions <json: {"path": ceiling}>]
// The built-in exceptions are paths under src/: pass --exceptions with any other root (the tests do).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const BUDGET = 800;
/** Paths relative to the root, with the most lines each may have. Remove an entry when its split lands. */
const EXCEPTIONS = {
  // 790 lines until the Prettier reformat wrapped its long calls and objects.
  'engine/sources.ts': 1040,
};

const args = process.argv.slice(2);
const at = args.indexOf('--exceptions');
const exceptions = at < 0 ? EXCEPTIONS : JSON.parse(args.splice(at, 2)[1]);
const root = resolve(args[0] ?? 'src');

const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|js|mjs|svelte|css)$/.test(p) && !p.endsWith('.d.ts') && !/\.generated\.[a-z]+$/.test(p))
      files.push(p);
  }
})(root);

/** Lines as an editor counts them: a final newline does not start another line. */
const lineCount = (text) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

const problems = [];
const seen = new Set();
for (const f of files) {
  const rel = relative(root, f).split(sep).join('/');
  const lines = lineCount(readFileSync(f, 'utf8'));
  const ceiling = exceptions[rel];
  if (ceiling === undefined) {
    if (lines > BUDGET) problems.push(`${rel}: ${lines} lines, over the budget of ${BUDGET}. Split it.`);
    continue;
  }
  seen.add(rel);
  if (lines > ceiling) problems.push(`${rel}: ${lines} lines, over its ceiling of ${ceiling}. It may only shrink.`);
  else if (lines <= BUDGET) problems.push(`${rel}: ${lines} lines, within the budget now. Remove its exception.`);
}
for (const rel of Object.keys(exceptions)) {
  if (!seen.has(rel)) problems.push(`${rel}: listed as an exception, but there is no such file. Remove its exception.`);
}

for (const p of problems) console.error(`file size: ${p}`);
console.log(`checked ${files.length} files in ${relative(process.cwd(), root) || '.'} (budget ${BUDGET} lines)`);
process.exit(problems.length ? 1 : 0);
