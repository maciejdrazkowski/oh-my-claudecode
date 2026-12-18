/**
 * Watch state and the watch gate for verify-pr. The gate is a Monitor-driven loop: every poll interval (120 s, or
 * OMC_VERIFY_PR_WATCH_INTERVAL_S) it reads the PR head and prints only `resync <sha>` (a new head to verify) or
 * `stop <merged|closed>`. Silence starts no turn. A stop removes the state file.
 *
 * State lives in `<stateDir>/<pr>.json`, written under its file lock. One process owns the gate at a time
 * through `<stateDir>/<pr>.owner.json`; a second gate exits with code 3.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync, withFileLockSync, type FileLockHandle } from '../../lib/file-lock.js';
import { prKey, readFleetState } from '../pr-fleet/index.js';
import { runGh } from './gh.js';

export const WATCH_INTERVAL_MS = 120_000;
export const OWNER_EXIT_CODE = 3;

/** Milliseconds between polls: OMC_VERIFY_PR_WATCH_INTERVAL_S seconds, 120 s when unset. Any other value is refused. */
export function watchIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OMC_VERIFY_PR_WATCH_INTERVAL_S;
  if (raw === undefined || raw === '') return WATCH_INTERVAL_MS;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error('OMC_VERIFY_PR_WATCH_INTERVAL_S must be a positive whole number of seconds');
  return Number(raw) * 1000;
}

export const WATCH_VERDICTS = ['merge-ready', 'inconclusive'] as const;
export type WatchVerdict = (typeof WATCH_VERDICTS)[number];

export interface VerifiedHead {
  head: string;
  /** `inconclusive-final` is set once a head has had its one retry and was still inconclusive. */
  verdict: 'merge-ready' | 'inconclusive-final';
}

export interface WatchState {
  pr: number;
  registrationNonce: string;
  /** Rounds registered with --watch; the next round is seq + 1 for a round that is not registered. */
  seq: number;
  /** Heads with a final verdict. A head listed here never gets a second resync. */
  verifiedHeads: VerifiedHead[];
  inFlightHeads: string[];
  /** Heads read while a round was in flight. The gate drops them when it resyncs the current head once the round completes. */
  deferredHeads: string[];
  /** Heads whose one inconclusive retry has been spent. */
  retriedHeads: string[];
}

export type GateAction = { kind: 'none' } | { kind: 'resync'; head: string };

export interface PrFacts {
  state: string;
  headRefOid: string;
}

const SHA = /^[0-9a-f]{40}$/;
const NONCE = /^[0-9a-f]{64}$/;

/** Shape guard: a state body must carry every field with its type. A body of identity keys only is refused. */
export function assertWatchState(value: unknown, pr: number): WatchState {
  const state = value as Partial<WatchState> | null;
  const shapeOk = typeof state === 'object' && state !== null
    && state.pr === pr
    && typeof state.registrationNonce === 'string' && NONCE.test(state.registrationNonce)
    && Number.isInteger(state.seq) && (state.seq as number) >= 0
    && isVerifiedList(state.verifiedHeads) && isShaList(state.inFlightHeads) && isShaList(state.deferredHeads) && isShaList(state.retriedHeads);
  if (!shapeOk) throw new Error(`watch state for PR ${pr} has an invalid shape`);
  return state as WatchState;
}

function isShaList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && SHA.test(item));
}

function isVerifiedList(value: unknown): value is VerifiedHead[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'object' && item !== null
    && typeof item.head === 'string' && SHA.test(item.head)
    && (item.verdict === 'merge-ready' || item.verdict === 'inconclusive-final'));
}

function isVerified(state: WatchState, head: string): boolean {
  return state.verifiedHeads.some((item) => item.head === head);
}

function statePath(stateDir: string, pr: number): string {
  return join(stateDir, `${pr}.json`);
}

