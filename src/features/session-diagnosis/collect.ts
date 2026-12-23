/**
 * Read-only evidence about Claude Code session processes, for `omc session stuck`.
 *
 * Linux reads /proc and runs `ss`; macOS runs `ps` and `lsof`; Windows runs PowerShell's Get-CimInstance. Every platform
 * runs `claude agents --json` through the runner. Nothing here sends a signal, and every command runs without a shell,
 * from fixed argument lists. A piece of evidence a platform cannot supply is listed as unavailable with its reason.
 */

import { spawnSync } from 'child_process';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'fs';
import { join, win32 } from 'path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { commandInvocation } from '../../../scripts/lib/windows-shim.mjs';
import { getClaudeConfigDir } from '../../utils/config-dir.js';

// USER_HZ: clock ticks per second in /proc. It is 100 on every Linux architecture this runs on.
const CLK_TCK = 100;
// Two CPU deltas, each over one interval: the samples are the two readings after the first.
const DEFAULT_SAMPLE_MS = 1500;
// A session that is both asleep and this idle in both samples may be waiting on the network, so its connections are read.
export const IDLE_CPU_PERCENT = 1;
const LOG_TAIL_LINES = 200;
// The debug log can grow large: only its last bytes are read, enough for the last lines.
const LOG_TAIL_BYTES = 256 * 1024;
// Socket and session listings are read whole up to this size, so a long `ss` output is not lost to the 1 MiB default.
const SESSION_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
// A private key block (PEM, PGP or SSH2 style), recognised by its header and footer lines.
// Lazy type classes: each marker match ends at its own PRIVATE KEY, so a scan for the next marker is not hidden inside it.
const KEY_BEGIN_LINE = /-{4,5} ?BEGIN [A-Z0-9 -]*?PRIVATE KEY/;
const KEY_END_LINE = /-{4,5} ?END [A-Z0-9 -]*?PRIVATE KEY/;
// Stands in for the log lines after a key block that has no END line: they may be key material, so they are not shown.
const KEY_TAIL_HIDDEN = '[log tail hidden: a key block has no END line]';

export interface SessionRunnerResult {
  status: number | null;
  stdout: string;
  /** Why no status was reported, when the command did not run to an exit: 'timed out', 'output too large' or 'not runnable'. */
  reason?: string;
}

export type SessionRunner = (cmd: string, args: string[]) => SessionRunnerResult;

/** The environment macOS ps runs with: LC_ALL is dropped and LC_TIME is C, so ps prints lstart in the English form parseLstart reads. */
export function commandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, LC_TIME: 'C' };
  delete next.LC_ALL;
  return next;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const PATHEXT_DEFAULT = '.COM;.EXE;.BAT;.CMD';

/**
 * The full path of a program named without a directory, searched on PATH the way Windows searches it: the entries in order, each
 * with the PATHEXT extensions. Relative and empty entries are skipped, since they name the current directory. Null when no entry
 * holds the program: a bare name would let the OS search the current directory first, so it is never passed on.
 */
export function resolveWindowsProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = isRegularFile,
): string | null {
  if (/[\\/:]/.test(name)) return name;
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(';')
    .map((dir) => dir.replace(/"/g, ''))
    .filter((dir) => win32.isAbsolute(dir));
  const candidates =
    win32.extname(name) === ''
      ? (env.PATHEXT ?? PATHEXT_DEFAULT).split(';').filter((ext) => ext !== '').map((ext) => name + ext)
      : [name];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const path = win32.join(dir, candidate);
      if (exists(path)) return path;
    }
  }
  return null;
}

/**
 * Real runner: a bounded spawn with no shell, except that a .cmd or .bat program goes through the shared Windows starter. On Windows
 * a bare program name is resolved on PATH first. A command that cannot start reports a null status.
 */
