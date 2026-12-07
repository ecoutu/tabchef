import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = 'scripts/merge-stack.sh';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// A fake `gh`: `pr list` prints $FAKE_PRS, `api user` prints "me", any other `api` call prints $FAKE_FORCE_PUSHED;
// every call is logged to $FAKE_LOG.
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "pr list") printf '%s' "$FAKE_PRS" ;;
  "api user") echo me ;;
  "api "*) echo "\${FAKE_FORCE_PUSHED:-false}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;

type Pr = [
  number: number,
  state: string,
  base: string,
  head: string,
  title: string,
  assignee?: string,
  draft?: boolean,
];

/** Runs a --single-release dry run of `args` against the fake gh listing `prs`. */
function run(prs: Pr[], args: string[], forcePushed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'merge-stack-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const tsv = prs
    .map(([n, s, b, h, t, a = 'me', d = false]) => [n, s, b, h, `oid${n}`, t, a, d].join('\t') + '\n')
    .join('');
  const r = spawnSync('bash', [SCRIPT, '--single-release', '--dry-run', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_PRS: tsv,
      FAKE_LOG: log,
      FAKE_FORCE_PUSHED: String(forcePushed),
    },
  });
  return { status: r.status, out: r.stdout + r.stderr, calls: readFileSync(log, 'utf8').trim().split('\n') };
}

const FIRST: Pr = [1, 'OPEN', 'main', 'a', 'ci: one'];
const STACK: Pr[] = [FIRST, [2, 'OPEN', 'a', 'b', 'feat(x): two'], [3, 'OPEN', 'b', 'c', 'fix: three']];

