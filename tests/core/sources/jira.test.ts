import { describe, expect, it } from 'vitest';
import page1 from '../../../fixtures/m3/jira-projects-page1.synthetic.json?raw';
import page2 from '../../../fixtures/m3/jira-projects-page2.synthetic.json?raw';
import workflow from '../../../fixtures/m3/jira-issue-search-workflow.synthetic.json?raw';
import hierarchy from '../../../fixtures/m3/jira-search-hierarchy.synthetic.json?raw';
import hierarchyLevels from '../../../fixtures/m3/jira-search-hierarchy-levels.synthetic.json?raw';
import search from '../../../fixtures/m3/jira-search.synthetic.json?raw';
import children1 from '../../../fixtures/m3/jira-children-page1.synthetic.json?raw';
import children2 from '../../../fixtures/m3/jira-children-page2.synthetic.json?raw';
import {
  buildChildrenSearch,
  buildIssueSearch,
  buildProjectKeysRequest,
  parseChildrenSearch,
  parseIssueSearch,
  parseProjectKeys,
  resolveInHalves,
  splitOnBadRequest,
  type IssueExec,
} from '../../../src/core/sources/jira';
import { SOURCE_QUERIES } from '../../../src/core/sources/registry';
import type { JiraIssue } from '../../../src/core/sources/types';

describe('buildIssueSearch', () => {
  it('builds the exact JQL request', () => {
    expect(buildIssueSearch(['ABC-1', 'DEF-22'])).toEqual({
      method: 'GET',
      path: '/rest/api/3/search/jql',
      query: { jql: 'key in (ABC-1,DEF-22)', fields: 'summary,status,parent,issuetype', maxResults: '2' },
    });
  });
  it('asks for parent and issuetype', () => {
    expect(buildIssueSearch(['ABC-1']).query?.fields).toBe('summary,status,parent,issuetype');
  });
  it('rejects injection and non-keys', () => {
    expect(() => buildIssueSearch(['ABC-1) OR (1=1'])).toThrow();
    expect(() => buildIssueSearch(['abc-1'])).toThrow();
    expect(() => buildIssueSearch(['ABC-1\nABC-2'])).toThrow();
  });
  it('accepts the registry batch size and throws over it', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `ABC-${i + 1}`);
    const max = SOURCE_QUERIES['jira.issue'].batch;
    expect(() => buildIssueSearch(many(max))).not.toThrow();
    expect(() => buildIssueSearch(many(max + 1))).toThrow();
  });
});

describe('parseIssueSearch', () => {
  const m = parseIssueSearch(JSON.parse(search), 'acme.atlassian.net');
  it('maps summary, status, category and browse url', () => {
    expect(m.get('ABC-1')).toEqual({
      key: 'ABC-1',
      summary: 'Fix the login redirect',
      status: 'Done',
      statusCategory: 'done',
      url: 'https://acme.atlassian.net/browse/ABC-1',
      hierarchyKnown: true,
    });
    expect(m.get('ABC-2')?.statusCategory).toBe('indeterminate');
  });
  it('leaves an unknown category unset (M3-R32)', () => {
    const i = m.get('ABC-3')!;
    expect(i.status).toBe('Weird');
    expect('statusCategory' in i).toBe(false);
  });
  it('tolerates garbage', () => {
    expect(parseIssueSearch(null, 'x').size).toBe(0);
    expect(parseIssueSearch({ issues: [null, { key: 5 }, { fields: {} }] }, 'x').size).toBe(0);
  });
});

describe('parseIssueSearch with statuses sharing a category', () => {
  const m = parseIssueSearch(JSON.parse(workflow), 'acme.atlassian.net');
  it('keeps In Progress and In Review distinct while both are indeterminate', () => {
    expect(m.get('SCRUM-2')).toMatchObject({ status: 'In Progress', statusCategory: 'indeterminate' });
    expect(m.get('SCRUM-5')).toMatchObject({ status: 'In Review', statusCategory: 'indeterminate' });
  });
  it('maps the other categories, summaries and urls', () => {
    expect(m.get('SCRUM-1')).toMatchObject({
      summary: 'Login fails on Safari',
      status: 'To Do',
      statusCategory: 'new',
    });
    expect(m.get('SCRUM-3')).toMatchObject({
      summary: 'Fix CSV export encoding',
      status: 'Done',
      statusCategory: 'done',
    });
    expect(m.get('SCRUM-2')?.summary).toBe('Add dark mode to settings');
    expect(m.get('SCRUM-5')?.summary).toBe('Review CSV export fix');
    for (const k of ['SCRUM-1', 'SCRUM-2', 'SCRUM-3', 'SCRUM-5'])
      expect(m.get(k)?.url).toBe(`https://acme.atlassian.net/browse/${k}`);
  });
});

