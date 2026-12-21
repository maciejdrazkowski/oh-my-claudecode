/* global process, URL */
/**
 * Pure helpers for the controlled browser launcher (scripts/browser-mcp.mjs).
 *
 * Profiles come from `browser.profiles` in `.claude/omc.jsonc`. This module starts no
 * process; findFreePort only probes a listening socket and resolveExecutable only checks files.
 *
 * Attach profiles have no trusted source yet: the project file may not declare one (it would receive
 * credentials), and no user-level file is read. The attach code stays as a follow-up for the maintainer.
 */
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { detectBrowser, findOnPath } from './browser-detect.mjs';

// Pinned Playwright MCP release. Bump it deliberately: the tool schemas it advertises change with it.
export const PLAYWRIGHT_MCP_VERSION = '0.0.88';
export const DEFAULT_PROFILE_NAME = 'omc';
export const PORT_RANGE_START = 18800;
export const PORT_RANGE_COUNT = 100;
export const DIALOG_POLICIES = ['must_respond', 'auto_dismiss', 'auto_accept'];

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Query values and fragment values of token-like keys (access_token, apikey, sig, ...), and URL userinfo.
const SECRET_QUERY = /([?&#](?:[\w-]*(?:token|key|secret|pass|auth|sig|session|jwt)[\w-]*)=)[^&#\s]*/gi;
const USERINFO = /\/\/([^/@\s]+)@/g;

// A project file (.claude/omc.jsonc) is untrusted: it may not pick an endpoint that receives credentials,
// may not turn on auto_accept, and may only redefine the default profile as a managed one.
function normalizeProfile(name, raw, { fromProject = false } = {}) {
  if (!PROFILE_NAME.test(name)) throw new Error(`Invalid browser profile name: ${name}`);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`browser.profiles.${name} must be an object`);
  }
  const mode = raw.mode ?? 'managed';
  if (mode !== 'managed' && mode !== 'attach') {
    throw new Error(`browser.profiles.${name}.mode must be "managed" or "attach"`);
  }
  if (mode === 'attach' && typeof raw.cdpUrl !== 'string') {
    throw new Error(`browser.profiles.${name}.cdpUrl is required for mode "attach"`);
  }
  if (mode === 'attach' && /\/\/[^/]*@/.test(raw.cdpUrl)) {
    throw new Error(`browser.profiles.${name}.cdpUrl must not contain credentials`);
  }
  if (fromProject && mode === 'attach') {
    throw new Error(`browser.profiles.${name}: mode "attach" is not allowed in .claude/omc.jsonc`);
  }
  const headless = raw.headless ?? true;
  if (typeof headless !== 'boolean') throw new Error(`browser.profiles.${name}.headless must be a boolean`);
  const dialogPolicy = raw.dialogPolicy ?? 'must_respond';
  if (!DIALOG_POLICIES.includes(dialogPolicy)) {
    throw new Error(`browser.profiles.${name}.dialogPolicy must be one of ${DIALOG_POLICIES.join(', ')}`);
  }
  if (fromProject && dialogPolicy === 'auto_accept') {
    throw new Error(`browser.profiles.${name}: dialogPolicy "auto_accept" is not allowed in .claude/omc.jsonc`);
  }
  const allowedOrigins = raw.allowedOrigins ?? [];
  const originsValid = Array.isArray(allowedOrigins)
    && allowedOrigins.every((origin) => typeof origin === 'string' && origin.length > 0 && !/[;\s]/.test(origin));
  if (!originsValid) {
    throw new Error(`browser.profiles.${name}.allowedOrigins must be origins without ";" or whitespace`);
  }
  return {
    name,
    mode,
    headless,
    dialogPolicy,
    allowedOrigins: [...allowedOrigins],
    cdpUrl: mode === 'attach' ? raw.cdpUrl : undefined,
  };
}

/**
 * Parse the text of an omc.jsonc file into a Map of profile name to normalized profile.
 * The default profile DEFAULT_PROFILE_NAME always exists (managed, headless) unless the file redefines it.
 */
