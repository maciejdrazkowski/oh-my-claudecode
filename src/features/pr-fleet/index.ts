/**
 * PR fleet: the registry of PRs that babysit keeps moving, and the escalation
 * of a PR to a human when babysit stops on it.
 *
 * Idea credit: qwen-code (Apache-2.0), takeover fleet visibility: a
 * `needs-human` label set on a stop, a second table of takeovers, and an
 * auto-release after a number of days with a per-run limit.
 *
 * All GitHub access goes through an injected `gh` runner, so the policy is
 * testable without a network. The registry lives in the OMC state root and a
 * corrupt file is an error, never a silent reset (a reset would lose the round
 * counts that decide escalation).
 */

import { createHash, randomUUID } from 'crypto';
import { mkdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync, withFileLockSync } from '../../lib/file-lock.js';
import { type GhRunner } from '../../factory/map-ingest.js';

export const FLEET_TAKEOVER_LABEL = 'omc:takeover';
export const FLEET_NEEDS_HUMAN_LABEL = 'omc:needs-human';
export const NEEDS_HUMAN_MARKER = '<!-- omc-fleet needs-human -->';
const ARM_MARKER_PREFIX = '<!-- omc-fleet arm:';
export const AUTO_RELEASE_MARKER = '<!-- omc-fleet auto-release -->';

const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_AUTO_RELEASE_DAYS = 3;
const CONSECUTIVE_FAILURE_LIMIT = 3;
/** Takeovers released by one sweep at most. */
export const AUTO_RELEASE_LIMIT = 3;
const DAY_MS = 24 * 3600_000;
const STATE_LOCK_TIMEOUT_MS = 10_000;
// Dead owners are reaped immediately once no tracked gh child is alive; incomplete payloads and in-flight child
// markers keep the same 30 s grace as a normal stale lock so a paused publisher is not preempted.
const EFFECTS_INCOMPLETE_GRACE_MS = 30_000;

export const FLEET_VERDICTS = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const;
export type FleetVerdict = (typeof FLEET_VERDICTS)[number];
const FAILURE_VERDICTS: ReadonlySet<FleetVerdict> = new Set<FleetVerdict>(['blocked', 'failed']);

export class FleetError extends Error {}

