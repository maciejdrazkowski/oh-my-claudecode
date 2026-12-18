/**
 * Contract for manual-only skills (`disable-model-invocation: true`). Each entry names a skill under skills/ and the
 * size it must stay below. For every entry the test checks that the frontmatter declares the manual-only flag, that
 * every relative `references/...` and `scripts/...` link in SKILL.md resolves to an existing file, and that the
 * SKILL.md byte size is below maxBytes. Keep the list sorted by name.
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'curate-skills', maxBytes: 3000 },
];

const RELATIVE_LINK = /(?:\.\/)?((?:references|scripts)\/[^\s)`'"<>]+)/g;

describe('manual-only skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(REPO_ROOT, 'skills', name);
    const skillPath = join(skillDir, 'SKILL.md');

    it(`${name}: SKILL.md declares disable-model-invocation: true`, () => {
      expect(existsSync(skillPath), `${skillPath} is missing`).toBe(true);
      expect(readFileSync(skillPath, 'utf8')).toMatch(/^disable-model-invocation: true$/m);
    });

    it(`${name}: every relative references/ and scripts/ link exists`, () => {
      const text = readFileSync(skillPath, 'utf8');
      const links = [...text.matchAll(RELATIVE_LINK)].map((match) => match[1].replace(/[.,;:]+$/, ''));
      for (const link of new Set(links)) {
        expect(existsSync(join(skillDir, link)), `${name}/SKILL.md links to missing ${link}`).toBe(true);
      }
    });

    it(`${name}: SKILL.md is below ${maxBytes} bytes`, () => {
      const bytes = statSync(skillPath).size;
      expect(bytes, `${name}/SKILL.md is ${bytes} bytes, limit ${maxBytes}`).toBeLessThan(maxBytes);
    });
  }
});