describe('parseIssueSearch with parent and hierarchy', () => {
  const m = parseIssueSearch(JSON.parse(hierarchy), 'acme.atlassian.net');
  const ml = parseIssueSearch(JSON.parse(hierarchyLevels), 'acme.atlassian.net');
  it("reads a subtask's parent without the parent's level", () => {
    const i = m.get('SCRUM-8')!;
    expect(i).toMatchObject({
      level: -1,
      hierarchyKnown: true,
      parent: {
        key: 'SCRUM-6',
        summary: 'Migrate the export job',
        status: 'In Progress',
        statusCategory: 'indeterminate',
      },
    });
    expect(i.parent?.level).toBeUndefined();
    expect('level' in i.parent!).toBe(false);
  });
  it("reads the parent's level when Jira sends it", () => {
    expect(ml.get('SCRUM-6')).toMatchObject({
      level: 0,
      hierarchyKnown: true,
      parent: { key: 'SCRUM-5', level: 1, summary: 'Export overhaul', status: 'To Do', statusCategory: 'new' },
    });
  });
  it('a subtask without a parent field has no parent', () => {
    const i = m.get('SCRUM-4')!;
    expect(i).toMatchObject({ level: -1, hierarchyKnown: true });
    expect('parent' in i).toBe(false);
  });
  it('marks an answer without issuetype as hierarchyKnown, with no level', () => {
    const body = {
      issues: [{ key: 'ABC-1', fields: { summary: 'x', status: { name: 'To Do', statusCategory: { key: 'new' } } } }],
    };
    const i = parseIssueSearch(body, 'acme.atlassian.net').get('ABC-1')!;
    expect(i.hierarchyKnown).toBe(true);
    expect('level' in i).toBe(false);
  });
  it('marks an answer with a null issuetype as hierarchyKnown, with no level', () => {
    const body = { issues: [{ key: 'ABC-1', fields: { summary: 'x', issuetype: null } }] };
    const i = parseIssueSearch(body, 'acme.atlassian.net').get('ABC-1')!;
    expect(i.hierarchyKnown).toBe(true);
    expect('level' in i).toBe(false);
  });
  it('a non-numeric hierarchyLevel is ignored', () => {
    const i = m.get('SCRUM-9')!;
    expect('level' in i).toBe(false);
    expect(i.hierarchyKnown).toBe(true);
  });
});

describe('splitOnBadRequest', () => {
  it('halves', () => {
    expect(splitOnBadRequest(['A-1', 'B-2', 'C-3'])).toEqual([['A-1', 'B-2'], ['C-3']]);
    expect(splitOnBadRequest(['A-1', 'B-2'])).toEqual([['A-1'], ['B-2']]);
  });
});