describe('merge-stack.sh validation', () => {
  it('reads every PR with a single gh call', () => {
    const r = run(STACK, ['1', '2', '3']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Done (single-release).');
    expect(r.calls).toEqual([expect.stringMatching(/^pr list --state all /)]);
  });
  it('rejects a broken chain', () => {
    const r = run([FIRST, [2, 'OPEN', 'main', 'b', 'feat: two']], ['1', '2']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('PR #2 targets main, expected a');
  });
  it('reports a PR it cannot find', () => {
    const r = run(STACK, ['1', '7']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('PR #7 not found');
  });
  it('reports a merged PR', () => {
    const r = run([[1, 'MERGED', 'main', 'a', 'ci: one']], ['1']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('PR #1 is already merged');
  });
  it('names a replacement when GitHub closed a PR because its base was force-pushed', () => {
    const r = run([FIRST, [2, 'CLOSED', 'a', 'b', 'feat(x): two']], ['1', '2'], true);
    expect(r.status).toBe(1);
    expect(r.out).toContain('GitHub closed PR #2 when its base branch a was force-pushed');
    expect(r.out).toContain("gh pr create --base a --head b --title 'feat(x): two'");
  });
  it('reports a PR closed by hand as closed', () => {
    const r = run([FIRST, [2, 'CLOSED', 'a', 'b', 'feat(x): two']], ['1', '2'], false);
    expect(r.status).toBe(1);
    expect(r.out).toContain('PR #2 is closed');
    expect(r.out).not.toContain('force-pushed');
  });
});

describe('merge-stack.sh with no PR numbers', () => {
  it('lands the chain of your open PRs from main', () => {
    const r = run([...STACK].reverse(), []);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Stack from main: #1 #2 #3');
    expect(r.out).toContain('Done (single-release).');
  });
  it('leaves out PRs that are merged, assigned to someone else, or off the chain', () => {
    const r = run(
      [
        ...STACK,
        [4, 'MERGED', 'main', 'd', 'fix: four'],
        [5, 'OPEN', 'elsewhere', 'e', 'fix: five', 'other'],
        [6, 'OPEN', 'gone', 'f', 'fix: six'],
      ],
      [],
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('Stack from main: #1 #2 #3');
    expect(r.out).toContain('1 of your open PRs are not in the chain from main');
  });
  it('refuses when more than one open PR targets the same branch', () => {
    const r = run([...STACK, [4, 'OPEN', 'a', 'd', 'fix: four']], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain('more than one open PR targets a (#2 #4)');
    expect(r.out).not.toContain('Done');
  });
  it('starts from your PR on main that another PR is stacked on, ignoring other PRs on main', () => {
    const r = run(
      [...STACK, [8, 'OPEN', 'main', 'renovate/x', 'chore(deps): bump', ''], [9, 'OPEN', 'main', 'lone', 'fix: nine']],
      [],
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('Stack from main: #1 #2 #3');
    expect(r.out).toContain('Done (single-release).');
  });
  it('lands your only PR on main, ignoring PRs on main that are not yours', () => {
    const r = run(
      [
        [9, 'OPEN', 'main', 'lone', 'fix: nine'],
        [8, 'OPEN', 'main', 'renovate/x', 'chore(deps): bump', ''],
      ],
      [],
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('Stack from main: #9');
  });
  it('refuses when more than one of your PRs on main has a PR stacked on it', () => {
    const r = run([...STACK, [5, 'OPEN', 'main', 'five', 'fix: five'], [6, 'OPEN', 'five', 'six', 'fix: six']], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain('more than one of your open PRs on main could start the stack (#1 #5)');
  });
  it('refuses when several of your PRs on main stand alone', () => {
    const r = run([FIRST, [5, 'OPEN', 'main', 'five', 'fix: five']], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain('more than one of your open PRs on main could start the stack (#1 #5)');
  });
  it('compares branch names as text, not numbers', () => {
    const r = run(
      [
        [1, 'OPEN', 'main', '1.0', 'fix: one'],
        [2, 'OPEN', '1', 'b', 'fix: two'],
      ],
      [],
    );
    expect(r.status).toBe(0);
    expect(r.out).toContain('Stack from main: #1\n');
  });
  it('refuses a chain broken by a PR not assigned to you, instead of landing the PRs below it', () => {
    const r = run([FIRST, [2, 'OPEN', 'a', 'b', 'feat(x): two', ''], [3, 'OPEN', 'b', 'c', 'fix: three']], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain("#2 (a -> b) isn't assigned to you");
    expect(r.out).not.toContain('Done');
  });
  it("refuses when someone else's PR is stacked on top of yours", () => {
    const r = run([...STACK, [4, 'OPEN', 'c', 'd', 'fix: four', 'other']], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain("#4 (c -> d) isn't assigned to you");
    expect(r.out).not.toContain('Done');
  });
  it('refuses a draft in the stack', () => {
    const r = run([FIRST, [2, 'OPEN', 'a', 'b', 'feat(x): two', 'me', true]], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain('#2 is a draft');
    expect(r.out).not.toContain('Done');
  });
  it('refuses when none of your open PRs targets main', () => {
    const r = run([[2, 'OPEN', 'a', 'b', 'feat(x): two']], []);
    expect(r.status).toBe(1);
    expect(r.out).toContain('none of your open PRs targets main');
  });
});

// A fast-forward landing (not a dry run) against fakes. `git push origin --delete <b>` fails like GitHub does for the
// branches in $FAKE_GONE (deleted already by the repo's delete_branch_on_merge); every call is logged to $FAKE_LOG.
const FF_GH = `#!/usr/bin/env bash
echo "gh $*" >> "$FAKE_LOG"
case "$1 $2" in
  "pr list") printf '%s' "$FAKE_PRS" ;;
  "pr checks") echo "ci	pass" ;;
  "pr edit") ;;
  "pr view") echo MERGED ;;
  *) echo "unexpected gh call: $*" >&2; exit 9 ;;
esac
`;
const FF_GIT = `#!/usr/bin/env bash
echo "git $*" >> "$FAKE_LOG"
case "$1" in
  fetch|merge-base) ;;
  log) echo "fix: three" ;;
  rev-list) echo 3 ;;
  push)
    if [ "$3" = --delete ] && [[ " $FAKE_GONE " == *" $4 "* ]]; then
      echo "error: unable to delete '$4': remote ref does not exist" >&2
      echo "error: failed to push some refs to 'origin'" >&2
      exit 1
    fi
    if [ "$3" = --delete ] && [ "$4" = "$FAKE_PUSH_FAILS" ]; then echo "error: permission denied" >&2; exit 1; fi
    ;;
  *) echo "unexpected git call: $*" >&2; exit 9 ;;
esac
`;

function land(gone: string[], pushFails = '') {
  const dir = mkdtempSync(join(tmpdir(), 'merge-stack-ff-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'gh'), FF_GH, { mode: 0o755 });
  writeFileSync(join(dir, 'git'), FF_GIT, { mode: 0o755 });
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const tsv = STACK.map(([n, s, b, h, t]) => [n, s, b, h, `oid${n}`, t].join('\t') + '\n').join('');
  const r = spawnSync('bash', [SCRIPT, '--fast-forward', '1', '2', '3'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_PRS: tsv,
      FAKE_LOG: log,
      FAKE_GONE: gone.join(' '),
      FAKE_PUSH_FAILS: pushFails,
    },
  });
  return { status: r.status, out: r.stdout + r.stderr, calls: readFileSync(log, 'utf8').trim().split('\n') };
}

describe('merge-stack.sh --fast-forward branch cleanup', () => {
  it('deletes every branch of the stack after the push', () => {
    const r = land([]);
    expect(r.status).toBe(0);
    expect(r.calls.filter((c) => c.includes('--delete'))).toEqual([
      'git push origin --delete a',
      'git push origin --delete b',
      'git push origin --delete c',
    ]);
    expect(r.out).toContain('Done (fast-forward).');
  });

  it('a branch GitHub already deleted (delete_branch_on_merge) is not an error', () => {
    const r = land(['a', 'c']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Branch a was already deleted.');
    expect(r.out).toContain('Branch c was already deleted.');
    expect(r.calls).toContain('git push origin --delete b');
    expect(r.out).toContain('Done (fast-forward).');
  });

  it("any other delete failure still fails, with git's error", () => {
    const r = land([], 'b');
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('permission denied');
    expect(r.out).not.toContain('Done (fast-forward).');
  });
});