function configuredGhHosts(env: NodeJS.ProcessEnv): string[] {
  let configDir = env.GH_CONFIG_DIR?.trim();
  if (!configDir) {
    if (env.XDG_CONFIG_HOME?.trim()) configDir = join(env.XDG_CONFIG_HOME.trim(), 'gh');
    else if (process.platform === 'win32' && (env.AppData || env.APPDATA)) configDir = join((env.AppData || env.APPDATA)!, 'GitHub CLI');
    else {
      const home = env.HOME || env.USERPROFILE;
      if (!home) return [];
      configDir = join(home, '.config', 'gh');
    }
  }
  const hostsPath = join(configDir, 'hosts.yml');
  let raw: string;
  try {
    raw = readFileSync(hostsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new FleetError(`cannot read gh config ${hostsPath}: ${(error as Error).message}`);
  }
  const hosts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([^\s#].*?):\s*(?:#.*)?$/.exec(line);
    if (match) hosts.push(match[1]!.trim().replace(/^['"]|['"]$/g, '').toLowerCase());
  }
  return hosts;
}

function resolveDefaultGhHost(env: NodeJS.ProcessEnv): string {
  const explicit = env.GH_HOST?.trim().toLowerCase();
  if (explicit) return explicit;
  const hosts = configuredGhHosts(env);
  // gh falls back to github.com unless exactly one configured host is present in hosts.yml.
  return hosts.length === 1 ? hosts[0]! : 'github.com';
}

/** Canonicalize gh's `--repo [HOST/]OWNER/REPO` spelling with the resolved host always explicit. */
export function canonicalRepo(repo: string, env: NodeJS.ProcessEnv = process.env): string {
  const parts = repo.trim().split('/');
  let host: string;
  let owner: string;
  let name: string;
  if (parts.length === 2) {
    host = resolveDefaultGhHost(env);
    [owner, name] = parts;
  } else if (parts.length === 3) {
    [host, owner, name] = parts;
    host = host.toLowerCase();
  } else {
    throw new FleetError(`repo must be OWNER/REPO or HOST/OWNER/REPO, got "${repo}"`);
  }
  if (!host || !owner || !name) throw new FleetError(`repo must be OWNER/REPO or HOST/OWNER/REPO, got "${repo}"`);
  return `${host}/${owner.toLowerCase()}/${name.toLowerCase()}`;
}

/** The feature is off unless OMC_FLEET is exactly "1". */
export function fleetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_FLEET === '1';
}

export interface FleetSettings {
  maxRounds: number;
  autoReleaseDays: number;
}

function readPositive(raw: string | undefined, name: string, fallback: number, integer: boolean): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new FleetError(`${name} must be a positive ${integer ? 'integer' : 'number'}, got "${raw}"`);
  }
  return value;
}

/** Unset variables take the defaults; a malformed value is refused, not guessed. */
export function readFleetSettings(env: NodeJS.ProcessEnv = process.env): FleetSettings {
  return {
    maxRounds: readPositive(env.OMC_FLEET_MAX_ROUNDS, 'OMC_FLEET_MAX_ROUNDS', DEFAULT_MAX_ROUNDS, true),
    autoReleaseDays: readPositive(env.OMC_FLEET_AUTO_RELEASE_DAYS, 'OMC_FLEET_AUTO_RELEASE_DAYS', DEFAULT_AUTO_RELEASE_DAYS, false),
  };
}

export interface FleetContext {
  /** Directory holding pr-fleet.json (the OMC state directory, resolved by the caller). */
  stateDir: string;
  gh: GhRunner;
  settings: FleetSettings;
  /** Set by the caller from fleetEnabled(). Recording and rearming refuse to run while it is false. */
  enabled: boolean;
  now: number;
  /** How long a registry write waits for the lock. Defaults to 10 s; tests shorten it. */
  stateLockTimeoutMs?: number;
}

export interface FleetEntry {
  repo: string;
  pr: number;
  rounds: number;
  lastRound: number;
  lastVerdict: FleetVerdict;
  consecutiveFailures: number;
  takeover: boolean;
  /** Unique id of this takeover arm; ties the once-per-arm marker comment to the arm. */
  armId: string;
  /** When the takeover began or was last re-armed; legacy marker comments older than this do not count. */
  armedAt: string;
  /** When the PR was escalated to a human; null while babysit still works on it. */
  needsHumanAt: string | null;
  /** When an escalation became due; stays set until its label and comment effects complete. */
  escalationPendingAt: string | null;
  /** When a rearm began; stays set until its label edits and state reset complete. */
  rearmPendingAt: string | null;
  /** When a sweep released the takeover; null while the takeover stands. */
  releasedAt: string | null;
  /** When a release began; stays set until its comment, label removal and state write complete. */
  releasePendingAt: string | null;
}

export interface FleetState {
  version: 1;
  prs: Record<string, FleetEntry>;
}

const FleetVerdictSchema = z.enum(FLEET_VERDICTS);
const FleetEntrySchema: z.ZodType<FleetEntry> = z.object({
  repo: z.string().min(1),
  pr: z.number().int().positive(),
  rounds: z.number().int().nonnegative(),
  lastRound: z.number().int().nonnegative(),
  lastVerdict: FleetVerdictSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  takeover: z.boolean(),
  armId: z.string().min(1),
  armedAt: z.string().datetime(),
  needsHumanAt: z.string().datetime().nullable(),
  escalationPendingAt: z.string().datetime().nullable(),
  rearmPendingAt: z.string().datetime().nullable(),
  releasedAt: z.string().datetime().nullable(),
  releasePendingAt: z.string().datetime().nullable(),
});
const FleetStateSchema: z.ZodType<FleetState> = z.object({
  version: z.literal(1),
  prs: z.record(FleetEntrySchema),
}).superRefine((state, ctx) => {
  for (const [key, entry] of Object.entries(state.prs)) {
    const expected = prKey(entry.repo, entry.pr);
    if (key !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prs', key],
        message: `registry key "${key}" does not match entry identity "${expected}"`,
      });
    }
  }
});

export function prKey(repo: string, pr: number): string {
  return `${canonicalRepo(repo)}#${pr}`;
}

function statePath(stateDir: string): string {
  return join(stateDir, 'pr-fleet.json');
}

export function readFleetState(stateDir: string): FleetState {
  const path = statePath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, prs: {} };
    throw new FleetError(`cannot read ${path} (fix or remove it; a reset would lose the round counts): ${(error as Error).message}`);
  }
  try {
    return FleetStateSchema.parse(JSON.parse(raw));
  } catch (error) {
    throw new FleetError(`cannot read ${path} (fix or remove it; a reset would lose the round counts): ${(error as Error).message}`);
  }
}

function writeFleetState(stateDir: string, state: FleetState): void {
  mkdirSync(stateDir, { recursive: true });
  atomicWriteJsonSync(statePath(stateDir), state);
}