describe('resolveInHalves', () => {
  const issue = (key: string): JiraIssue => ({ key, url: `https://s/browse/${key}` });
  it('isolates UTF-8 within 3 levels and still resolves the others', async () => {
    const calls: string[][] = [];
    const exec: IssueExec = async (keys) => {
      calls.push(keys);
      if (keys.includes('UTF-8')) return { ok: false, kind: 'bad-request' };
      return { ok: true, issues: new Map(keys.map((k) => [k, issue(k)])) };
    };
    const r = await resolveInHalves(['UTF-8', 'ABC-1', 'ABC-2'], exec);
    expect([...r.issues.keys()].sort()).toEqual(['ABC-1', 'ABC-2']);
    expect(r.errors.get('UTF-8')).toBe('not-found');
    expect(calls.length).toBeLessThanOrEqual(7);
  });
  it('marks keys absent from a 200 as not-found', async () => {
    const r = await resolveInHalves(['ABC-1', 'ABC-9'], async () => ({
      ok: true,
      issues: new Map([['ABC-1', issue('ABC-1')]]),
    }));
    expect(r.errors.get('ABC-9')).toBe('not-found');
    expect(r.issues.has('ABC-1')).toBe(true);
  });
  it('does not bisect other errors; every key gets the kind', async () => {
    let n = 0;
    const r = await resolveInHalves(['ABC-1', 'ABC-2'], async () => {
      n++;
      return { ok: false, kind: 'rate-limited' };
    });
    expect(n).toBe(1);
    expect(r.errors.get('ABC-1')).toBe('rate-limited');
    expect(r.errors.get('ABC-2')).toBe('rate-limited');
  });
  it('keeps retryAt and sso of a failed call per key (M3-R60); bad-request bisection records none', async () => {
    const sso = { org: 'acme', url: 'https://github.com/orgs/acme/sso' };
    const r = await resolveInHalves(['ABC-1'], async () => ({ ok: false, kind: 'rate-limited', retryAt: 99, sso }));
    expect(r.errors.get('ABC-1')).toBe('rate-limited');
    expect(r.details.get('ABC-1')).toEqual({ retryAt: 99, sso });
    const plain = await resolveInHalves(['ABC-1', 'ABC-2'], async (ks) =>
      ks.length > 1 ? { ok: false, kind: 'bad-request' } : { ok: false, kind: 'server' },
    );
    expect(plain.errors.get('ABC-2')).toBe('server');
    expect(plain.details.size).toBe(0);
  });
  it('a 200 that omits EVERY requested key is not trusted (M3-R100): unauthorized, untrusted, never not-found', async () => {
    const r = await resolveInHalves(['ABC-1', 'ABC-2'], async () => ({ ok: true, issues: new Map() }));
    expect(r.untrusted).toBe(true);
    expect(r.errors.get('ABC-1')).toBe('unauthorized');
    expect(r.errors.get('ABC-2')).toBe('unauthorized');
    const one = await resolveInHalves(['ABC-9'], async () => ({ ok: true, issues: new Map() }));
    expect(one).toMatchObject({ untrusted: true });
    expect(one.errors.get('ABC-9')).toBe('unauthorized');
  });
  it('some keys back (in any half): absent ones stay not-found and the result is trusted (M3-R31/R99)', async () => {
    const some = await resolveInHalves(['ABC-1', 'ABC-9'], async () => ({
      ok: true,
      issues: new Map([['ABC-1', issue('ABC-1')]]),
    }));
    expect(some.untrusted).toBe(false);
    const halves = await resolveInHalves(['ABC-1', 'BAD-1', 'ABC-9', 'ABC-8'], async (ks) => {
      if (ks.length > 2) return { ok: false, kind: 'bad-request' };
      return { ok: true, issues: new Map(ks.filter((k) => k === 'ABC-1').map((k) => [k, issue(k)])) };
    });
    expect(halves.untrusted).toBe(false);
    expect(halves.errors.get('ABC-9')).toBe('not-found');
    expect(halves.errors.get('BAD-1')).toBe('not-found');
  });
  it('a lone bad-request key stays not-found (a 400, not an empty 200)', async () => {
    const r = await resolveInHalves(['BAD-1'], async () => ({ ok: false, kind: 'bad-request' }));
    expect(r).toMatchObject({ untrusted: false });
    expect(r.errors.get('BAD-1')).toBe('not-found');
  });
  it('makes no call for no keys', async () => {
    const r = await resolveInHalves([], async () => {
      throw new Error('called');
    });
    expect(r.issues.size + r.errors.size).toBe(0);
  });
});

describe('project keys', () => {
  it('builds the request with startAt', () => {
    expect(buildProjectKeysRequest()).toEqual({
      method: 'GET',
      path: '/rest/api/3/project/search',
      query: { maxResults: '100', startAt: '0' },
    });
    expect(buildProjectKeysRequest(100).query?.startAt).toBe('100');
  });
  it('paginates via next', () => {
    expect(parseProjectKeys(JSON.parse(page1))).toEqual({ keys: ['ABC', 'DEF'], next: 2 });
    expect(parseProjectKeys(JSON.parse(page2))).toEqual({ keys: ['GHI'] });
  });
  it('stops on an empty non-last page and on garbage', () => {
    expect(parseProjectKeys({ isLast: false, startAt: 5, values: [] })).toEqual({ keys: [] });
    expect(parseProjectKeys(undefined)).toEqual({ keys: [] });
  });
});

