import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { classifyProcess } from '../classify.js';
import {
  collectProcessEvidence,
  commandEnv,
  defaultSessionRunner,
  EvidenceUnavailableError,
  parseCpuTime,
  parseDarwinProcessRows,
  parseDarwinReading,
  parseWindowsTable,
  powershellPath,
  resolveWindowsProgram,
  type SessionRunner,
  type SessionRunnerResult,
} from '../collect.js';
import { maskArgv, sessionStuckCommand } from '../../../cli/commands/session-stuck.js';

const noSleep = async () => {};

// Recorded outputs, written in the formats the commands print: `ps -ww -o pid=,ppid=,stat=,rss=,time=,lstart=,command= -p`,
// `ps -a -x -ww -o pid=,ppid=,lstart=,command=`, `lsof -nP -a -iTCP -p` and the Get-CimInstance JSON of WINDOWS_PROCESS_SCRIPT.
const DARWIN_TARGET = (cpu: string, rssKb: number, lstart = 'Wed Dec 23 09:10:11 2026') =>
  `  4242     1 S    ${rssKb} ${cpu} ${lstart} /usr/local/bin/claude --resume abc\n`;
const DARWIN_LIST = [
  '    1     0 Wed Dec 23 08:00:00 2026 /sbin/launchd',
  ' 4242     1 Wed Dec 23 09:10:11 2026 /usr/local/bin/claude --resume abc',
  ' 4300  4242 Wed Dec 23 09:11:00 2026 node /usr/local/lib/claude/worker.js',
  ' 4301  4242 Wed Dec 23 09:05:00 2026 node /usr/local/lib/claude/older.js',
  '',
].join('\n');
// lsof -iTCP -sTCP:^LISTEN: the listening sockets are excluded by the query, so the listing holds the connection only.
const LSOF_SOCKETS = [
  'COMMAND    PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
  'claude    4242 user   22u  IPv4 0x1234567890      0t0  TCP 10.0.0.2:52110->160.79.104.10:443 (ESTABLISHED)',
  '',
].join('\n');
const LSOF_FILES = [
  'COMMAND    PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
  'claude    4242 user  cwd    DIR    1,4      640    2 /Users/user/project',
  'claude    4242 user    0r   CHR   3,2      0t0  355 /dev/null',
  'claude    4242 user    1w   CHR   3,2      0t0  355 /dev/null',
  'claude    4242 user    2w   CHR   3,2      0t0  355 /dev/null',
  'claude    4242 user   22u  IPv4 0x1234567890      0t0  TCP 10.0.0.2:52110->160.79.104.10:443 (ESTABLISHED)',
  '',
].join('\n');

/** A runner that answers the macOS commands from recorded text, one reading of the target per `ps -p` call. */
function darwinRunner(readings: string[], overrides: Partial<Record<'sockets' | 'files' | 'list', SessionRunnerResult>> = {}) {
  let reading = 0;
  const runner: SessionRunner = (cmd, args) => {
    if (cmd === 'claude') return { status: 0, stdout: '[]' };
    if (cmd === 'ps' && args.includes('-p')) {
      const text = readings[reading];
      reading += 1;
      return text === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: text };
    }
    if (cmd === 'ps') return overrides.list ?? { status: 0, stdout: DARWIN_LIST };
    if (cmd === 'lsof') {
      if (args.includes('-iTCP')) return overrides.sockets ?? { status: 0, stdout: LSOF_SOCKETS };
      return overrides.files ?? { status: 0, stdout: LSOF_FILES };
    }
    return { status: 1, stdout: '' };
  };
  return runner;
}

/** One Get-CimInstance Win32_Process table, as the recorded JSON text. The first row is the System Idle Process (PID 0). */
function windowsTable(nowMs: number, targetCpuSeconds: number, targetRows: Array<Record<string, unknown>> = [], targetStartMs: number | null = 940_000) {
  return JSON.stringify({
    NowMs: nowMs,
    Processes: [
      { ProcessId: 0, ParentProcessId: 0, CreatedMs: null, CpuSeconds: 2000, WorkingSetBytes: 8192, CommandLine: null },
      { ProcessId: 868, ParentProcessId: 4, CreatedMs: 800_000, CpuSeconds: 4, WorkingSetBytes: 1048576, CommandLine: 'C:\\Windows\\System32\\svchost.exe -k netsvcs' },
      {
        ProcessId: 4242,
        ParentProcessId: 868,
        CreatedMs: targetStartMs,
        CpuSeconds: targetCpuSeconds,
        WorkingSetBytes: 52428800,
        CommandLine: '"C:\\Program Files\\nodejs\\node.exe" claude --resume abc',
      },
      ...targetRows,
    ],
  });
}

