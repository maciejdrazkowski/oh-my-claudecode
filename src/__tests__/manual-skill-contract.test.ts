import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

// Manual-only skills (disable-model-invocation: true) with the byte ceiling for
// each SKILL.md. One entry per line, sorted by name; other steps add their own entries.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'actions-audit', maxBytes: 7000 },
  { name: 'bot-webhook-ui', maxBytes: 4000 },
  { name: 'curate-skills', maxBytes: 3000 },
  { name: 'data-analysis', maxBytes: 4500 },
  { name: 'repo-health', maxBytes: 6000 },
];

describe('manual-only skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(SKILLS_DIR, name);
      const skillPath = join(skillDir, 'SKILL.md');

      it('declares disable-model-invocation: true', () => {
        const frontmatter = readFileSync(skillPath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
        expect(frontmatter).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      });

      it('links only to references and scripts that exist', () => {
        const body = readFileSync(skillPath, 'utf8');
        for (const [link] of body.matchAll(/(?:references|scripts)\/[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9]+)?/g)) {
          expect(existsSync(join(skillDir, link)), link).toBe(true);
        }
      });

      it('stays under its SKILL.md byte ceiling', () => {
        const size = Buffer.byteLength(readFileSync(skillPath, 'utf8'), 'utf8');
        expect(size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
      });
    });
  }
});