export const defaultSessionRunner: SessionRunner = (cmd, args) => {
  const program = process.platform === 'win32' ? resolveWindowsProgram(cmd) : cmd;
  if (program === null) return { status: null, stdout: '', reason: 'not runnable' };
  const invocation = commandInvocation(program, args);
  const result = spawnSync(invocation.file, invocation.args, {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: SESSION_OUTPUT_MAX_BYTES,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    env: process.platform === 'darwin' ? commandEnv(process.env) : undefined,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    const reason = code === 'ETIMEDOUT' ? 'timed out' : code === 'ENOBUFS' ? 'output too large' : 'not runnable';
    return { status: null, stdout: '', reason };
  }
  return { status: result.status, stdout: result.stdout ?? '' };
};

export interface ListedSession {
  pid: number;
  sessionId?: string;
}

// A session id names a file under the debug directory, so only plain id characters are accepted.
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The sessions `claude agents --json` lists. It reads the same three output shapes the Jev pool counter reads.
 * An entry without a usable pid cannot be diagnosed, so it is skipped.
 */
export function listSessions(runner: SessionRunner): { sessions: ListedSession[] } | { error: string } {
  let result: SessionRunnerResult;
  try {
    result = runner('claude', ['agents', '--json']);
  } catch {
    return { error: 'command not runnable' };
  }
  if (result.status === null) return { error: 'command not runnable' };
  if (result.status !== 0) return { error: `exit ${result.status}` };

  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    return { error: 'not JSON' };
  }
  const record = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  const positions: unknown[] | undefined = Array.isArray(data) ? data : [record?.agents, record?.sessions].find(Array.isArray);
  if (!positions) return { error: 'unknown output format' };

  const sessions: ListedSession[] = [];
  for (const item of positions) {
    const entry = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const pid = entry.pid;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) continue;
    const sessionId = entry.sessionId;
    sessions.push(typeof sessionId === 'string' && SAFE_SESSION_ID.test(sessionId) ? { pid, sessionId } : { pid });
  }
  return { sessions };
}

export interface ProcStat {
  state: string;
  ppid: number;
  /** utime + stime, in clock ticks. */
  ticks: number;
  /** starttime, in clock ticks since boot. */
  startTicks: number;
}

export interface ProcSample {
  /** The kernel's state letter on Linux and macOS; null where the platform reports no process state (Windows). */
  state: string | null;
  /** CPU over the interval that ended at this sample, in percent of one core. */
  cpuPercent: number;
  rssKb: number;
}

export interface ChildEvidence {
  pid: number;
  ageSeconds: number;
  /** One entry per argument, as the kernel holds it. Not yet masked. */
  argv: string[];
}

/** A piece of evidence the platform could not supply, and why. Printed as unavailable; never read as absence. */
export interface UnavailableEvidence {
  item: string;
  reason: string;
}

export interface ProcessEvidence {
  pid: number;
  ppid: number;
  /** The command line, not yet masked: one entry per argument on Linux; one entry for the whole line on macOS and Windows, which give no argument list. */
  argv: string[];
  samples: [ProcSample, ProcSample];
  children: ChildEvidence[];
  /** Established and other sockets owned by the process; null when the network check did not run or failed. */
  connections: number | null;
  /** Open files counted by lsof on macOS; null on the other platforms. */
  openFiles: number | null;
  /** What this platform could not supply, each with its reason. */
  unavailable: UnavailableEvidence[];
  /** The last lines of the session's debug log, masked for secrets; null without a session id or a log file. */
  logTail: string[] | null;
}

export interface CollectOptions {
  procRoot: string;
  /** The platform whose readers run: 'linux', 'darwin' or 'win32'. */
  platform: NodeJS.Platform;
  runner: SessionRunner;
  sleep: (ms: number) => Promise<void>;
  /** Claude Code's configuration directory, where the debug log lives. Defaults to getClaudeConfigDir(). */
  configDir?: string;
  sessionId?: string;
  sampleMs?: number;
}

/** The fields of /proc/<pid>/stat this diagnosis reads, or null when the process is gone or the line does not parse. */
export function readStat(procRoot: string, pid: number): ProcStat | null {
  let text: string;
  try {
    text = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
  } catch {
    return null;
  }
  // The command name sits in parentheses and may hold spaces or parentheses: the last `)` ends it.
  const close = text.lastIndexOf(')');
  const fields = close < 0 ? [] : text.slice(close + 2).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const stat: ProcStat = {
    state: fields[0],
    ppid: Number(fields[1]),
    ticks: Number(fields[11]) + Number(fields[12]),
    startTicks: Number(fields[19]),
  };
  return [stat.ppid, stat.ticks, stat.startTicks].every(Number.isFinite) ? stat : null;
}