const CHILDREN_OF_4242 = [
  { ProcessId: 5000, ParentProcessId: 4242, CreatedMs: 950_000, CpuSeconds: 1, WorkingSetBytes: 1048576, CommandLine: 'node.exe worker.js' },
  { ProcessId: 5001, ParentProcessId: 4242, CreatedMs: 900_000, CpuSeconds: 1, WorkingSetBytes: 1048576, CommandLine: 'node.exe older.js' },
  { ProcessId: 5002, ParentProcessId: 4242, CreatedMs: null, CpuSeconds: 1, WorkingSetBytes: 1048576, CommandLine: 'node.exe unknown.js' },
];

/** A runner that answers `powershell.exe` with the next table text, and `claude` with an empty listing. */
function windowsRunner(tables: Array<SessionRunnerResult | string>) {
  let call = 0;
  const runner: SessionRunner = (cmd) => {
    if (cmd === 'claude') return { status: 0, stdout: '[]' };
    const next = tables[call];
    call += 1;
    if (next === undefined) return { status: 1, stdout: '' };
    return typeof next === 'string' ? { status: 0, stdout: next } : next;
  };
  return runner;
}

describe('session stuck: CPU time and start time', () => {
  it('reads ps cumulative CPU time in its minutes, hours and days forms', () => {
    expect(parseCpuTime('0:01.23')).toBeCloseTo(1.23);
    expect(parseCpuTime('12:34.5')).toBeCloseTo(754.5);
    expect(parseCpuTime('1:02:03')).toBe(3723);
    expect(parseCpuTime('2-01:00:00')).toBe(176400);
    expect(parseCpuTime('soon')).toBeNull();
  });
});

describe('session stuck: macOS ps and lsof', () => {
  it('parses a recorded ps reading into state, parent, CPU seconds, RSS, start time and command', () => {
    const reading = parseDarwinReading(DARWIN_TARGET('0:12.00', 48224));
    expect(reading).toEqual({
      state: 'S',
      ppid: 1,
      cpuSeconds: 12,
      rssKb: 48224,
      startMs: new Date(2026, 11, 23, 9, 10, 11).getTime(),
      argv: ['/usr/local/bin/claude --resume abc'],
    });
  });

  it('parses a recorded process list and skips blank lines', () => {
    const rows = parseDarwinProcessRows(DARWIN_LIST);
    expect(rows.map((row) => [row.pid, row.ppid])).toEqual([
      [1, 0],
      [4242, 1],
      [4300, 4242],
      [4301, 4242],
    ]);
  });

  it('reports a list line that does not parse as unavailable, never as a missing child', () => {
    expect(() => parseDarwinProcessRows('4300 4242 garbled')).toThrow(EvidenceUnavailableError);
  });

  it('collects samples, the tied child, sockets and open files, and says which child it could not tie', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'darwin',
      runner: darwinRunner([DARWIN_TARGET('0:12.00', 48224), DARWIN_TARGET('0:12.00', 48224), DARWIN_TARGET('0:12.00', 48300)]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence).not.toBeNull();
    const found = evidence!;
    expect(found.samples.map((sample) => [sample.state, sample.cpuPercent, sample.rssKb])).toEqual([
      ['S', 0, 48224],
      ['S', 0, 48300],
    ]);
    expect(found.children.map((child) => child.pid)).toEqual([4300]);
    expect(found.connections).toBe(1);
    expect(found.openFiles).toBe(5);
    expect(found.unavailable.map((entry) => entry.item)).toEqual(['children']);
    expect(found.unavailable[0].reason).toContain('1 process(es)');
    expect(classifyProcess(found).classes).toContain('network-wait-suspect');
  });

  it('reports a failed sockets listing as unavailable with its reason, and keeps the rest', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'darwin',
      runner: darwinRunner([DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1)], {
        sockets: { status: 2, stdout: '' },
      }),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence!.connections).toBeNull();
    expect(evidence!.unavailable).toContainEqual({ item: 'connections', reason: 'exit 2' });
    expect(evidence!.openFiles).toBe(5);
    expect(classifyProcess(evidence!).classes).not.toContain('network-wait-suspect');
  });

  it('returns null when ps finds no process at a reading, which is gone', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'darwin',
      runner: darwinRunner([DARWIN_TARGET('0:12.00', 1)]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence).toBeNull();
  });

  it('throws unavailable when ps cannot run, so the process is not reported as gone', async () => {
    const runner: SessionRunner = (cmd) => {
      if (cmd === 'claude') return { status: 0, stdout: '[]' };
      return { status: null, stdout: '', reason: 'not runnable' };
    };
    await expect(
      collectProcessEvidence(4242, { procRoot: '/unused', platform: 'darwin', runner, sleep: noSleep, sampleMs: 1500 }),
    ).rejects.toThrow('ps: not runnable');
  });

  it('prints the macOS evidence with its open files and its unavailable child note', async () => {
    const lines: string[] = [];
    const code = await sessionStuckCommand('4242', {
      platform: 'darwin',
      runner: darwinRunner([DARWIN_TARGET('0:12.00', 48224), DARWIN_TARGET('0:12.00', 48224), DARWIN_TARGET('0:12.00', 48224)]),
      sleep: noSleep,
      write: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const out = lines.join('\n');
    expect(out).toContain('pid 4242 (parent 1): state S then S');
    expect(out).toContain('connections: 1');
    expect(out).toContain('open files: 5');
    expect(out).toContain('unavailable: children (1 process(es)');
    expect(out).toContain('network-wait-suspect');
  });
});

