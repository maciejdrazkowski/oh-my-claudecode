#!/bin/sh
# Control command for this change: the focused tool-test run first, then the
# standard pre-send gate, steps 1-9 (step 10 does not exist yet on this branch).
# Usage: scratch/kontrolne.sh [base-ref]   (default: origin/dev)
# Run it from the repository root. The caller owns the timeout and the
# TMPDIR: every heavy command on this machine goes through the usual wrapper.
set -e
BASE="${1:-origin/dev}"
HEAD="$(git rev-parse HEAD)"

echo '== package command: focused tool-test run =='
npm run test:run -- tests/tools/five-hour-guard.test.ts tests/tools/five-hour-guard-settings.test.ts tests/tools/python3-in-ci.test.ts

echo '== 1/9 type check =='
npx tsc --noEmit

echo '== 2/9 lint =='
npm run lint

echo '== 3/9 build =='
npm run build

echo '== 4/9 restore dist and bridge, require a clean tree =='
git checkout -- dist bridge
test -z "$(git status --porcelain)" || { echo 'worktree not clean after restore'; exit 1; }

echo '== 5/9 no committed build artifacts =='
node scripts/ci/check-no-committed-build-artifacts.mjs --base "$(git rev-parse "$BASE")" --head "$HEAD"

echo '== 6/9 inventory verify =='
npm run generate:inventory:verify

echo '== 7/9 plugin shipping verify =='
npm run plugin:shipping:verify

echo '== 8/9 prompt ssot check =='
npm run prompt-ssot:check

echo '== 9/9 full test run =='
npm run test:run

echo '== control command finished clean =='
