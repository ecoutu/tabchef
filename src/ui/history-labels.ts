// Plain words for the codes History shows (#40, the project subset): a recently-closed entry's reason and a why-log
// entry's action. Codes without a label here are shown as they are.
const REASONS: Record<string, string> = { 'project-closed': 'closed with its project' };
const ACTIONS: Record<string, string> = { 'project-leave': 'removed from its project', 'project-merge': "joined its epic's project", 'project-unmerge': 'restored from a merge' };
// What set off the pass that made a change (#276): the reason codes of Reconciler.schedule, worded to follow "after".
const TRIGGERS: Record<string, string> = {
  'tab-created': 'a tab opened',
  'tab-updated': 'a tab changed',
  'tab-title': "a tab's title changed",
  'tab-titled': "a tab's title changed",
  'tab-loaded': 'a tab finished loading',
  'tab-removed': 'a tab closed',
  'tab-moved': 'a tab moved',
  'tab-attached': 'a tab moved',
  'group-updated': 'a group changed',
  'group-removed': 'a group was removed',
  'window-created': 'a window opened',
  startup: 'the browser started',
  installed: 'Tabchef was installed or updated',
  config: 'settings changed',
  permissions: 'a permission changed',
  pageFacts: 'Tabchef read a page',
  'pageFacts-hold': 'a page finished loading',
  'load-hold': 'a page finished loading',
  'rollup-hold': 'an epic lookup timed out',
  sourceUpdated: 'a connection got new data',
  age: 'time passed',
  'after-drag': 'a drag ended',
  'after-drag-fallback': 'a drag ended',
  project: 'a project changed',
  resume: 'Tabchef was resumed',
  undo: 'a closed tab was reopened',
  // The engine's marker for a list it cut short (MORE_TRIGGERS in reconciler.ts).
  more: 'and other events',
};

export const reasonLabel = (reason: string): string => REASONS[reason] ?? reason;
export const actionLabel = (action: string): string => ACTIONS[action] ?? action;
export const triggerLabel = (code: string): string => (Object.hasOwn(TRIGGERS, code) ? TRIGGERS[code]! : code);
/** "after a tab opened, settings changed": an entry's triggers, each wording once; '' when it has none. */
export const triggersLabel = (codes: string[] | undefined): string =>
  (codes?.length ? `after ${[...new Set(codes.map(triggerLabel))].join(', ')}` : '');
