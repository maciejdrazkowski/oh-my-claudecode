/* global process, URL, fetch, AbortSignal, setTimeout */
/**
 * Shared browser sessions for the controlled browser launcher.
 *
 * The first session of a managed profile starts Chrome and records it in
 * <omcRoot>/state/browser/<profile>.json. Later sessions attach to that Chrome. Each session holds a lease
 * named after its parent pid; when the last lease is gone (kill -0 fails), the launcher stops Chrome.
 * All state changes run under a lock directory, so two launchers cannot both start Chrome.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { detectBrowser } from './browser-detect.mjs';
import {
  buildChromeArgs,
  dataDirFor,
  findFreePort,
  parseCdpUrl,
  PORT_RANGE_COUNT,
  PORT_RANGE_START,
  redactUrl,
  refusePersonalProfile,
} from './browser-profiles.mjs';

const START_TIMEOUT_MS = 20_000;
const LOCK_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
// A lock without an owner file older than this came from a launcher that died before writing it.
const EMPTY_LOCK_STALE_MS = 5_000;

/** A process is alive when kill -0 succeeds and it is not a zombie (Linux reports zombies to kill -0). */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true;
  }
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** GET <base>/json/version with the token query kept and the path replaced. Returns webSocketDebuggerUrl. */
async function discoverWebSocket(base) {
  const versionUrl = new URL(base);
  versionUrl.pathname = '/json/version';
  let response;
  try {
    response = await fetch(versionUrl, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${redactUrl(versionUrl.href)}: ${redactUrl(error.cause?.code ?? error.message)}`);
  }
  if (!response.ok) throw new Error(`${redactUrl(versionUrl.href)} answered HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.webSocketDebuggerUrl !== 'string') {
    throw new Error(`${redactUrl(versionUrl.href)} has no webSocketDebuggerUrl`);
  }
  return body.webSocketDebuggerUrl;
}

/**
 * The browser WebSocket for a cdpUrl. An http URL is discovered through /json/version; a bare ws root tries
 * discovery on the same host and falls back to the root itself; a /devtools/ WebSocket is used as is.
 */
export async function resolveAttachEndpoint(cdpUrl) {
  const endpoint = parseCdpUrl(cdpUrl);
  if (endpoint.kind === 'ws-direct') return endpoint.url;
  if (endpoint.kind === 'http') return discoverWebSocket(endpoint.url);
  const httpBase = new URL(endpoint.url);
  httpBase.protocol = httpBase.protocol === 'wss:' ? 'https:' : 'http:';
  try {
    return await discoverWebSocket(httpBase.href);
  } catch {
    return endpoint.url;
  }
}

function statePath(stateRoot, profileName) {
  return join(stateRoot, `${profileName}.json`);
}

/** A state file is trusted only for its shape: a managed port in range and a positive integer pid. */
function validState(state) {
  return state !== null && typeof state === 'object'
    && Number.isInteger(state.port) && state.port >= PORT_RANGE_START && state.port < PORT_RANGE_START + PORT_RANGE_COUNT
    && Number.isInteger(state.chromePid) && state.chromePid > 0;
}

function readState(stateRoot, profileName) {
  const path = statePath(stateRoot, profileName);
  if (!existsSync(path)) return null;
  let state;
  try {
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  return validState(state) ? state : null;
}

function writeState(stateRoot, profileName, state) {
  const path = statePath(stateRoot, profileName);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(temp, path);
}

function leaseDir(stateRoot, profileName) {
  return join(stateRoot, profileName, 'leases');
}

function writeLease(stateRoot, profileName, ownerPid) {
  const dir = leaseDir(stateRoot, profileName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${ownerPid}.json`), JSON.stringify({ pid: ownerPid, runPid: process.pid, createdAt: new Date().toISOString() }));
}

function removeLease(stateRoot, profileName, ownerPid) {
  rmSync(join(leaseDir(stateRoot, profileName), `${ownerPid}.json`), { force: true });
}

/** Drop leases whose owner is gone and return the live ones. */
function liveLeases(stateRoot, profileName) {
  const dir = leaseDir(stateRoot, profileName);
  if (!existsSync(dir)) return [];
  const live = [];
  for (const name of readdirSync(dir)) {
    const pid = Number(name.replace(/\.json$/, ''));
    if (isAlive(pid)) live.push(pid);
    else unlinkSync(join(dir, name));
  }
  return live;
}

function readOwner(lockPath) {
  try {
    return readFileSync(join(lockPath, 'owner'), 'utf8');
  } catch {
    return '';
  }
}

/** A lock is stale when its owner is dead, or when it has no owner and is older than EMPTY_LOCK_STALE_MS. */
function lockIsStale(lockPath) {
  const owner = Number(readOwner(lockPath).trim());
  if (Number.isInteger(owner) && owner > 0) return !isAlive(owner);
  try {
    return Date.now() - statSync(lockPath).mtimeMs > EMPTY_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Move a stale lock aside under a unique name and delete it there. If the moved lock turns out to belong to a
 * live launcher (another one took over first), it is put back when the name is still free. Node has no atomic
 * compare-and-move: between the staleness check and the rename another launcher can take the name, and then the
 * lock of that launcher can be lost. The check below narrows that window; it does not close it.
 */
function takeOverStale(lockPath) {
  if (!lockIsStale(lockPath)) return;
  const grave = `${lockPath}.stale.${process.pid}.${Date.now()}`;
  try {
    renameSync(lockPath, grave);
  } catch {
    return;
  }
  const owner = Number(readOwner(grave).trim());
  if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) {
    try {
      renameSync(grave, lockPath);
      return;
    } catch {
      // A new lock already took the name; the moved one is dropped below.
    }
  }
  rmSync(grave, { recursive: true, force: true });
}

/**
 * Hold a lock directory for fn. The owner file is written before the directory gets its final name, so a
 * lock never exists without an owner. The lock is removed on exit only while it still names this process.
 */
async function withLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const staging = `${lockPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    mkdirSync(staging);
    writeFileSync(join(staging, 'owner'), String(process.pid));
    try {
      renameSync(staging, lockPath);
      break;
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      // Windows reports a rename onto a held directory as EPERM or EACCES, so an existing lock counts as held there too.
      const held = error.code === 'EEXIST' || error.code === 'ENOTEMPTY'
        || ((error.code === 'EPERM' || error.code === 'EACCES') && existsSync(lockPath));
      if (!held) throw error;
    }
    if (lockIsStale(lockPath)) {
      takeOverStale(lockPath);
      continue;
    }
    if (Date.now() > deadline) throw new Error(`browser profile lock is held: ${lockPath}`);
    await sleep(50);
  }
  try {
    return await fn();
  } finally {
    if (readOwner(lockPath).trim() === String(process.pid)) rmSync(lockPath, { recursive: true, force: true });
  }
}

async function waitForVersion(base, child, startErrors) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    if (startErrors.length > 0) throw startErrors[0];
    if (child.exitCode !== null) throw new Error('Chrome exited before its DevTools endpoint came up');
    try {
      return await discoverWebSocket(base);
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`Chrome did not open its DevTools endpoint: ${error.message}`);
      await sleep(100);
    }
  }
}