function readRssKb(procRoot: string, pid: number): number {
  try {
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(join(procRoot, String(pid), 'status'), 'utf8'));
    return match ? Number(match[1]) : 0; // kernel threads have no VmRSS
  } catch {
    return 0;
  }
}

function readArgv(procRoot: string, pid: number): string[] {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8').split('\0').filter((arg) => arg.length > 0);
  } catch {
    return [];
  }
}

/** System uptime in seconds, or null when /proc/uptime cannot be read. */
function readUptimeSeconds(procRoot: string): number | null {
  try {
    const uptime = Number(readFileSync(join(procRoot, 'uptime'), 'utf8').split(/\s+/)[0]);
    return Number.isFinite(uptime) ? uptime : null;
  } catch {
    return null;
  }
}

/** Direct children of a process, with the age of each. Without an uptime reading the age is 0: no claim is made. */
function listChildren(procRoot: string, pid: number): ChildEvidence[] {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const uptime = readUptimeSeconds(procRoot);
  const children: ChildEvidence[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const childPid = Number(entry);
    const stat = readStat(procRoot, childPid);
    if (!stat || stat.ppid !== pid) continue;
    const ageSeconds = uptime === null ? 0 : Math.max(0, Math.floor(uptime - stat.startTicks / CLK_TCK));
    children.push({ pid: childPid, ageSeconds, argv: readArgv(procRoot, childPid) });
  }
  return children;
}

/** Socket lines that `ss -tnp` attributes to the process, or null when `ss` fails. */
function countConnections(runner: SessionRunner, pid: number): number | null {
  let result: SessionRunnerResult;
  try {
    result = runner('ss', ['-tnp']);
  } catch {
    return null;
  }
  if (result.status !== 0) return null;
  const marker = `pid=${pid},`;
  return result.stdout.split('\n').filter((line) => line.includes(marker)).length;
}

/**
 * Lines of a window that opens inside a key block. When the first END line comes before the first BEGIN line (a BEGIN and
 * its END on one line count as BEGIN first), the lines before that END are the body of a block whose BEGIN is outside the
 * window: they are replaced by one mark, and the END line keeps only its text from END on, as the text before END is body too.
 */
function cutKeyBodyBeforeBegin(lines: string[]): string[] {
  const end = lines.findIndex((line) => KEY_END_LINE.test(line));
  if (end < 0) return lines;
  const begin = lines.findIndex((line) => KEY_BEGIN_LINE.test(line));
  if (begin >= 0 && begin < end) return lines;
  if (begin === end && lines[end].search(KEY_BEGIN_LINE) < lines[end].search(KEY_END_LINE)) return lines;
  const endLine = lines[end];
  return ['***', endLine.slice(endLine.search(KEY_END_LINE)), ...lines.slice(end + 1)];
}

/** Start of the last match of a key marker in the line, or -1. */
function lastMarkerIndex(line: string, marker: RegExp): number {
  const all = new RegExp(marker.source, 'g');
  let last = -1;
  for (let match = all.exec(line); match; match = all.exec(line)) last = match.index;
  return last;
}

/** A line that opens a key block: its last BEGIN line has no END after it on the same line. */
function opensKeyBlock(line: string): boolean {
  const begin = lastMarkerIndex(line, KEY_BEGIN_LINE);
  return begin >= 0 && lastMarkerIndex(line, KEY_END_LINE) < begin;
}

/** The text before the last BEGIN line is masked, the header is kept, and nothing after the header is kept. */
function keyBeginHeader(line: string): string {
  const begin = lastMarkerIndex(line, KEY_BEGIN_LINE);
  if (begin < 0) return '***';
  const header = KEY_BEGIN_LINE.exec(line.slice(begin))?.[0] ?? '***';
  return `${maskSecrets(line.slice(0, begin))}${header} ***`;
}