/**
 * Read, change and write the registry under one lock, so a write from another `omc fleet` process is not lost. The
 * change must not wait on GitHub: callers do their gh calls outside it.
 */
function updateFleetState<T>(ctx: FleetContext, update: (state: FleetState) => T): T {
  return withFileLockSync(lockPathFor(statePath(ctx.stateDir)), () => {
    const state = readFleetState(ctx.stateDir);
    const result = update(state);
    writeFleetState(ctx.stateDir, state);
    return result;
  }, { timeoutMs: ctx.stateLockTimeoutMs ?? STATE_LOCK_TIMEOUT_MS });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Per-PR lock that serializes escalation and rearm GitHub effects across processes. */
function effectsLockPath(stateDir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(stateDir, 'pr-fleet-locks', `${digest}.lock`);
}

/** PID file for the gh subprocess currently running an effect; a surviving child keeps the lock from being reaped. */
function effectsChildPidPath(stateDir: string, key: string): string {
  return `${effectsLockPath(stateDir, key)}.child`;
}

function effectsLockOptions(stateDir: string, key: string, timeoutMs = 0) {
  return {
    timeoutMs,
    staleLockMs: 0,
    incompleteGraceMs: EFFECTS_INCOMPLETE_GRACE_MS,
    relatedPidFiles: [effectsChildPidPath(stateDir, key)],
  };
}

/** Tell defaultGhRunner to publish its child PID to this PR's effects pid file while a gh effect runs. */
function withEffectTracking<T>(stateDir: string, key: string, fn: () => T): T {
  const pidFile = effectsChildPidPath(stateDir, key);
  const previous = process.env.OMC_FLEET_GH_PID_FILE;
  process.env.OMC_FLEET_GH_PID_FILE = pidFile;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
    else process.env.OMC_FLEET_GH_PID_FILE = previous;
  }
}

function clearEffectChildPidFile(stateDir: string, key: string): void {
  const pidFile = effectsChildPidPath(stateDir, key);
  try {
    const parsed = JSON.parse(readFileSync(pidFile, 'utf-8')) as { cleanupPending?: unknown } | null;
    // Fail closed: preserve pending, unmarked, or corrupt markers as ownership fences.
    if (!parsed || typeof parsed !== 'object' || parsed.cleanupPending !== false) return;
  } catch {
    return;
  }
  rmSync(pidFile, { force: true });
}

/** Run one gh call; a non-zero status is an error carrying gh's own diagnostics. */
function run(ctx: FleetContext, args: string[]): string {
  const result = ctx.gh(args);
  if (result.status !== 0) {
    throw new FleetError(`gh ${args.slice(0, 2).join(' ')} failed:\n${result.stderr.trim().slice(0, 400)}`);
  }
  return result.stdout;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FleetError(`cannot parse gh output for ${what}`);
  }
}

/**
 * Creates the two fleet labels. Each label is created directly rather than looked up first: a label list is capped and
 * can miss a label that exists, so "already exists" is the answer that means the label is in place.
 */
function ensureFleetLabels(ctx: FleetContext, repo: string): void {
  for (const label of [FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]) {
    const result = ctx.gh(['label', 'create', label, '--repo', repo, '--color', '7c7c7c']);
    if (result.status !== 0 && !/already exists/i.test(result.stderr)) {
      throw new FleetError(`gh label create failed:\n${result.stderr.trim().slice(0, 400)}`);
    }
  }
}

function assertFleetEnabled(ctx: FleetContext): void {
  if (!ctx.enabled) throw new FleetError('the PR fleet is off; set OMC_FLEET=1 to use it');
}

function editLabel(ctx: FleetContext, repo: string, pr: number, flag: '--add-label' | '--remove-label', label: string): void {
  run(ctx, ['pr', 'edit', String(pr), '--repo', repo, flag, label]);
}

/** True when this arm's marker comment exists (legacy marker comments without an arm key fall back to the timestamp). */
function markerCommentSince(ctx: FleetContext, repo: string, pr: number, marker: string, armId: string, since: string): boolean {
  const view = parseJson<{ comments?: Array<{ body?: string; createdAt?: string }> }>(
    run(ctx, ['pr', 'view', String(pr), '--repo', repo, '--json', 'comments']),
    `pr view ${repo}#${pr}`,
  );
  const sinceMs = Date.parse(since);
  const armTag = `${ARM_MARKER_PREFIX}${armId} -->`;
  return (view.comments ?? []).some((c) => {
    const body = c.body ?? '';
    if (!body.includes(marker)) return false;
    if (body.includes(armTag)) return true;
    if (body.includes(ARM_MARKER_PREFIX)) return false;
    return Date.parse(c.createdAt ?? '') >= sinceMs;
  });
}

