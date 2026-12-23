import { createHash } from 'crypto';
import { closeSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync, type BigIntStats } from 'fs';
import { userInfo } from 'os';
import { dirname, isAbsolute, resolve, sep } from 'path';
import { binScriptOf } from '../../scripts/lib/windows-shim.mjs';
import { unixGroupMemberNames } from './unix-group-members.js';

/**
 * Identity attestation for a resolved worker CLI binary.
 *
 * Path checks in model-contract.ts only prove where a binary was found. This
 * module records what the file is (dev:ino, size, mtime), which directories and
 * links the launch path passes through, and who can change each of them, then
 * re-checks that identity before each worker spawn. On Windows, where owners and
 * modes are not read, it records the realpath, dev:ino and SHA-256 instead, and
 * for a .cmd or .bat shim also the package bin script the shim starts.
 * Gated by OMC_WORKER_BINARY_ATTEST=1.
 */

const COMMAND_FILE = /\.(?:cmd|bat)$/i;

export type BinaryAttestationRefusal =
  | 'owner_untrusted'
  | 'file_writable_by_others'
  | 'ancestor_writable'
  | 'symlink_limit'
  | 'shim_unrecognized';

export type BinaryAttestationCode =
  | BinaryAttestationRefusal
  | 'binary_replaced'
  | 'attestation_missing';

export interface BinaryAttestationChainEntry {
  path: string;
  dev: string;
  ino: string;
}

export interface AttestedBinary {
  status: 'attested';
  path: string;
  realpath: string;
  dev: string;
  ino: string;
  uid: number;
  mode: number;
  size: string;
  mtimeNs: string;
  chain: BinaryAttestationChainEntry[];
}

/** What a Windows file is (realpath, volume serial and file index as dev:ino) and what it holds (SHA-256). */
export interface WindowsFileIdentity {
  realpath: string;
  dev: string;
  ino: string;
  size: string;
  sha256: string;
}

/**
 * Windows: the owner and ACL are not read, so this attests only the identity and content of the file. A .cmd or .bat
 * shim also has the identity and content of the package bin script it starts (`script`): a shim that is unchanged
 * while its script is replaced would start new code. It does not show who may write the directories above it.
 */
export interface WindowsAttestedBinary extends WindowsFileIdentity {
  status: 'attested_identity';
  path: string;
  script?: WindowsFileIdentity;
}

export type WorkerBinaryAttestation = AttestedBinary | WindowsAttestedBinary;

export class BinaryAttestationRefusedError extends Error {
  constructor(readonly code: BinaryAttestationCode) {
    super(code);
    this.name = 'BinaryAttestationRefusedError';
  }
}

function refuse(code: BinaryAttestationCode): never {
  throw new BinaryAttestationRefusedError(code);
}

function assertTrustedOwner(uid: bigint): void {
  const current = process.getuid?.();
  if (uid !== 0n && (current === undefined || uid !== BigInt(current))) {
    refuse('owner_untrusted');
  }
}

/**
 * The user's private group is the group whose gid is the user's uid (the layout `useradd -U` makes). Root has none.
 */
function isUserPrivateGroup(gid: bigint, uid: number | undefined): boolean {
  return uid !== undefined && uid !== 0 && gid === BigInt(uid);
}

/**
 * Whether a directory above the binary can be changed by someone else: writable by others, or writable by its group
 * when that group is neither the user's private group nor one that `groupWritersTrusted` accepts. A sticky directory is
 * never refused.
 */
export function isWritableAncestor(
  stat: Pick<BigIntStats, 'mode' | 'gid'>,
  uid: number | undefined,
  groupWritersTrusted: (gid: bigint) => boolean = () => false,
): boolean {
  if ((stat.mode & 0o1000n) !== 0n) return false;
  if ((stat.mode & 0o002n) !== 0n) return true;
  return (stat.mode & 0o020n) !== 0n && !isUserPrivateGroup(stat.gid, uid) && !groupWritersTrusted(stat.gid);
}

/**
 * A shared group may write a directory above the binary when every one of its members is the current user or root:
 * a single-user machine's admin or staff group passes. Another member, or a member list that is not known to be
 * complete (unixGroupMemberNames returns null), refuses.
 */
function onlyTrustedGroupWriters(gid: bigint): boolean {
  const members = unixGroupMemberNames(gid);
  if (members === null || members.length === 0) return false;
  const trusted = new Set<string | undefined>(['root', currentUserName()]);
  return members.every((name) => trusted.has(name));
}