/**
 * Masks the window by parts. A key block runs from its BEGIN line to the first END line, and no other BEGIN line may come
 * before that END. Its lines are masked whole, whatever they contain. A BEGIN line with no such END hides the rest of the
 * window, since the lines after it may be key material; the last line says so.
 */
function maskWindow(lines: string[]): string[] {
  const masked: string[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length > 0) masked.push(...maskSecrets(text.join('\n')).split('\n'));
    text = [];
  };
  let index = 0;
  while (index < lines.length) {
    if (!opensKeyBlock(lines[index])) {
      text.push(lines[index]);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && !KEY_BEGIN_LINE.test(lines[end]) && !KEY_END_LINE.test(lines[end])) end += 1;
    if (end < lines.length && KEY_END_LINE.test(lines[end]) && !KEY_BEGIN_LINE.test(lines[end])) {
      // A closed block: maskSecrets masks from its BEGIN to its END and nothing else.
      text.push(...lines.slice(index, end + 1));
      index = end + 1;
      continue;
    }
    flush();
    masked.push(keyBeginHeader(lines[index]), KEY_TAIL_HIDDEN);
    return masked;
  }
  flush();
  return masked;
}

/**
 * The last lines of the session's debug log, masked for secrets before the last lines are taken, so a secret that
 * spans lines is masked whole. A log larger than the read window starts mid-line: that fragment is dropped after
 * masking, so a window with no line break yields nothing. The id is checked before it becomes a file name.
 */
function readLogTail(configDir: string, sessionId: string): string[] | null {
  if (!SAFE_SESSION_ID.test(sessionId)) return null;
  let text = '';
  let windowStart = 0;
  try {
    const fd = openSync(join(configDir, 'debug', `${sessionId}.txt`), 'r');
    try {
      const size = fstatSync(fd).size;
      windowStart = Math.max(0, size - LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(size - windowStart);
      readSync(fd, buffer, 0, buffer.length, windowStart);
      text = buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return [];
  const cut = cutKeyBodyBeforeBegin(lines);
  const masked = maskWindow(cut);
  // A window that starts mid-line has a fragment as its first line, and its output comes first. A cut that replaced the fragment
  // with its mark has no such output to drop.
  if (windowStart > 0 && cut === lines) masked.shift();
  return masked.slice(-LOG_TAIL_LINES);
}

/**
 * Three readings of one process, one interval apart: two CPU deltas, each one a sample. Returns null when the
 * process is gone at any reading. Nothing is signalled.
 */
async function collectLinuxEvidence(pid: number, options: CollectOptions): Promise<ProcessEvidence | null> {
  const sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  const readings: Array<{ stat: ProcStat; rssKb: number }> = [];
  for (let index = 0; index < 3; index += 1) {
    if (index > 0) await options.sleep(sampleMs);
    const stat = readStat(options.procRoot, pid);
    if (!stat) return null;
    readings.push({ stat, rssKb: readRssKb(options.procRoot, pid) });
  }

  const samples = [1, 2].map((index): ProcSample => ({
    state: readings[index].stat.state,
    cpuPercent: ((readings[index].stat.ticks - readings[index - 1].stat.ticks) / CLK_TCK / (sampleMs / 1000)) * 100,
    rssKb: readings[index].rssKb,
  })) as [ProcSample, ProcSample];

  const idle = samples.every((sample) => sample.state === 'S' && sample.cpuPercent < IDLE_CPU_PERCENT);
  return {
    pid,
    ppid: readings[2].stat.ppid,
    argv: readArgv(options.procRoot, pid),
    samples,
    children: listChildren(options.procRoot, pid),
    connections: idle ? countConnections(options.runner, pid) : null,
    openFiles: null,
    unavailable: [],
    logTail: options.sessionId === undefined ? null : readLogTail(options.configDir ?? getClaudeConfigDir(), options.sessionId),
  };
}

/** A platform reader could not run or read its output. The process is not reported as gone: its evidence is unavailable. */
export class EvidenceUnavailableError extends Error {
  readonly source: string;
  readonly reason: string;

  constructor(source: string, reason: string) {
    super(`${source}: ${reason}`);
    this.name = 'EvidenceUnavailableError';
    this.source = source;
    this.reason = reason;
  }
}

/** A process as a platform table lists it. `argv` is the whole command line as one entry, or none when the platform gives none. */
export interface ProcRow {
  pid: number;
  ppid: number;
  /** Start time in milliseconds since the epoch, or null when the platform does not give it. */
  startMs: number | null;
  argv: string[];
}

/** One reading of a process on a platform without /proc. CPU is cumulative seconds; a sample is the delta between readings. */
export interface Reading {
  state: string | null;
  ppid: number;
  cpuSeconds: number;
  rssKb: number;
}

/** Two samples from three readings: the CPU delta of each interval over that interval's length in seconds. */
function samplesFrom(readings: Reading[], intervalSeconds: [number, number]): [ProcSample, ProcSample] {
  const sampleAt = (index: number): ProcSample => ({
    state: readings[index].state,
    cpuPercent: ((readings[index].cpuSeconds - readings[index - 1].cpuSeconds) / intervalSeconds[index - 1]) * 100,
    rssKb: readings[index].rssKb,
  });
  return [sampleAt(1), sampleAt(2)];
}

/** Runs one platform tool. A tool that cannot start or times out is unavailable evidence, never an empty answer. */
function runTool(runner: SessionRunner, source: string, cmd: string, args: string[]): SessionRunnerResult {
  let result: SessionRunnerResult;
  try {
    result = runner(cmd, args);
  } catch {
    throw new EvidenceUnavailableError(source, 'command not runnable');
  }
  if (result.status === null) throw new EvidenceUnavailableError(source, result.reason ?? 'command not runnable');
  return result;
}

/** Runs an optional reader: its failure is recorded as unavailable evidence, and the other items are still read. */
function optional<T>(item: string, unavailable: UnavailableEvidence[], read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof EvidenceUnavailableError)) throw error;
    unavailable.push({ item, reason: error.reason });
    return null;
  }
}

