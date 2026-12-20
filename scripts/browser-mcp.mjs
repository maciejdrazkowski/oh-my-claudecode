#!/usr/bin/env node
/* global process, console, Buffer */
/**
 * Controlled browser for OMC: Playwright MCP driving a Chrome that this launcher owns or attaches to.
 *
 *   run [--profile <name>]           serve MCP over stdio (the command `enable` registers)
 *   enable | disable                 add or remove the user-scope MCP server "omc-browser" (claude CLI)
 *   doctor [--deep] [--profile <n>]  check Chrome, npx, the endpoint and the profile directory
 *
 * The profile is --profile, else OMC_BROWSER_PROFILE, else "omc". Profiles are declared under
 * browser.profiles in .claude/omc.jsonc (see scripts/lib/browser-profiles.mjs).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { detectBrowser, findOnPath } from './lib/browser-detect.mjs';
import {
  buildPlaywrightArgs,
  dataDirFor,
  DEFAULT_PROFILE_NAME,
  npxCommand,
  profileWarnings,
  readBrowserProfiles,
  redactUrl,
  refusePersonalProfile,
  selectProfile,
} from './lib/browser-profiles.mjs';
import { startDialogGuard } from './lib/browser-dialog-guard.mjs';
import {
  acquireBrowser,
  managedState,
  releaseBrowser,
  resolveAttachEndpoint,
} from './lib/browser-session.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SERVER_NAME = 'omc-browser';
const DEEP_TIMEOUT_MS = 60_000;

// OMC_BROWSER_DEEP_TIMEOUT_MS shortens the deep check's limit; the tests use it to keep a stalled npx short.
function deepTimeoutMs(env) {
  const value = Number(env.OMC_BROWSER_DEEP_TIMEOUT_MS);
  return value > 0 ? value : DEEP_TIMEOUT_MS;
}

function withDeadline(promise, ms, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${message} within ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, profile: undefined, deep: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === '--profile') {
      if (rest[index + 1] === undefined) throw new Error('--profile needs a name');
      options.profile = rest[++index];
    } else if (arg === '--deep') {
      options.deep = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function chooseProfile(options, env, cwd) {
  const name = options.profile ?? env.OMC_BROWSER_PROFILE ?? DEFAULT_PROFILE_NAME;
  return selectProfile(readBrowserProfiles(cwd), name);
}

async function runSession({ profile, cwd, env }) {
  const omcRoot = await resolveOmcStateRoot(cwd);
  const ownerPid = process.ppid;
  const { wsEndpoint } = await acquireBrowser({ profile, omcRoot, ownerPid, env });

  let guard = null;
  let child = null;
  // A signal that arrives before npx exists (the guard is still attaching) must not be lost.
  let terminating = false;
  const forward = (signal) => () => {
    terminating = true;
    child?.kill(signal);
  };
  const onInterrupt = forward('SIGINT');
  const onTerminate = forward('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    // The dialog guard is mandatory: without it a page can block the browser, so a guard that cannot attach ends the session.
    guard = await startDialogGuard({
      wsUrl: wsEndpoint,
      policy: profile.dialogPolicy,
      onFailure: (error) => {
        console.error(`omc-browser: dialog guard stopped: ${redactUrl(error.message)}`);
        child?.kill('SIGTERM');
      },
    }).catch((error) => {
      throw new Error(`dialog guard unavailable: ${redactUrl(error.message)}`);
    });
    if (terminating) throw new Error('stopped by a signal before npx started');

    const invocation = npxCommand({ env });
    child = spawn(invocation.command, [...invocation.prefix, ...buildPlaywrightArgs({ profile, wsEndpoint })], { stdio: 'inherit', env });
    return await new Promise((resolveExit) => {
      child.on('error', (error) => {
        console.error(`omc-browser: cannot start npx: ${error.message}`);
        resolveExit(1);
      });
      child.on('exit', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)));
    });
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    if (guard) await guard.close().catch(() => {});
    await releaseBrowser({ profile, omcRoot, ownerPid });
  }
}

function registerServer(env) {
  return spawnSync('claude', ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', 'node', SCRIPT_PATH, 'run'], {
    stdio: 'inherit',
    env,
  });
}

function unregisterServer(env) {
  return spawnSync('claude', ['mcp', 'remove', SERVER_NAME], { stdio: 'inherit', env });
}

async function deepCheck({ profile, cwd, env, out }) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const omcRoot = await resolveOmcStateRoot(cwd);
  const ownerPid = process.pid;
  const { wsEndpoint } = await acquireBrowser({ profile, omcRoot, ownerPid, env });
  const client = new Client({ name: 'omc-browser-doctor', version: '1' });
  const limit = deepTimeoutMs(env);
  try {
    const invocation = npxCommand({ env });
    out(`starting npx, which may download @playwright/mcp (limit ${limit / 1000} s)`);
    await withDeadline(client.connect(new StdioClientTransport({
      command: invocation.command,
      args: [...invocation.prefix, ...buildPlaywrightArgs({ profile, wsEndpoint })],
      env,
      stderr: 'ignore',
    })), limit, 'the MCP server did not start');
    const { tools } = await withDeadline(client.listTools(), limit, 'tools/list did not answer');
    let total = 0;
    for (const tool of tools) {
      const bytes = Buffer.byteLength(JSON.stringify(tool.inputSchema ?? {}));
      total += bytes;
      out(`  tool ${tool.name}: ${bytes} bytes of input schema`);
    }
    out(`ok tools/list: ${tools.length} tools, ${total} bytes of input schemas`);
  } finally {
    await client.close().catch(() => {});
    await releaseBrowser({ profile, omcRoot, ownerPid });
  }
}

async function doctor({ profile, deep, cwd, env, out }) {
  let failed = false;
  const report = (level, name, detail) => {
    out(`${level} ${name}: ${redactUrl(detail)}`);
    if (level === 'fail') failed = true;
  };

  if (profile.mode === 'managed') {
    try {
      const chrome = detectBrowser({ env });
      report('ok', 'chrome', `${chrome.name} ${chrome.path}`);
    } catch (error) {
      report('fail', 'chrome', error.message);
    }
  } else {
    report('ok', 'chrome', 'not needed: profile attaches to a running browser');
  }

  try {
    const invocation = npxCommand({ env });
    report('ok', 'npx', invocation.prefix[0] ?? findOnPath('npx', env));
  } catch (error) {
    report('fail', 'npx', error.message);
  }
  if (SCRIPT_PATH.includes(`${sep}plugins${sep}cache${sep}`)) {
    report('warn', 'registration', 'this copy is in the plugin cache: if enable ran from here, the registered command is replaced by a plugin update, so run enable again after one');
  }

  if (profile.mode === 'attach') {
    try {
      const wsEndpoint = await resolveAttachEndpoint(profile.cdpUrl);
      report('ok', 'cdp', wsEndpoint);
    } catch (error) {
      report('fail', 'cdp', error.message);
    }
  } else {
    const omcRoot = await resolveOmcStateRoot(cwd);
    const state = managedState(omcRoot, profile.name);
    if (state?.running) report('ok', 'cdp', `running on port ${state.port}`);
    else report('ok', 'cdp', 'started on demand in ports 18800-18899');
    const dataDir = dataDirFor(profile);
    let refusal = null;
    try {
      refusePersonalProfile(profile, { env });
    } catch (error) {
      refusal = error.message;
    }
    if (refusal) report('fail', 'profile', refusal);
    else if (existsSync(join(dataDir, 'SingletonLock'))) report('warn', 'profile', `${dataDir} is locked by a running Chrome`);
    else report('ok', 'profile', dataDir);
  }

  for (const warning of profileWarnings({ env, profile })) report('warn', 'launch', warning);

  if (deep && !failed) {
    try {
      await deepCheck({ profile, cwd, env, out });
    } catch (error) {
      report('fail', 'tools/list', error.message);
    }
  }
  return failed ? 1 : 0;
}

export async function main(argv, { env = process.env, cwd = process.cwd(), out = (line) => console.log(line) } = {}) {
  const options = parseArgs(argv);
  if ((options.command === 'enable' || options.command === 'disable') && (options.profile !== undefined || options.deep)) {
    throw new Error(`${options.command} takes no --profile or --deep`);
  }
  if (options.command === 'enable') {
    const result = registerServer(env);
    if (result.error) throw new Error(`cannot run claude: ${result.error.message}`);
    return result.status ?? 1;
  }
  if (options.command === 'disable') {
    const result = unregisterServer(env);
    if (result.error) throw new Error(`cannot run claude: ${result.error.message}`);
    return result.status ?? 1;
  }
  if (options.command === 'run') {
    return runSession({ profile: chooseProfile(options, env, cwd), cwd, env });
  }
  if (options.command === 'doctor') {
    return doctor({ profile: chooseProfile(options, env, cwd), deep: options.deep, cwd, env, out });
  }
  throw new Error('usage: browser-mcp.mjs <run|enable|disable|doctor> [--profile <name>] [--deep]');
}

// Compare real paths: Node reports import.meta.url with symlinks resolved, argv[1] as typed.
function isScriptPath(path) {
  try {
    return realpathSync(path) === realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
}

const invokedDirectly = process.argv[1] !== undefined && isScriptPath(process.argv[1]);
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`omc-browser: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
