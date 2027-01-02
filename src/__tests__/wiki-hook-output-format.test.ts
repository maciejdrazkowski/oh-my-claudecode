import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processPreCompact } from '../hooks/pre-compact/index.js';

const NODE = process.execPath;
const SESSION_START_SCRIPT = join(__dirname, '..', '..', 'scripts', 'wiki-session-start.mjs');

const TEST_PAGE = [
  '---',
  'title: "Test Page"',
  'tags: ["test"]',
  'created: 2026-04-13T00:00:00.000Z',
  'updated: 2026-04-13T00:00:00.000Z',
  'sources: ["session-1"]',
  'links: []',
  'category: reference',
  'confidence: high',
  'schemaVersion: 1',
  '---',
  '# Test Page',
  '',
].join('\n');

describe('wiki hook wrapper output', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-wiki-hook-format-')));
    mkdirSync(join(tempDir, '.omc', 'wiki'), { recursive: true });
    writeFileSync(join(tempDir, '.omc', 'wiki', 'test-page.md'), TEST_PAGE);
    writeFileSync(join(tempDir, '.omc', 'wiki', 'index.md'), '# Wiki Index\n- test-page.md\n');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function runHook(scriptPath: string) {
    // The switch is removed from the inherited environment, so the output without it does not depend on the shell that runs the tests.
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempDir, USERPROFILE: tempDir };
    delete env.OMC_MEMORY;
    const raw = execFileSync(NODE, [scriptPath], {
      cwd: join(__dirname, '..', '..'),
      input: JSON.stringify({ cwd: tempDir }),
      encoding: 'utf-8',
      timeout: 15000,
      env,
    }).trim();

    return JSON.parse(raw) as {
      continue?: boolean;
      suppressOutput?: boolean;
      additionalContext?: string;
      systemMessage?: string;
      hookSpecificOutput?: {
        hookEventName?: string;
        additionalContext?: string;
      };
    };
  }

  it('wraps SessionStart wiki context under hookSpecificOutput', () => {
    const output = runHook(SESSION_START_SCRIPT);

    expect(output.continue).toBe(true);
    expect(output.additionalContext).toBeUndefined();
    expect(output.hookSpecificOutput).toEqual({
      hookEventName: 'SessionStart',
      additionalContext: expect.stringContaining('[LLM Wiki: 1 pages at .omc/wiki/]'),
    });
  });

  it('returns the PreCompact output as a top-level systemMessage from the pre-compact module', async () => {
    execFileSync('git', ['init', '--quiet'], { cwd: tempDir, stdio: 'ignore' });
    const output = await processPreCompact({
      session_id: 'pre-compact-output-format',
      transcript_path: join(tempDir, 'transcript.jsonl'),
      cwd: tempDir,
      permission_mode: 'default',
      hook_event_name: 'PreCompact',
      trigger: 'auto',
    });

    expect(output.continue).toBe(true);
    expect(output).not.toHaveProperty('hookSpecificOutput');
    expect(output.systemMessage).toContain('# PreCompact Checkpoint');
  }, 30000);
});