function currentUserName(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

/** The kernel's own limit (Linux MAXSYMLINKS); a longer chain is refused instead of followed. */
export const SYMLINK_HOP_LIMIT = 40;

/**
 * Resolve `launchPath` one component at a time and check everything the resolution passes through. A real directory
 * must be owned by root or the current user, and unless it is sticky it must not be writable by others, nor by its
 * group unless that group is the user's private group or one whose members are all trusted (see isWritableAncestor).
 * A symlink must be owned by root or the
 * current user: its owner can replace it even in a sticky directory. Each directory and link is recorded in the chain,
 * so verification sees a replaced one. A chain longer than SYMLINK_HOP_LIMIT is refused.
 */
function resolveAttestedPath(launchPath: string): {
  realpath: string;
  chain: BinaryAttestationChainEntry[];
} {
  const chain: BinaryAttestationChainEntry[] = [];
  const recorded = new Set<string>();
  const record = (path: string, stat: BigIntStats): void => {
    if (recorded.has(path)) return;
    recorded.add(path);
    chain.push({ path, dev: stat.dev.toString(), ino: stat.ino.toString() });
  };
  const uid = process.getuid?.();
  // The root is the first directory of every absolute path: check and record it like the ones the walk reaches.
  const root = lstatSync(sep, { bigint: true });
  assertTrustedOwner(root.uid);
  if (isWritableAncestor(root, uid, onlyTrustedGroupWriters)) refuse('ancestor_writable');
  record(sep, root);
  const absolute = isAbsolute(launchPath) ? launchPath : resolve(launchPath);
  const queue = absolute.split(sep).filter((part) => part !== '' && part !== '.');
  let current: string = sep;
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = current === sep ? `${sep}${part}` : `${current}${sep}${part}`;
    const stat = lstatSync(next, { bigint: true });
    if (stat.isSymbolicLink()) {
      assertTrustedOwner(stat.uid);
      record(next, stat);
      hops += 1;
      if (hops > SYMLINK_HOP_LIMIT) refuse('symlink_limit');
      const target = readlinkSync(next);
      if (isAbsolute(target)) current = sep;
      queue.unshift(...target.split(sep).filter((segment) => segment !== '' && segment !== '.'));
      continue;
    }
    // The last component is the binary itself: its own identity is checked by the caller.
    if (queue.length > 0) {
      assertTrustedOwner(stat.uid);
      if (isWritableAncestor(stat, uid, onlyTrustedGroupWriters)) refuse('ancestor_writable');
      record(next, stat);
    }
    current = next;
  }

  return { realpath: current, chain };
}

/**
 * Attest the binary at `binaryPath`. A symlink to an npm package is allowed. The binary itself must not be writable by
 * group or others, and every directory and symlink of the launch path must pass the checks of resolveAttestedPath: a
 * writer of a directory that holds a link, or a foreign owner of the link, could retarget it after the check and the
 * spawn would start an unchecked executable. Throws BinaryAttestationRefusedError with the refusal code.
 */
export function attestBinary(binaryPath: string): WorkerBinaryAttestation {
  if (process.platform === 'win32') return attestWindowsBinary(binaryPath);

  const { realpath, chain } = resolveAttestedPath(binaryPath);
  const file = statSync(realpath, { bigint: true });
  assertTrustedOwner(file.uid);
  if ((file.mode & 0o022n) !== 0n) refuse('file_writable_by_others');

  return {
    status: 'attested',
    path: binaryPath,
    realpath,
    dev: file.dev.toString(),
    ino: file.ino.toString(),
    uid: Number(file.uid),
    mode: Number(file.mode & 0o7777n),
    size: file.size.toString(),
    mtimeNs: file.mtimeNs.toString(),
    chain,
  };
}

function attestWindowsBinary(binaryPath: string): WindowsAttestedBinary {
  const identity = windowsFileIdentity(binaryPath);
  const attestation: WindowsAttestedBinary = { status: 'attested_identity', path: binaryPath, ...identity };
  if (!COMMAND_FILE.test(identity.realpath)) return attestation;
  // npm writes a .cmd shim for every package bin. A shim that names no package bin script is refused: nothing else
  // is known to start.
  const script = binScriptOf(identity.realpath);
  if (script === null) refuse('shim_unrecognized');
  return { ...attestation, script: windowsFileIdentity(script) };
}

function windowsFileIdentity(path: string): WindowsFileIdentity {
  const realpath = realpathSync.native(path);
  const file = statSync(realpath, { bigint: true });
  return {
    realpath,
    dev: file.dev.toString(),
    ino: file.ino.toString(),
    size: file.size.toString(),
    sha256: sha256File(realpath),
  };
}

