import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getOmcRoot } from '../worktree-paths.js';

type HookResolver = (directory: string) => Promise<string>;

const repoRoot = process.cwd();
const cjsRequire = createRequire(import.meta.url);
const stateRootCjs = cjsRequire('../../../scripts/lib/state-root.cjs') as { resolveOmcStateRoot: HookResolver };
const stateRootMjs = (await import(
  pathToFileURL(join(repoRoot, 'scripts', 'lib', 'state-root.mjs')).href
)) as { resolveOmcStateRoot: HookResolver };

const ENV_KEYS = ['CLAUDE_PLUGIN_ROOT', 'OMC_STATE_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};
const createdDirs: string[] = [];

function makeDir(name: string): string {
  const dir = realpathSync(mkdtempSync(join(homedir(), `omc-anchor-${name}-`)));
  createdDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=omc@example.invalid', '-c', 'user.name=omc', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

function writeMarker(dir: string, config = '{}'): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.omc-workspace'), config);
}

// Runs the three resolvers for the same directory: the hook in scripts/lib/state-root.mjs,
// the hook in scripts/lib/state-root.cjs and the CLI entry point getOmcRoot() without arguments.
// The hooks use the generated dist/lib/worktree-paths.js when CLAUDE_PLUGIN_ROOT points at the
// build, and their inline fallback otherwise.
async function resolveAll(cwd: string, withDist: boolean) {
  if (withDist) process.env.CLAUDE_PLUGIN_ROOT = repoRoot;
  else delete process.env.CLAUDE_PLUGIN_ROOT;
  const hookMjs = await stateRootMjs.resolveOmcStateRoot(cwd);
  const hookCjs = await stateRootCjs.resolveOmcStateRoot(cwd);
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    return { hookMjs, hookCjs, cli: getOmcRoot() };
  } finally {
    process.chdir(previous);
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  delete process.env.OMC_STATE_DIR;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('state root anchoring agrees across hook (mjs, cjs) and CLI (TypeScript)', () => {
  it('plain repository: state lives in <repo>/.omc', async () => {
    const repo = initRepo(join(makeDir('plain'), 'repo'));
    const expected = join(repo, '.omc');
    expect(await resolveAll(repo, true)).toEqual({ hookMjs: expected, hookCjs: expected, cli: expected });
  });

  it('repository subdirectory: state lives in the repository root', async () => {
    const repo = initRepo(join(makeDir('subdir'), 'repo'));
    const sub = join(repo, 'pkg', 'app');
    mkdirSync(sub, { recursive: true });
    const expected = join(repo, '.omc');
    expect(await resolveAll(sub, true)).toEqual({ hookMjs: expected, hookCjs: expected, cli: expected });
  });

  it('linked worktree: state lives in the worktree itself', async () => {
    const base = makeDir('worktree');
    const repo = initRepo(join(base, 'repo'));
    const linked = join(base, 'linked');
    git(repo, 'worktree', 'add', '-q', '-b', 'linked-branch', linked);
    const expected = join(linked, '.omc');
    expect(await resolveAll(linked, true)).toEqual({ hookMjs: expected, hookCjs: expected, cli: expected });
  });

  it('OMC_STATE_DIR: repository root and subdirectory share one centralized directory', async () => {
    const base = makeDir('central');
    const repo = initRepo(join(base, 'repo'));
    const sub = join(repo, 'pkg', 'app');
    mkdirSync(sub, { recursive: true });
    process.env.OMC_STATE_DIR = join(base, 'central-state');
    const fromRoot = await resolveAll(repo, true);
    const fromSub = await resolveAll(sub, true);
    expect(fromRoot.cli.startsWith(join(base, 'central-state'))).toBe(true);
    expect(fromSub).toEqual(fromRoot);
  });

  it('workspace marker above the repository: state lives in the workspace .omc', async () => {
    const workspace = join(makeDir('ws-above'), 'workspace');
    writeMarker(workspace);
    const repo = initRepo(join(workspace, 'repo'));
    const sub = join(repo, 'pkg');
    mkdirSync(sub, { recursive: true });
    const expected = join(workspace, '.omc');
    expect(await resolveAll(sub, true)).toEqual({ hookMjs: expected, hookCjs: expected, cli: expected });
  });

  it('workspace marker below the git root: a subdirectory uses its own workspace .omc', async () => {
    const repo = initRepo(join(makeDir('ws-below'), 'repo'));
    const app = join(repo, 'pkg', 'app');
    writeMarker(app);
    const expected = join(app, '.omc');
    expect(await resolveAll(app, true)).toEqual({ hookMjs: expected, hookCjs: expected, cli: expected });
  });

  it('OMC_STATE_DIR with a workspace marker above the repository: one centralized directory', async () => {
    const base = makeDir('central-ws');
    const workspace = join(base, 'workspace');
    writeMarker(workspace, '{"id":"acme"}');
    const repo = initRepo(join(workspace, 'repo'));
    const sub = join(repo, 'pkg');
    mkdirSync(sub, { recursive: true });
    process.env.OMC_STATE_DIR = join(base, 'central-state');
    const fromRoot = await resolveAll(repo, true);
    const fromSub = await resolveAll(sub, true);
    expect(fromRoot.cli.startsWith(join(base, 'central-state'))).toBe(true);
    expect(fromSub).toEqual(fromRoot);
  });

  it('inline fallback (no dist) matches the TypeScript resolver for a sensitive workspace location', async () => {
    // A workspace under a directory named "videos" is refused by isSensitiveStateLocation, so the
    // CLI resolves the home fallback. The inline hooks must refuse it too.
    const workspace = join(makeDir('inline-ws'), 'videos', 'workspace');
    writeMarker(workspace);
    const results = await resolveAll(workspace, false);
    expect(results.hookMjs).toBe(results.cli);
    expect(results.hookCjs).toBe(results.cli);
    expect(results.cli).not.toBe(join(workspace, '.omc'));
  });
});
