import tseslint from 'typescript-eslint';
import svelte from 'eslint-plugin-svelte';
import prettier from 'eslint-config-prettier';
import sonarjs from 'eslint-plugin-sonarjs';

// Layering: core is pure; engine/storage/platform/recipes may use core but never the UI or entrypoints.
const UPWARD = {
  group: ['**/ui', '**/ui/**', '**/entrypoints', '**/entrypoints/**'],
  message: 'Lower layers must not import ui/ or entrypoints/.',
};
const FROM_CORE = {
  group: [
    '**/engine',
    '**/engine/**',
    '**/storage',
    '**/storage/**',
    '**/platform',
    '**/platform/**',
    '**/recipes',
    '**/recipes/**',
  ],
  message: 'core/ must not import engine/, storage/, platform/ or recipes/.',
};
// no-restricted-imports sees only static imports: the same layers for `import('…')` and `import('…').T` types. A
// specifier matches when one of its path segments is the layer (as the globs above); `\x2F` is "/" (esquery regex).
const segment = (dirs) => `/(^|\\x2F)(${dirs.join('|')})(\\x2F|$)/`;
const dynamicImports = ({ dirs, message }) => [
  { selector: `ImportExpression[source.value=${segment(dirs)}]`, message },
  // A template-literal specifier (import(`../ui/${x}`)): any of its literal parts naming the layer.
  { selector: `ImportExpression > TemplateLiteral > TemplateElement[value.cooked=${segment(dirs)}]`, message },
  { selector: `TSImportType[argument.literal.value=${segment(dirs)}]`, message },
];
const UPWARD_DYNAMIC = dynamicImports({ dirs: ['ui', 'entrypoints'], message: UPWARD.message });
const FROM_CORE_DYNAMIC = dynamicImports({
  dirs: ['engine', 'storage', 'platform', 'recipes'],
  message: FROM_CORE.message,
});

/**
 * #286: the worker's setup functions (src/entrypoints/background) read a service that is built later through the
 * `late` registry (late.ts). That is safe only inside a closure, which runs after every service is built. This rule
 * reports a read made directly in a setup function's body (`late.safety.isPaused()`, `const { safety } = late`,
 * `{ ...late }`), which compiles but throws when the worker starts. Assigning a field (`late.safety = safety`) and
 * passing `late` on are fine.
 * It counts enclosing functions and follows no calls: a closure that the setup body itself runs (an immediately
 * invoked function, a `.map` callback, a local function called there) is not reported, nor is a read through an alias
 * or a cast (`const l = late`, `(late as T).x`). The registry's own error at worker start still catches those.
 * For the same reason a helper declared at module level that reads `late` in its own body is reported: whether that is
 * safe depends on who calls it. The rule goes by the name `late`, so keep that name for the registry alone.
 */
const lateReads = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      early:
        '`late.{{name}}` is read here before that service is built. Move the read into a closure that runs after startup.',
    },
  },
  create(context) {
    const isLate = (n) => n?.type === 'Identifier' && n.name === 'late';
    /** Functions around the node: the setup function is one, a closure in it makes two. */
    const depth = (node) =>
      context.sourceCode
        .getAncestors(node)
        .filter(
          (a) =>
            a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression' || a.type === 'FunctionDeclaration',
        ).length;
    const report = (node, name) => {
      if (depth(node) < 2) context.report({ node, messageId: 'early', data: { name } });
    };
    return {
      MemberExpression(node) {
        if (!isLate(node.object)) return;
        if (node.parent.type === 'AssignmentExpression' && node.parent.left === node && node.parent.operator === '=')
          return;
        report(node, node.computed ? '[…]' : node.property.name);
      },
      VariableDeclarator(node) {
        if (isLate(node.init) && node.id.type === 'ObjectPattern') report(node, '…');
      },
      SpreadElement(node) {
        if (isLate(node.argument)) report(node, '…');
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: [
      '.output/**',
      '.output-e2e-open/**',
      '.wxt/**',
      'node_modules/**',
      'fixtures/**',
      'scripts/**',
      'spikes/**',
      '**/*.generated.js',
    ],
  },
  ...tseslint.configs.recommended,
  ...svelte.configs['flat/recommended'],
  {
    files: ['**/*.svelte'],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  {
    // #332: no new function over cognitive complexity 15. Existing ones are listed in eslint-suppressions.json.
    // Inline comments can't turn it off: a disable or an `/* eslint */` comment in src/ is ignored.
    files: ['src/**/*.{ts,svelte}'],
    linterOptions: { noInlineConfig: true },
    plugins: { sonarjs },
    rules: { 'sonarjs/cognitive-complexity': ['error', 15] },
  },
  {
    // svelte/comment-directive ignores noInlineConfig, so turn it off: `<!-- eslint-disable -->` in src/ is ignored too.
    files: ['src/**/*.svelte'],
    rules: { 'svelte/comment-directive': 'off' },
  },
  {
    files: ['src/engine/**', 'src/storage/**', 'src/platform/**', 'src/recipes/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [UPWARD] }],
      'no-restricted-syntax': ['error', ...UPWARD_DYNAMIC],
    },
  },
  {
    files: ['src/core/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [UPWARD, FROM_CORE] }],
      'no-restricted-syntax': ['error', ...UPWARD_DYNAMIC, ...FROM_CORE_DYNAMIC],
    },
  },
  {
    files: ['src/entrypoints/background.{ts,tsx}', 'src/entrypoints/background/**/*.{ts,tsx}'],
    ignores: ['src/entrypoints/background/late.ts'],
    plugins: { tabchef: { rules: { 'late-reads-in-closures': lateReads } } },
    rules: { 'tabchef/late-reads-in-closures': 'error' },
  },
  {
    // Content scripts run in web pages; they never touch connection secrets or the code that reads them.
    files: ['src/entrypoints/*.content.{ts,tsx}', 'src/entrypoints/*.content/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/engine/connections', '**/engine/connections/**'],
              message: 'Content scripts must not import engine/connections/ (secrets).',
            },
          ],
        },
      ],
    },
  },
  // Last: turns off the rules that Prettier's formatting would fight. The layering and late-read rules stay.
  prettier,
);
