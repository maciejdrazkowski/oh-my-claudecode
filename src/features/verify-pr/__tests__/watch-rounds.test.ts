import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  completeHead,
  ensureWatchState,
  loadWatchState,
  OWNER_EXIT_CODE,
  pollWatchGate,
  runWatchGate,
  startRound,
  watchIntervalMs,
  type PrFacts,
} from '../watch.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const PR = 7;
const REPO = 'octo/repo';

let root: string;
let stateDir: string;
let fleetStateDir: string;
let savedInterval: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-watch-rounds-'));
  stateDir = join(root, 'verify-pr-watch');
  fleetStateDir = join(root, 'state');
  mkdirSync(fleetStateDir, { recursive: true });
  savedInterval = process.env.OMC_VERIFY_PR_WATCH_INTERVAL_S;
  delete process.env.OMC_VERIFY_PR_WATCH_INTERVAL_S;
});

afterEach(() => {
  if (savedInterval === undefined) delete process.env.OMC_VERIFY_PR_WATCH_INTERVAL_S;
  else process.env.OMC_VERIFY_PR_WATCH_INTERVAL_S = savedInterval;
  rmSync(root, { recursive: true, force: true });
});

const open = (head: string): PrFacts => ({ state: 'OPEN', headRefOid: head });
const merged = (head: string): PrFacts => ({ state: 'MERGED', headRefOid: head });

/** A script of PR reads; a `complete` step runs inline, right before the read that follows it. */
type Step = PrFacts | { complete: string; verdict?: 'merge-ready' | 'inconclusive' };

function scripted(steps: Step[]): (pr: number, repo: string) => PrFacts {
  let index = 0;
  return () => {
    for (;;) {
      if (index >= steps.length) throw new Error('script exhausted');
      const step = steps[index++];
      if ('complete' in step) {
        completeHead(stateDir, PR, step.complete, step.verdict ?? 'merge-ready');
        continue;
      }
      return step;
    }
  };
}

describe('verify-pr watch rounds', () => {
  it('runs A, A, A, B in a round, completes A, then resyncs B and stops on MERGED; the state and the claim are removed', async () => {
    ensureWatchState(stateDir, PR);
    const lines: string[] = [];
    const sleeps: number[] = [];
    const code = await runWatchGate({
      stateDir,
      pr: PR,
      repo: REPO,
      readFacts: scripted([open(A), open(A), open(A), open(B), { complete: A }, open(B), merged(A)]),
      sleep: async (ms) => { sleeps.push(ms); },
      print: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines).toEqual([`resync ${A}`, `resync ${B}`, 'stop merged']);
    expect(sleeps).toEqual([120_000, 120_000, 120_000, 120_000, 120_000]);
    expect(existsSync(join(stateDir, `${PR}.json`))).toBe(false);
    expect(existsSync(join(stateDir, `${PR}.owner.json`))).toBe(false);
  });

  it('prints nothing for ten reads of the same head after it was completed', () => {
    ensureWatchState(stateDir, PR);
    expect(pollWatchGate(stateDir, PR, open(A))).toBe(`resync ${A}`);
    completeHead(stateDir, PR, A);
    const lines = Array.from({ length: 10 }, () => pollWatchGate(stateDir, PR, open(A))).filter((line) => line !== undefined);
    expect(lines).toEqual([]);
  });

  it('resyncs the newest deferred head after complete and drops the older deferred one', () => {
    ensureWatchState(stateDir, PR);
    const lines = [
      pollWatchGate(stateDir, PR, open(A)),
      pollWatchGate(stateDir, PR, open(B)),
      pollWatchGate(stateDir, PR, open(C)),
    ];
    completeHead(stateDir, PR, A);
    lines.push(pollWatchGate(stateDir, PR, open(C)), pollWatchGate(stateDir, PR, open(C)));
    expect(lines).toEqual([`resync ${A}`, undefined, undefined, `resync ${C}`, undefined]);
    expect(lines).not.toContain(`resync ${B}`);
  });

  it('gives one retry for an inconclusive head, then records it as inconclusive-final', () => {
    ensureWatchState(stateDir, PR);
    expect(pollWatchGate(stateDir, PR, open(A))).toBe(`resync ${A}`);
    completeHead(stateDir, PR, A, 'inconclusive');
    expect(pollWatchGate(stateDir, PR, open(A))).toBe(`resync ${A}`);
    completeHead(stateDir, PR, A, 'inconclusive');
    expect(pollWatchGate(stateDir, PR, open(A))).toBeUndefined();
    expect(pollWatchGate(stateDir, PR, open(A))).toBeUndefined();
    expect(loadWatchState(stateDir, PR)?.verifiedHeads).toEqual([{ head: A, verdict: 'inconclusive-final' }]);
  });

  it('refuses --start for a PR that the babysit takeover registry holds, with exit code 3', () => {
    writeFileSync(join(fleetStateDir, 'pr-fleet.json'), JSON.stringify({
      version: 1,
      prs: {
        [`${REPO}#5`]: {
          repo: REPO, pr: 5, rounds: 2, lastRound: 2, lastVerdict: 'progress', consecutiveFailures: 0,
          takeover: true, armedAt: '2026-12-18T10:00:00.000Z', needsHumanAt: null, releasedAt: null,
        },
      },
    }));
    const owned = startRound({ stateDir, fleetStateDir, repo: REPO, pr: 5 });
    expect(owned).toEqual({ code: OWNER_EXIT_CODE, message: 'babysit owns PR 5' });
    expect(loadWatchState(stateDir, 5)).toBeUndefined();

    const free = startRound({ stateDir, fleetStateDir, repo: REPO, pr: 6 });
    expect(free).toEqual({ code: 0, message: 'round 1' });
  });

  it('polls every 120 s by default and every OMC_VERIFY_PR_WATCH_INTERVAL_S seconds when it is set', async () => {
    expect(watchIntervalMs({})).toBe(120_000);
    expect(watchIntervalMs({ OMC_VERIFY_PR_WATCH_INTERVAL_S: '30' })).toBe(30_000);
    expect(() => watchIntervalMs({ OMC_VERIFY_PR_WATCH_INTERVAL_S: 'soon' })).toThrow(/OMC_VERIFY_PR_WATCH_INTERVAL_S/);

    const sleeps: number[] = [];
    await runWatchGate({
      stateDir,
      pr: PR,
      repo: REPO,
      readFacts: scripted([open(A), open(B), merged(B)]),
      sleep: async (ms) => { sleeps.push(ms); },
      print: () => undefined,
    });
    expect(sleeps).toEqual([120_000, 120_000]);

    process.env.OMC_VERIFY_PR_WATCH_INTERVAL_S = '30';
    const fastSleeps: number[] = [];
    await runWatchGate({
      stateDir,
      pr: PR,
      repo: REPO,
      readFacts: scripted([open(A), open(B), merged(B)]),
      sleep: async (ms) => { fastSleeps.push(ms); },
      print: () => undefined,
    });
    expect(fastSleeps).toEqual([30_000, 30_000]);
  });
});