function sameWindowsFile(a: WindowsFileIdentity | undefined, b: WindowsFileIdentity | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.realpath === b.realpath && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.sha256 === b.sha256;
}

function sha256File(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1 << 20);
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Re-attest the same path and compare with the stored identity. A refusal
 * found now is reported with its own code; any other mismatch or a vanished
 * file is `binary_replaced`.
 */
export function verifyAttestation(attestation: WorkerBinaryAttestation): void {
  let fresh: WorkerBinaryAttestation;
  try {
    fresh = attestBinary(attestation.path);
  } catch (error) {
    if (error instanceof BinaryAttestationRefusedError) throw error;
    refuse('binary_replaced');
  }

  if (attestation.status === 'attested_identity') {
    if (fresh.status !== 'attested_identity') refuse('binary_replaced');
    if (!sameWindowsFile(fresh, attestation) || !sameWindowsFile(fresh.script, attestation.script)) {
      refuse('binary_replaced');
    }
    return;
  }

  if (fresh.status !== 'attested') refuse('binary_replaced');
  const sameChain =
    fresh.chain.length === attestation.chain.length &&
    fresh.chain.every((entry, i) => {
      const stored = attestation.chain[i]!;
      return entry.path === stored.path && entry.dev === stored.dev && entry.ino === stored.ino;
    });
  if (
    fresh.realpath !== attestation.realpath ||
    fresh.dev !== attestation.dev ||
    fresh.ino !== attestation.ino ||
    fresh.uid !== attestation.uid ||
    fresh.mode !== attestation.mode ||
    fresh.size !== attestation.size ||
    fresh.mtimeNs !== attestation.mtimeNs ||
    !sameChain
  ) {
    refuse('binary_replaced');
  }
}

/**
 * Validate a persisted attestation. Hand-written on purpose: the plugin and hook dist is loaded without node_modules
 * (tests/integration/plugin-hud-node-modules-free.test.ts), and this module is part of that closure, so it cannot import
 * zod like the rest of src does.
 */
export function isWorkerBinaryAttestation(value: unknown): value is WorkerBinaryAttestation {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.status === 'attested_identity') {
    return typeof record.path === 'string'
      && isWindowsFileIdentity(record)
      && (record.script === undefined || isWindowsFileIdentity(record.script));
  }
  return record.status === 'attested'
    && typeof record.path === 'string'
    && typeof record.realpath === 'string'
    && typeof record.dev === 'string'
    && typeof record.ino === 'string'
    && typeof record.uid === 'number'
    && typeof record.mode === 'number'
    && typeof record.size === 'string'
    && typeof record.mtimeNs === 'string'
    && Array.isArray(record.chain)
    && record.chain.every(entry => {
      const link = entry as Record<string, unknown> | null;
      return !!link && typeof link.path === 'string' && typeof link.dev === 'string' && typeof link.ino === 'string';
    });
}

function isWindowsFileIdentity(value: unknown): value is WindowsFileIdentity {
  const record = value as Record<string, unknown> | null;
  return !!record
    && typeof record.realpath === 'string'
    && typeof record.dev === 'string'
    && typeof record.ino === 'string'
    && typeof record.size === 'string'
    && typeof record.sha256 === 'string';
}

export function isWorkerBinaryAttestEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_WORKER_BINARY_ATTEST === '1';
}

function attestationFailure(agentType: string, error: unknown): unknown {
  if (!(error instanceof BinaryAttestationRefusedError)) return error;
  return new Error(`worker_binary_attestation_failed:${agentType}:${error.code}`);
}

/** Preflight: attest the resolved binary when the switch is on. */
export function attestWorkerBinary(agentType: string, binaryPath: string): WorkerBinaryAttestation | undefined {
  if (!isWorkerBinaryAttestEnabled()) return undefined;
  try {
    return attestBinary(binaryPath);
  } catch (error) {
    throw attestationFailure(agentType, error);
  }
}

/** Right before a spawn or recovery: verify the stored attestation when the switch is on. */
export function assertWorkerBinaryAttested(
  agentType: string,
  attestation: WorkerBinaryAttestation | undefined,
  enabled: boolean = isWorkerBinaryAttestEnabled(),
): void {
  if (!enabled) return;
  if (!attestation) {
    throw attestationFailure(agentType, new BinaryAttestationRefusedError('attestation_missing'));
  }
  try {
    verifyAttestation(attestation);
  } catch (error) {
    throw attestationFailure(agentType, error);
  }
}