// Import boundaries (#332), checked by `npm run check:deps`. Violations already on main are listed in
// .dependency-cruiser-known-violations.json, so only new ones fail. A listed one that no longer occurs fails too, until
// `npm run check:deps:baseline` removes it (it never adds), so a fixed violation cannot come back unseen.
/** Connector-specific modules: Jira and GitHub URLs, keys, page adapters and sources. */
const CONNECTOR = '^src/core/(url/jira-|keys/(github|jira)|adapters/(github|jira)|sources/(github|jira))';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-unresolvable',
      severity: 'error',
      comment: 'Every import resolves: an unresolved one has no path, so it would slip past every rule here.',
      from: {},
      to: { couldNotResolve: true, pathNot: '^(wxt|svelte)/' },
    },
    {
      name: 'generic-projects-no-connector-imports',
      severity: 'error',
      comment:
        'Generic project code must not import connector modules: reach them through src/core/sources or src/engine/sources.',
      from: { path: '^src/(core|engine)/projects(/|\\.ts$)' },
      to: { path: CONNECTOR, dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'core-pure',
      severity: 'error',
      comment: 'core/ is pure: it must not import engine/, storage/, platform/, recipes/, ui/ or entrypoints/.',
      from: { path: '^src/core/' },
      to: { path: '^src/(engine|storage|platform|recipes|ui|entrypoints)/' },
    },
    {
      name: 'recipes-engine-free',
      severity: 'error',
      comment: 'Recipes must not import the engine, the UI or entrypoints.',
      from: { path: '^src/recipes/' },
      to: { path: '^src/(engine|ui|entrypoints)/' },
    },
    {
      name: 'no-runtime-cycles',
      severity: 'error',
      comment: 'No import cycle made only of runtime imports (type-only imports are erased at build time).',
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
    },
  ],
  options: {
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    baseline: { staleEntriesSeverity: 'error' },
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '\\.(test|spec)\\.' },
  },
};
