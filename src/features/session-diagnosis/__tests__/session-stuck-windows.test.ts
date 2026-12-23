import { describe, expect, it } from 'vitest';

import { collectProcessEvidence, defaultSessionRunner } from '../collect.js';
import { sessionStuckCommand } from '../../../cli/commands/session-stuck.js';

// Runs only on a real Windows runner (test-windows in CI): it asks PowerShell about the test process itself.
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('session stuck on Windows: real Get-CimInstance', () => {
  it.skipIf(process.platform !== 'win32')(
    'reads the running test process from Win32_Process and reports what it cannot read',
    async () => {
      const evidence = await collectProcessEvidence(process.pid, {
        procRoot: '/unused',
        platform: 'win32',
        runner: defaultSessionRunner,
        sleep: realSleep,
        sampleMs: 300,
      });
      expect(evidence).not.toBeNull();
      const found = evidence!;
      expect(found.pid).toBe(process.pid);
      expect(Number.isInteger(found.ppid)).toBe(true);
      expect(found.samples.every((sample) => Number.isFinite(sample.cpuPercent) && sample.rssKb > 0)).toBe(true);
      expect(found.samples.every((sample) => sample.state === null)).toBe(true);
      expect(found.argv.join(' ').toLowerCase()).toContain('node');
      expect(found.connections).toBeNull();
      expect(found.openFiles).toBeNull();
      expect(found.unavailable.map((entry) => entry.item)).toEqual(expect.arrayContaining(['state', 'connections', 'open files']));
    },
    120_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'prints the process on Windows with the items it cannot read',
    async () => {
      const lines: string[] = [];
      const code = await sessionStuckCommand(String(process.pid), {
        platform: 'win32',
        runner: defaultSessionRunner,
        sleep: realSleep,
        write: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      const out = lines.join('\n');
      expect(out).toContain(`pid ${process.pid} (parent `);
      expect(out).toContain('unavailable: state (');
    },
    120_000,
  );
});
