import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attestBinary,
  BinaryAttestationRefusedError,
  verifyAttestation,
  type WindowsAttestedBinary,
  type WorkerBinaryAttestation,
} from '../binary-attestation.js';

// Runs on the Windows runner of ci.yml (test-windows): real realpath, NTFS file index and file content.
const roots: string[] = [];
const CONTENT = 'MZ-fixture-one';
// Same length as the first content, so a rewrite keeps the size and only the hash can show it.
const SCRIPT_CONTENT = 'console.log("one");\n';
const SCRIPT_REWRITTEN = 'console.log("two");\n';

function tempRoot(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-binary-attest-win-')));
  roots.push(root);
  return root;
}

function fixture(): string {
  const binary = join(tempRoot(), 'codex.exe');
  writeFileSync(binary, CONTENT);
  return binary;
}

// The shape npm writes for a package bin: a .cmd shim that runs the bin script through node, with %dp0% for its own directory.
function npmShimFixture(): { shim: string; script: string } {
  const root = tempRoot();
  const pkg = join(root, 'node_modules', '@openai', 'codex');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
  const script = join(pkg, 'bin', 'codex.js');
  writeFileSync(script, SCRIPT_CONTENT);
  // npm also writes an extensionless POSIX shim beside the .cmd; the attestation does not read it.
  writeFileSync(join(root, 'codex'), '#!/bin/sh\nexit 0\n');
  const shim = join(root, 'codex.cmd');
  writeFileSync(shim, npmShimText());
  return { shim, script };
}

// The shape npm writes for a package whose bin is a native program: the .cmd shim starts the .exe beside it. As cmd-shim writes a
// native target (no interpreter), the program line follows CALL :find_dp0 with no endLocal line. Taken from the cmd-shim source, not
// from a Windows host; the windows-2022 run checks it against a shim npm writes.
function npmNativeShimFixture(): { shim: string; bin: string } {
  const root = tempRoot();
  const pkg = join(root, 'node_modules', '@anthropic-ai', 'claude-code');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'bin/claude.exe' } }));
  const bin = join(pkg, 'bin', 'claude.exe');
  writeFileSync(bin, CONTENT);
  const shim = join(root, 'claude.cmd');
  writeFileSync(shim, npmNativeShimText());
  return { shim, bin };
}

function npmNativeShimText(): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
    '',
  ].join('\r\n');
}

function npmShimText(): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    '',
  ].join('\r\n');
}

function refusalCode(attestation: WorkerBinaryAttestation): string | undefined {
  try {
    verifyAttestation(attestation);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'win32')('Windows binary attestation on a real volume', () => {
  it('attests the native realpath, the file index and the SHA-256 of the content', () => {
    const binary = fixture();
    const attestation = attestBinary(binary);
    expect(attestation).toEqual({
      status: 'attested_identity',
      path: binary,
      realpath: realpathSync.native(binary),
      dev: expect.any(String),
      ino: expect.any(String),
      size: String(Buffer.byteLength(CONTENT)),
      sha256: createHash('sha256').update(CONTENT).digest('hex'),
    });
    if (attestation.status !== 'attested_identity') throw new Error('expected a Windows attestation');
    expect(BigInt(attestation.ino)).not.toBe(0n);
  });

  it('verifies an unchanged file', () => {
    const attestation = attestBinary(fixture());
    expect(refusalCode(attestation)).toBeUndefined();
  });

  it('refuses a file rewritten to the same size as binary_replaced', () => {
    const binary = fixture();
    const attestation = attestBinary(binary);
    writeFileSync(binary, 'MZ-fixture-two');
    expect(refusalCode(attestation)).toBe('binary_replaced');
  });

  it('refuses a file replaced by another file with the same content as binary_replaced', () => {
    const binary = fixture();
    const attestation = attestBinary(binary);
    const other = join(dirname(binary), 'codex-new.exe');
    writeFileSync(other, CONTENT);
    renameSync(other, binary);
    expect(refusalCode(attestation)).toBe('binary_replaced');
  });

  it('refuses a binary whose file was removed as binary_replaced', () => {
    const binary = fixture();
    const attestation = attestBinary(binary);
    rmSync(binary);
    expect(refusalCode(attestation)).toBe('binary_replaced');
  });

  it('attests a npm .cmd shim with the identity and content of the package bin script it starts', () => {
    const { shim, script } = npmShimFixture();
    const attestation = attestBinary(shim);
    expect(attestation).toEqual({
      status: 'attested_identity',
      path: shim,
      realpath: realpathSync.native(shim),
      dev: expect.any(String),
      ino: expect.any(String),
      size: String(Buffer.byteLength(npmShimText())),
      sha256: createHash('sha256').update(npmShimText()).digest('hex'),
      bin: {
        realpath: realpathSync.native(script),
        dev: expect.any(String),
        ino: expect.any(String),
        size: String(Buffer.byteLength(SCRIPT_CONTENT)),
        sha256: createHash('sha256').update(SCRIPT_CONTENT).digest('hex'),
      },
    });
    expect(refusalCode(attestation)).toBeUndefined();
  });

  it('attests a npm .cmd shim whose package bin is a native .exe, with the identity and content of that .exe', () => {
    const { shim, bin } = npmNativeShimFixture();
    const attestation = attestBinary(shim);
    expect(attestation).toEqual({
      status: 'attested_identity',
      path: shim,
      realpath: realpathSync.native(shim),
      dev: expect.any(String),
      ino: expect.any(String),
      size: String(Buffer.byteLength(npmNativeShimText())),
      sha256: createHash('sha256').update(npmNativeShimText()).digest('hex'),
      bin: {
        realpath: realpathSync.native(bin),
        dev: expect.any(String),
        ino: expect.any(String),
        size: String(Buffer.byteLength(CONTENT)),
        sha256: createHash('sha256').update(CONTENT).digest('hex'),
      },
    });
    expect(refusalCode(attestation)).toBeUndefined();
  });

  it('refuses a native package bin replaced by a file of the same size as binary_replaced', () => {
    const { shim, bin } = npmNativeShimFixture();
    const attestation = attestBinary(shim);
    writeFileSync(bin, 'MZ-fixture-two');
    expect(refusalCode(attestation)).toBe('binary_replaced');
  });

  it('refuses a package bin script rewritten to the same size as binary_replaced', () => {
    const { shim, script } = npmShimFixture();
    const attestation = attestBinary(shim);
    writeFileSync(script, SCRIPT_REWRITTEN);
    expect(refusalCode(attestation)).toBe('binary_replaced');
  });

  it('refuses a record without a bin, written before the bin was attested, as binary_replaced', () => {
    const { shim } = npmShimFixture();
    const attestation = attestBinary(shim) as WindowsAttestedBinary;
    const legacy: Partial<WindowsAttestedBinary> = { ...attestation };
    delete legacy.bin;
    expect(refusalCode(legacy as WindowsAttestedBinary)).toBe('binary_replaced');
  });

  it('refuses a shim rewritten as binary_replaced even when its script is unchanged', () => {
    const { shim } = npmShimFixture();
    const attestation = attestBinary(shim);
    writeFileSync(shim, `${npmShimText()}REM changed\r\n`);
    expect(refusalCode(attestation)).toBe('binary_replaced');
  });

  it('refuses a .cmd that names no package bin script as shim_unrecognized', () => {
    const cmd = join(tempRoot(), 'tool.cmd');
    writeFileSync(cmd, '@echo off\r\necho hello\r\n');
    expect(() => attestBinary(cmd)).toThrow(BinaryAttestationRefusedError);
    expect(() => attestBinary(cmd)).toThrow('shim_unrecognized');
  });
});
