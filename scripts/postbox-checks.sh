#!/bin/sh
# Only the container receives the worker's tree. Never run these commands on the host.
set -eu
mkdir source && cd source
tar -xf -
git init -q
git add -f --all
[ "$(git write-tree)" = "$1" ] || exit 20
shift
for root in . bb-plugin-postbox; do
  cmp "$root/package-lock.json" "/deps/$root/package-lock.json" || exit 21
  cmp "$root/package.json" "/deps/$root/package.json" || exit 21
  cp -a --no-preserve=ownership "/deps/$root/node_modules" "$root/"
done
npm run typecheck || exit 22
npm run lint || exit 23
# Always exercise the loopback coordinator, plus changed and task-requested tests.
./node_modules/.bin/vitest run --maxWorkers=2 --minWorkers=1 tests/integration/shared-026.claims.test.ts "$@" || exit 24