export function loadWatchState(stateDir: string, pr: number): WatchState | undefined {
  const path = statePath(stateDir, pr);
  if (!existsSync(path)) return undefined;
  return assertWatchState(JSON.parse(readFileSync(path, 'utf8')), pr);
}

function emptyState(pr: number): WatchState {
  return {
    pr,
    registrationNonce: randomBytes(32).toString('hex'),
    seq: 0,
    verifiedHeads: [],
    inFlightHeads: [],
    deferredHeads: [],
    retriedHeads: [],
  };
}

/** Removes the state file of a PR. Called once the PR is merged or closed, so no later gate resumes it. */
function removeWatchState(stateDir: string, pr: number): void {
  const path = statePath(stateDir, pr);
  withFileLockSync(lockPathFor(path), () => rmSync(path, { force: true }));
}

/** Read-modify-write of one state file under its lock, written atomically. */
function updateWatchState(stateDir: string, pr: number, change: (state: WatchState) => WatchState): WatchState {
  mkdirSync(stateDir, { recursive: true });
  const path = statePath(stateDir, pr);
  return withFileLockSync(lockPathFor(path), () => {
    const current = loadWatchState(stateDir, pr) ?? emptyState(pr);
    const next = assertWatchState(change(current), pr);
    atomicWriteJsonSync(path, next);
    return next;
  });
}

/** The state for a PR, created on first use. */
export function ensureWatchState(stateDir: string, pr: number): WatchState {
  return updateWatchState(stateDir, pr, (state) => state);
}

/** Registers a round before its prepare: the sequence number grows by one. */
export function registerRound(stateDir: string, pr: number): WatchState {
  return updateWatchState(stateDir, pr, (state) => ({ ...state, seq: state.seq + 1 }));
}

/**
 * The gate's decision for one read of an open PR. Pure: returns the action and the state to persist.
 * One round at a time: a head is resynced only while no round is in flight. A head read during a round is deferred.
 * When the gate is free, the current head resyncs and the deferred heads are dropped as stale. A verified head never resyncs.
 */
export function decideGateAction(state: WatchState, facts: PrFacts): { action: GateAction; next: WatchState } {
  const head = facts.headRefOid;
  if (state.inFlightHeads.length > 0) {
    const known = state.inFlightHeads.includes(head) || isVerified(state, head) || state.deferredHeads.includes(head);
    return known
      ? { action: { kind: 'none' }, next: state }
      : { action: { kind: 'none' }, next: { ...state, deferredHeads: [...state.deferredHeads, head] } };
  }
  if (isVerified(state, head)) return { action: { kind: 'none' }, next: state };
  return {
    action: { kind: 'resync', head },
    next: { ...state, inFlightHeads: [head], deferredHeads: [] },
  };
}

/** One poll: decides from the PR facts whether a head needs a round. Returns the line to print, or undefined for silence. */
export function pollWatchGate(stateDir: string, pr: number, facts: PrFacts): string | undefined {
  if (facts.state === 'MERGED' || facts.state === 'CLOSED') return `stop ${facts.state === 'MERGED' ? 'merged' : 'closed'}`;
  const outcome: { line?: string } = {};
  updateWatchState(stateDir, pr, (state) => {
    const decided = decideGateAction(state, facts);
    if (decided.action.kind === 'resync') outcome.line = `resync ${decided.action.head}`;
    return decided.next;
  });
  return outcome.line;
}

/**
 * Ends one round for a head. A `merge-ready` verdict verifies it. The first `inconclusive` verdict gives the head one
 * retry (the next poll resyncs it again); the second is final.
 */
