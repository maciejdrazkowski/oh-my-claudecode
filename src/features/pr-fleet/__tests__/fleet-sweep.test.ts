import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import {
  AUTO_RELEASE_MARKER,
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  listFleetPrs,
  readFleetSettings,
  readFleetState,
  rearmFleetPr,
  recordFleetRound,
  sweepFleetPrs,
  type FleetContext,
} from '../index.js';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const DAY = 24 * 3600_000;
const SETTINGS = { maxRounds: 8, autoReleaseDays: 3 };
const RESULT = (status: number, stderr = '') => ({ status, stdout: '', stderr });

interface FakePr {
  number: number;
  labels: string[];
  comments: Array<{ body: string; createdAt: string }>;
  mergeable?: string;
  rollupState?: string;
}

type Hook = (args: string[]) => { status: number; stdout: string; stderr: string } | undefined;

/**
 * Stateful stand-in for `gh`: labels and comments per PR, GraphQL pages of `pageSize`, and a hook that can fail a call
 * or run a race before the call is answered. Every call is recorded.
 */
function fakeGh(prs: FakePr[], options: { pageSize?: number; hook?: Hook } = {}) {
  const calls: string[][] = [];
  const byNumber = new Map(prs.map((pr) => [pr.number, pr]));
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const flag = (args: string[], name: string): string => args[args.indexOf(name) + 1] ?? '';

  const runner: GhRunner = (args) => {
    calls.push(args);
    const injected = options.hook?.(args);
    if (injected) return injected;
    const [cmd, sub] = args;
    if (cmd === 'label' && sub === 'create') return ok();
    if (cmd === 'api' && sub === 'graphql') {
      const after = args.find((arg) => arg.startsWith('after='));
      const start = after ? Number(after.slice('after='.length)) : 0;
      const size = options.pageSize ?? 100;
      const open = [...byNumber.values()]
        .filter((pr) => pr.labels.includes(FLEET_TAKEOVER_LABEL))
        .sort((a, b) => a.number - b.number);
      const nodes = open.slice(start, start + size).map((pr) => ({
        number: pr.number,
        title: `PR ${pr.number}`,
        mergeable: pr.mergeable ?? 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        labels: { nodes: pr.labels.map((name) => ({ name })) },
        commits: {
          nodes: [{ commit: { statusCheckRollup: pr.rollupState ? { state: pr.rollupState, contexts: { nodes: [] } } : null } }],
        },
      }));
      const pageInfo = { hasNextPage: start + size < open.length, endCursor: String(start + size) };
      return ok(JSON.stringify({ data: { repository: { pullRequests: { pageInfo, nodes } } } }));
    }
    if (cmd === 'pr') {
      const target = byNumber.get(Number(args[2]));
      if (!target) return RESULT(1, `no pull request ${args[2]}`);
      if (sub === 'edit') {
        if (args.includes('--add-label')) {
          const label = flag(args, '--add-label');
          if (!target.labels.includes(label)) target.labels.push(label);
        }
        if (args.includes('--remove-label')) {
          const label = flag(args, '--remove-label');
          if (!target.labels.includes(label)) return RESULT(1, 'HTTP 404: Not Found');
          target.labels = target.labels.filter((name) => name !== label);
        }
        return ok();
      }
      if (sub === 'comment') {
        target.comments.push({ body: flag(args, '--body'), createdAt: new Date(NOW).toISOString() });
        return ok();
      }
      if (sub === 'view') {
        const field = flag(args, '--json');
        if (field === 'labels') return ok(JSON.stringify({ labels: target.labels.map((name) => ({ name })) }));
        if (field === 'comments') return ok(JSON.stringify({ comments: target.comments }));
      }
    }
    return RESULT(1, `unexpected gh call: ${args.join(' ')}`);
  };
  return { runner, calls, pr: (n: number) => byNumber.get(n)! };
}

function pr(number: number, extra: Partial<FakePr> = {}): FakePr {
  return { number, labels: [], comments: [], ...extra };
}

function effectsLockPath(stateDir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(stateDir, 'pr-fleet-locks', `${digest}.lock`);
}