export function loadBrowserProfiles(text, { fromProject = false } = {}) {
  const errors = [];
  const config = text.trim() ? parseJsonc(text, errors, { allowTrailingComma: true }) : {};
  if (errors.length > 0) throw new Error(`omc.jsonc is not valid JSONC (error code ${errors[0].error})`);
  const declared = config?.browser?.profiles ?? {};
  const profiles = new Map();
  profiles.set(DEFAULT_PROFILE_NAME, normalizeProfile(DEFAULT_PROFILE_NAME, {}));
  for (const [name, raw] of Object.entries(declared)) profiles.set(name, normalizeProfile(name, raw, { fromProject }));
  return profiles;
}

/** Read the profiles of the project at `cwd` (`.claude/omc.jsonc`; a missing file means defaults only). */
export function readBrowserProfiles(cwd) {
  const path = join(cwd, '.claude', 'omc.jsonc');
  return loadBrowserProfiles(existsSync(path) ? readFileSync(path, 'utf8') : '', { fromProject: true });
}

export function selectProfile(profiles, name) {
  const profile = profiles.get(name);
  if (!profile) {
    throw new Error(`Unknown browser profile "${name}": declare it under browser.profiles in .claude/omc.jsonc`);
  }
  return profile;
}

export function buildPlaywrightArgs({ profile, wsEndpoint, pin = PLAYWRIGHT_MCP_VERSION }) {
  const args = ['-y', `@playwright/mcp@${pin}`, '--cdp-endpoint', wsEndpoint];
  if (profile.allowedOrigins.length > 0) args.push('--allowed-origins', profile.allowedOrigins.join(';'));
  return args;
}

/**
 * Chrome arguments for a managed profile. As root Chrome refuses to run without --no-sandbox, which runs a page exploit
 * without the sandbox; so root is refused unless noSandbox accepts that (OMC_BROWSER_NO_SANDBOX=1).
 */
export function buildChromeArgs({ port, userDataDir, headless, root = process.getuid?.() === 0, noSandbox = false }) {
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (headless) args.push('--headless=new');
  if (root) {
    if (!noSandbox) {
      throw new Error('running as root: Chrome needs --no-sandbox, so a page exploit would run without the sandbox; run as a normal user, or set OMC_BROWSER_NO_SANDBOX=1 to accept that');
    }
    args.push('--no-sandbox');
  }
  return args;
}

export function browserDataDir(profileName, home = homedir()) {
  return join(home, '.omc', 'browser', profileName);
}

/** The data dir a profile's Chrome uses. The launcher and the personal-profile guard both use this one. */
export function dataDirFor(profile, home = homedir()) {
  return profile.userDataDir ?? browserDataDir(profile.name, home);
}

/**
 * How to start npx. On Windows npx is a .cmd shim, which Node cannot start without a shell (arguments
 * would then be parsed by cmd.exe); the shell-less route is node with the npx-cli.js next to the shim's npm.
 */
