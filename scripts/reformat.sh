#!/usr/bin/env bash
# shellcheck disable=SC2016 # the backquotes in messages are Markdown, not command substitution
# Rebase this branch and regenerate its Prettier reformat instead of resolving conflicts in it by hand.
#
#   scripts/reformat.sh                                  # rebase onto origin/main
#   scripts/reformat.sh --onto <new-base> <old-base>     # any `git rebase` arguments, e.g. after a lower PR changed
#
# It runs `git rebase -i` with a scripted todo list: the commit `style: format the codebase with prettier` becomes
# `npm run format` and a new commit of what it wrote, and `chore: ignore the prettier reformat in git blame` becomes a
# new commit of .git-blame-ignore-revs naming the new reformat. Every other commit is picked as usual; a conflict in one
# of those stops the rebase as usual (resolve it, `git rebase --continue`).
#
# Rewrite this stack only through this script, landing steps included (it takes any `git rebase` argument, e.g.
# `--autosquash --update-refs --force-rebase --committer-date-is-author-date origin/main`): a plain rebase leaves
# .git-blame-ignore-revs naming the old reformat.
set -euo pipefail

STYLE='style: format the codebase with prettier'
BLAME='chore: ignore the prettier reformat in git blame'

case ${1:-} in
  --edit-todo) # the rebase's sequence editor: swap the two picks for exec lines; fail if the reformat is missing
    awk -v style="$STYLE" -v blame="$BLAME" '
      /^pick / { s = $0; sub(/^pick [0-9a-f]+ (# )?/, "", s)
        if (s == style) { print "exec scripts/reformat.sh --format-commit"; found = 1; next }
        if (s == blame) { print "exec scripts/reformat.sh --blame-commit"; next } }
      { print }
      END { if (!found) { print "reformat: no \"" style "\" commit in the rebase" > "/dev/stderr"; exit 1 } }
    ' "$2" >"$2.new"
    mv "$2.new" "$2"
    exit
    ;;
  --format-commit) # run by the rebase in place of the old reformat
    npm run --silent format -- --log-level warn
    msg=(-m "$STYLE" -m 'Only what `npm run format` writes. Regenerate it with scripts/reformat.sh, never edit it by hand.')
    f=scripts/check-file-size.mjs # each file Prettier alone takes over the size budget gets an exception at its new length
    while read -r rel n; do
      old=$(git show "HEAD:src/$rel" | wc -l)
      sed -i 's/^const EXCEPTIONS = {};/const EXCEPTIONS = {\n};/' "$f"
      sed -i "/^const EXCEPTIONS = {\$/a\\  // $old lines until the Prettier reformat wrapped its long calls and objects.\n  '$rel': $n," "$f"
      msg+=(-m "$(fold -sw 100 <<<"Size exception: $rel goes from $old lines to $n with no new code, over the budget, so $f lists it with a ceiling of $n until it is split.")")
    done < <(node "$f" 2>&1 | sed -n 's/^file size: \(.*\): \([0-9]*\) lines, over the budget .*/\1 \2/p')
    node "$f" >/dev/null # anything else check:size reports stops the rebase here
    git add -u
    git commit -q "${msg[@]}"
    exit
    ;;
  --blame-commit) # run by the rebase in place of the old .git-blame-ignore-revs commit
    sha=$(git log -n1 --format=%H --grep="^$STYLE\$") # no pipe: awk's early exit would SIGPIPE git log (141) under pipefail
    printf '%s\n' '# Commits that `git blame` skips. GitHub reads this file; locally run once:' \
      "#   git config blame.ignoreRevsFile ':(optional).git-blame-ignore-revs'" \
      "# $STYLE (scripts/reformat.sh rewrites this line)" "$sha" >.git-blame-ignore-revs
    git add .git-blame-ignore-revs
    git commit -q -m "$BLAME"
    exit
    ;;
esac

[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo 'reformat: commit or stash your changes first' >&2; exit 1; }

[ $# -gt 0 ] || set -- origin/main
GIT_SEQUENCE_EDITOR="$(git rev-parse --show-toplevel)/scripts/reformat.sh --edit-todo" git rebase -i "$@"