const KEY = (n: number) => `github.com/o/r#${n}`;

describe('PR fleet list and sweep', () => {
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-sweep-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctxAt(gh: GhRunner, now = NOW, enabled = true): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now, enabled };
  }

  /** Escalates the PR at `at`: eight progress rounds stop babysit, so the escalation is stamped `at`. */
  function stopPr(gh: GhRunner, number: number, at: number): void {
    for (let round = 1; round <= 8; round++) {
      recordFleetRound(ctxAt(gh, at), { repo: 'o/r', pr: number, round, verdict: 'progress' });
    }
  }

  function registry(number: number) {
    return readFleetState(stateDir).prs[KEY(number)];
  }

  it('lists open takeover PRs across pages and reads CI from the head commit', () => {
    const fake = fakeGh([
      pr(1, { labels: [FLEET_TAKEOVER_LABEL] }),
      pr(2, { labels: [FLEET_TAKEOVER_LABEL], mergeable: 'CONFLICTING' }),
      pr(3, { labels: [FLEET_TAKEOVER_LABEL], rollupState: 'FAILURE' }),
    ], { pageSize: 2 });

    const rows = listFleetPrs(ctxAt(fake.runner), 'o/r');

    expect(rows.map((row) => [row.repo, row.pr, row.state])).toEqual([
      ['github.com/o/r', 1, 'idle'],
      ['github.com/o/r', 2, 'conflicting'],
      ['github.com/o/r', 3, 'ci-red'],
    ]);
    const graphql = fake.calls.filter((call) => call[0] === 'api' && call[1] === 'graphql');
    expect(graphql).toHaveLength(2);
    expect(graphql[1]).toContain('after=2');
  });

  it('releases a takeover stopped longer than the limit: comment first, then the label, and records the release', () => {
    const fake = fakeGh([pr(5)]);
    stopPr(fake.runner, 5, NOW - 4 * DAY);
    const from = fake.calls.length;

    const outcomes = sweepFleetPrs(ctxAt(fake.runner), 'o/r');

    expect(outcomes).toEqual([{ pr: 5, action: 'released', reason: 'stopped longer than the limit' }]);
    expect(fake.pr(5).labels).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
    expect(fake.pr(5).comments.some((c) => c.body.includes(AUTO_RELEASE_MARKER))).toBe(true);
    const sweepCalls = fake.calls.slice(from);
    const commentAt = sweepCalls.findIndex((c) => c[0] === 'pr' && c[1] === 'comment');
    const removeAt = sweepCalls.findIndex((c) => c.includes('--remove-label') && c.includes(FLEET_TAKEOVER_LABEL));
    expect(commentAt).toBeGreaterThanOrEqual(0);
    expect(commentAt).toBeLessThan(removeAt);
    expect(registry(5)).toMatchObject({
      takeover: false,
      needsHumanAt: expect.any(String),
      releasedAt: new Date(NOW).toISOString(),
      releasePendingAt: null,
    });
  });

  it('leaves a PR stopped within the limit alone, and releases at most AUTO_RELEASE_LIMIT per run, oldest first', () => {
    const fake = fakeGh([pr(10), pr(11), pr(12), pr(13), pr(14)]);
    stopPr(fake.runner, 10, NOW - 5 * DAY);
    stopPr(fake.runner, 11, NOW - 4 * DAY);
    stopPr(fake.runner, 12, NOW - 6 * DAY);
    stopPr(fake.runner, 13, NOW - 1 * DAY);
    stopPr(fake.runner, 14, NOW - 7 * DAY);

    const outcomes = sweepFleetPrs(ctxAt(fake.runner), 'o/r');

    // Candidates oldest first: 14 (7 days), 12 (6), 10 (5), 11 (4). Three are released; 11 waits for the next run.
    expect(outcomes.map((o) => [o.pr, o.action])).toEqual([[14, 'released'], [12, 'released'], [10, 'released']]);
    expect(registry(11)).toMatchObject({ takeover: true, releasedAt: null });
    expect(registry(13)).toMatchObject({ takeover: true, releasedAt: null });
    expect(fake.pr(13).labels).toContain(FLEET_TAKEOVER_LABEL);
  });

  it('a gh failure part-way through a release leaves the intent, and the next sweep finishes it once', () => {
    let failRemoval = false;
    const fake = fakeGh([pr(5)], {
      hook: (args) => (failRemoval && args[1] === 'edit' && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL)
        ? RESULT(1, 'forbidden')
        : undefined),
    });
    stopPr(fake.runner, 5, NOW - 4 * DAY);

    failRemoval = true;
    expect(sweepFleetPrs(ctxAt(fake.runner), 'o/r')).toEqual([
      { pr: 5, action: 'skipped', reason: 'gh pr edit failed:' },
    ]);
    expect(registry(5)).toMatchObject({ takeover: true, releasedAt: null, releasePendingAt: expect.any(String) });

    failRemoval = false;
    expect(sweepFleetPrs(ctxAt(fake.runner), 'o/r')).toEqual([
      { pr: 5, action: 'released', reason: 'finished a release interrupted earlier' },
    ]);
    expect(fake.pr(5).labels).toEqual([FLEET_NEEDS_HUMAN_LABEL]);
    expect(fake.pr(5).comments.filter((c) => c.body.includes(AUTO_RELEASE_MARKER))).toHaveLength(1);
    expect(registry(5)).toMatchObject({ takeover: false, releasedAt: new Date(NOW).toISOString(), releasePendingAt: null });
  });

  it('a gh failure on one PR does not stop the sweep from releasing the others', () => {
    let failComments = false;
    const fake = fakeGh([pr(5), pr(6)], {
      hook: (args) => (failComments && args[1] === 'comment' && args[2] === '5' ? RESULT(1, 'boom') : undefined),
    });
    stopPr(fake.runner, 5, NOW - 5 * DAY);
    stopPr(fake.runner, 6, NOW - 4 * DAY);

    failComments = true;
    const outcomes = sweepFleetPrs(ctxAt(fake.runner), 'o/r');

    expect(outcomes).toEqual([
      { pr: 5, action: 'skipped', reason: 'gh pr comment failed:' },
      { pr: 6, action: 'released', reason: 'stopped longer than the limit' },
    ]);
    expect(registry(5)).toMatchObject({ takeover: true, releasePendingAt: expect.any(String) });
    expect(registry(6)).toMatchObject({ takeover: false, releasedAt: expect.any(String) });
  });

  it('a PR re-armed between the list and its release is not released', () => {
    let rearmed = false;
    const fake = fakeGh([pr(5), pr(6)], {
      hook: (args) => {
        // PR 5 is the older candidate, so it is checked first. While it is checked, PR 6 is taken over again.
        if (!rearmed && args[1] === 'view' && args[2] === '5' && args.includes('labels')) {
          rearmed = true;
          rearmFleetPr(ctxAt(fake.runner), 'o/r', 6);
        }
        return undefined;
      },
    });
    stopPr(fake.runner, 5, NOW - 5 * DAY);
    stopPr(fake.runner, 6, NOW - 4 * DAY);

    const outcomes = sweepFleetPrs(ctxAt(fake.runner), 'o/r');

    expect(outcomes).toEqual([
      { pr: 5, action: 'released', reason: 'stopped longer than the limit' },
      { pr: 6, action: 'skipped', reason: 'escalation changed since the list; left alone' },
    ]);
    expect(fake.pr(6).labels).toEqual([FLEET_TAKEOVER_LABEL]);
    expect(registry(6)).toMatchObject({ takeover: true, releasedAt: null, needsHumanAt: null });
  });

  it('a rearm refuses to run while a release holds the PR effects lock, and runs once the lock is free', () => {
    const fake = fakeGh([pr(5)]);
    stopPr(fake.runner, 5, NOW - 4 * DAY);

    const held = acquireFileLockSync(effectsLockPath(stateDir, KEY(5)), { staleLockMs: 0 });
    expect(held).not.toBeNull();
    try {
      expect(() => rearmFleetPr({ ...ctxAt(fake.runner), stateLockTimeoutMs: 50 }, 'o/r', 5)).toThrow(/Failed to acquire file lock/);
      expect(registry(5)).toMatchObject({ takeover: true, rearmPendingAt: null });
      expect(sweepFleetPrs(ctxAt(fake.runner), 'o/r')).toEqual([
        { pr: 5, action: 'skipped', reason: 'another effect is running on this PR; left alone' },
      ]);
    } finally {
      releaseFileLockSync(held!);
    }

    expect(sweepFleetPrs(ctxAt(fake.runner), 'o/r')).toEqual([
      { pr: 5, action: 'released', reason: 'stopped longer than the limit' },
    ]);
    rearmFleetPr(ctxAt(fake.runner), 'o/r', 5);
    expect(registry(5)).toMatchObject({ takeover: true, releasedAt: null, releasePendingAt: null, needsHumanAt: null });
    expect(fake.pr(5).labels).toEqual([FLEET_TAKEOVER_LABEL]);
  });

  it('a rearm after an interrupted release clears the release intent and arms the PR again', () => {
    let failRemoval = true;
    const fake = fakeGh([pr(5)], {
      hook: (args) => (failRemoval && args[1] === 'edit' && args.includes('--remove-label') && args.includes(FLEET_TAKEOVER_LABEL)
        ? RESULT(1, 'forbidden')
        : undefined),
    });
    stopPr(fake.runner, 5, NOW - 4 * DAY);
    sweepFleetPrs(ctxAt(fake.runner), 'o/r');
    expect(registry(5)).toMatchObject({ releasePendingAt: expect.any(String) });

    failRemoval = false;
    rearmFleetPr(ctxAt(fake.runner), 'o/r', 5);

    expect(registry(5)).toMatchObject({
      takeover: true,
      releasedAt: null,
      releasePendingAt: null,
      needsHumanAt: null,
      rearmPendingAt: null,
    });
    expect(fake.pr(5).labels).toEqual([FLEET_TAKEOVER_LABEL]);
  });

  it('persists the release intent before the first gh write of the release', () => {
    let armed = false;
    let intentAtComment: string | null | undefined;
    const fake = fakeGh([pr(5)], {
      hook: (args) => {
        if (armed && args[1] === 'comment') intentAtComment = readFleetState(stateDir).prs[KEY(5)]?.releasePendingAt;
        return undefined;
      },
    });
    stopPr(fake.runner, 5, NOW - 4 * DAY);

    armed = true;
    sweepFleetPrs(ctxAt(fake.runner), 'o/r');

    expect(intentAtComment).toEqual(expect.any(String));
  });

  it('refuses to sweep while the switch is off, before any gh call, and changes nothing', () => {
    const fake = fakeGh([pr(5)]);
    stopPr(fake.runner, 5, NOW - 4 * DAY);
    const before = JSON.stringify(readFleetState(stateDir));
    const from = fake.calls.length;

    expect(() => sweepFleetPrs(ctxAt(fake.runner, NOW, false), 'o/r')).toThrow(/the PR fleet is off/);

    expect(fake.calls.slice(from)).toEqual([]);
    expect(JSON.stringify(readFleetState(stateDir))).toBe(before);
  });
});

describe('PR fleet auto-release setting', () => {
  it('takes three days when unset and accepts a fractional number of days', () => {
    expect(readFleetSettings({}).autoReleaseDays).toBe(3);
    expect(readFleetSettings({ OMC_FLEET_AUTO_RELEASE_DAYS: '1.5' }).autoReleaseDays).toBe(1.5);
  });

  it('refuses a malformed or non-positive value', () => {
    expect(() => readFleetSettings({ OMC_FLEET_AUTO_RELEASE_DAYS: '0' })).toThrow(/OMC_FLEET_AUTO_RELEASE_DAYS/);
    expect(() => readFleetSettings({ OMC_FLEET_AUTO_RELEASE_DAYS: 'soon' })).toThrow(/OMC_FLEET_AUTO_RELEASE_DAYS/);
  });
});
