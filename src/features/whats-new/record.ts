/**
 * Writes one accepted switch into the user's settings.json `env`. Claude Code passes that env to
 * the hook processes too, so the switch reaches them. The earlier file is kept as settings.json.bak;
 * the merge runs in scripts/settings-merge.mjs, which writes the result atomically and never
 * touches its input.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePackageRoot } from '../../installer/index.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { WhatsNewEntry } from './manifest.js';

export function writeSwitchToUserSettings(entry: WhatsNewEntry): void {
  const settingsPath = join(getClaudeConfigDir(), 'settings.json');
  const backupPath = `${settingsPath}.bak`;
  if (existsSync(settingsPath)) copyFileSync(settingsPath, backupPath);
  else atomicWriteFileSync(backupPath, '{}\n');

  const dir = mkdtempSync(join(tmpdir(), 'omc-whats-new-'));
  try {
    const patchPath = join(dir, 'patch.json');
    writeFileSync(patchPath, JSON.stringify({ env: { [entry.env]: entry.value } }), { mode: 0o600 });
    execFileSync(
      process.execPath,
      [
        join(getRuntimePackageRoot(), 'scripts', 'settings-merge.mjs'),
        '--settings', backupPath,
        '--output', settingsPath,
        '--patch', patchPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr;
    const detail = stderr ? String(stderr).trim() : (error instanceof Error ? error.message : String(error));
    throw new Error(`settings.json was not changed: ${detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
