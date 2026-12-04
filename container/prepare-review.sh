#!/bin/sh
# Prepare the actual worktree for the review. It is safe to fetch more history from origin later.
set -eu
repository=$1
base=$2
head=$3
pull=$4
# The caller validates both frozen ids. Fetching into an empty SHA-1 worktree fails for a SHA-256 remote.
case ${#head} in
  40) format=sha1 ;;
  64) format=sha256 ;;
  *) exit 1 ;;
esac
test "${#base}" = "${#head}"
git init -q --object-format="$format" repo
git -C repo remote add origin "$repository"
git -C repo fetch --quiet --no-tags origin "$base:refs/review/base" "refs/pull/$pull/head:refs/review/head"
test "$(git -C repo rev-parse refs/review/base)" = "$base"
test "$(git -C repo rev-parse refs/review/head)" = "$head"
git -C repo -c core.hooksPath=/dev/null checkout -q --detach "$head"
test "$(git -C repo rev-parse HEAD)" = "$head"