function escalate(ctx: FleetContext, entry: FleetEntry): void {
  editLabel(ctx, entry.repo, entry.pr, '--add-label', FLEET_NEEDS_HUMAN_LABEL);
  if (!markerCommentSince(ctx, entry.repo, entry.pr, NEEDS_HUMAN_MARKER, entry.armId, entry.armedAt)) {
    const body = [
      NEEDS_HUMAN_MARKER,
      `${ARM_MARKER_PREFIX}${entry.armId} -->`,
      '',
      `Automated babysit stopped on this PR after ${entry.rounds} rounds, with ${entry.consecutiveFailures} failed rounds in a row. It is labelled \`${FLEET_NEEDS_HUMAN_LABEL}\` for a person to look at.`,
    ].join('\n');
    run(ctx, ['pr', 'comment', String(entry.pr), '--repo', entry.repo, '--body', body]);
  }
}

/**
 * Applies a pending escalation while holding the per-PR effects lock. A dead owner's lock is reaped immediately
 * (`staleLockMs: 0`), so a later process resumes the pending escalation after a crash. When another live process
 * holds the lock, this process leaves the pending work to it and returns null.
 */
function escalateIfPending(ctx: FleetContext, key: string): FleetEntry | null {
  const handle = acquireFileLockSync(effectsLockPath(ctx.stateDir, key), effectsLockOptions(ctx.stateDir, key));
  if (!handle) return null;
  try {
    return withEffectTracking(ctx.stateDir, key, () => {
      const current = readFleetState(ctx.stateDir).prs[key];
      if (!current || current.needsHumanAt !== null || current.escalationPendingAt === null || current.rearmPendingAt !== null) return null;
      escalate(ctx, current);
      const completedAt = iso(ctx.now);
      return updateFleetState(ctx, (state) => {
        const live = state.prs[key];
        if (!live || live.needsHumanAt !== null || live.escalationPendingAt === null) return live ?? current;
        const completed: FleetEntry = { ...live, needsHumanAt: completedAt, escalationPendingAt: null };
        state.prs[key] = completed;
        return completed;
      });
    });
  } finally {
    try {
      clearEffectChildPidFile(ctx.stateDir, key);
    } finally {
      releaseFileLockSync(handle);
    }
  }
}

export interface RoundInput {
  repo: string;
  pr: number;
  round: number;
  verdict: FleetVerdict;
}

const RoundInputSchema: z.ZodType<RoundInput> = z.object({
  repo: z.string().min(1),
  pr: z.number().int().positive(),
  round: z.number().int().nonnegative(),
  verdict: FleetVerdictSchema,
});

/**
 * Records one babysit round. The first record takes the PR over (`omc:takeover`).
 * Escalation happens once per PR: after `maxRounds` records, or after three
 * failed rounds in a row, babysit's stop gets `omc:needs-human` and one comment.
 * The round and the pending escalation marker are persisted before the GitHub
 * calls and are independent of later verdicts, so a failed or interrupted
 * escalation retries on the next record instead of losing the notification.
 * A per-PR effects lock keeps concurrent records and rearm from duplicating or
 * invalidating the GitHub effects.
 */
