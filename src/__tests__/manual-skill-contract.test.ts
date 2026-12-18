import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SKILLS_DIR = join(__dirname, '..', '..', 'skills');

// Skills the user invokes by hand (disable-model-invocation: true). One entry per line, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'bot-webhook-ui', maxBytes: 4000 },
];

const RELATIVE_LINK = /(?:^|[\s(\[`"'])((?:references|scripts)\/[^\s)\]`"'<>]+)/g;

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(SKILLS_DIR, name);
      const skillPath = join(skillDir, 'SKILL.md');

      it('is a manual skill with disable-model-invocation: true', () => {
        const text = readFileSync(skillPath, 'utf-8');
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
        expect(frontmatter).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      });

      it('resolves every relative references/ and scripts/ link', () => {
        const text = readFileSync(skillPath, 'utf-8');
        for (const match of text.matchAll(RELATIVE_LINK)) {
          const target = match[1].replace(/[.,;:]+$/, '');
          expect(existsSync(join(skillDir, target)), `${name} link ${target}`).toBe(true);
        }
      });

      it('keeps SKILL.md below its byte budget', () => {
        expect(Buffer.byteLength(readFileSync(skillPath, 'utf-8')), `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
      });
    });
  }
});