function untiedReason(count: number): string {
  return `${count} process(es) name this PID as parent but cannot be tied to it: start time unknown or earlier than the parent's; the PID may be reused`;
}

/**
 * Children of `pid`. A row names `pid` as its parent, but a PID can be reused by another process, so a row is tied to the
 * parent only when both start times are known and the child did not start before its parent. Other rows are counted.
 */
export function tieChildren(
  rows: ProcRow[],
  pid: number,
  parentStartMs: number | null,
  nowMs: number,
): { children: ChildEvidence[]; untied: number } {
  const children: ChildEvidence[] = [];
  let untied = 0;
  for (const row of rows) {
    if (row.pid === pid || row.ppid !== pid) continue;
    if (parentStartMs === null || row.startMs === null || row.startMs < parentStartMs) {
      untied += 1;
      continue;
    }
    children.push({ pid: row.pid, ageSeconds: Math.max(0, Math.floor((nowMs - row.startMs) / 1000)), argv: row.argv });
  }
  return { children, untied };
}

/** A duration as `ps -o time=` prints it on macOS: [[DD-]HH:]MM:SS[.ss]. Returns seconds, or null when it does not parse. */
export function parseCpuTime(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return null;
  return ((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 60 + Number(match[3])) * 60 + Number(match[4]);
}

/** A `ps` lstart value such as `Wed Dec 23 11:54:00 2026` (local time) as epoch milliseconds, or null. */
export function parseLstart(text: string): number | null {
  const ms = Date.parse(text.trim().replace(/\s+/g, ' '));
  return Number.isFinite(ms) ? ms : null;
}

const DARWIN_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*(.*)$/;
const DARWIN_LIST_RE = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*(.*)$/;

/**
 * One `ps -ww -o pid=,ppid=,stat=,rss=,time=,lstart=,command= -p <pid>` line. Its CPU column is cumulative CPU time, not
 * `%cpu`, which macOS averages over the process life.
 */
export function parseDarwinReading(line: string): (Reading & { startMs: number | null; argv: string[] }) | null {
  const match = DARWIN_ROW_RE.exec(line.trim());
  if (!match) return null;
  const cpuSeconds = parseCpuTime(match[5]);
  if (cpuSeconds === null) return null;
  // macOS shows I for a process asleep for about 20 seconds or more, where Linux shows S. The classifier reads S, so I is read as S.
  const letter = match[3].charAt(0);
  return {
    state: letter === 'I' ? 'S' : letter,
    ppid: Number(match[2]),
    cpuSeconds,
    rssKb: Number(match[4]),
    startMs: parseLstart(match[6]),
    argv: match[7] === '' ? [] : [match[7]],
  };
}

/** The lines of `ps -a -x -ww -o pid=,ppid=,lstart=,command=`. A non-empty line that does not parse is unavailable, not skipped. */
export function parseDarwinProcessRows(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const match = DARWIN_LIST_RE.exec(line.trim());
    if (!match) throw new EvidenceUnavailableError('ps', 'unexpected output');
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startMs: parseLstart(match[3]),
      argv: match[4] === '' ? [] : [match[4]],
    });
  }
  return rows;
}

