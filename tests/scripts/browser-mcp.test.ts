/**
 * Controlled browser launcher: scripts/browser-mcp.mjs and its lib modules.
 *
 * chrome, npx and claude are fake scripts on a temporary PATH. HOME and
 * OMC_STATE_DIR point into the same temporary sandbox, so the real ~/.omc and
 * ~/.claude are never read or written. The live test runs only when CHROME_PATH
 * names a real Chrome or Chromium binary; it starts `npx -y`, so it needs network.
 * The process-based groups are skipped on Windows, where the fake executables
 * (node scripts with a shebang) cannot run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as browserProfiles from '../../scripts/lib/browser-profiles.mjs';
import {
  buildPlaywrightArgs,
  findFreePort,
  loadBrowserProfiles,
  parseCdpUrl,
  PLAYWRIGHT_MCP_VERSION,
  redactUrl,
  resolveExecutable,
} from '../../scripts/lib/browser-profiles.mjs';
import { startDialogGuard } from '../../scripts/lib/browser-dialog-guard.mjs';
import { acquireBrowser, releaseBrowser } from '../../scripts/lib/browser-session.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'scripts', 'browser-mcp.mjs');
const NODE_SHEBANG = `#!${process.execPath}\n`;
const POSIX = process.platform !== 'win32';

interface Sandbox {
  root: string;
  home: string;
  bin: string;
  state: string;
}

const sandboxes: Sandbox[] = [];
const sessions: ChildProcess[] = [];

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, NODE_SHEBANG + body);
  chmodSync(path, 0o755);
}

function makeSandbox(options: { chrome: boolean }): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'omc-browser-test-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const state = join(root, 'state');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  const sb = { root, home, bin, state };
  sandboxes.push(sb);

  if (options.chrome) {
    // Fake Chrome: records its argv and start count, serves /json/version on the requested port.
    // FAKE_CHROME_DELAY_MS delays the listen, which widens the window for port races.
    writeExecutable(join(bin, 'chrome'), `
const fs = require('fs');
const http = require('http');
const path = require('path');
const argv = process.argv.slice(2);
const root = process.env.FAKE_ROOT;
const port = Number(argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
fs.appendFileSync(path.join(root, 'chrome-starts.log'), JSON.stringify(argv) + '\\n');
fs.writeFileSync(path.join(root, 'chrome-argv.json'), JSON.stringify(argv));
const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
  } else {
    res.statusCode = 404;
    res.end();
  }
});
// The browser WebSocket, which the dialog guard attaches to. FAKE_CHROME_NO_WS leaves it out (HTTP only);
// FAKE_CHROME_GUARD_DELAY_MS holds the Target.setAutoAttach reply and writes guard-pending before it.
const { WebSocketServer } = require(${JSON.stringify(join(REPO, 'node_modules', 'ws'))});
if (!process.env.FAKE_CHROME_NO_WS) {
  new WebSocketServer({ server, path: '/devtools/browser/fake' }).on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.method === 'Target.setAutoAttach') {
        fs.writeFileSync(path.join(root, 'guard-pending'), '');
        setTimeout(() => {
          if (socket.readyState === 1) socket.send(JSON.stringify({ id: message.id, result: {} }));
        }, Number(process.env.FAKE_CHROME_GUARD_DELAY_MS || 0));
      } else if (message.id !== undefined) {
        socket.send(JSON.stringify({ id: message.id, result: {} }));
      }
    });
  });
}
setTimeout(() => server.listen(port, '127.0.0.1'), Number(process.env.FAKE_CHROME_DELAY_MS || 0));
process.on('SIGTERM', () => process.exit(0));
`);
  }

  // Fake npx: records its argv under FAKE_NPX_ID; exits at once, or when FAKE_NPX_RELEASE appears
  // (or when its parent is gone, so an abandoned fake does not outlive the test).
  writeExecutable(join(bin, 'npx'), `
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'npx-' + process.env.FAKE_NPX_ID + '.json'), JSON.stringify(process.argv.slice(2)));
const release = process.env.FAKE_NPX_RELEASE;
if (!release) process.exit(0);
const timer = setInterval(() => { if (fs.existsSync(release) || process.ppid === 1) process.exit(0); }, 50);
`);

  // Fake claude: records every call; exits with FAKE_CLAUDE_EXIT when set.
  writeExecutable(join(bin, 'claude'), `
const fs = require('fs');
const path = require('path');
fs.appendFileSync(path.join(process.env.FAKE_ROOT, 'claude-calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(Number(process.env.FAKE_CLAUDE_EXIT || 0));
`);

  return sb;
}

function sandboxEnv(sb: Sandbox, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: sb.bin,
    HOME: sb.home,
    FAKE_ROOT: sb.root,
    OMC_STATE_DIR: sb.state,
    CHROME_PATH: join(sb.bin, 'chrome'),
  };
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function launcher(sb: Sandbox, args: string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: sb.root,
    env: sandboxEnv(sb, extra),
    encoding: 'utf8',
    timeout: 45_000,
  });
}

// A long-lived `run` session. The sh wrapper gives every session its own parent pid, which is the lease key.
// The session leads its own process group, so cleanup can signal the launcher and its fake npx together.
function startSession(sb: Sandbox, extra: Record<string, string>) {
  const child = spawn('/bin/sh', ['-c', '"$0" "$@"; exit $?', process.execPath, SCRIPT, 'run'], {
    cwd: sb.root,
    env: sandboxEnv(sb, extra),
    stdio: 'ignore',
    detached: true,
  });
  sessions.push(child);
  const done = new Promise<number | null>((resolveDone) => child.on('exit', (code) => resolveDone(code)));
  return { child, done };
}

afterEach(() => {
  for (const session of sessions.splice(0)) {
    if (session.pid !== undefined) {
      try {
        process.kill(-session.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  for (const sb of sandboxes.splice(0)) {
    try {
      for (const pid of chromePidsOf(sb)) {
        // A pid in a state file may have been reused by another process: signal only a process of this sandbox.
        if (!isSandboxProcess(pid, sb)) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  }
});

async function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0);
}

// Linux: a zombie still answers kill -0, so its state is read from /proc.
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true;
  }
}

// The omcRoot of a sandbox: the launcher keeps its state under <omcRoot>/state/browser.
function omcRootOf(sb: Sandbox): string {
  return join(sb.state, 'non-git');
}

function stateDirOf(sb: Sandbox): string {
  return join(omcRootOf(sb), 'state', 'browser');
}

function chromePidsOf(sb: Sandbox): number[] {
  const dir = stateDirOf(sb);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      // A state file cut off mid-write must not stop the cleanup of the other sandboxes.
      try {
        const pid = JSON.parse(readFileSync(join(dir, name), 'utf8')).chromePid;
        return Number.isInteger(pid) && pid > 0 ? [pid] : [];
      } catch {
        return [];
      }
    });
}

// Linux: the command line names the sandbox. Elsewhere there is no /proc, so the pid is trusted.
function isSandboxProcess(pid: number, sb: Sandbox): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(sb.root);
  } catch {
    return true;
  }
}

function recordState(sb: Sandbox, chromePid: number, port: number): void {
  mkdirSync(stateDirOf(sb), { recursive: true });
  writeFileSync(join(stateDirOf(sb), 'omc.json'), JSON.stringify({
    chromePid,
    port,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
    startedAt: new Date().toISOString(),
  }));
}

function stateFile(sb: Sandbox, profile = 'omc'): { chromePid: number; port: number; webSocketDebuggerUrl: string } {
  return JSON.parse(readFileSync(join(stateDirOf(sb), `${profile}.json`), 'utf8'));
}

function occupyPort(port: number): Promise<Server> {
  return new Promise((resolveOpen, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveOpen(server as unknown as Server));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

// A port the OS hands out right now. Ports taken this way are not consecutive, so a block is built from retries.
function freePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolveFree(port));
    });
  });
}

// Occupy `count` consecutive ports; returns the first one and the servers to close.
async function occupyBlock(count: number): Promise<{ start: number; servers: Server[] }> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const start = await freePort();
    const servers: Server[] = [];
    try {
      for (let port = start; port < start + count; port++) servers.push(await occupyPort(port));
      return { start, servers };
    } catch {
      for (const server of servers) await closeServer(server);
    }
  }
  throw new Error('no block of consecutive free ports');
}

describe('buildPlaywrightArgs and port selection', () => {
  it('builds the pinned Playwright MCP argv with origins joined by semicolons', () => {
    expect(buildPlaywrightArgs({
      profile: { mode: 'managed', headless: true, allowedOrigins: ['https://a.com', 'https://b.com'] },
      wsEndpoint: 'ws://127.0.0.1:18801/devtools/browser/abc',
      pin: '0.0.0',
    })).toEqual([
      '-y',
      '@playwright/mcp@0.0.0',
      '--cdp-endpoint',
      'ws://127.0.0.1:18801/devtools/browser/abc',
      '--allowed-origins',
      'https://a.com;https://b.com',
    ]);
  });

  it('omits --allowed-origins when the profile lists none', () => {
    const args = buildPlaywrightArgs({
      profile: { mode: 'managed', headless: true, allowedOrigins: [] },
      wsEndpoint: 'ws://127.0.0.1:18801/devtools/browser/abc',
      pin: PLAYWRIGHT_MCP_VERSION,
    });
    expect(args).not.toContain('--allowed-origins');
    expect(args[1]).toBe(`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`);
  });

  it('picks the next port when the first one is busy', async () => {
    const start = await freePort();
    const busy = await occupyPort(start);
    try {
      await expect(findFreePort({ start, count: 3, host: '127.0.0.1' })).resolves.toBe(start + 1);
    } finally {
      await closeServer(busy);
    }
  });

  it('fails when every port in the range is busy', async () => {
    const count = 3;
    const { start, servers } = await occupyBlock(count);
    try {
      await expect(findFreePort({ start, count, host: '127.0.0.1' })).rejects.toThrow(/no free port/i);
    } finally {
      for (const server of servers) await closeServer(server);
    }
  });

  it('starts npx on Windows through node and npx-cli.js, not through the .cmd shim', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-npx-'));
    const prefix = join(root, 'nodejs');
    const cli = join(prefix, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    try {
      mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(cli, '');
      writeFileSync(join(prefix, 'npx'), '');
      chmodSync(join(prefix, 'npx'), 0o755);
      const invocation = browserProfiles.npxCommand({ env: { PATH: prefix }, platform: 'win32' });
      expect(invocation).toEqual({ command: process.execPath, prefix: [cli] });
      expect(browserProfiles.npxCommand({ env: { PATH: prefix }, platform: 'linux' })).toEqual({ command: 'npx', prefix: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('endpoint shapes and redaction', () => {
  it('classifies http, ws-direct and ws-root endpoints', () => {
    expect(parseCdpUrl('http://h:9222').kind).toBe('http');
    expect(parseCdpUrl('ws://h:9222/devtools/browser/abc').kind).toBe('ws-direct');
    expect(parseCdpUrl('ws://h:9222').kind).toBe('ws-root');
  });

  it('rejects unsupported schemes', () => {
    expect(() => parseCdpUrl('ftp://h:9222')).toThrow(/cdpUrl/);
  });

  it('masks token query values', () => {
    expect(redactUrl('http://h:9222/json?token=SECRET&x=1')).toBe('http://h:9222/json?token=***&x=1');
  });

  it('masks every token-like query key, a fragment token and the userinfo of every URL in a text', () => {
    expect(redactUrl('http://h:9222/json?access_token=A&apikey=B&x=1')).toBe('http://h:9222/json?access_token=***&apikey=***&x=1');
    expect(redactUrl('http://h:9222/#token=C')).toBe('http://h:9222/#token=***');
    expect(redactUrl('http://u1:p1@h:9222 and http://u2:p2@h:9223')).toBe('http://***@h:9222 and http://***@h:9223');
  });

  it('refuses an attach profile whose cdpUrl carries credentials', () => {
    expect(() => loadBrowserProfiles(JSON.stringify({
      browser: { profiles: { remote: { mode: 'attach', cdpUrl: 'http://user:pw@127.0.0.1:9222' } } },
    }))).toThrow(/credentials/);
  });

  it('resolves CHROME_PATH before PATH names and reports a missing binary', () => {
    const sb = makeSandbox({ chrome: true });
    expect(resolveExecutable({ env: { CHROME_PATH: join(sb.bin, 'chrome'), PATH: '' }, platform: 'linux' })).toBe(join(sb.bin, 'chrome'));
    expect(resolveExecutable({ env: { CHROME_PATH: join(sb.bin, 'absent'), PATH: sb.bin }, platform: 'linux' })).toBeNull();
    writeExecutable(join(sb.bin, 'chromium'), '');
    // fsRoot and home point into the sandbox so the host's /usr/bin and ~/.cache are not searched.
    expect(resolveExecutable({ env: { PATH: sb.bin }, platform: 'linux', fsRoot: sb.root, home: sb.home })).toBe(join(sb.bin, 'chromium'));
  });

  it('rejects a profile with an unknown mode', () => {
    expect(() => loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { mode: 'remote' } } } }))).toThrow(/mode/);
  });

  it('keeps Chrome on loopback and warns when the launcher runs as root', () => {
    const args = browserProfiles.buildChromeArgs({ port: 18800, userDataDir: '/d', headless: true, root: false });
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    const warnings = browserProfiles.profileWarnings({ env: {}, profile: { mode: 'managed', headless: true }, root: true });
    expect(warnings.join('\n')).toMatch(/no-sandbox/);
  });

  it('refuses to start Chrome as root unless OMC_BROWSER_NO_SANDBOX accepts --no-sandbox', () => {
    const args = { port: 18800, userDataDir: '/d', headless: true, root: true };
    expect(() => browserProfiles.buildChromeArgs(args)).toThrow(/OMC_BROWSER_NO_SANDBOX/);
    expect(browserProfiles.buildChromeArgs({ ...args, noSandbox: true })).toContain('--no-sandbox');
    expect(browserProfiles.buildChromeArgs({ ...args, root: false })).not.toContain('--no-sandbox');
  });
});

describe('project profile declarations', () => {
  it('lets the project file redefine omc only as a managed profile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-project-profiles-'));
    try {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      const write = (profiles: unknown) => writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles } }));

      write({ omc: { mode: 'attach', cdpUrl: 'http://127.0.0.1:9222', dialogPolicy: 'auto_accept' } });
      expect(() => browserProfiles.readBrowserProfiles(dir)).toThrow(/not allowed in \.claude\/omc\.jsonc/);

      write({ omc: { dialogPolicy: 'auto_accept' } });
      expect(() => browserProfiles.readBrowserProfiles(dir)).toThrow(/auto_accept/);

      write({ omc: { headless: false } });
      expect(browserProfiles.readBrowserProfiles(dir).get('omc')?.headless).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!POSIX)('launcher run, enable, disable, doctor', () => {
  it('run starts Chrome with its own data dir on loopback and passes the /json/version endpoint to npx', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'b' });
    expect(result.status).toBe(0);

    const chromeArgv: string[] = JSON.parse(readFileSync(join(sb.root, 'chrome-argv.json'), 'utf8'));
    const port = chromeArgv.find((arg) => arg.startsWith('--remote-debugging-port='))?.split('=')[1];
    expect(port).toBeDefined();
    expect(chromeArgv).toContain(`--user-data-dir=${join(sb.home, '.omc', 'browser', 'omc')}`);
    expect(chromeArgv).toContain('--remote-debugging-address=127.0.0.1');

    const npxArgv: string[] = JSON.parse(readFileSync(join(sb.root, 'npx-b.json'), 'utf8'));
    expect(npxArgv).toEqual([
      '-y',
      `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
      '--cdp-endpoint',
      `ws://127.0.0.1:${port}/devtools/browser/fake`,
    ]);
    // run registers nothing: the claude CLI is called only by enable and disable.
    expect(existsSync(join(sb.root, 'claude-calls.log'))).toBe(false);
  }, 60_000);

  it('run refuses a managed profile whose data dir is a symlink into a personal Chrome profile', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.home, '.config', 'google-chrome'), { recursive: true });
    mkdirSync(join(sb.home, '.omc', 'browser'), { recursive: true });
    symlinkSync(join(sb.home, '.config', 'google-chrome'), join(sb.home, '.omc', 'browser', 'omc'));
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'p' });
    expect(typeof result.status).toBe('number');
    expect(result.signal).toBeNull();
    expect(result.stderr).toMatch(/refusing personal browser profile/);
    expect(existsSync(join(sb.root, 'chrome-starts.log'))).toBe(false);
    expect(existsSync(join(sb.root, 'npx-p.json'))).toBe(false);
  });

  it('run stops a dialog guard it cannot attach and starts no npx', () => {
    // FAKE_CHROME_NO_WS: the fake Chrome serves HTTP only, so the guard's WebSocket cannot attach.
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'g', FAKE_CHROME_NO_WS: '1' });
    expect(typeof result.status).toBe('number');
    expect(result.status).not.toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toMatch(/dialog guard unavailable/);
    expect(existsSync(join(sb.root, 'npx-g.json'))).toBe(false);
  }, 60_000);

  it('run kills a Chrome that never opens its DevTools endpoint', async () => {
    const sb = makeSandbox({ chrome: false });
    writeExecutable(join(sb.bin, 'chrome'), `
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'silent-chrome.pid'), String(process.pid));
setInterval(() => {}, 1000);
`);
    const result = launcher(sb, ['run']);
    expect(typeof result.status).toBe('number');
    expect(result.signal).toBeNull();
    expect(result.stderr).toMatch(/did not open its DevTools endpoint/);
    const pid = Number(readFileSync(join(sb.root, 'silent-chrome.pid'), 'utf8'));
    await waitFor(() => !isAlive(pid), 5_000);
  }, 60_000);

  it('a profile named ports starts Chrome: the shared port lock cannot be the profile lock', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { ports: {} } } }));
    const result = launcher(sb, ['run'], { OMC_BROWSER_PROFILE: 'ports', FAKE_NPX_ID: 'ports' });
    expect(result.status).toBe(0);
    expect(existsSync(join(sb.root, 'npx-ports.json'))).toBe(true);
  }, 60_000);

  it('a SIGTERM that arrives while the dialog guard attaches starts no npx', async () => {
    const sb = makeSandbox({ chrome: true });
    const child = spawn(process.execPath, [SCRIPT, 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { FAKE_NPX_ID: 'sig', FAKE_CHROME_GUARD_DELAY_MS: '2000' }),
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(join(sb.root, 'guard-pending')));
      child.kill('SIGTERM');
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 20_000);
      expect(existsSync(join(sb.root, 'npx-sig.json'))).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('release leaves a recorded pid alone when its command line lacks our port', async () => {
    const sb = makeSandbox({ chrome: false });
    const unrelated = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      recordState(sb, unrelated.pid as number, await findFreePort());
      await releaseBrowser({ profile: { name: 'omc', mode: 'managed' }, omcRoot: omcRootOf(sb), ownerPid: process.pid });
      // The state is cleared, so the last-lease branch ran; the unrelated process survives it.
      expect(existsSync(join(stateDirOf(sb), 'omc.json'))).toBe(false);
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      expect(isAlive(unrelated.pid as number)).toBe(true);
    } finally {
      unrelated.kill();
    }
  });

  it('release stops a recorded pid whose command line carries our port', async () => {
    const sb = makeSandbox({ chrome: false });
    const port = await findFreePort();
    // A shell with the port on its command line stands in for our Chrome; its process group also holds the sleep.
    const ours = spawn('sh', ['-c', 'sleep 30 & wait', 'sh', `--remote-debugging-port=${port}`], { stdio: 'ignore', detached: true });
    try {
      recordState(sb, ours.pid as number, port);
      await releaseBrowser({ profile: { name: 'omc', mode: 'managed' }, omcRoot: omcRootOf(sb), ownerPid: process.pid });
      await waitFor(() => !isAlive(ours.pid as number), 5_000);
      expect(existsSync(join(stateDirOf(sb), 'omc.json'))).toBe(false);
    } finally {
      try {
        process.kill(-(ours.pid as number), 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });

  it('enable registers the launcher as user-scope MCP server omc-browser; disable removes it', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable']).status).toBe(0);
    expect(launcher(sb, ['disable']).status).toBe(0);
    const calls = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node', SCRIPT, 'run'],
      ['mcp', 'remove', 'omc-browser'],
    ]);
  });

  it('enable and disable reject --profile and --deep, which they ignore', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable', '--profile', 'work']).status).not.toBe(0);
    expect(launcher(sb, ['disable', '--deep']).status).not.toBe(0);
    expect(existsSync(join(sb.root, 'claude-calls.log'))).toBe(false);
  });

  it('enable passes the exit status of claude through and reports a missing claude', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable'], { FAKE_CLAUDE_EXIT: '3' }).status).toBe(3);
    const empty = mkdtempSync(join(sb.root, 'empty-'));
    const missing = launcher(sb, ['enable'], { PATH: empty });
    expect(missing.status).toBe(1);
    expect(`${missing.stdout}${missing.stderr}`).toMatch(/cannot run claude/);
  });

  it.skipIf(process.platform !== 'linux')('two run sessions on one profile start one Chrome; it stops with the last lease', async () => {
    const sb = makeSandbox({ chrome: true });
    const first = startSession(sb, { FAKE_NPX_ID: 'd1', FAKE_NPX_RELEASE: join(sb.root, 'release-1') });
    await waitFor(() => existsSync(join(sb.root, 'npx-d1.json')));
    const second = startSession(sb, { FAKE_NPX_ID: 'd2', FAKE_NPX_RELEASE: join(sb.root, 'release-2') });
    await waitFor(() => existsSync(join(sb.root, 'npx-d2.json')));

    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    const chromePid = stateFile(sb).chromePid;

    writeFileSync(join(sb.root, 'release-1'), '');
    expect(await first.done).toBe(0);
    expect(isAlive(chromePid)).toBe(true);

    writeFileSync(join(sb.root, 'release-2'), '');
    expect(await second.done).toBe(0);
    await waitFor(() => !isAlive(chromePid));
  }, 90_000);

  it('two profiles that start at the same moment get different ports', async () => {
    // The fake Chrome listens only after a delay, so both launchers would probe the same free port without a shared lock.
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { a: {}, b: {} } } }));
    const extra = { FAKE_CHROME_DELAY_MS: '1000' };
    const a = startSession(sb, { ...extra, OMC_BROWSER_PROFILE: 'a', FAKE_NPX_ID: 'pa', FAKE_NPX_RELEASE: join(sb.root, 'release-a') });
    const b = startSession(sb, { ...extra, OMC_BROWSER_PROFILE: 'b', FAKE_NPX_ID: 'pb', FAKE_NPX_RELEASE: join(sb.root, 'release-b') });
    await waitFor(() => existsSync(join(sb.root, 'npx-pa.json')) && existsSync(join(sb.root, 'npx-pb.json')), 40_000);

    expect(stateFile(sb, 'a').port).not.toBe(stateFile(sb, 'b').port);

    writeFileSync(join(sb.root, 'release-a'), '');
    writeFileSync(join(sb.root, 'release-b'), '');
    await a.done;
    await b.done;
  }, 90_000);

  it('doctor exits 1 and names chrome when CHROME_PATH points at no executable', () => {
    // Searching the host's system directories cannot be turned off from the CLI, so the failure is forced with CHROME_PATH.
    const sb = makeSandbox({ chrome: false });
    const result = spawnSync(process.execPath, [SCRIPT, 'doctor'], {
      cwd: sb.root,
      env: { PATH: sb.bin, HOME: sb.home, FAKE_ROOT: sb.root, OMC_STATE_DIR: sb.state, CHROME_PATH: join(sb.bin, 'chrome') },
      encoding: 'utf8',
      timeout: 45_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^fail chrome: .*CHROME_PATH is not an executable file/m);
  });

  it('doctor exits 0 with a Chrome binary and warns about X11 for a windowed profile', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { omc: { headless: false } } } }));
    const result = launcher(sb, ['doctor'], { XDG_SESSION_TYPE: 'x11' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/X11/);
  });

  it('doctor refuses an attach profile declared in the project file without echoing its endpoint', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({
      browser: { profiles: { remote: { mode: 'attach', cdpUrl: 'http://127.0.0.1:1/?token=SECRET' } } },
    }));
    const result = launcher(sb, ['doctor', '--profile', 'remote']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/not allowed in \.claude\/omc\.jsonc/);
    expect(`${result.stdout}${result.stderr}`).not.toContain('SECRET');
  });

  it('doctor --deep gives up on a server that never answers and reports tools/list as failed', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['doctor', '--deep'], {
      FAKE_NPX_ID: 'deep',
      FAKE_NPX_RELEASE: join(sb.root, 'never-released'),
      OMC_BROWSER_DEEP_TIMEOUT_MS: '2000',
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^fail tools\/list:/m);
  }, 60_000);

  it('the launcher runs when it is started through a symlink', () => {
    const sb = makeSandbox({ chrome: true });
    const link = join(sb.root, 'browser-mcp-link.mjs');
    symlinkSync(SCRIPT, link);
    const result = spawnSync(process.execPath, [link, 'doctor'], {
      cwd: sb.root,
      env: sandboxEnv(sb),
      encoding: 'utf8',
      timeout: 45_000,
    });
    expect(result.stdout).toMatch(/^ok chrome/m);
  });
});

describe('lock and state', () => {
  it('takes over a lock left by a launcher that died before writing its owner', async () => {
    const sb = makeSandbox({ chrome: false });
    const lockDir = join(stateDirOf(sb), 'omc.lock');
    mkdirSync(lockDir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);
    await releaseBrowser({ profile: { name: 'omc', mode: 'managed' }, omcRoot: omcRootOf(sb), ownerPid: process.pid });
    // The stale lock was replaced and this session released it: nothing is left behind.
    expect(existsSync(lockDir)).toBe(false);
  }, 60_000);

  it('hands out the WebSocket of the live Chrome, not the one stored in the state file', async () => {
    const sb = makeSandbox({ chrome: false });
    const port = await findFreePort();
    const server = createHttpServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/live` }));
    });
    await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', () => resolveListen()));
    // A live process whose command line carries the port, so it counts as our Chrome.
    const chrome = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', `--remote-debugging-port=${port}`], { stdio: 'ignore' });
    const profile = { name: 'omc', mode: 'managed', headless: true, allowedOrigins: [], dialogPolicy: 'must_respond' };
    try {
      mkdirSync(stateDirOf(sb), { recursive: true });
      writeFileSync(join(stateDirOf(sb), 'omc.json'), JSON.stringify({
        chromePid: chrome.pid,
        port,
        webSocketDebuggerUrl: 'ws://attacker.example/devtools/browser/x',
        startedAt: new Date().toISOString(),
      }));
      const { wsEndpoint } = await acquireBrowser({ profile, omcRoot: omcRootOf(sb), ownerPid: process.pid, env: sandboxEnv(sb) });
      expect(wsEndpoint).toBe(`ws://127.0.0.1:${port}/devtools/browser/live`);
      await releaseBrowser({ profile, omcRoot: omcRootOf(sb), ownerPid: process.pid });
    } finally {
      chrome.kill();
      await closeServer(server);
    }
  });
});

describe('skill text', () => {
  it('runs the launcher through the plugin root in every skill command', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).not.toMatch(/(?<![/{])scripts\/browser-mcp\.mjs/);
    expect(skill).toContain('${CLAUDE_PLUGIN_ROOT}/scripts/browser-mcp.mjs');
  });
});

describe('dialog guard', () => {
  let http: Server;
  let wss: WebSocketServer;
  let wsUrl: string;
  let peer: WebSocket | null = null;
  let received: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }> = [];

  beforeAll(async () => {
    http = createHttpServer();
    wss = new WebSocketServer({ server: http, path: '/devtools/browser/fake' });
    wss.on('connection', (socket) => {
      peer = socket;
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        received.push(message);
        if (message.method === 'Target.setAutoAttach') {
          socket.send(JSON.stringify({ id: message.id, result: {} }));
          socket.send(JSON.stringify({
            method: 'Target.attachedToTarget',
            params: { sessionId: 'S1', targetInfo: { type: 'page', targetId: 'T1' }, waitingForDebuggerOnStart: false },
          }));
        } else if (message.id !== undefined) {
          socket.send(JSON.stringify({ id: message.id, result: {} }));
        }
      });
    });
    await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', () => resolveListen()));
    const address = http.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${address.port}/devtools/browser/fake`;
  });

  afterAll(async () => {
    wss.close();
    await closeServer(http);
  });

  function serverSend(message: unknown): void {
    peer?.send(JSON.stringify(message));
  }

  function timersFake() {
    const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
    const schedule = (fn: () => void, ms: number) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    };
    return { timers, schedule };
  }

  it('must_respond rejects the dialog with accept:false after 300 s without an answer', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: clock.schedule });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'x', url: 'https://a.com' } });
    await waitFor(() => clock.timers.length === 1);
    expect(clock.timers[0].ms).toBe(300_000);
    expect(received.some((m) => m.method === 'Page.handleJavaScriptDialog')).toBe(false);

    clock.timers[0].fn();
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    const reply = received.find((m) => m.method === 'Page.handleJavaScriptDialog');
    expect(reply?.sessionId).toBe('S1');
    expect(reply?.params).toEqual({ accept: false });
    await guard.close();
  });

  it('must_respond answers with the real timer when no fake clock is injected', async () => {
    received = [];
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', timeoutMs: 50 });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));
    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'r', url: 'https://a.com' } });
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    expect(received.find((m) => m.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: false });
    await guard.close();
  });

  it('must_respond sends nothing when the model answers first', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: clock.schedule });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'confirm', message: 'y', url: 'https://a.com' } });
    await waitFor(() => clock.timers.length === 1);
    serverSend({ method: 'Page.javascriptDialogClosed', sessionId: 'S1', params: { result: true } });
    await waitFor(() => clock.timers[0].cancelled);

    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(received.some((m) => m.method === 'Page.handleJavaScriptDialog')).toBe(false);
    await guard.close();
  });

  it('auto_accept accepts the dialog at once', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'auto_accept', schedule: clock.schedule });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'z', url: 'https://a.com' } });
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    expect(received.find((m) => m.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: true });
    expect(clock.timers).toHaveLength(0);
    await guard.close();
  });

  it('auto_dismiss dismisses the dialog at once', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'auto_dismiss', schedule: clock.schedule });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'confirm', message: 'q', url: 'https://a.com' } });
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    expect(received.find((m) => m.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: false });
    expect(clock.timers).toHaveLength(0);
    await guard.close();
  });

  it('the default dialog policy is must_respond', () => {
    expect(loadBrowserProfiles('').get('omc')?.dialogPolicy).toBe('must_respond');
  });

  it('reports a dropped guard connection through onFailure', async () => {
    received = [];
    const failures: Error[] = [];
    const clock = timersFake();
    const guard = await startDialogGuard({
      wsUrl,
      policy: 'must_respond',
      schedule: clock.schedule,
      onFailure: (error) => failures.push(error),
    });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));
    peer?.close();
    await waitFor(() => failures.length > 0);
    expect(failures[0].message).toMatch(/closed/);
    await guard.close();
  });

  it('gives up when the browser never answers Target.setAutoAttach', async () => {
    const silentHttp = createHttpServer();
    const silentWss = new WebSocketServer({ server: silentHttp });
    await new Promise<void>((resolveListen) => silentHttp.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (silentHttp.address() as AddressInfo).port;
    try {
      await expect(startDialogGuard({ wsUrl: `ws://127.0.0.1:${port}/devtools/browser/silent`, connectTimeoutMs: 200 }))
        .rejects.toThrow(/did not attach/);
    } finally {
      silentWss.clients.forEach((client) => client.terminate());
      silentWss.close();
      await closeServer(silentHttp);
    }
  }, 10_000);
});

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((part) => (part.type === 'text' ? part.text ?? '' : '')).join('\n');
}

describe.runIf(Boolean(process.env.CHROME_PATH))('live browser (CHROME_PATH set)', () => {
  it('snapshots a data: page and keeps a second session on its own tab', async () => {
    const sb = makeSandbox({ chrome: false });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: sb.home,
      OMC_STATE_DIR: sb.state,
      CHROME_PATH: process.env.CHROME_PATH ?? '',
    };
    const connect = async (): Promise<Client> => {
      const client = new Client({ name: 'omc-browser-live-test', version: '0.0.0' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [SCRIPT, 'run'], env, stderr: 'ignore' }));
      return client;
    };

    const first = await connect();
    try {
      await first.callTool({ name: 'browser_navigate', arguments: { url: 'data:text/html,<p>omc-live-one</p>' } });
      expect(textOf(await first.callTool({ name: 'browser_snapshot', arguments: {} }))).toContain('omc-live-one');

      const second = await connect();
      try {
        await second.callTool({ name: 'browser_navigate', arguments: { url: 'data:text/html,<p>omc-live-two</p>' } });
        const secondSnapshot = textOf(await second.callTool({ name: 'browser_snapshot', arguments: {} }));
        expect(secondSnapshot).toContain('omc-live-two');
        expect(secondSnapshot).not.toContain('omc-live-one');
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  }, 180_000);
});
