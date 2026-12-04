#!/bin/sh
# Run by the sandbox host in a new workspace. The guest starts only after the object database is gone.
set -eu
repository=$1
base=$2
head=$3
pull=$4
source_dir=$(mktemp -d ./review-source.XXXXXX)
trap 'rm -rf -- "$source_dir"' EXIT
git -C "$source_dir" init -q
git -C "$source_dir" fetch --quiet --no-tags --depth=256 "$repository" "$base" "refs/pull/$pull/head:refs/review/head"
test "$(git -C "$source_dir" rev-parse refs/review/head)" = "$head"
git -C "$source_dir" cat-file -e "$base^{commit}"
git -C "$source_dir" -c core.hooksPath=/dev/null checkout -q --detach "$head"
test "$(git -C "$source_dir" rev-parse HEAD)" = "$head"
(ulimit -f 128 && git -C "$source_dir" diff --no-ext-diff --no-textconv "$base...$head" --) > scratch/review.patch
size=$(wc -c < scratch/review.patch)
test "$size" -gt 0 && test "$size" -le 48000