function readDarwinReading(runner: SessionRunner, pid: number): (Reading & { startMs: number | null; argv: string[] }) | null {
  const result = runTool(runner, 'ps', 'ps', ['-ww', '-o', 'pid=,ppid=,stat=,rss=,time=,lstart=,command=', '-p', String(pid)]);
  // ps exits 1 with no output when no process matches the PID.
  if (result.status === 1 && result.stdout.trim() === '') return null;
  if (result.status !== 0) throw new EvidenceUnavailableError('ps', `exit ${result.status}`);
  const reading = parseDarwinReading(result.stdout);
  if (!reading) throw new EvidenceUnavailableError('ps', 'unexpected output');
  return reading;
}

/** Data rows of an lsof listing. lsof exits 1 when nothing matches, which is an empty listing, not a failure. */
function lsofRows(runner: SessionRunner, args: string[]): number {
  const result = runTool(runner, 'lsof', 'lsof', args);
  if (result.status !== 0 && result.status !== 1) throw new EvidenceUnavailableError('lsof', `exit ${result.status}`);
  return result.stdout.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('COMMAND')).length;
}

/** Open files of a live process. lsof lists at least its cwd and txt entries, so zero rows means lsof could not read it: unavailable, not zero. */
function lsofOpenFiles(runner: SessionRunner, pid: number): number {
  const rows = lsofRows(runner, ['-nP', '-p', String(pid)]);
  if (rows === 0) throw new EvidenceUnavailableError('lsof', 'no open files listed for the process');
  return rows;
}

function listDarwinRows(runner: SessionRunner): ProcRow[] {
  const result = runTool(runner, 'ps', 'ps', ['-a', '-x', '-ww', '-o', 'pid=,ppid=,lstart=,command=']);
  if (result.status !== 0) throw new EvidenceUnavailableError('ps', `exit ${result.status}`);
  return parseDarwinProcessRows(result.stdout);
}

/** macOS: three `ps` readings of the process, one interval apart; children and sockets from `ps` and `lsof`. */
async function collectDarwinEvidence(pid: number, options: CollectOptions): Promise<ProcessEvidence | null> {
  const sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  const readings: Array<Reading & { startMs: number | null; argv: string[] }> = [];
  for (let index = 0; index < 3; index += 1) {
    if (index > 0) await options.sleep(sampleMs);
    const reading = readDarwinReading(options.runner, pid);
    if (!reading) return null;
    readings.push(reading);
  }
  // A PID that names another process at a later reading is not this process any more: its start time differs, and no CPU rate
  // can be taken across the two. A start time that is not known cannot show that, so it is unavailable.
  const starts = readings.map((reading) => reading.startMs);
  if (starts.some((start) => start === null)) throw new EvidenceUnavailableError('ps', 'start time unreadable');
  if (starts.some((start) => start !== starts[0])) return null;

  // The interval is the requested one: ps reports no read time, and its own run adds only a few milliseconds.
  const interval = sampleMs / 1000;
  const samples = samplesFrom(readings, [interval, interval]);
  const last = readings[2];
  const unavailable: UnavailableEvidence[] = [];

  const listed = optional('children', unavailable, () => listDarwinRows(options.runner));
  const tied = listed === null ? { children: [] as ChildEvidence[], untied: 0 } : tieChildren(listed, pid, last.startMs, Date.now());
  if (tied.untied > 0) unavailable.push({ item: 'children', reason: untiedReason(tied.untied) });

  const idle = samples.every((sample) => sample.state === 'S' && sample.cpuPercent < IDLE_CPU_PERCENT);
  const openFiles = optional('open files', unavailable, () => lsofOpenFiles(options.runner, pid));
  let connections: number | null = null;
  if (idle) {
    // Zero sockets is a fact only when lsof lists the process's files. Without that list the count is unavailable, not zero.
    if (openFiles === null) {
      unavailable.push({ item: 'connections', reason: 'open files are unavailable, so lsof cannot be trusted to list this process' });
    } else {
      connections = optional('connections', unavailable, () =>
        lsofRows(options.runner, ['-nP', '-a', '-iTCP', '-sTCP:^LISTEN', '-p', String(pid)]),
      );
    }
  }
  return {
    pid,
    ppid: last.ppid,
    argv: last.argv,
    samples,
    children: tied.children,
    connections,
    openFiles,
    unavailable,
    logTail: options.sessionId === undefined ? null : readLogTail(options.configDir ?? getClaudeConfigDir(), options.sessionId),
  };
}

