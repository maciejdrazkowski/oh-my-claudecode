# CI: run the five-hour guard tool tests on macOS and Windows

## What

Adds a `test-five-hour-guard` job to `.github/workflows/ci.yml`, modeled on the existing `test-precompact-restore` job:

- matrix `macos-latest` + `windows-2022`, `fail-fast: false`;
- the same step shape as the neighboring tool-test jobs: checkout with `persist-credentials: false`, Node 20 via setup-node with the npm cache, `npm ci` (no build step: these three test files import only vitest, node builtins and `tests/tools/five-hour-guard-support.ts`);
- runs `npx vitest run tests/tools/five-hour-guard.test.ts tests/tools/five-hour-guard-settings.test.ts tests/tools/python3-in-ci.test.ts` with `continue-on-error` on that step only, so both platforms report the complete failure list without failing the run.

## Why

Today these tests execute on Linux only (`ubuntu-latest` in the `test` job): 1 of 3 operating systems. They drive the Python tool with real subprocesses and unixy assumptions (0o755 hook permissions, colon-separated PATH lookup, `/usr/bin/python3` in generated hook commands), so the first macOS run is a trial: its failure list decides what gets fixed before this job can gate a PR. Windows rides along in the same trial to size the follow-up work; per-file numbers from both runners are collected before any test gets a platform condition or a skip (none are added by this change).

## Trial-run status

- Local Linux run (node 20.19): 415 passed, 2 skipped, 0 failed of 417 tests across the three files. The 2 skips are the two `it.skipIf(!process.env.CI)` interpreter checks, which run only in CI.
- macOS and Windows numbers come from the workflow run of this branch; the test step stays `continue-on-error` until that list is triaged.

## Related open PRs

#5222, #5224 and #5227 touch provider-worker, compaction and bash-guard files; none of them touches this workflow or the guard tests, so there is no overlap.

## Notes

- No test file and no tool file is modified; no existing assertion changes.
- The Linux suite already covers these files in the `test` job; this job adds the second and third operating systems.