export function recordFleetRound(ctx: FleetContext, rawInput: RoundInput): FleetEntry {
  assertFleetEnabled(ctx);
  const parsed = RoundInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new FleetError(`invalid fleet round input: ${details}`);
  }
  const input = { ...parsed.data, repo: canonicalRepo(parsed.data.repo) };
  const key = prKey(input.repo, input.pr);
  const existing = readFleetState(ctx.stateDir).prs[key];
  if (existing && existing.rearmPendingAt !== null) {
    withFileLockSync(
      effectsLockPath(ctx.stateDir, key),
      () => {
        try {
          const current = readFleetState(ctx.stateDir).prs[key];
          if (current && current.rearmPendingAt !== null) applyRearm(ctx, input.repo, input.pr, key);
        } finally {
          clearEffectChildPidFile(ctx.stateDir, key);
        }
      },
      effectsLockOptions(ctx.stateDir, key, ctx.stateLockTimeoutMs ?? STATE_LOCK_TIMEOUT_MS),
    );
  }
  if (!readFleetState(ctx.stateDir).prs[key]) {
    ensureFleetLabels(ctx, input.repo);
    editLabel(ctx, input.repo, input.pr, '--add-label', FLEET_TAKEOVER_LABEL);
  }
  const recorded = updateFleetState(ctx, (state) => {
    const previous: FleetEntry = state.prs[key] ?? {
      repo: input.repo,
      pr: input.pr,
      rounds: 0,
      lastRound: 0,
      lastVerdict: input.verdict,
      consecutiveFailures: 0,
      takeover: true,
      armId: randomUUID(),
      armedAt: iso(ctx.now),
      needsHumanAt: null,
      escalationPendingAt: null,
      rearmPendingAt: null,
      releasedAt: null,
      releasePendingAt: null,
    };
    const next: FleetEntry = {
      ...previous,
      rounds: previous.rounds + 1,
      lastRound: input.round,
      lastVerdict: input.verdict,
      consecutiveFailures: FAILURE_VERDICTS.has(input.verdict) ? previous.consecutiveFailures + 1 : 0,
    };
    const stopped = next.rounds >= ctx.settings.maxRounds || next.consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT;
    if (next.needsHumanAt === null && stopped && next.escalationPendingAt === null) {
      next.escalationPendingAt = iso(ctx.now);
    }
    state.prs[key] = next;
    return { entry: next, pending: next.needsHumanAt === null && next.escalationPendingAt !== null };
  });

  if (!recorded.pending) return recorded.entry;
  return escalateIfPending(ctx, key) ?? recorded.entry;
}

function isLabelAbsentFailure(stderr: string): boolean {
  // Ignore GH_DEBUG=api diagnostic lines (prefixed with `* `) so unrelated 404 fragments cannot mask real errors.
  const meaningful = stderr.split(/\r?\n/).filter((line) => !/^\s*\*/.test(line)).join('\n');
  return /(?:^|\n)\s*HTTP 404:\s*Not Found\b/i.test(meaningful)
    || /\blabel\b[^\n]*(?:\bnot found\b|does not exist)/i.test(meaningful);
}

/** Finish a rearm whose intent is already persisted. The caller must hold the per-PR effects lock. */
function applyRearm(ctx: FleetContext, repo: string, pr: number, key: string): FleetEntry {
  return withEffectTracking(ctx.stateDir, key, () => {
    const removed = ctx.gh(['pr', 'edit', String(pr), '--repo', repo, '--remove-label', FLEET_NEEDS_HUMAN_LABEL]);
    if (removed.status !== 0 && !isLabelAbsentFailure(removed.stderr)) {
      throw new FleetError(`gh pr edit failed:\n${removed.stderr.trim().slice(0, 400)}`);
    }
    editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);

    return updateFleetState(ctx, (state) => {
      const current = state.prs[key];
      if (!current) throw new FleetError(`no fleet record for ${key}`);
      const rearmed: FleetEntry = {
        ...current,
        rounds: 0,
        consecutiveFailures: 0,
        takeover: true,
        armId: randomUUID(),
        armedAt: iso(ctx.now),
        needsHumanAt: null,
        escalationPendingAt: null,
        rearmPendingAt: null,
        releasedAt: null,
        releasePendingAt: null,
      };
      state.prs[key] = rearmed;
      return rearmed;
    });
  });
}

export type FleetPrState = 'working' | 'conflicting' | 'ci-red' | 'idle' | 'needs-human';

export interface FleetListRow {
  repo: string;
  pr: number;
  title: string;
  state: FleetPrState;
}

interface GhFleetPr {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
  mergeable?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
}

interface TakeoverPrNode {
  number: number;
  title?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  labels?: { nodes?: Array<{ name?: string }> } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          state?: string | null;
          contexts?: { nodes?: Array<{ conclusion?: string | null; state?: string | null }> } | null;
        } | null;
      } | null;
    } | null> | null;
  } | null;
}

interface TakeoverPrsResponse {
  data?: {
    repository?: {
      pullRequests?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: TakeoverPrNode[];
      };
    };
  };
  errors?: Array<{ message?: string }>;
}

function takeoverPrsQuery(includeListFields: boolean): string {
  const fields = includeListFields
    ? `
        number
        title
        mergeable
        mergeStateStatus
        labels(first: 100) { nodes { name } }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 100) { nodes { ... on CheckRun { conclusion } ... on StatusContext { state } } }
              }
            }
          }
        }`
    : `
        number
        labels(first: 100) { nodes { name } }`;
  return `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: OPEN, labels: ["${FLEET_TAKEOVER_LABEL}"], orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {${fields}
      }
    }
  }
}`;
}

