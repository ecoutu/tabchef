# Tabchef: instructions for Claude

## Commits: Conventional Commits only
- Every commit message follows [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<optional scope>): <summary>`.
  - Types: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `style`, `revert`.
  - Keep the summary imperative, lower case, and without a trailing period.
- The `commit-msg` hook runs commitlint (`@commitlint/config-conventional`, see `commitlint.config.*`). Never bypass it with `--no-verify`.
- Breaking changes: add `!` after the type/scope (`feat(config)!: ...`) or a `BREAKING CHANGE:` footer.
- Keep each commit to one logical change, so its type describes all of it.

## Commits: write them for the changelog
- Write each summary as the change a user sees, not the code that moved: `fix(popup): refresh tab counts after closing a project group`, not `fix: update state handling`.
- Every commit that reaches `main` must read well as a changelog line. No `wip`, `address review`, `fix lint`, `fix typo` or `fix tests` commits.
- Clean up a branch's history before opening or updating a PR, and again before landing. Rebase as needed:
  - fold follow-up fixes into the commit they fix (`git commit --fixup=<sha>`, then `git rebase -i --autosquash origin/main`);
  - split a commit that does two things, and reorder commits so each one builds and passes on its own;
  - reword a summary that is vague or has the wrong type.
- A fix of code that was never released is folded into that code's commit, never a separate `fix`.
- Add a body when the why isn't obvious from the summary.
- After rebasing a branch that is already pushed, update it with `--force-with-lease`. Ask first if another PR uses it as its base.

## Releases: semantic-release
- Merging to `main` triggers semantic-release (config in `.releaserc*`). It reads the commits on `main` since the last tag:
  - `feat` → minor
  - `fix` / `perf` → patch
  - `!` / `BREAKING CHANGE` → major
  - anything else → no release
- semantic-release alone decides the version. Never bump `package.json` versions, create tags, or edit release notes by hand.
- Pick commit types carefully, because they *are* the changelog. Don't label a user-visible fix `chore`, or a refactor `feat`.
- `main` is protected by the `protect-main` ruleset. Changes reach it through PRs. The admin bypass exists for the release job's changelog commit and for landing a prepared stack with `--fast-forward`; don't use it to push work that skipped review.

## History: never use merge commits
- **Never create merge commits.** No `git merge` without `--ff-only`, no `git pull` without `--rebase`, and no `gh pr merge --merge`.
- To update a branch from `main`, rebase: `git fetch && git rebase origin/main`.
- Repo settings squash PRs with the commit title = PR title, and `main` requires linear history.
- To land a PR, use one of these:
  - `gh pr merge --squash`: the squash commit's title (the PR title) must be a Conventional Commit. semantic-release reads it. The `pr-title` CI check enforces this, so keep PR titles conventional.
  - `gh pr merge --rebase`: every commit on the branch must be a Conventional Commit.
- Stacked PRs: keep every commit, because the commits are the changelog. Before landing:
  - restack the PRs into one line on top of `origin/main` (each PR based on the previous one);
  - fold fixes of code that was never released into the commit they fix (`git commit --fixup=<sha>`, then `git rebase -i --autosquash --update-refs origin/main`), so the changelog lists only real fixes;
  - re-sign after the rewrite (`git rebase --force-rebase --committer-date-is-author-date`);
  - to test the stack by hand, `scripts/stack-checkout.sh PR1 ... PRN` builds it into `../tabchef-stack` (no PRs: the chain of open PRs assigned to you, from `main`) and prints the folder to load unpacked.
- Then land with `scripts/merge-stack.sh --fast-forward [--dry-run] PR1 ... PRN`. It fast-forwards `main` to the top PR in one push, so semantic-release cuts one release, and GitHub marks every PR merged. `--single-release` (one squash commit for the whole stack) and `--bottom-up` (one squash per PR) remain for stacks whose history doesn't matter.
- Use `--force-with-lease` for force pushes, never plain `--force`. Never force-push `main`.

## Never commit
`docs/superpowers/**`, `MEMORY.md`, `NEXT.md`, `spikes/`, `fixtures/*.real.json`. These are local only, and most are listed in `.git/info/exclude`.

## Before committing
Run the scripts from `package.json`: `npm run lint` (it also fails a new function over cognitive complexity 15), `npm run format:check` (Prettier; `npm run format` fixes it), `npm run check`, `npm run check:deps` (import boundaries), `npm test` (it needs Chromium: see Tests). Never guess other commands.
- `check:deps` fails only on what is new against `.dependency-cruiser-known-violations.json`. Keep connector code behind `src/core/sources` / `src/engine/sources` rather than listing a violation. A listed violation that no longer occurs fails too, until `npm run check:deps:baseline` removes it (it never adds). A deliberate exception or a moved file is a hand edit of the file, explained in the commit body.
- Rewriting the import text of a listed violation (`'../keys/x'` to `'./../keys/x'`) makes its entry stale while the violation is still ignored: `check:deps:baseline` drops the entry and the violation then fails as new, so re-add it by hand.
- `npm run lint` fails a new function over cognitive complexity 15: split it rather than suppress it. Functions already over 15 are listed in `eslint-suppressions.json`, per file and count. After simplifying one, `npm run lint` fails until `npm run lint:prune` removes its entry. Never add entries (`--suppress-*`) without saying why in the commit body. Loophole: within one file, a function that shrinks frees a slot for a new one, and growth of a listed function is not gated (the PR's complexity delta report flags both when the new one is larger).

## Tests: every user-visible change ships a regression test
- Each `feat`, `fix` or `perf` commit adds or changes a test that fails without it (check by reverting the change), unless no test can reach it (below). Dependency bumps (scope `deps`) are exempt. Put it at the lowest level that catches the bug coming back:
  - `tests/` outside `ui/`, `browser/` and `e2e/`: logic (unit, Vitest);
  - `tests/ui/`: Svelte components in jsdom (rendering, events, state);
  - `tests/browser/`: components in headless Chromium, for what jsdom can't do (layout, scrolling, focus, pointer, CSS);
  - `tests/e2e/`: the built extension in Chromium (tabs, groups, the worker), through `tests/e2e/helpers.ts`; `m3.spec.ts` (`npm run e2e:m3`) for GitHub and Jira against local mock services.
- Only what no test can reach stays manual: Chrome's own UI (tab strip, context menus, opening the popup from the toolbar; `popup.html` itself is reachable in e2e) and real accounts. Write those as steps in the PR's test plan, and label a feat/fix/perf PR that has no test at all `no-test-needed`. The `PR tests` check flags a feat/fix/perf PR that changes no test file.
- `npm test` includes the browser project: run `npx playwright install chromium` once after `npm ci` (`--with-deps` on a fresh Linux machine).
- A failed e2e test leaves a trace and screenshots in `test-results/` (`test-results-m3/` for m3); CI uploads them as the `e2e-test-results` artifact (`e2e-test-results-latest-chromium` from the weekly Chromium check). Open a trace with `npx playwright show-trace <trace.zip>`.
- `npm run e2e:open` opens the extension in a browser with a remote-debugging port (`npm run e2e:open -- --demo` for demo data, `-- --headless` for agents), to explore a bug or check a change by hand before writing its test.
- Run one full suite at a time: two at once run out of memory on small machines.
