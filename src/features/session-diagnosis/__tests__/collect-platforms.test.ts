import { describe, expect, it } from 'vitest';

import { classifyProcess } from '../classify.js';
import {
  collectProcessEvidence,
  EvidenceUnavailableError,
  parseCpuTime,
  parseDarwinProcessRows,
  parseDarwinReading,
  parseWindowsTable,
  type SessionRunner,
  type SessionRunnerResult,
} from '../collect.js';
import { sessionStuckCommand } from '../../../cli/commands/session-stuck.js';

const noSleep = async () => {};

// Recorded outputs, written in the formats the commands print: `ps -ww -o pid=,ppid=,stat=,rss=,time=,lstart=,command= -p`,
// `ps -a -x -ww -o pid=,ppid=,lstart=,command=`, `lsof -nP -a -iTCP -p` and the Get-CimInstance JSON of WINDOWS_PROCESS_SCRIPT.
const DARWIN_TARGET = (cpu: string, rssKb: number) =>
  `  4242     1 S    ${rssKb} ${cpu} Wed Dec 23 09:10:11 2026 /usr/local/bin/claude --resume abc\n`;
const DARWIN_LIST = [
  '    1     0 Wed Dec 23 08:00:00 2026 /sbin/launchd',
  ' 4242     1 Wed Dec 23 09:10:11 2026 /usr/local/bin/claude --resume abc',
  ' 4300  4242 Wed Dec 23 09:11:00 2026 node /usr/local/lib/claude/worker.js',
  ' 4301  4242 Wed Dec 23 09:05:00 2026 node /usr/local/lib/claude/older.js',
  '',
].join('\n');
const LSOF_SOCKETS = [
  'COMMAND    PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
  'claude    4242 user   22u  IPv4 0x1234567890      0t0  TCP 10.0.0.2:52110->160.79.104.10:443 (ESTABLISHED)',
  'claude    4242 user   23u  IPv6 0x1234567891      0t0  TCP [::1]:8080 (LISTEN)',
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
function windowsTable(nowMs: number, targetCpuSeconds: number, targetRows: Array<Record<string, unknown>> = []) {
  return JSON.stringify({
    NowMs: nowMs,
    Processes: [
      { ProcessId: 0, ParentProcessId: 0, CreatedMs: null, CpuSeconds: 2000, WorkingSetBytes: 8192, CommandLine: null },
      { ProcessId: 868, ParentProcessId: 4, CreatedMs: 800_000, CpuSeconds: 4, WorkingSetBytes: 1048576, CommandLine: 'C:\\Windows\\System32\\svchost.exe -k netsvcs' },
      {
        ProcessId: 4242,
        ParentProcessId: 868,
        CreatedMs: 940_000,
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
    expect(found.connections).toBe(2);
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
    expect(out).toContain('connections: 2');
    expect(out).toContain('open files: 5');
    expect(out).toContain('unavailable: children (1 process(es)');
    expect(out).toContain('network-wait-suspect');
  });
});

describe('session stuck: Windows Get-CimInstance', () => {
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
      runner: windowsRunner([
        windowsTable(1_000_000, 10, CHILDREN_OF_4242),
        windowsTable(2_500_000, 11.5, CHILDREN_OF_4242),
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