const LIST_TAKEOVER_PRS_QUERY = takeoverPrsQuery(true);
const SWEEP_TAKEOVER_PRS_QUERY = takeoverPrsQuery(false);

function splitCanonicalRepo(repo: string): { host: string; owner: string; name: string } {
  const parts = repo.split('/');
  const [host, owner, name] = parts;
  if (parts.length !== 3 || !host || !owner || !name) throw new FleetError(`repo must be HOST/OWNER/REPO, got "${repo}"`);
  return { host, owner, name };
}

function toFleetPr(node: TakeoverPrNode): GhFleetPr {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const checks = (rollup?.contexts?.nodes ?? []).flatMap((check) => {
    const result: { conclusion?: string; state?: string } = {};
    if (check.conclusion) result.conclusion = check.conclusion;
    if (check.state) result.state = check.state;
    return [result];
  });
  // The contexts connection above is capped at 100; the aggregate rollup state still covers the rest of a large matrix.
  if (rollup?.state) checks.push({ state: rollup.state });
  return {
    number: node.number,
    title: node.title ?? '',
    labels: (node.labels?.nodes ?? []).flatMap((label) => (label.name ? [{ name: label.name }] : [])),
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    statusCheckRollup: checks,
  };
}

/** All open PRs carrying omc:takeover, following GitHub's cursor pagination past any single-page cap. */
function fetchTakeoverPrs(ctx: FleetContext, repo: string, includeListFields: boolean): GhFleetPr[] {
  const { host, owner, name } = splitCanonicalRepo(repo);
  const query = includeListFields ? LIST_TAKEOVER_PRS_QUERY : SWEEP_TAKEOVER_PRS_QUERY;
  const prs: GhFleetPr[] = [];
  const seenCursors = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const args = ['api', 'graphql', '--hostname', host, '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
    if (after) args.push('-f', `after=${after}`);
    const response = parseJson<TakeoverPrsResponse>(run(ctx, args), `pr list ${repo}`);
    if (response.errors?.length) {
      throw new FleetError(`gh api graphql failed for pr list ${repo}: ${response.errors[0]?.message ?? 'unknown error'}`);
    }
    const connection = response.data?.repository?.pullRequests;
    if (!connection) throw new FleetError(`cannot parse gh output for pr list ${repo}`);
    for (const node of connection.nodes ?? []) {
      if (typeof node.number === 'number') prs.push(toFleetPr(node));
    }
    if (!connection.pageInfo?.hasNextPage) break;
    const next = connection.pageInfo.endCursor;
    if (!next || seenCursors.has(next)) throw new FleetError(`pr list ${repo} pagination made no progress`);
    seenCursors.add(next);
    after = next;
  }
  return prs;
}

const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const FAILED_CHECK_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);

/**
 * One state per PR, first match wins: needs-human (escalated), conflicting
 * (CONFLICTING or DIRTY), ci-red (a failed check), idle (no record, or the last
 * round was a wait), working (otherwise).
 */
function classifyFleetPr(pr: GhFleetPr, entry: FleetEntry | undefined): FleetPrState {
  if (pr.labels.some((label) => label.name === FLEET_NEEDS_HUMAN_LABEL)) return 'needs-human';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return 'conflicting';
  const red = (pr.statusCheckRollup ?? []).some(
    (check) => FAILED_CHECK_CONCLUSIONS.has(check.conclusion ?? '') || FAILED_CHECK_STATES.has(check.state ?? ''),
  );
  if (red) return 'ci-red';
  if (!entry || entry.lastVerdict === 'waiting') return 'idle';
  return 'working';
}

/** Every open PR that carries omc:takeover, with its state. Read-only: it does not check the switch. */
export function listFleetPrs(ctx: FleetContext, repo: string): FleetListRow[] {
  const canonical = canonicalRepo(repo);
  const state = readFleetState(ctx.stateDir);
  return fetchTakeoverPrs(ctx, canonical, true).map((pr) => ({
    repo: canonical,
    pr: pr.number,
    title: pr.title,
    state: classifyFleetPr(pr, state.prs[prKey(canonical, pr.number)]),
  }));
}

export interface SweepOutcome {
  pr: number;
  action: 'released' | 'skipped';
  reason: string;
}

function hasFleetLabels(labels: Array<{ name: string }>): boolean {
  const names = new Set(labels.map((label) => label.name));
  return names.has(FLEET_TAKEOVER_LABEL) && names.has(FLEET_NEEDS_HUMAN_LABEL);
}

function firstLine(error: FleetError): string {
  return error.message.split('\n')[0] ?? error.message;
}

