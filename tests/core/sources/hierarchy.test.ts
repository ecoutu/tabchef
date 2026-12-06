import { describe, expect, it } from 'vitest';
import {
  HIERARCHY_SOURCES, MAX_WALK_STEPS, walk,
  type HierarchyData, type HierarchySource, type Lookup, type Ref, type RefKind,
} from '../../../src/core/sources/hierarchy';
import type { JiraIssue } from '../../../src/core/sources/types';

const jira = (id: string): Ref => ({ kind: 'jira-key', id });
const issue = (key: string, extra: Partial<JiraIssue> = {}): JiraIssue =>
  ({ key, url: `https://x.atlassian.net/browse/${key}`, hierarchyKnown: true, ...extra });

/** Fake `HierarchyData` over a map; records every key asked. A key absent from the map is pending. */
function fakeData(entries: Record<string, Lookup<JiraIssue>>): HierarchyData & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    jiraIssue(key) { asked.push(key); return entries[key] ?? { state: 'pending' }; },
  };
}
const ok = (i: JiraIssue): Lookup<JiraIssue> => ({ state: 'answered', data: i });
const rollUp = (id: string, data: HierarchyData) => walk(jira(id), { rootKind: 'jira-key', data });

// SCRUM-5 (Epic) <- SCRUM-6 (Story) <- SCRUM-8 (Subtask); SCRUM-4 subtask without parent; SCRUM-1 no epic.
const epic5 = issue('SCRUM-5', { level: 1, summary: 'Epic five' });
const story6 = (parentLevel?: number) =>
  issue('SCRUM-6', { level: 0, summary: 'Story six', parent: { key: 'SCRUM-5', summary: 'Epic five', ...(parentLevel === undefined ? {} : { level: parentLevel }) } });
const sub8 = (parentLevel?: number) =>
  issue('SCRUM-8', { level: -1, parent: { key: 'SCRUM-6', summary: 'Story six', ...(parentLevel === undefined ? {} : { level: parentLevel }) } });

