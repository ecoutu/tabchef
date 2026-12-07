// #324: the keys an epic card's linked-PR search covers (spec "Search budget").
import { describe, expect, it } from 'vitest';
import { LINKED_KEY_CAP, linkedSearchKeys, searchKeysOf } from '../../../src/core/projects/linked-keys';
import type { JiraIssue } from '../../../src/core/sources/types';

const open = (key: string): Pick<JiraIssue, 'key' | 'statusCategory'> => ({ key, statusCategory: 'indeterminate' });
const done = (key: string): Pick<JiraIssue, 'key' | 'statusCategory'> => ({ key, statusCategory: 'done' });
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => `E-${from + i}`);

describe('linkedSearchKeys', () => {
  it('the epic first, then the members, then the other open children; each key once', () => {
    expect(
      linkedSearchKeys('E-1', ['E-3', 'E-1', 'E-9', 'E-3'], [open('E-2'), open('E-3'), open('E-4'), open('E-2')]),
    ).toEqual({ keys: ['E-1', 'E-3', 'E-9', 'E-2', 'E-4'], unsearched: 0 });
  });

  it('skips the done children, and does not count them as unsearched', () => {
    const tree = [open('E-2'), done('E-3'), ...range(10, 40).map(done), open('E-4')];
    expect(linkedSearchKeys('E-1', [], tree)).toEqual({ keys: ['E-1', 'E-2', 'E-4'], unsearched: 0 });
  });

  it('a child with no known status category counts as open', () => {
    expect(linkedSearchKeys('E-1', [], [{ key: 'E-2' }]).keys).toEqual(['E-1', 'E-2']);
  });

  it('a member is searched even when its ticket is done (it is not a tree pick)', () => {
    expect(linkedSearchKeys('E-1', ['E-3'], [done('E-3')]).keys).toEqual(['E-1', 'E-3']);
  });

  it('caps at 30 keys: 40 open children and 3 members (the epic among them) search 30, 13 left out', () => {
    expect(LINKED_KEY_CAP).toBe(30);
    const members = ['E-1', 'M-1', 'M-2'];
    const r = linkedSearchKeys('E-1', members, range(100, 40).map(open));
    expect(r.keys).toHaveLength(30);
    expect(r.keys.slice(0, 3)).toEqual(['E-1', 'M-1', 'M-2']);
    expect(r.keys.slice(3)).toEqual(range(100, 27));
    expect(r.unsearched).toBe(13);
  });

  it('members past the cap are left out too and counted', () => {
    const r = linkedSearchKeys('E-1', range(100, 35), [open('E-2')]);
    expect(r.keys).toEqual(['E-1', ...range(100, 29)]);
    expect(r.unsearched).toBe(7);
  });

  it('an empty tree searches the epic and its members', () => {
    expect(linkedSearchKeys('E-1', ['E-5'], [])).toEqual({ keys: ['E-1', 'E-5'], unsearched: 0 });
  });
});

describe('searchKeysOf', () => {
  it('with a tree, the tree search (capped)', () => {
    expect(searchKeysOf('E-1', ['E-5'], true, range(100, 40).map(open))).toEqual(
      linkedSearchKeys('E-1', ['E-5'], range(100, 40).map(open)),
    );
  });

  it('without a tree, a roll-up project searches its key and its members, uncapped', () => {
    expect(searchKeysOf('E-1', ['E-5', 'E-1', ...range(100, 35)], true)).toEqual({
      keys: ['E-1', 'E-5', ...range(100, 35)],
      unsearched: 0,
    });
  });

  it('a project that does not roll up searches its own key alone', () => {
    expect(searchKeysOf('E-1', ['E-5'], false)).toEqual({ keys: ['E-1'], unsearched: 0 });
  });
});