/** Removes a label; a 404 means it is already gone, which is the state a finished release or rearm leaves. */
function removeLabelToleratingMissing(ctx: FleetContext, repo: string, pr: number, label: string): void {
  const removed = ctx.gh(['pr', 'edit', String(pr), '--repo', repo, '--remove-label', label]);
  if (removed.status !== 0 && !isLabelAbsentFailure(removed.stderr)) {
    throw new FleetError(`gh pr edit failed:\n${removed.stderr.trim().slice(0, 400)}`);
  }
}

function releaseComment(ctx: FleetContext): string {
  return [
    AUTO_RELEASE_MARKER,
    '',
    `The takeover of this PR was released automatically: babysit has stayed stopped for more than ${ctx.settings.autoReleaseDays} days. \`${FLEET_NEEDS_HUMAN_LABEL}\` stays on it. Run \`omc fleet rearm\` to take the PR over again.`,
  ].join('\n');
}

/** A takeover a sweep may release: armed, escalated, and with no effect half-finished. */
function releasable(entry: FleetEntry | undefined): entry is FleetEntry {
  return entry !== undefined && entry.takeover && entry.needsHumanAt !== null
    && entry.escalationPendingAt === null && entry.rearmPendingAt === null && entry.releasePendingAt === null;
}

interface ReleaseCandidate {
  pr: number;
  stoppedAt: number;
  armId: string;
  needsHumanAt: string;
}

/** The release lands only while the entry is still the escalation the list chose: same arm, same stop. */
function stillCandidate(entry: FleetEntry | undefined, candidate: ReleaseCandidate): entry is FleetEntry {
  return releasable(entry) && entry.armId === candidate.armId && entry.needsHumanAt === candidate.needsHumanAt;
}

/** Finishes a release whose intent is already persisted. The caller must hold the per-PR effects lock. */
function applyRelease(ctx: FleetContext, repo: string, pr: number, key: string): void {
  withEffectTracking(ctx.stateDir, key, () => {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!current || current.releasePendingAt === null) throw new FleetError(`no pending release for ${key}`);
    // The comment goes before the label: if the label edit fails, the intent stays and the next sweep finishes the release.
    if (!markerCommentSince(ctx, repo, pr, AUTO_RELEASE_MARKER, current.armedAt)) {
      run(ctx, ['pr', 'comment', String(pr), '--repo', repo, '--body', releaseComment(ctx)]);
    }
    removeLabelToleratingMissing(ctx, repo, pr, FLEET_TAKEOVER_LABEL);
    updateFleetState(ctx, (state) => {
      const live = state.prs[key];
      if (!live) throw new FleetError(`no fleet record for ${key}`);
      state.prs[key] = { ...live, takeover: false, releasedAt: iso(ctx.now), releasePendingAt: null };
    });
  });
}

/** Releases one candidate under the PR's effects lock. Reads are checked again under the lock before the intent is written. */
function releaseCandidate(ctx: FleetContext, repo: string, candidate: ReleaseCandidate): SweepOutcome {
  const key = prKey(repo, candidate.pr);
  const handle = acquireFileLockSync(effectsLockPath(ctx.stateDir, key), effectsLockOptions(ctx.stateDir, key));
  if (!handle) return { pr: candidate.pr, action: 'skipped', reason: 'another effect is running on this PR; left alone' };
  try {
    return withEffectTracking(ctx.stateDir, key, (): SweepOutcome => {
      if (!stillCandidate(readFleetState(ctx.stateDir).prs[key], candidate)) {
        return { pr: candidate.pr, action: 'skipped', reason: 'escalation changed since the list; left alone' };
      }
      const live = parseJson<{ labels?: Array<{ name: string }> }>(
        run(ctx, ['pr', 'view', String(candidate.pr), '--repo', repo, '--json', 'labels']),
        `pr view ${repo}#${candidate.pr}`,
      );
      if (!hasFleetLabels(live.labels ?? [])) {
        return { pr: candidate.pr, action: 'skipped', reason: 'labels changed since the list; left alone' };
      }
      // The intent is written before the first gh write of the release, so a failure part-way is finished by the next sweep.
      updateFleetState(ctx, (state) => {
        const current = state.prs[key];
        if (!current) throw new FleetError(`no fleet record for ${key}`);
        state.prs[key] = { ...current, releasePendingAt: iso(ctx.now) };
      });
      applyRelease(ctx, repo, candidate.pr, key);
      return { pr: candidate.pr, action: 'released', reason: 'stopped longer than the limit' };
    });
  } finally {
    try {
      clearEffectChildPidFile(ctx.stateDir, key);
    } finally {
      releaseFileLockSync(handle);
    }
  }
}