async function startChrome(profile, env) {
  refusePersonalProfile(profile, { env });
  const { path: executable } = detectBrowser({ env });
  const port = await findFreePort();
  const userDataDir = dataDirFor(profile, homedir());
  const args = buildChromeArgs({ port, userDataDir, headless: profile.headless, noSandbox: env.OMC_BROWSER_NO_SANDBOX === '1' });
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const startErrors = [];
  const child = spawn(executable, args, {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.on('error', (error) => startErrors.push(error));
  child.unref();
  let webSocketDebuggerUrl;
  try {
    webSocketDebuggerUrl = await waitForVersion(`http://127.0.0.1:${port}`, child, startErrors);
  } catch (error) {
    // A Chrome that failed to come up must not keep the data dir and the port with no state recorded for it.
    if (child.pid !== undefined) stopPid(child.pid);
    throw error;
  }
  return { chromePid: child.pid, port, webSocketDebuggerUrl, startedAt: new Date().toISOString() };
}

/** The command line of a process, or '' when it cannot be read. Windows has no ps; PowerShell reads it from CIM. */
function commandLineOf(pid, platform = process.platform) {
  if (platform === 'win32') {
    const query = `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout : '';
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ');
  } catch {
    const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout : '';
  }
}

/**
 * True when pid is alive and its command line carries this launcher's debugging port, so it is the Chrome we
 * started and not a process that reused the pid after a reboot or a crash. The same check runs on every platform.
 * readCommandLine is injected by the tests; the default reads the real command line.
 */
export function isOurChrome(pid, port, { platform = process.platform, readCommandLine = commandLineOf } = {}) {
  if (!isAlive(pid)) return false;
  return readCommandLine(pid, platform).includes(`--remote-debugging-port=${port}`);
}

function stopIfOurChrome(state) {
  if (state && isOurChrome(state.chromePid, state.port)) stopPid(state.chromePid);
}

function isLoopbackUrlOnPort(raw, port) {
  try {
    const url = new URL(raw);
    return url.protocol.startsWith('ws') && url.hostname === '127.0.0.1' && Number(url.port) === port;
  } catch {
    return false;
  }
}

/**
 * The live WebSocket of a recorded managed Chrome, or null when none is reusable. The WebSocket comes from the
 * live DevTools endpoint, never from the state file. A process we do not own is left alone.
 */
async function managedReusable(state) {
  if (!state || !isOurChrome(state.chromePid, state.port)) return null;
  const wsUrl = await discoverWebSocket(`http://127.0.0.1:${state.port}`).catch(() => null);
  if (wsUrl && isLoopbackUrlOnPort(wsUrl, state.port)) return wsUrl;
  stopIfOurChrome(state);
  return null;
}

function stopPid(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}

/**
 * Register a session with a profile and return the browser WebSocket endpoint to hand to Playwright MCP.
 * Managed profiles reuse a live Chrome or start one; attach profiles resolve cdpUrl.
 */
export async function acquireBrowser({ profile, omcRoot, ownerPid, env }) {
  const stateRoot = join(omcRoot, 'state', 'browser');
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    if (profile.mode === 'attach') {
      const wsEndpoint = await resolveAttachEndpoint(profile.cdpUrl);
      writeLease(stateRoot, profile.name, ownerPid);
      return { wsEndpoint, chromePid: null };
    }
    let state = readState(stateRoot, profile.name);
    let wsEndpoint = await managedReusable(state);
    if (!wsEndpoint) {
      // Chrome starts under one shared lock, so two profiles cannot both pick the same free port. The name starts
      // with a dot, which no profile name can (PROFILE_NAME), so it never equals a profile's own <name>.lock.
      state = await withLock(join(stateRoot, '.ports.lock'), () => startChrome(profile, env));
      writeState(stateRoot, profile.name, state);
      wsEndpoint = state.webSocketDebuggerUrl;
    }
    writeLease(stateRoot, profile.name, ownerPid);
    return { wsEndpoint, chromePid: state.chromePid };
  });
}

/** Remove this session's lease. When no live lease remains, stop the managed Chrome and clear its state. */
export async function releaseBrowser({ profile, omcRoot, ownerPid }) {
  const stateRoot = join(omcRoot, 'state', 'browser');
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    removeLease(stateRoot, profile.name, ownerPid);
    if (liveLeases(stateRoot, profile.name).length > 0) return { stopped: false };
    if (profile.mode === 'managed') {
      stopIfOurChrome(readState(stateRoot, profile.name));
      rmSync(statePath(stateRoot, profile.name), { force: true });
    }
    rmSync(join(stateRoot, profile.name), { recursive: true, force: true });
    return { stopped: profile.mode === 'managed' };
  });
}

/** Current managed state for diagnostics: { running, port } or null when no state is recorded. */
export function managedState(omcRoot, profileName) {
  const state = readState(join(omcRoot, 'state', 'browser'), profileName);
  if (!state) return null;
  return { running: isAlive(state.chromePid), port: state.port };
}
