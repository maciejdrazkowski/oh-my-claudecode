import { createHash } from 'crypto';
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { attestBinary, verifyAttestation, type WorkerBinaryAttestation } from '../binary-attestation.js';

// Runs on the Windows runner of ci.yml (test-windows): real realpath, NTFS file index and file content.
const roots: string[] = [];
const CONTENT = 'MZ-fixture-one';

function fixture(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-binary-attest-win-')));
  roots.push(root);
  const binary = join(root, 'codex.exe');
  writeFileSync(binary, CONTENT);
  return binary;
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
});