describe('session stuck: masking by platform and command environment', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('cuts the rest of a macOS or Windows line after a quoted secret flag, a -u password, sshpass -p and mysql -p', () => {
    const cases: Array<[string, NodeJS.Platform, string]> = [
      ['tool.exe "--password" "correct horse battery"', 'win32', 'tool.exe "--password" ***'],
      ['curl -u alice:correct horse battery https://x.example', 'darwin', 'curl -u alice:***'],
      ['sshpass -p correct horse battery ssh h', 'darwin', 'sshpass -p ***'],
      ['mysql -u root -psecret123 db', 'darwin', 'mysql -u root -p***'],
    ];
    for (const [line, platform, expected] of cases) {
      const masked = maskArgv([line], platform);
      expect(masked).toContain(expected);
      expect(masked).not.toMatch(/horse|battery|secret123/);
    }
  });

  it('keeps the words after a secret flag on Linux, where the value is only the next argument', () => {
    const masked = maskArgv(['bash', '-c', 'tool --password hunter2 run'], 'linux');
    expect(masked).toContain(' run');
    expect(masked).not.toContain('hunter2');
  });

  it.skipIf(process.platform !== 'linux')('runs other commands on Linux with the environment unchanged', () => {
    vi.stubEnv('LC_ALL', 'C.UTF-8');
    vi.stubEnv('LC_TIME', 'pl_PL.UTF-8');
    const result = defaultSessionRunner(process.execPath, [
      '-e',
      'process.stdout.write(JSON.stringify([process.env.LC_ALL, process.env.LC_TIME]))',
    ]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['C.UTF-8', 'pl_PL.UTF-8']);
  });

  it.skipIf(process.platform !== 'win32')('finds claude.cmd on PATH and runs it through the shared starter', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-claude-'));
    try {
      writeFileSync(join(dir, 'claude.cmd'), '@echo off\r\necho {"marker": "from-path"}\r\n');
      vi.stubEnv('PATH', `${dir};${process.env.PATH ?? ''}`);
      const result = defaultSessionRunner('claude', ['agents', '--json']);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('from-path');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session stuck: how commands start and what is masked', () => {
  beforeEach(() => vi.stubEnv('SystemRoot', 'C:\\Windows'));
  afterEach(() => vi.unstubAllEnvs());

  it('runs ps in C time with LC_ALL dropped, so ps prints the English lstart form', () => {
    expect(commandEnv({ LC_ALL: 'pl_PL.UTF-8', LANG: 'pl_PL.UTF-8', PATH: '/usr/bin' })).toEqual({
      LANG: 'pl_PL.UTF-8',
      PATH: '/usr/bin',
      LC_TIME: 'C',
    });
  });

  it('finds a bare program on PATH with a PATHEXT extension, and never looks in an empty, relative or other directory first', () => {
    const seen: string[] = [];
    const exists = (path: string) => {
      seen.push(path);
      return path === 'C:\\tools\\claude.CMD';
    };
    const env = { PATH: '.;;relative\\dir;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    expect(resolveWindowsProgram('claude', env, exists)).toBe('C:\\tools\\claude.CMD');
    expect(seen.every((path) => path.startsWith('C:\\tools\\'))).toBe(true);
  });

  it('returns null rather than a bare name when no PATH entry holds the program, and keeps a name that has a directory', () => {
    expect(resolveWindowsProgram('claude', { PATH: 'C:\\tools' }, () => false)).toBeNull();
    expect(resolveWindowsProgram('C:\\Windows\\System32\\x.exe', {}, () => false)).toBe('C:\\Windows\\System32\\x.exe');
  });

  it('names PowerShell by its full path under SystemRoot, and has no path when SystemRoot is not set', () => {
    expect(powershellPath({ SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(powershellPath({})).toBeNull();
  });

  it('runs PowerShell by that full path and never by the bare name', async () => {
    const base = windowsRunner([windowsTable(1_000_000, 10), windowsTable(2_500_000, 10), windowsTable(4_000_000, 10)]);
    const seen: string[] = [];
    const runner: SessionRunner = (cmd, args) => {
      seen.push(cmd);
      return base(cmd, args);
    };
    await collectProcessEvidence(4242, { procRoot: '/unused', platform: 'win32', runner, sleep: noSleep, sampleMs: 1500 });
    expect(seen).toContain('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(seen).not.toContain('powershell.exe');
  });

  it('reports a missing SystemRoot as unavailable, not as a missing process', async () => {
    vi.stubEnv('SystemRoot', undefined);
    await expect(
      collectProcessEvidence(4242, { procRoot: '/unused', platform: 'win32', runner: windowsRunner([]), sleep: noSleep, sampleMs: 1500 }),
    ).rejects.toThrow('SystemRoot is not set');
  });

  it('refuses an empty Win32_Process list as unavailable, since every table holds the System Idle Process', () => {
    expect(() => parseWindowsTable(JSON.stringify({ NowMs: 1, Processes: [] }))).toThrow('the process table is empty');
  });

  it('reads macOS idle state I as S, so a session asleep for a long time is classed like any other sleeper', () => {
    expect(parseDarwinReading('  4242     1 I    48224 0:12.00 Wed Dec 23 09:10:11 2026 claude --resume abc\n')?.state).toBe('S');
  });

  it('counts zero open files as unavailable, and the sockets with them, never as zero', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'darwin',
      runner: darwinRunner([DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1)], {
        files: { status: 1, stdout: '' },
      }),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence!.openFiles).toBeNull();
    expect(evidence!.connections).toBeNull();
    expect(evidence!.unavailable).toContainEqual({ item: 'open files', reason: 'no open files listed for the process' });
    expect(evidence!.unavailable).toContainEqual({
      item: 'connections',
      reason: 'open files are unavailable, so lsof cannot be trusted to list this process',
    });
    expect(classifyProcess(evidence!).classes).not.toContain('network-wait-suspect');
  });

  it('counts zero sockets as zero when lsof lists the open files', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'darwin',
      runner: darwinRunner([DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1)], {
        sockets: { status: 1, stdout: '' },
      }),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence!.connections).toBe(0);
    expect(evidence!.unavailable.map((entry) => entry.item)).not.toContain('connections');
  });

  it('asks lsof for the sockets that are not listening', async () => {
    const base = darwinRunner([DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1), DARWIN_TARGET('0:12.00', 1)]);
    const calls: string[][] = [];
    const runner: SessionRunner = (cmd, args) => {
      if (cmd === 'lsof') calls.push(args);
      return base(cmd, args);
    };
    await collectProcessEvidence(4242, { procRoot: '/unused', platform: 'darwin', runner, sleep: noSleep, sampleMs: 1500 });
    expect(calls.find((args) => args.includes('-iTCP'))).toEqual(['-nP', '-a', '-iTCP', '-sTCP:^LISTEN', '-p', '4242']);
  });

  it('returns null on macOS when the PID names another process at a later reading', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'darwin',
      runner: darwinRunner([
        DARWIN_TARGET('0:12.00', 1),
        DARWIN_TARGET('0:12.00', 1),
        DARWIN_TARGET('0:12.00', 1, 'Wed Dec 23 09:12:00 2026'),
      ]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence).toBeNull();
  });

  it('returns null on Windows when the PID names another process at a later reading, so no rate spans two processes', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'win32',
      runner: windowsRunner([windowsTable(1_000_000, 10), windowsTable(2_500_000, 11.5, [], 1_500_000), windowsTable(4_000_000, 11.5, [], 1_500_000)]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence).toBeNull();
  });

  it('reports a Windows process whose start time is not given as unavailable', async () => {
    await expect(
      collectProcessEvidence(4242, {
        procRoot: '/unused',
        platform: 'win32',
        runner: windowsRunner([windowsTable(1_000_000, 10, [], null), windowsTable(2_500_000, 10, [], null), windowsTable(4_000_000, 10, [], null)]),
        sleep: noSleep,
        sampleMs: 1500,
      }),
    ).rejects.toThrow('start time not given for the process');
  });

  it('masks a secret with spaces on macOS, where ps has dropped the quotes', async () => {
    const reading = '  4242     1 S    48224 0:12.00 Wed Dec 23 09:10:11 2026 claude --password correct horse battery\n';
    const lines: string[] = [];
    const code = await sessionStuckCommand('4242', {
      platform: 'darwin',
      runner: darwinRunner([reading, reading, reading]),
      sleep: noSleep,
      write: (line) => lines.push(line),
    });
    const out = lines.join('\n');
    expect(code).toBe(0);
    expect(out).toContain('command: claude --password ***');
    expect(out).not.toContain('horse');
    expect(out).not.toContain('battery');
  });

  it('masks a secret with spaces on Windows, where the command line is one entry', async () => {
    const line = 'C:\\Program Files\\nodejs\\node.exe claude --password "correct horse battery"';
    const table = (nowMs: number) =>
      JSON.stringify({
        NowMs: nowMs,
        Processes: [{ ProcessId: 4242, ParentProcessId: 868, CreatedMs: 940_000, CpuSeconds: 10, WorkingSetBytes: 1024, CommandLine: line }],
      });
    const lines: string[] = [];
    const code = await sessionStuckCommand('4242', {
      platform: 'win32',
      runner: windowsRunner([table(1_000_000), table(2_500_000), table(4_000_000)]),
      sleep: noSleep,
      write: (text) => lines.push(text),
    });
    const out = lines.join('\n');
    expect(code).toBe(0);
    expect(out).toContain('command: C:\\Program Files\\nodejs\\node.exe claude --password ***');
    expect(out).not.toContain('horse');
    expect(out).not.toContain('battery');
  });
});

