/**
 * `omc session stuck [target]`: read-only diagnosis of Claude Code sessions that look stuck.
 *
 * - A target made only of digits is a PID and is diagnosed alone.
 * - Any other text is a description of the symptom. It is printed, never passed to a command.
 * - With no target every session that `claude agents --json` lists is diagnosed.
 *
 * The command never sends a signal. It reads /proc on Linux, runs ps and lsof on macOS, and runs PowerShell's
 * Get-CimInstance on Windows. Evidence a platform cannot supply is printed as unavailable, with its reason.
 */

import {
  collectProcessEvidence,
  defaultSessionRunner,
  EvidenceUnavailableError,
  listSessions,
  type ListedSession,
  type ProcessEvidence,
  type SessionRunner,
} from '../../features/session-diagnosis/collect.js';
import { classifyProcess, type Diagnosis } from '../../features/session-diagnosis/classify.js';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';

export interface SessionStuckDeps {
  procRoot?: string;
  platform?: NodeJS.Platform;
  runner?: SessionRunner;
  sleep?: (ms: number) => Promise<void>;
  /** Claude Code's configuration directory. Defaults to getClaudeConfigDir(). */
  configDir?: string;
  write?: (line: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = ['linux', 'darwin', 'win32'];

// A space inside one argument is read as this mark in the joined text, so a value that holds spaces stays one value.
const ARG_SPACE = '\u2423';

// On macOS and Windows a command line is one entry, and ps drops the quotes around its arguments, so a value with spaces cannot be
// told from the words after it. Each rule takes the rest of the line after a flag that carries a secret, and masks that rest whole.
// The flags are those of jev-mask.mjs, plus -u user:password, sshpass -p and mysql -p. Linux keeps argument-level masking.
const SECRET_REST_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/((?:^|\s)["']?--(?:password|passwd|pass|token|secret|api-key|apikey|access-token|auth-token|client-secret)["']?(?:\s+|=))[\s\S]*$/i, '$1***'],
  [/((?:^|\s)(?:-u\s+|--user[\s=]+)[^\s:=]+:)[\s\S]*$/i, '$1***'],
  [/((?:^|\s)sshpass\s+-p\s+)[\s\S]*$/, '$1***'],
  [/((?:^|\s)mysql\b[\s\S]*?\s-p)[\s\S]*$/, '$1***'],
];

/**
 * The argument list masked as text. Each argument is masked alone first, with its own spaces, so a rule that needs a space
 * before a flag still reads an argument such as `bash -c 'curl -u user:pass URL'`. The joined text is then masked with the
 * spaces inside each argument marked, so a value that is a separate argument and holds spaces stays one value.
 * On macOS and Windows the rest of the line after a secret flag is cut first; on Linux only the value is masked.
 */
export function maskArgv(argv: string[], platform: NodeJS.Platform): string {
  const rules: ReadonlyArray<readonly [RegExp, string]> = platform === 'darwin' || platform === 'win32' ? SECRET_REST_RULES : [];
  const cut = (text: string) => rules.reduce((kept, [pattern, replacement]) => kept.replace(pattern, replacement), text);
  const alone = argv.map((arg) => maskSecrets(cut(arg)).split(' ').join(ARG_SPACE));
  return maskSecrets(alone.join(' ')).split(ARG_SPACE).join(' ');
}

/** Control characters other than tab become spaces: a terminal would act on an escape or a bell sequence. */
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, (char) => (char === '\t' ? char : ' '));
}

/** Command lines and log text are printed only after masking, with control characters removed: a token never reaches output. */
function formatEvidence(evidence: ProcessEvidence, platform: NodeJS.Platform): string[] {
  const [first, second] = evidence.samples;
  const diagnosis: Diagnosis = classifyProcess(evidence);
  const lines = [
    `pid ${evidence.pid} (parent ${evidence.ppid}): state ${first.state ?? 'unavailable'} then ${second.state ?? 'unavailable'}`,
    `  cpu: ${first.cpuPercent.toFixed(1)}% then ${second.cpuPercent.toFixed(1)}%; rss: ${second.rssKb} KB`,
    `  classes: ${diagnosis.classes.join(', ') || 'none'}`,
    ...diagnosis.proposals.map((proposal) => `  proposal: ${proposal}`),
  ];
  if (evidence.connections !== null) lines.push(`  connections: ${evidence.connections}`);
  if (evidence.openFiles !== null) lines.push(`  open files: ${evidence.openFiles}`);
  for (const entry of evidence.unavailable) lines.push(`  unavailable: ${entry.item} (${entry.reason})`);
  lines.push(`  command: ${printable(maskArgv(evidence.argv, platform))}`);
  lines.push(`  children: ${evidence.children.length}`);
  for (const child of evidence.children) {
    lines.push(`    pid ${child.pid}, age ${child.ageSeconds} s: ${printable(maskArgv(child.argv, platform))}`);
  }
  if (evidence.logTail !== null) {
    lines.push(`  debug log, last ${evidence.logTail.length} lines:`);
    for (const line of evidence.logTail) lines.push(`    ${printable(line)}`);
  }
  return lines;
}

/**
 * Resolves to the process exit code: 0 done, 1 the PID does not exist, the session list cannot be read, or the process's own
 * readings cannot be taken (ps or PowerShell fails), 2 unsupported platform. An item that is unavailable (children, sockets, open
 * files) is printed as unavailable and leaves the exit code 0.
 */
export async function sessionStuckCommand(target: string | undefined, deps: SessionStuckDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => console.log(line));
  const platform = deps.platform ?? process.platform;
  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    write('omc session stuck: unsupported platform (needs Linux /proc, macOS ps, or Windows PowerShell)');
    return 2;
  }
  const procRoot = deps.procRoot ?? '/proc';
  const runner = deps.runner ?? defaultSessionRunner;
  const sleep = deps.sleep ?? defaultSleep;
  const configDir = deps.configDir;

  const listing = listSessions(runner);
  const listed: ListedSession[] = 'sessions' in listing ? listing.sessions : [];

  if (target !== undefined && /^\d+$/.test(target)) {
    const pid = Number(target);
    if (!Number.isSafeInteger(pid) || pid < 1) {
      write(`no process with pid ${target}`);
      return 1;
    }
    const sessionId = listed.find((session) => session.pid === pid)?.sessionId;
    let evidence: ProcessEvidence | null;
    try {
      evidence = await collectProcessEvidence(pid, { procRoot, platform, runner, sleep, configDir, sessionId });
    } catch (error) {
      if (!(error instanceof EvidenceUnavailableError)) throw error;
      write(`pid ${pid}: unavailable: ${error.message}`);
      return 1;
    }
    if (!evidence) {
      write(`no process with pid ${target}`);
      return 1;
    }
    for (const line of formatEvidence(evidence, platform)) write(line);
    return 0;
  }

  if ('error' in listing) {
    write(`cannot list sessions: ${listing.error}`);
    return 1;
  }
  if (target !== undefined) write(`symptom: ${printable(maskSecrets(target))}`);
  if (listed.length === 0) {
    write('no sessions listed');
    return 0;
  }
  let exitCode = 0;
  for (const session of listed) {
    let evidence: ProcessEvidence | null;
    try {
      evidence = await collectProcessEvidence(session.pid, {
        procRoot,
        platform,
        runner,
        sleep,
        configDir,
        sessionId: session.sessionId,
      });
    } catch (error) {
      if (!(error instanceof EvidenceUnavailableError)) throw error;
      write(`pid ${session.pid}: unavailable: ${error.message}`);
      exitCode = 1;
      continue;
    }
    if (!evidence) {
      write(`pid ${session.pid}: gone`);
      continue;
    }
    for (const line of formatEvidence(evidence, platform)) write(line);
  }
  return exitCode;
}
