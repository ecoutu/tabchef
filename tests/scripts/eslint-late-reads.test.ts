import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

// One ESLint for every case, as in eslint-content-scripts.test.ts: the first lint loads the whole typed config.
const eslint = new ESLint();
const RULE = 'tabchef/late-reads-in-closures';
/** The lines the rule reports in `body`, linted as the body of a setup function in `filePath`. */
async function reported(body: string, filePath = 'src/entrypoints/background/sample.ts'): Promise<number[]> {
  const code = `export function setupSample(late: Record<string, any>, use: (x: unknown) => void) {\n${body}\n}\n`;
  const [r] = await eslint.lintText(code, { filePath });
  // A snippet that does not parse is never seen by the rule: without this an "allows" case with a typo would pass.
  expect(r!.messages.filter((m) => m.fatal)).toEqual([]);
  return r!.messages.filter((m) => m.ruleId === RULE).map((m) => m.line - 1); // line 1 = the first line of `body`
}

describe('eslint: late-bound services are read inside closures (#286)', { timeout: 60_000 }, () => {
  it.each([
    ['a method call', 'use(late.safety.isPaused());'],
    ['a value copied out', 'const safety = late.safety; use(safety);'],
    ['destructuring', 'const { safety } = late; use(safety);'],
    ['a spread', 'use({ ...late });'],
    ['a computed read', "use(late['safety']);"],
    ['a compound assignment, which reads first', 'late.count += 1;'],
  ])('reports %s in the setup function body', async (_name, body) => {
    expect(await reported(body)).toEqual([1]);
  });

  it.each([
    ['an arrow function', 'use(() => late.safety.isPaused());'],
    [
      'an options object of closures',
      'use({ isPaused: () => late.safety.isPaused(), onDone() { late.reconciler.schedule("x"); } });',
    ],
    ['a nested function declaration', 'async function info() { return late.connections.status(); }\nuse(info);'],
    ['assigning the service it built', 'const safety = {}; late.safety = safety;'],
    ['passing the registry on', 'use(late);'],
  ])('allows %s', async (_name, body) => {
    expect(await reported(body)).toEqual([]);
  });

  it('reports only the early read among late ones', async () => {
    expect(await reported('use(() => late.a);\nuse(late.b);\nlate.c = 1;')).toEqual([2]);
  });

  it('covers background.ts, where the registry is created inside the defineBackground callback', async () => {
    const code =
      'declare const lateBound: () => Record<string, any>;\nexport default (() => {\n  const late = lateBound();\n  void late.safety;\n  void (() => late.safety);\n})();\n';
    const [r] = await eslint.lintText(code, { filePath: 'src/entrypoints/background.ts' });
    expect(r!.messages.filter((m) => m.fatal)).toEqual([]);
    expect(r!.messages.filter((m) => m.ruleId === RULE).map((m) => m.line)).toEqual([4]);
  });

  it('reports a read in the body of a module-level helper, whose callers it does not follow', async () => {
    const code = 'export function currentSafety(late: Record<string, any>) {\n  return late.safety;\n}\n';
    const [r] = await eslint.lintText(code, { filePath: 'src/entrypoints/background/sample.ts' });
    expect(r!.messages.filter((m) => m.fatal)).toEqual([]);
    expect(r!.messages.filter((m) => m.ruleId === RULE).map((m) => m.line)).toEqual([2]);
  });

  it('says where to move the read', async () => {
    const [r] = await eslint.lintText('declare const late: Record<string, any>;\nexport const early = late.safety;\n', {
      filePath: 'src/entrypoints/background/sample.ts',
    });
    expect(r!.messages.find((m) => m.ruleId === RULE)?.message).toBe(
      '`late.safety` is read here before that service is built. Move the read into a closure that runs after startup.',
    );
  });

  it('does not apply outside the worker wiring', async () => {
    expect(await reported('use(late.safety);', 'src/engine/sample.ts')).toEqual([]);
  });
});