describe('jira.children search', () => {
  it('is registered: jira connection, batch 50, 15 min, never final', () => {
    expect(SOURCE_QUERIES['jira.children']).toMatchObject({ connectionKind: 'jira', batch: 50, ttlMs: 15 * 60_000 });
    expect(SOURCE_QUERIES['jira.children'].final({})).toBe(false);
  });
  it('one parent: parent = A; several: parent in (A,B); fields without parent', () => {
    expect(buildChildrenSearch(['SCRUM-5'])).toEqual({
      method: 'GET',
      path: '/rest/api/3/search/jql',
      query: { jql: 'parent = SCRUM-5', fields: 'summary,status,issuetype', maxResults: '100' },
    });
    expect(buildChildrenSearch(['SCRUM-6', 'SCRUM-7']).query?.jql).toBe('parent in (SCRUM-6,SCRUM-7)');
  });
  it('withSelf: asks for the parent itself too (EG-R82)', () => {
    expect(buildChildrenSearch(['SCRUM-5'], undefined, true).query?.jql).toBe('key = SCRUM-5 OR parent = SCRUM-5');
  });
  it('asks the next page with its token', () => {
    expect(buildChildrenSearch(['SCRUM-5'], 'CAEaAggD').query).toMatchObject({
      jql: 'parent = SCRUM-5',
      nextPageToken: 'CAEaAggD',
    });
    expect(buildChildrenSearch(['SCRUM-5']).query).not.toHaveProperty('nextPageToken');
  });
  it('accepts 50 parents and throws over 50, or with none', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `ABC-${i + 1}`);
    expect(() => buildChildrenSearch(many(50))).not.toThrow();
    expect(() => buildChildrenSearch(many(51))).toThrow();
    expect(() => buildChildrenSearch([])).toThrow();
  });
  it('rejects JQL injection and non-keys', () => {
    expect(() => buildChildrenSearch(['SCRUM-5 OR project = X'])).toThrow();
    expect(() => buildChildrenSearch(['SCRUM-5', 'ABC-1) OR (1=1'])).toThrow();
    expect(() => buildChildrenSearch(['scrum-5'])).toThrow();
  });
  it('page 1 carries the next token; page 2 is the last', () => {
    const p1 = parseChildrenSearch(JSON.parse(children1), 'acme.atlassian.net');
    expect(p1.next).toBe('CAEaAggD');
    expect(p1.issues.map((i) => i.key)).toEqual(['SCRUM-6', 'SCRUM-7']);
    const p2 = parseChildrenSearch(JSON.parse(children2), 'acme.atlassian.net');
    expect(p2).not.toHaveProperty('next');
    expect(p2.issues.map((i) => i.key)).toEqual(['SCRUM-10']);
  });
  it('each issue has its summary, status, statusCategory, level and url; never hierarchyKnown (no parent asked)', () => {
    const { issues } = parseChildrenSearch(JSON.parse(children1), 'acme.atlassian.net');
    expect(issues[0]).toEqual({
      key: 'SCRUM-6',
      url: 'https://acme.atlassian.net/browse/SCRUM-6',
      summary: 'Migrate the export job',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      level: 0,
    });
    expect(issues[1]?.statusCategory).toBe('new');
    expect(parseChildrenSearch(JSON.parse(children2), 'acme.atlassian.net').issues[0]?.statusCategory).toBe('done');
  });
  it('a token on a last page, or garbage, ends the paging', () => {
    expect(parseChildrenSearch({ issues: [], nextPageToken: 't', isLast: true }, 'x')).toEqual({ issues: [] });
    expect(parseChildrenSearch({ issues: [null, { key: 5 }], nextPageToken: 7 }, 'x')).toEqual({ issues: [] });
    expect(parseChildrenSearch(undefined, 'x')).toEqual({ issues: [] });
  });
});