describe('the jira.parent source', () => {
  it('is the registry, with jira.children', () => {
    expect(HIERARCHY_SOURCES.map((s) => s.name)).toEqual(['jira.parent', 'jira.children']);
    expect(HIERARCHY_SOURCES[0]).toMatchObject({ from: 'jira-key', to: 'jira-key', connectionKind: 'jira', provides: 'parent' });
    expect(HIERARCHY_SOURCES[1]).toMatchObject({ from: 'jira-key', to: 'jira-key', connectionKind: 'jira', provides: 'children' });
    expect(MAX_WALK_STEPS).toBe(8);
  });

  it('EG-R8: the walk never steps through jira.children, even when via names it', () => {
    const data = fakeData({ 'SCRUM-6': ok(story6(1)) });
    expect(walk(jira('SCRUM-6'), { rootKind: 'jira-key', data, via: ['jira.children'] }))
      .toEqual({ root: jira('SCRUM-6'), path: [jira('SCRUM-6')], via: [] });
    expect(data.asked).toEqual([]);
    expect(walk(jira('SCRUM-6'), { rootKind: 'jira-key', data, via: ['jira.children', 'jira.parent'] }))
      .toMatchObject({ root: jira('SCRUM-5'), via: ['jira.parent'] });
  });

  it('subtask -> story -> epic with parent levels missing asks three lookups', () => {
    const data = fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': ok(story6()), 'SCRUM-5': ok(epic5) });
    expect(rollUp('SCRUM-8', data)).toEqual({
      root: jira('SCRUM-5'), path: [jira('SCRUM-8'), jira('SCRUM-6'), jira('SCRUM-5')], summary: 'Epic five', via: ['jira.parent'],
    });
    expect(data.asked).toEqual(['SCRUM-8', 'SCRUM-6', 'SCRUM-5']);
  });

  it('with parent levels present, the story says its parent is the epic: SCRUM-5 is never looked up', () => {
    const data = fakeData({ 'SCRUM-8': ok(sub8(0)), 'SCRUM-6': ok(story6(1)) });
    expect(rollUp('SCRUM-8', data)).toEqual({
      root: jira('SCRUM-5'), path: [jira('SCRUM-8'), jira('SCRUM-6'), jira('SCRUM-5')], summary: 'Epic five', via: ['jira.parent'],
    });
    expect(data.asked).toEqual(['SCRUM-8', 'SCRUM-6']);
  });

  it('R10-SUBTASKS: a stop ancestor is the root (SCRUM-5 never asked); the own ref is never a stop', () => {
    const data = fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': ok(story6()), 'SCRUM-5': ok(epic5) });
    const stop = (r: Ref) => r.id === 'SCRUM-6';
    expect(walk(jira('SCRUM-8'), { rootKind: 'jira-key', data, stop })).toEqual({
      root: jira('SCRUM-6'), path: [jira('SCRUM-8'), jira('SCRUM-6')], summary: 'Story six', via: ['jira.parent'],
    });
    expect(data.asked).toEqual(['SCRUM-8']);
    expect(walk(jira('SCRUM-6'), { rootKind: 'jira-key', data, stop })).toMatchObject({ root: jira('SCRUM-5') });
  });

  it('a ticket with no epic is its own root', () => {
    const data = fakeData({ 'SCRUM-1': ok(issue('SCRUM-1', { level: 0 })) });
    expect(rollUp('SCRUM-1', data)).toEqual({ root: jira('SCRUM-1'), path: [jira('SCRUM-1')], via: ['jira.parent'] });
  });

  it('a subtask without parent is its own root', () => {
    const data = fakeData({ 'SCRUM-4': ok(issue('SCRUM-4', { level: -1 })) });
    expect(rollUp('SCRUM-4', data)).toEqual({ root: jira('SCRUM-4'), path: [jira('SCRUM-4')], via: ['jira.parent'] });
  });

  it('an epic is its own root, even with a parent (initiatives are not walked)', () => {
    const data = fakeData({ 'SCRUM-5': ok(issue('SCRUM-5', { level: 1, parent: { key: 'INIT-1', level: 2 } })) });
    expect(rollUp('SCRUM-5', data)).toEqual({ root: jira('SCRUM-5'), path: [jira('SCRUM-5')], via: ['jira.parent'] });
    expect(data.asked).toEqual(['SCRUM-5']);
  });

  it('pending anywhere -> pending, naming the key with no answer', () => {
    expect(rollUp('SCRUM-8', fakeData({}))).toEqual({ pending: true, need: ['SCRUM-8'] });
    // EG-R5: own key cached, only its parent missing -> the parent is what must be fetched.
    expect(rollUp('SCRUM-8', fakeData({ 'SCRUM-8': ok(sub8()) }))).toEqual({ pending: true, need: ['SCRUM-6'] });
  });

  it('an answer without hierarchyKnown (older build) is no answer: pending', () => {
    const old: JiraIssue = { key: 'SCRUM-6', url: 'u', level: 0 };
    expect(rollUp('SCRUM-8', fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': ok(old) }))).toEqual({ pending: true, need: ['SCRUM-6'] });
  });

  it('failed anywhere -> unknown', () => {
    expect(rollUp('SCRUM-8', fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': { state: 'failed' } }))).toEqual({ unknown: true });
    expect(rollUp('SCRUM-8', fakeData({ 'SCRUM-8': { state: 'failed' } }))).toEqual({ unknown: true });
  });

  it('EG-R24: a failed lookup that may be retried now -> unknown naming that key (own key or ancestor)', () => {
    expect(rollUp('SCRUM-8', fakeData({ 'SCRUM-8': { state: 'failed', retry: true } }))).toEqual({ unknown: true, need: ['SCRUM-8'] });
    expect(rollUp('SCRUM-8', fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': { state: 'failed', retry: true } }))).toEqual({ unknown: true, need: ['SCRUM-6'] });
  });

  it('R3-REPARENT: answered steps due a refetch (stale) are named in the root\'s need; the walk still reaches the root', () => {
    const stale = (i: JiraIssue): Lookup<JiraIssue> => ({ state: 'answered', data: i, refresh: true });
    const data = fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': stale(story6()), 'SCRUM-5': ok(epic5) });
    expect(rollUp('SCRUM-8', data)).toEqual({
      root: jira('SCRUM-5'), path: [jira('SCRUM-8'), jira('SCRUM-6'), jira('SCRUM-5')], summary: 'Epic five', via: ['jira.parent'], need: ['SCRUM-6'],
    });
    // The root's own stale answer is named too (an epic's entry, or a ticket that is its own root).
    expect(rollUp('SCRUM-5', fakeData({ 'SCRUM-5': stale(epic5) }))).toEqual({ root: jira('SCRUM-5'), path: [jira('SCRUM-5')], via: ['jira.parent'], need: ['SCRUM-5'] });
    // Fresh answers name nothing.
    expect('need' in rollUp('SCRUM-8', fakeData({ 'SCRUM-8': ok(sub8()), 'SCRUM-6': ok(story6()), 'SCRUM-5': ok(epic5) }))).toBe(false);
  });

  it('R12-CYCLE: a cycle A -> B -> A is unknown (only stale answers make one), naming the answers due a refetch', () => {
    const a = issue('A-1', { level: -1, parent: { key: 'B-1', summary: 'Bee' } });
    const b = issue('B-1', { level: -1, parent: { key: 'A-1', summary: 'Ay' } });
    // Fresh both ways (or not askable): unknown, nothing to ask (a need nobody fetches would re-plan in a loop).
    expect(rollUp('A-1', fakeData({ 'A-1': ok(a), 'B-1': ok(b) }))).toEqual({ unknown: true });
    expect(rollUp('B-1', fakeData({ 'A-1': ok(a), 'B-1': ok(b) }))).toEqual({ unknown: true });
    // B-1's answer stale: both ends name it, so its refetch breaks the cycle.
    const stale = (i: JiraIssue): Lookup<JiraIssue> => ({ state: 'answered', data: i, refresh: true });
    expect(rollUp('A-1', fakeData({ 'A-1': ok(a), 'B-1': stale(b) }))).toEqual({ unknown: true, need: ['B-1'] });
    expect(rollUp('B-1', fakeData({ 'A-1': ok(a), 'B-1': stale(b) }))).toEqual({ unknown: true, need: ['B-1'] });
    // Entered from below: C-1 -> A-1 -> B-1 -> A-1 is unknown too.
    const c = issue('C-1', { level: -1, parent: { key: 'A-1', summary: 'Ay' } });
    expect(rollUp('C-1', fakeData({ 'C-1': ok(c), 'A-1': ok(a), 'B-1': stale(b) }))).toEqual({ unknown: true, need: ['B-1'] });
  });

  it('a 9-deep chain stops after 8 steps', () => {
    const entries: Record<string, Lookup<JiraIssue>> = {};
    for (let i = 0; i < 9; i++) entries[`C-${i}`] = ok(issue(`C-${i}`, { level: 0, parent: { key: `C-${i + 1}`, summary: `c${i + 1}` } }));
    entries['C-9'] = ok(issue('C-9', { level: 1 }));
    const data = fakeData(entries);
    const r = rollUp('C-0', data);
    expect(r).toEqual({
      root: jira('C-8'), path: Array.from({ length: 9 }, (_, i) => jira(`C-${i}`)), summary: 'c8', via: ['jira.parent'],
    });
    expect(data.asked).toHaveLength(8);
  });
});

describe('walk (generic, fake sources)', () => {
  const none: HierarchyData = { jiraIssue: () => ({ state: 'pending' }) };
  type ParentStep = Extract<HierarchySource, { provides: 'parent' }>['step'];
  const src = (name: string, from: RefKind, to: RefKind, step: ParentStep): HierarchySource =>
    ({ name, from, to, connectionKind: 'custom', provides: 'parent', step });
  const toX = (from: RefKind, id: string) => src(`to-${id}`, from, 'jira-key', () => ({ next: jira(id), nextIsRoot: true, summary: id }));

  it('via order picks the named source first', () => {
    const sources = [toX('jira-key', 'X-1'), toX('jira-key', 'Y-1')];
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources })).toMatchObject({ root: jira('X-1'), via: ['to-X-1'] });
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources, via: ['to-Y-1', 'to-X-1'] }))
      .toEqual({ root: jira('Y-1'), path: [jira('K-1'), jira('Y-1')], summary: 'Y-1', via: ['to-Y-1'] });
  });

  it('via lists the sources the walk may use: an unnamed source is not used', () => {
    const sources = [toX('jira-key', 'X-1')];
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources, via: ['other'] }))
      .toEqual({ root: jira('K-1'), path: [jira('K-1')], via: [] });
  });

  it('no source for a kind ends the walk there', () => {
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources: [] })).toEqual({ root: jira('K-1'), path: [jira('K-1')], via: [] });
  });

  it('a root of another kind -> unknown', () => {
    const sources = [src('to-pr', 'jira-key', 'github-pr' as RefKind, () => ({ next: { kind: 'github-pr' as RefKind, id: 'o/r#1' } }))];
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources })).toEqual({ unknown: true });
  });

  it('a source from another kind is skipped', () => {
    const sources = [toX('github-pr' as RefKind, 'X-1'), toX('jira-key', 'Y-1')];
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources })).toMatchObject({ root: jira('Y-1'), via: ['to-Y-1'] });
  });

  it('crosses kinds: a step to another kind continues with that kind\'s source', () => {
    const pr: Ref = { kind: 'github-pr' as RefKind, id: 'o/r#1' };
    const sources = [src('pr.ticket', 'github-pr' as RefKind, 'jira-key', () => ({ next: jira('T-1'), summary: 'ticket' })), ...HIERARCHY_SOURCES];
    const data: HierarchyData = { jiraIssue: (k) => ok(issue(k, { level: 1 })) };
    expect(walk(pr, { rootKind: 'jira-key', data, sources }))
      .toEqual({ root: jira('T-1'), path: [pr, jira('T-1')], summary: 'ticket', via: ['pr.ticket', 'jira.parent'] });
  });

  it('a children source is never used for a step (EG-R8), even when named in via', () => {
    const children: HierarchySource = { name: 'kids', from: 'jira-key', to: 'jira-key', connectionKind: 'jira', provides: 'children' };
    const sources = [children, toX('jira-key', 'X-1')];
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources })).toMatchObject({ root: jira('X-1'), via: ['to-X-1'] });
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources, via: ['kids'] })).toEqual({ root: jira('K-1'), path: [jira('K-1')], via: [] });
  });

  it('a pending step of a generic source names its ref', () => {
    const sources = [src('wait', 'jira-key', 'jira-key', () => ({ pending: true }))];
    expect(walk(jira('K-1'), { rootKind: 'jira-key', data: none, sources })).toEqual({ pending: true, need: ['K-1'] });
  });
});