export function completeHead(stateDir: string, pr: number, head: string, verdict: WatchVerdict = 'merge-ready'): WatchState {
  return updateWatchState(stateDir, pr, (state) => {
    if (!state.inFlightHeads.includes(head)) throw new Error(`head ${head} is not in flight for PR ${pr}`);
    const inFlightHeads = state.inFlightHeads.filter((item) => item !== head);
    if (verdict === 'merge-ready') {
      return { ...state, inFlightHeads, verifiedHeads: [...state.verifiedHeads, { head, verdict: 'merge-ready' }] };
    }
    if (state.retriedHeads.includes(head)) {
      return { ...state, inFlightHeads, verifiedHeads: [...state.verifiedHeads, { head, verdict: 'inconclusive-final' }] };
    }
    return { ...state, inFlightHeads, retriedHeads: [...state.retriedHeads, head] };
  });
}

/** Gives back the in-flight heads so the next poll resyncs them; with resetCursor the verified and retried heads are forgotten too. */
export function releaseWatch(stateDir: string, pr: number, options: { resetCursor?: boolean } = {}): WatchState {
  return updateWatchState(stateDir, pr, (state) => ({
    ...state,
    inFlightHeads: [],
    verifiedHeads: options.resetCursor ? [] : state.verifiedHeads,
    retriedHeads: options.resetCursor ? [] : state.retriedHeads,
  }));
}

/** Clears the in-flight and deferred heads so the next poll starts the current head afresh. */
export function restartWatch(stateDir: string, pr: number): WatchState {
  return updateWatchState(stateDir, pr, (state) => ({ ...state, inFlightHeads: [], deferredHeads: [] }));
}

/** The babysit takeover registry (pr-fleet) holds an active takeover of this PR. An absent registry holds none. */
export function babysitOwnsPr(fleetStateDir: string, repo: string, pr: number): boolean {
  return readFleetState(fleetStateDir).prs[prKey(repo, pr)]?.takeover === true;
}

export interface StartRoundResult {
  code: number;
  message: string;
}

/** `--start`: refuses a PR that babysit has taken over (exit OWNER_EXIT_CODE), otherwise registers the round. */
export function startRound(options: { stateDir: string; fleetStateDir: string; repo: string; pr: number }): StartRoundResult {
  if (babysitOwnsPr(options.fleetStateDir, options.repo, options.pr)) {
    return { code: OWNER_EXIT_CODE, message: `babysit owns PR ${options.pr}` };
  }
  return { code: 0, message: `round ${registerRound(options.stateDir, options.pr).seq}` };
}

export function fetchPrFacts(pr: number, repo: string): PrFacts {
  const text = runGh(['pr', 'view', String(pr), '--repo', repo, '--json', 'state,headRefOid']);
  return JSON.parse(text) as PrFacts;
}

/**
 * The gate loop. Holds the owner lock for its lifetime; a second gate for the same PR gets null from
 * acquireFileLockSync and the caller exits with OWNER_EXIT_CODE. `once` polls a single time (for tests and the skill).
 * `sleep` is the clock between polls; it defaults to a timer of the poll interval.
 */
export async function runWatchGate(options: {
  stateDir: string;
  pr: number;
  repo: string;
  once?: boolean;
  intervalMs?: number;
  readFacts?: (pr: number, repo: string) => PrFacts;
  sleep?: (ms: number) => Promise<void>;
  print: (line: string) => void;
}): Promise<number> {
  const intervalMs = options.intervalMs ?? watchIntervalMs();
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  mkdirSync(options.stateDir, { recursive: true });
  const owner: FileLockHandle | null = acquireFileLockSync(join(options.stateDir, `${options.pr}.owner.json`));
  if (!owner) return OWNER_EXIT_CODE;
  const readFacts = options.readFacts ?? fetchPrFacts;
  try {
    for (;;) {
      const line = pollWatchGate(options.stateDir, options.pr, readFacts(options.pr, options.repo));
      if (line) options.print(line);
      if (line?.startsWith('stop ')) {
        removeWatchState(options.stateDir, options.pr);
        return 0;
      }
      if (options.once) return 0;
      await sleep(intervalMs);
    }
  } finally {
    releaseFileLockSync(owner);
  }
}
