/**
 * Identity of a managed Chrome in scripts/lib/browser-session.mjs. The command line is read through an injected
 * reader, so the Windows branch is tested on every host; no process is started.
 */
import { describe, expect, it } from 'vitest';
import { isOurChrome } from '../../scripts/lib/browser-session.mjs';

describe('isOurChrome', () => {
  // process.pid is alive on every host, so only the command line decides here.
  const alive = process.pid;

  it('on Windows requires the recorded debugging port in the command line, not only a live pid', () => {
    const reader = (readCommandLine: string) => () => readCommandLine;
    expect(isOurChrome(alive, 9222, { platform: 'win32', readCommandLine: reader('notepad.exe') })).toBe(false);
    expect(isOurChrome(alive, 9222, { platform: 'win32', readCommandLine: reader('') })).toBe(false);
    expect(isOurChrome(alive, 9222, {
      platform: 'win32',
      readCommandLine: reader('chrome.exe --remote-debugging-port=9222 --user-data-dir=x'),
    })).toBe(true);
  });

  it('is false for a pid that is not alive', () => {
    expect(isOurChrome(0x7fffffff, 9222, { platform: 'linux', readCommandLine: () => '--remote-debugging-port=9222' })).toBe(false);
  });
});