/**
 * Releases the takeover of PRs that have stayed stopped longer than
 * autoReleaseDays: posts one comment, removes omc:takeover and keeps
 * omc:needs-human. Candidates are the open PRs carrying both labels whose
 * escalation is older than the limit; the oldest go first, at most
 * AUTO_RELEASE_LIMIT per run. A release an earlier run left unfinished is
 * completed first. Every candidate is checked again under the PR's effects lock
 * before anything is written, so a rearm during the sweep is never undone.
 */
export function sweepFleetPrs(ctx: FleetContext, repo: string): SweepOutcome[] {
  assertFleetEnabled(ctx);
  const canonical = canonicalRepo(repo);
  const outcomes: SweepOutcome[] = [];

  for (const [key, entry] of Object.entries(readFleetState(ctx.stateDir).prs)) {
    if (entry.repo !== canonical || entry.releasePendingAt === null || entry.rearmPendingAt !== null) continue;
    const handle = acquireFileLockSync(effectsLockPath(ctx.stateDir, key), effectsLockOptions(ctx.stateDir, key));
    if (!handle) continue;
    try {
      withEffectTracking(ctx.stateDir, key, () => {
        const current = readFleetState(ctx.stateDir).prs[key];
        if (!current || current.releasePendingAt === null || current.rearmPendingAt !== null) return;
        applyRelease(ctx, canonical, entry.pr, key);
        outcomes.push({ pr: entry.pr, action: 'released', reason: 'finished a release interrupted earlier' });
      });
    } catch (error) {
      if (!(error instanceof FleetError)) throw error;
      outcomes.push({ pr: entry.pr, action: 'skipped', reason: firstLine(error) });
    } finally {
      try {
        clearEffectChildPidFile(ctx.stateDir, key);
      } finally {
        releaseFileLockSync(handle);
      }
    }
  }

  const listed = fetchTakeoverPrs(ctx, canonical, false);
  const state = readFleetState(ctx.stateDir);
  const cutoff = ctx.now - ctx.settings.autoReleaseDays * DAY_MS;
  const candidates: ReleaseCandidate[] = [];
  for (const pr of listed) {
    const entry = state.prs[prKey(canonical, pr.number)];
    if (!hasFleetLabels(pr.labels) || !releasable(entry) || entry.needsHumanAt === null) continue;
    const stoppedAt = Date.parse(entry.needsHumanAt);
    if (stoppedAt < cutoff) candidates.push({ pr: pr.number, stoppedAt, armId: entry.armId, needsHumanAt: entry.needsHumanAt });
  }
  candidates.sort((a, b) => a.stoppedAt - b.stoppedAt);

  let released = 0;
  for (const candidate of candidates) {
    if (released >= AUTO_RELEASE_LIMIT) break;
    try {
      const outcome = releaseCandidate(ctx, canonical, candidate);
      if (outcome.action === 'released') released++;
      outcomes.push(outcome);
    } catch (error) {
      // One PR's failing gh call does not stop the sweep: the candidates after it are still tried.
      if (!(error instanceof FleetError)) throw error;
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: firstLine(error) });
    }
  }
  return outcomes;
}

/**
 * Clears an escalation after a person has looked at the PR: persists the rearm intent, removes
 * omc:needs-human (a 404 is fine, the label is already gone), restores omc:takeover and starts the
 * round counts again. A failed or interrupted rearm leaves the intent in the registry so a later
 * rearm or record finishes it. The marker comments written before the rearm no longer count, so the
 * next escalation comments again.
 */
export function rearmFleetPr(ctx: FleetContext, repo: string, pr: number): FleetEntry {
  assertFleetEnabled(ctx);
  const canonical = canonicalRepo(repo);
  const key = prKey(canonical, pr);
  return withFileLockSync(
    effectsLockPath(ctx.stateDir, key),
    () => {
      try {
        updateFleetState(ctx, (state) => {
          const current = state.prs[key];
          if (!current) throw new FleetError(`no fleet record for ${key}`);
          if (current.rearmPendingAt === null) {
            state.prs[key] = { ...current, rearmPendingAt: iso(ctx.now) };
          }
        });
        return applyRearm(ctx, canonical, pr, key);
      } finally {
        clearEffectChildPidFile(ctx.stateDir, key);
      }
    },
    effectsLockOptions(ctx.stateDir, key, ctx.stateLockTimeoutMs ?? STATE_LOCK_TIMEOUT_MS),
  );
}