describe('session stuck: Windows Get-CimInstance', () => {
  beforeEach(() => vi.stubEnv('SystemRoot', 'C:\\Windows'));
  afterEach(() => vi.unstubAllEnvs());

  it('parses the recorded table, with the PID 0 row and a row that has no start time', () => {
    const table = parseWindowsTable(windowsTable(4_000_000, 11.5));
    expect(table.nowMs).toBe(4_000_000);
    expect(table.rows.find((row) => row.pid === 0)).toMatchObject({ ppid: 0, startMs: null, argv: [], rssKb: 8 });
    expect(table.rows.find((row) => row.pid === 4242)).toMatchObject({
      ppid: 868,
      startMs: 940_000,
      cpuSeconds: 11.5,
      rssKb: 51200,
      argv: ['"C:\\Program Files\\nodejs\\node.exe" claude --resume abc'],
    });
  });

  it('refuses output that is not JSON, and a row of the wrong type, as unavailable', () => {
    expect(() => parseWindowsTable('not json')).toThrow(EvidenceUnavailableError);
    expect(() => parseWindowsTable(JSON.stringify({ NowMs: 1, Processes: [{ ProcessId: 'x' }] }))).toThrow('unexpected row');
  });

  it('collects CPU from the table deltas, RSS, the tied child, and the three things Win32_Process cannot give', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'win32',
      // NowMs is epoch milliseconds, so the two readings are 1500 ms apart (sampleMs), not 1_500_000 ms (1500 s).
      runner: windowsRunner([
        windowsTable(3_997_000, 10, CHILDREN_OF_4242),
        windowsTable(3_998_500, 11.5, CHILDREN_OF_4242),
        windowsTable(4_000_000, 11.5, CHILDREN_OF_4242),
      ]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence).not.toBeNull();
    const found = evidence!;
    expect(found.samples.map((sample) => [sample.state, sample.cpuPercent, sample.rssKb])).toEqual([
      [null, 100, 51200],
      [null, 0, 51200],
    ]);
    expect(found.ppid).toBe(868);
    expect(found.children.map((child) => [child.pid, child.ageSeconds])).toEqual([[5000, 3050]]);
    expect(found.connections).toBeNull();
    expect(found.openFiles).toBeNull();
    expect(found.unavailable.map((entry) => entry.item)).toEqual(['state', 'connections', 'open files', 'children']);
    expect(found.unavailable[3].reason).toContain('2 process(es)');
    // 50 MiB resident is far below the 4 GiB high-rss rule, and the CPU is not busy in every sample: no class.
    expect(classifyProcess(found).classes).toEqual([]);
  });

  it('reports a process missing from one reading as gone', async () => {
    const withoutTarget = JSON.stringify({ NowMs: 2_500_000, Processes: [{ ProcessId: 0, ParentProcessId: 0, CreatedMs: null, CpuSeconds: 1, WorkingSetBytes: 8192, CommandLine: null }] });
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'win32',
      runner: windowsRunner([windowsTable(1_000_000, 10), withoutTarget, windowsTable(4_000_000, 11)]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence).toBeNull();
  });

  it('reports a timed-out or failed PowerShell call as unavailable with the reason', async () => {
    await expect(
      collectProcessEvidence(4242, {
        procRoot: '/unused',
        platform: 'win32',
        runner: windowsRunner([{ status: null, stdout: '', reason: 'timed out' }]),
        sleep: noSleep,
        sampleMs: 1500,
      }),
    ).rejects.toThrow('Get-CimInstance: timed out');
    await expect(
      collectProcessEvidence(4242, {
        procRoot: '/unused',
        platform: 'win32',
        runner: windowsRunner([{ status: 1, stdout: '' }]),
        sleep: noSleep,
        sampleMs: 1500,
      }),
    ).rejects.toThrow('Get-CimInstance: exit 1');
  });

  it('reports readings whose clock did not advance as unavailable, not as a rate', async () => {
    await expect(
      collectProcessEvidence(4242, {
        procRoot: '/unused',
        platform: 'win32',
        runner: windowsRunner([windowsTable(1_000_000, 10), windowsTable(1_000_000, 11), windowsTable(1_000_000, 12)]),
        sleep: noSleep,
        sampleMs: 1500,
      }),
    ).rejects.toThrow('do not advance in time');
  });

  it('marks a process with no command line as unavailable for the command', async () => {
    const evidence = await collectProcessEvidence(4242, {
      procRoot: '/unused',
      platform: 'win32',
      runner: windowsRunner([
        JSON.stringify({ NowMs: 1_000_000, Processes: [{ ProcessId: 4242, ParentProcessId: 868, CreatedMs: 940_000, CpuSeconds: 1, WorkingSetBytes: 1024, CommandLine: null }] }),
        JSON.stringify({ NowMs: 2_500_000, Processes: [{ ProcessId: 4242, ParentProcessId: 868, CreatedMs: 940_000, CpuSeconds: 1, WorkingSetBytes: 1024, CommandLine: null }] }),
        JSON.stringify({ NowMs: 4_000_000, Processes: [{ ProcessId: 4242, ParentProcessId: 868, CreatedMs: 940_000, CpuSeconds: 1, WorkingSetBytes: 1024, CommandLine: null }] }),
      ]),
      sleep: noSleep,
      sampleMs: 1500,
    });
    expect(evidence!.unavailable).toContainEqual({ item: 'command', reason: 'Win32_Process gives no command line for this process' });
  });

  it('prints the Windows evidence with each item it cannot read, and never as absent', async () => {
    const lines: string[] = [];
    const code = await sessionStuckCommand('4242', {
      platform: 'win32',
      runner: windowsRunner([windowsTable(1_000_000, 10), windowsTable(2_500_000, 10), windowsTable(4_000_000, 10)]),
      sleep: noSleep,
      write: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const out = lines.join('\n');
    expect(out).toContain('pid 4242 (parent 868): state unavailable then unavailable');
    expect(out).toContain('unavailable: state (');
    expect(out).toContain('unavailable: connections (');
    expect(out).toContain('unavailable: open files (');
    expect(out).not.toContain('connections: ');
  });
});