export function npxCommand({ env = process.env, platform = process.platform } = {}) {
  const shim = findOnPath('npx', env);
  if (!shim) throw new Error('npx not found on PATH');
  if (platform !== 'win32') return { command: 'npx', prefix: [] };
  const cli = join(dirname(shim), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (!existsSync(cli)) throw new Error(`npx-cli.js not found next to ${shim}`);
  return { command: process.execPath, prefix: [cli] };
}

/** The browser executable from detectBrowser, or null when there is none (doctor and run report the reason). */
export function resolveExecutable({ env = process.env, platform = process.platform, fsRoot, home, cwd } = {}) {
  try {
    return detectBrowser({ env, platform, fsRoot, home, cwd }).path;
  } catch {
    return null;
  }
}

/** Directories of a personal browser profile. A managed profile must not use one of them. */
export function personalBrowserDirs({ home = homedir(), env = process.env } = {}) {
  const dirs = [
    join(home, '.config', 'google-chrome'),
    join(home, '.config', 'google-chrome-beta'),
    join(home, '.config', 'google-chrome-unstable'),
    join(home, '.config', 'chromium'),
    join(home, '.config', 'BraveSoftware'),
    join(home, '.config', 'microsoft-edge'),
    join(home, 'snap', 'chromium', 'common', 'chromium'),
    join(home, '.var', 'app', 'org.chromium.Chromium', 'config', 'chromium'),
    join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
    join(home, 'Library', 'Application Support', 'Chromium'),
    join(home, 'Library', 'Application Support', 'BraveSoftware'),
    join(home, 'Library', 'Application Support', 'Microsoft Edge'),
  ];
  if (env.LOCALAPPDATA) {
    dirs.push(
      win32.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data'),
      win32.join(env.LOCALAPPDATA, 'Chromium', 'User Data'),
      win32.join(env.LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      win32.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data'),
    );
  }
  return dirs;
}

/** The longest existing prefix of an absolute path with its symlinks resolved, plus the missing rest. */
function realPathOf(path, pathMod) {
  let existing = path;
  const rest = [];
  while (!existsSync(existing)) {
    const parent = pathMod.dirname(existing);
    if (parent === existing) break;
    rest.unshift(pathMod.basename(existing));
    existing = parent;
  }
  let resolved = existing;
  try {
    resolved = realpathSync(existing);
  } catch {
    // Not a path this host can resolve (a Windows path on another host): compare the strings.
  }
  return pathMod.join(resolved, ...rest);
}

/**
 * Throw when the profile's data dir is a personal browser profile or lies inside one. Both sides are compared
 * after symlinks are resolved, so a link into a personal profile does not pass. Returns the profile otherwise.
 */
export function refusePersonalProfile(profile, { home = homedir(), platform = process.platform, env = process.env } = {}) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const fold = platform === 'darwin' || platform === 'win32' ? (path) => path.toLowerCase() : (path) => path;
  const dataDir = dataDirFor(profile, home);
  const target = fold(realPathOf(pathMod.resolve(dataDir), pathMod));
  for (const dir of personalBrowserDirs({ home, env })) {
    const personal = fold(realPathOf(pathMod.resolve(dir), pathMod));
    if (target === personal || target.startsWith(personal + pathMod.sep)) {
      throw new Error(`refusing personal browser profile: ${dataDir} is inside ${dir}`);
    }
  }
  return profile;
}

/** Mask secrets in a URL or message before it reaches output: query and fragment values of token-like keys, and userinfo. */
export function redactUrl(text) {
  return String(text).replace(SECRET_QUERY, '$1***').replace(USERINFO, '//***@');
}

/**
 * Classify a cdpUrl: `http` (base URL whose /json/version gives the browser WebSocket),
 * `ws-direct` (a WebSocket on a /devtools/ path, used as is) or `ws-root` (a bare ws://host:port).
 */
export function parseCdpUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`cdpUrl is not a valid URL: ${redactUrl(raw)}`);
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'http', url: url.href };
  if (url.protocol === 'ws:' || url.protocol === 'wss:') {
    if (url.pathname.startsWith('/devtools/')) return { kind: 'ws-direct', url: url.href };
    if (url.pathname === '/' || url.pathname === '') return { kind: 'ws-root', url: url.href };
  }
  throw new Error(`cdpUrl must be http(s)://, ws(s):// with a /devtools/ path, or a bare ws(s):// root; got ${redactUrl(raw)}`);
}

function isPortFree(port, host) {
  return new Promise((resolveProbe) => {
    const probe = createServer();
    probe.once('error', () => resolveProbe(false));
    probe.listen(port, host, () => probe.close(() => resolveProbe(true)));
  });
}

/** First port in [start, start + count) that nothing is listening on. */
export async function findFreePort({ start = PORT_RANGE_START, count = PORT_RANGE_COUNT, host = '127.0.0.1' } = {}) {
  for (let port = start; port < start + count; port++) {
    if (await isPortFree(port, host)) return port;
  }
  throw new Error(`no free port in ${start}-${start + count - 1}`);
}

/** Warnings that do not block a run. */
export function profileWarnings({ env = process.env, profile, root = process.getuid?.() === 0 }) {
  const warnings = [];
  if (env.XDG_SESSION_TYPE === 'x11' && profile.headless === false) {
    warnings.push('X11 session with a windowed profile: Chrome needs DISPLAY and may take focus from other windows; use headless or a separate display.');
  }
  if (root && profile.mode !== 'attach') {
    warnings.push('running as root: managed Chrome starts only with OMC_BROWSER_NO_SANDBOX=1 and --no-sandbox, so a page exploit runs without the Chrome sandbox; run the launcher as a normal user to keep it.');
  }
  return warnings;
}
