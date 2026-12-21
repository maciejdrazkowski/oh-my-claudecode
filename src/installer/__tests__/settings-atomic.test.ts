import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const atomicState = vi.hoisted(() => ({
  settingsPath: null as string | null,
  failSettingsRename: false,
  beforeReplace: null as (() => void) | null,
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');

  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      if (atomicState.failSettingsRename && String(to) === atomicState.settingsPath) {
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return actual.renameSync(from, to);
    },
  };
});

vi.mock('../../lib/atomic-write.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');

  return {
    ...actual,
    atomicReplaceUserFileSync: (...args: Parameters<typeof actual.atomicReplaceUserFileSync>) => {
      const beforeReplace = atomicState.beforeReplace;
      atomicState.beforeReplace = null;
      beforeReplace?.();
      return actual.atomicReplaceUserFileSync(...args);
    },
  };
});

const originalEnv = { ...process.env };

let tempRoot: string;
let homeDir: string;
let claudeConfigDir: string;
let codexHome: string;
let omcHome: string;
let settingsPath: string;

async function loadInstaller() {
  vi.resetModules();
  process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.CODEX_HOME = codexHome;
  process.env.OMC_HOME = omcHome;
  // The MCP sync step runs in install(); keep it away from any MCP config the developer has exported.
  delete process.env.CLAUDE_MCP_CONFIG_PATH;
  delete process.env.OMC_MCP_REGISTRY_PATH;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.OMC_PLUGIN_ROOT;
  return import('../index.js');
}

function tempFilesOf(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith('.settings.json.tmp.'));
}

describe('install() settings.json atomic write with backup', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-settings-atomic-'));
    homeDir = join(tempRoot, 'home');
    claudeConfigDir = join(homeDir, '.claude');
    codexHome = join(tempRoot, '.codex');
    omcHome = join(tempRoot, '.omc');

    mkdirSync(claudeConfigDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(omcHome, { recursive: true });

    settingsPath = join(claudeConfigDir, 'settings.json');
    atomicState.settingsPath = settingsPath;
    atomicState.failSettingsRename = false;
    atomicState.beforeReplace = null;
    // The backup and the private mode of a new file are opt-in; the tests below turn the backup on unless they say otherwise.
    process.env.OMC_SETTINGS_BACKUP = '1';
    delete process.env.OMC_PRIVATE_USER_FILES;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    atomicState.settingsPath = null;
    atomicState.failSettingsRename = false;
    atomicState.beforeReplace = null;
    rmSync(tempRoot, { recursive: true, force: true });
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('keeps the previous bytes in settings.json.bak and keeps the file mode', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    // 0o640 is not what a plain writeFileSync under the usual umask (022) produces, so this proves the mode is kept.
    chmodSync(settingsPath, 0o640);

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    expect(result.success).toBe(true);
    expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('theme', 'dark');
    expect(readdirSync(claudeConfigDir).filter((name) => name.startsWith('.settings.json.tmp.'))).toEqual([]);
  });

  it('leaves settings.json unchanged and warns when the rename is refused', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    atomicState.failSettingsRename = true;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true, verbose: true });

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(original);
    expect(logged).toContain('Could not configure settings.json');
    expect(result.hooksConfigured).toBe(false);
    expect(tempFilesOf(claudeConfigDir)).toEqual([]);
    expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);
  });

  it('refuses to replace settings.json that has a second hard link and warns', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    linkSync(settingsPath, join(homeDir, 'settings-alias.json'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true, verbose: true });

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(original);
    expect(logged).toContain('Could not configure settings.json');
    expect(result.hooksConfigured).toBe(false);
    expect(tempFilesOf(claudeConfigDir)).toEqual([]);
    expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);
  });

  it('keeps the first backup when a later install changes settings.json again', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);

    const first = await loadInstaller();
    expect(first.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);
    expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);

    // The user's own edit also drops the hooks, so the next install must write them back: a real change, not a no-op.
    const edited = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    const withoutHooks = { ...edited };
    delete withoutHooks.hooks;
    writeFileSync(settingsPath, JSON.stringify({ ...withoutHooks, editor: 'vim' }, null, 2));
    const second = await loadInstaller();
    expect(second.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('hooks');
    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('editor', 'vim');
    expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);
  });

  it('writes no settings.json.bak unless OMC_SETTINGS_BACKUP=1', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    delete process.env.OMC_SETTINGS_BACKUP;

    const installer = await loadInstaller();
    expect(installer.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('hooks');
    expect(existsSync(`${settingsPath}.bak`)).toBe(false);
  });

  it('creates a new settings.json with the default mode, and 0600 only with OMC_PRIVATE_USER_FILES=1', async () => {
    const reference = join(tempRoot, 'reference.json');
    writeFileSync(reference, '{}');
    rmSync(settingsPath, { force: true });

    const installer = await loadInstaller();
    expect(installer.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);
    expect(statSync(settingsPath).mode & 0o777).toBe(statSync(reference).mode & 0o777);

    rmSync(settingsPath, { force: true });
    process.env.OMC_PRIVATE_USER_FILES = '1';
    const privateInstaller = await loadInstaller();
    expect(privateInstaller.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
  });

  it('updates the file behind a symlinked settings.json and keeps the link', async () => {
    const dotfiles = join(tempRoot, 'dotfiles');
    mkdirSync(dotfiles, { recursive: true });
    const target = join(dotfiles, 'settings.json');
    writeFileSync(target, JSON.stringify({ theme: 'dark' }, null, 2));
    rmSync(settingsPath, { force: true });
    symlinkSync(target, settingsPath);

    const installer = await loadInstaller();
    expect(installer.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toHaveProperty('hooks');
  });

  it('re-reads and configures again when settings.json is replaced after it was read', async () => {
    writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }, null, 2));
    atomicState.beforeReplace = () => {
      const current = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
      const replacement = join(claudeConfigDir, 'concurrent-settings.tmp');
      writeFileSync(replacement, JSON.stringify({ ...current, concurrentKey: 'kept' }, null, 2));
      renameSync(replacement, settingsPath);
    };

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(atomicState.beforeReplace).toBeNull();
    expect(written.theme).toBe('dark');
    expect(written.concurrentKey).toBe('kept');
    expect(written).toHaveProperty('hooks');
  });
});