/** One row of the Win32_Process table, with the counters a sample needs. */
export interface WindowsRow extends ProcRow {
  /** Kernel plus user CPU time since the process started, in seconds. */
  cpuSeconds: number;
  rssKb: number;
}

/** The whole Win32_Process table as one reading, with the instant the query ran (epoch milliseconds). */
export interface WindowsTable {
  nowMs: number;
  rows: WindowsRow[];
}

/**
 * PowerShell that prints the process table as one JSON object. Times are epoch milliseconds, CPU is seconds, and the
 * output is UTF-8. Get-CimInstance returns every process, so one call is one reading.
 */
const WINDOWS_PROCESS_SCRIPT = [
  // A failed query ends the script with exit 1 and no JSON, instead of printing an empty table that would read as no process.
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
  '$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; CreatedMs = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null }); CpuSeconds = ($_.KernelModeTime + $_.UserModeTime) / 10000000; WorkingSetBytes = $_.WorkingSetSize; CommandLine = $_.CommandLine } })',
  'ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ NowMs = $now; Processes = $rows })',
].join('; ');

/** The JSON of WINDOWS_PROCESS_SCRIPT. A row or a top-level field of the wrong type is unavailable, not skipped. */
export function parseWindowsTable(stdout: string): WindowsTable {
  const fail = (reason: string): never => {
    throw new EvidenceUnavailableError('Get-CimInstance', reason);
  };
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return fail('output is not JSON');
  }
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  if (!record) return fail('unexpected output');
  const { NowMs, Processes } = record;
  if (typeof NowMs !== 'number' || !Number.isFinite(NowMs)) return fail('unexpected output');
  const items: unknown[] = Array.isArray(Processes) ? Processes : Processes && typeof Processes === 'object' ? [Processes] : [];
  const rows = items.map((item): WindowsRow => {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined;
    if (!row) return fail('unexpected row');
    const { ProcessId, ParentProcessId, CreatedMs, CpuSeconds, WorkingSetBytes, CommandLine } = row;
    if (
      typeof ProcessId !== 'number' ||
      !Number.isSafeInteger(ProcessId) ||
      typeof ParentProcessId !== 'number' ||
      typeof CpuSeconds !== 'number' ||
      typeof WorkingSetBytes !== 'number'
    ) {
      return fail('unexpected row');
    }
    const startMs = CreatedMs === null || CreatedMs === undefined ? null : typeof CreatedMs === 'number' ? CreatedMs : fail('unexpected row');
    const commandLine = CommandLine === null || CommandLine === undefined ? '' : typeof CommandLine === 'string' ? CommandLine : fail('unexpected row');
    return {
      pid: ProcessId,
      ppid: ParentProcessId,
      startMs,
      argv: commandLine === '' ? [] : [commandLine],
      cpuSeconds: CpuSeconds,
      rssKb: Math.floor(WorkingSetBytes / 1024),
    };
  });
  // Every Windows table holds at least the System Idle Process, so an empty list is a failed query, not a table.
  if (rows.length === 0) return fail('the process table is empty');
  return { nowMs: NowMs, rows };
}

