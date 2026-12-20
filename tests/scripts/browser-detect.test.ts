/**
 * Browser detection for the controlled browser launcher: scripts/lib/browser-detect.mjs and the
 * personal-profile guard in scripts/lib/browser-profiles.mjs.
 *
 * System directories are searched under a temporary tree (fsRoot) and the home directory is
 * temporary too, so the host's /usr/bin, /Applications and ~/.cache are never read.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { detectBrowser } from '../../scripts/lib/browser-detect.mjs';
import * as browserProfiles from '../../scripts/lib/browser-profiles.mjs';
import { loadBrowserProfiles, refusePersonalProfile } from '../../scripts/lib/browser-profiles.mjs';

const ORDER = 'Chrome, Brave, Edge, Chromium, Chrome Canary';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-browser-detect-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// A fresh tree per case, so cases never see each other's files.
function sandbox(): string {
  return mkdtempSync(join(root, 'case-'));
}

function touch(path: string, executable = true): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  chmodSync(path, executable ? 0o755 : 0o644);
  return path;
}

describe('detectBrowser on Linux', () => {
  it('picks a system chromium when it is the only browser', () => {
    const fsRoot = sandbox();
    const bin = touch(join(fsRoot, 'usr', 'bin', 'chromium'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({
      name: 'Chromium',
      path: bin,
    });
  });

  it('prefers Chrome over Brave when both are installed', () => {
    const fsRoot = sandbox();
    const chrome = touch(join(fsRoot, 'usr', 'bin', 'google-chrome'));
    touch(join(fsRoot, 'usr', 'bin', 'brave-browser'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({
      name: 'Chrome',
      path: chrome,
    });
  });

  it('uses the Playwright cache under the home directory when no system browser exists', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    const browser = touch(join(home, '.cache', 'ms-playwright', 'chromium-1100', 'chrome-linux', 'chrome'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home }).path).toBe(browser);
  });

  it('uses XDG_CACHE_HOME/ms-playwright when XDG_CACHE_HOME is set', () => {
    const fsRoot = sandbox();
    const xdg = join(fsRoot, 'c');
    const browser = touch(join(xdg, 'ms-playwright', 'chromium-1100', 'chrome-linux', 'chrome'));
    expect(detectBrowser({ fsRoot, env: { XDG_CACHE_HOME: xdg }, platform: 'linux', home: join(fsRoot, 'home') }).path)
      .toBe(browser);
  });

  it('resolves a relative PLAYWRIGHT_BROWSERS_PATH against INIT_CWD', () => {
    const fsRoot = sandbox();
    const init = join(fsRoot, 'w');
    const browser = touch(join(init, 'rel', 'chromium-1100', 'chrome-linux', 'chrome'));
    const env = { PLAYWRIGHT_BROWSERS_PATH: 'rel', INIT_CWD: init };
    expect(detectBrowser({ fsRoot, env, platform: 'linux', home: join(fsRoot, 'home') }).path).toBe(browser);
  });

  it('names the five browsers in order when nothing is installed', () => {
    const fsRoot = sandbox();
    expect(() => detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toThrow(ORDER);
  });

  it('skips a candidate that is not executable', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, 'usr', 'bin', 'chromium'), false);
    expect(() => detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toThrow(ORDER);
  });

  it('takes CHROME_PATH before the list', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, 'usr', 'bin', 'chromium'));
    const custom = touch(join(fsRoot, 'custom', 'my-browser'));
    expect(detectBrowser({ fsRoot, env: { CHROME_PATH: custom }, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({
      name: 'CHROME_PATH',
      path: custom,
    });
  });

  it('fails on a CHROME_PATH that is not an executable file', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, 'usr', 'bin', 'chromium'));
    const missing = join(fsRoot, 'absent');
    expect(() => detectBrowser({ fsRoot, env: { CHROME_PATH: missing }, platform: 'linux', home: join(fsRoot, 'home') }))
      .toThrow(/CHROME_PATH is not an executable file/);
  });
});

describe('detectBrowser on macOS', () => {
  it('finds an app bundle in the user Applications folder', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    const binary = touch(join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'darwin', home })).toEqual({ name: 'Chromium', path: binary });
  });
});

describe('personal browser profile guard', () => {
  // The guard only compares path strings, so no directory is created here.
  const home = join(tmpdir(), 'omc-guard-home');

  it('refuses a managed profile whose data dir is a personal Chrome profile', () => {
    const profile = { mode: 'managed', name: 'work', userDataDir: join(home, '.config', 'google-chrome', 'Default') };
    expect(() => refusePersonalProfile(profile, { home, platform: 'linux' })).toThrow(/refusing personal browser profile/);
  });

  it('refuses a profile under the macOS Chrome data dir', () => {
    const profile = {
      mode: 'managed',
      name: 'work',
      userDataDir: join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Profile 1'),
    };
    expect(() => refusePersonalProfile(profile, { home, platform: 'darwin' })).toThrow(/refusing personal browser profile/);
  });

  it('does not refuse a sibling directory that only shares a name prefix', () => {
    const profile = { mode: 'managed', name: 'work', userDataDir: join(home, '.config', 'google-chrome-backup') };
    expect(refusePersonalProfile(profile, { home, platform: 'linux' })).toBe(profile);
  });

  it('accepts the default omc profile, whose data dir is under ~/.omc', () => {
    const profile = loadBrowserProfiles('').get('omc');
    // The data dir is the one the launcher starts Chrome on (dataDirFor), so the guard checks the real dir.
    expect(browserProfiles.dataDirFor(profile, home)).toBe(join(home, '.omc', 'browser', 'omc'));
    expect(() => refusePersonalProfile(profile, { home, platform: 'linux' })).not.toThrow();
  });

  const winLocal = 'C:\\Users\\me\\AppData\\Local';
  it.each([
    ['Chrome beta on Linux', 'linux', join(home, '.config', 'google-chrome-beta', 'Default')],
    ['Chromium from snap on Linux', 'linux', join(home, 'snap', 'chromium', 'common', 'chromium', 'Default')],
    ['Chromium from flatpak on Linux', 'linux', join(home, '.var', 'app', 'org.chromium.Chromium', 'config', 'chromium', 'Default')],
    ['Edge on macOS', 'darwin', join(home, 'Library', 'Application Support', 'Microsoft Edge', 'Default')],
    ['Brave on macOS', 'darwin', join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'Default')],
    ['Edge on Windows', 'win32', win32.join(winLocal, 'Microsoft', 'Edge', 'User Data', 'Default')],
    ['Brave on Windows', 'win32', win32.join(winLocal, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default')],
    ['a path with a .. segment into Chrome', 'linux', join(home, '.omc', '..', '.config', 'google-chrome', 'Default')],
  ])('refuses a managed profile in %s', (_label, platform, userDataDir) => {
    const profile = { mode: 'managed', name: 'work', userDataDir };
    expect(() => refusePersonalProfile(profile, { home, platform, env: { LOCALAPPDATA: winLocal } }))
      .toThrow(/refusing personal browser profile/);
  });

  it('refuses a data dir that is a symlink into a personal Chrome profile', () => {
    const fsRoot = sandbox();
    const realHome = join(fsRoot, 'home');
    mkdirSync(join(realHome, '.config', 'google-chrome', 'Default'), { recursive: true });
    mkdirSync(join(realHome, '.omc', 'browser'), { recursive: true });
    symlinkSync(join(realHome, '.config', 'google-chrome'), join(realHome, '.omc', 'browser', 'omc'));
    expect(() => refusePersonalProfile({ mode: 'managed', name: 'omc' }, { home: realHome, platform: 'linux' }))
      .toThrow(/refusing personal browser profile/);
  });
});
