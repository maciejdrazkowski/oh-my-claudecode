import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../../src/installer/index.js';

// The healthcheck skill is a read-only host audit. Its SKILL.md stays small, its read-on-request fragments stay small,
// the check sections of the system fragments never hold a command that changes state, and every fragment pointer
// resolves both in the source layout and in the plugin layout that compaction produces.

const ROOT = join(import.meta.dirname, '..', '..');
const SKILL_NAME = 'healthcheck';
const SKILL_DIR = join(ROOT, 'skills', SKILL_NAME);
const SKILL_LIMIT_BYTES = 3600;
const FRAGMENT_LIMIT_BYTES = 1800;
const FRAGMENTS = ['linux.md', 'macos.md', 'windows.md', 'hardening.md'];
const SYSTEM_FRAGMENTS = ['linux.md', 'macos.md', 'windows.md'];
const CHANGING_COMMAND =
  /ufw (enable|allow|deny|reload)|systemctl (restart|stop|disable|enable)|sed -i|pfctl -e|fdesetup enable|Set-NetFirewallProfile/;
const POINTER = /`([\w-]+\.md)`, section `([^`]+)`/g;

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const readText = (path: string): string => readFileSync(path, 'utf8');
const headings = (text: string): Set<string> =>
  new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((match) => match[1].trim()));

// Body of the `## Check commands` section: from its heading up to the next level 1 or 2 heading, or the end of the file.
function checkSection(text: string): string | undefined {
  return text.match(/^## Check commands\n([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/m)?.[1];
}

// Pointers that name a fragment file and a section in it; each must resolve inside `dir`.
function unresolvedPointers(dir: string, body: string): string[] {
  return [...body.matchAll(POINTER)].flatMap(([, file, section]) => {
    const path = join(dir, file);
    if (!existsSync(path)) return [`${file} is missing`];
    return headings(readText(path)).has(section) ? [] : [`${file} has no section ${section}`];
  });
}

describe('healthcheck skill', () => {
  it('keeps SKILL.md and each on-request fragment within their byte limits', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    expect(bytes(skill), 'SKILL.md bytes').toBeLessThanOrEqual(SKILL_LIMIT_BYTES);
    for (const file of FRAGMENTS) {
      expect(bytes(readText(join(SKILL_DIR, file))), `${file} bytes`).toBeLessThanOrEqual(FRAGMENT_LIMIT_BYTES);
    }
  });

  it('keeps every Check commands section free of commands that change state', () => {
    for (const file of SYSTEM_FRAGMENTS) {
      const section = checkSection(readText(join(SKILL_DIR, file)));
      expect(section, `${file} has a Check commands section`).toBeDefined();
      expect(section!.match(CHANGING_COMMAND), `${file} Check commands`).toBeNull();
    }
  });

  it('flags a changing command added to a Check commands section', () => {
    const linux = readText(join(SKILL_DIR, 'linux.md'));
    const mutated = linux.replace('## Check commands\n', '## Check commands\n\nufw enable\n');
    expect(mutated).not.toBe(linux);
    expect(checkSection(mutated)?.match(CHANGING_COMMAND)).toBeTruthy();
  });

  it('states the scope limit and the read-only and approval rules in SKILL.md', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    expect(skill).toContain('OMC does not manage your firewall, SSH or OS updates');
    expect(skill).toContain('read-only');
    expect(skill).toContain('approval');
  });

  it('resolves every fragment pointer in the source layout', () => {
    const skill = readText(join(SKILL_DIR, 'SKILL.md'));
    expect([...skill.matchAll(POINTER)].length).toBeGreaterThan(0);
    expect(unresolvedPointers(SKILL_DIR, skill)).toEqual([]);
  });

  it('resolves every fragment pointer in the plugin layout after compaction', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-healthcheck-skill-'));
    try {
      cpSync(SKILL_DIR, join(tempRoot, 'skills', SKILL_NAME), { recursive: true });
      const result = compactPluginSkillPayload(tempRoot);
      expect(result.errors).toEqual([]);

      const bodyDir = join(tempRoot, 'skill-bodies', SKILL_NAME);
      const body = readText(join(bodyDir, 'SKILL.md'));
      expect(body).toBe(readText(join(SKILL_DIR, 'SKILL.md')));
      expect(unresolvedPointers(bodyDir, body)).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
