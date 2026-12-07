import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

// #332: `npm run lint` fails a new function over cognitive complexity 15 (eslint.config.js); the ones already on main
// are listed in eslint-suppressions.json.
const nest = (n: number) => `export function f(x: number) {\n${'if (x) {\n'.repeat(n)}${'}\n'.repeat(n)}}\n`;

describe('complexity gate', { timeout: 30_000 }, () => {
  it('fails a new function over cognitive complexity 15, not one at it, even with a disable comment', async () => {
    const eslint = new ESLint({ applySuppressions: true });
    const errors = async (n: number, before = '') =>
      (await eslint.lintText(before + nest(n), { filePath: 'src/core/probe.ts' }))[0]!.messages.filter(
        (m) => m.ruleId === 'sonarjs/cognitive-complexity' && m.severity === 2,
      );
    expect(await errors(5)).toEqual([]); // 1 + 2 + ... + 5 = 15
    expect(await errors(6)).toHaveLength(1); // 21
    expect(await errors(6, '// eslint-disable-next-line sonarjs/cognitive-complexity\n')).toHaveLength(1); // noInlineConfig
    // A template comment is a Svelte directive, which noInlineConfig does not cover (svelte/comment-directive is off).
    const tpl = `<!-- eslint-disable -->\n<p>{(() => {${'if (1) {'.repeat(6)}${'}'.repeat(6)}})()}</p>\n`;
    const out = (await eslint.lintText(tpl, { filePath: 'src/ui/probe.svelte' }))[0]!.messages;
    expect(out.filter((m) => m.ruleId === 'sonarjs/cognitive-complexity' && m.severity === 2)).toHaveLength(1);
  });
});