/** Windows PowerShell by its full path under SystemRoot, so no PATH or current-directory lookup decides which program runs. */
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.SystemRoot ? win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null;
}

function readWindowsTable(runner: SessionRunner): WindowsTable {
  const powershell = powershellPath();
  if (powershell === null) throw new EvidenceUnavailableError('Get-CimInstance', 'SystemRoot is not set, so PowerShell cannot be found');
  const result = runTool(runner, 'Get-CimInstance', powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCRIPT]);
  if (result.status !== 0) throw new EvidenceUnavailableError('Get-CimInstance', `exit ${result.status}`);
  return parseWindowsTable(result.stdout);
}

/**
 * Windows: three Win32_Process readings, one interval apart. The CPU interval is the time the query ran, not the wait.
 * Win32_Process has no state, socket or open-file data, so those items are unavailable and their rules cannot fire.
 */
async function collectWindowsEvidence(pid: number, options: CollectOptions): Promise<ProcessEvidence | null> {
  const sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  const readings: Array<{ table: WindowsTable; row: WindowsRow }> = [];
  for (let index = 0; index < 3; index += 1) {
    if (index > 0) await options.sleep(sampleMs);
    const table = readWindowsTable(options.runner);
    const row = table.rows.find((candidate) => candidate.pid === pid);
    if (!row) return null;
    readings.push({ table, row });
  }
  const intervalSeconds: [number, number] = [
    (readings[1].table.nowMs - readings[0].table.nowMs) / 1000,
    (readings[2].table.nowMs - readings[1].table.nowMs) / 1000,
  ];
  if (!(intervalSeconds[0] > 0 && intervalSeconds[1] > 0)) {
    throw new EvidenceUnavailableError('Get-CimInstance', 'the readings do not advance in time');
  }
  // A PID reused between readings names another process: its start time differs, and no CPU rate can be taken across the two.
  const starts = readings.map(({ row }) => row.startMs);
  if (starts.some((start) => start === null)) throw new EvidenceUnavailableError('Get-CimInstance', 'start time not given for the process');
  if (starts.some((start) => start !== starts[0])) return null;
  const samples = samplesFrom(
    readings.map(({ row }) => ({ state: null, ppid: row.ppid, cpuSeconds: row.cpuSeconds, rssKb: row.rssKb })),
    intervalSeconds,
  );
  const last = readings[2];
  const unavailable: UnavailableEvidence[] = [
    { item: 'state', reason: 'Win32_Process has no process state, so stopped, zombie and uninterruptible states are not read' },
    { item: 'connections', reason: 'Win32_Process lists no sockets, and this command reads no socket table on Windows' },
    { item: 'open files', reason: 'Win32_Process lists no open files; a handle query is not part of this command' },
  ];
  if (last.row.argv.length === 0) unavailable.push({ item: 'command', reason: 'Win32_Process gives no command line for this process' });
  const tied = tieChildren(last.table.rows, pid, last.row.startMs, last.table.nowMs);
  if (tied.untied > 0) unavailable.push({ item: 'children', reason: untiedReason(tied.untied) });
  return {
    pid,
    ppid: last.row.ppid,
    argv: last.row.argv,
    samples,
    children: tied.children,
    connections: null,
    openFiles: null,
    unavailable,
    logTail: options.sessionId === undefined ? null : readLogTail(options.configDir ?? getClaudeConfigDir(), options.sessionId),
  };
}

/**
 * Three readings of one process, one interval apart, on the platform of `options`. Returns null when the process is gone
 * at any reading. A platform reader that cannot run throws EvidenceUnavailableError. Nothing is signalled.
 */
export async function collectProcessEvidence(pid: number, options: CollectOptions): Promise<ProcessEvidence | null> {
  if (options.platform === 'darwin') return collectDarwinEvidence(pid, options);
  if (options.platform === 'win32') return collectWindowsEvidence(pid, options);
  return collectLinuxEvidence(pid, options);
}
