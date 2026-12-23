import { userInfo } from 'os';
import { describe, expect, it } from 'vitest';
import { unixGroupMemberNames } from '../unix-group-members.js';

// Reads the host's own account database (getent on Linux, dscl on macOS): the current user's primary group lists them.
describe.skipIf(process.platform === 'win32')('unixGroupMemberNames on the host', () => {
  it('lists the current user among the members of the current primary group', () => {
    const gid = process.getgid?.();
    expect(gid).toBeDefined();
    const members = unixGroupMemberNames(BigInt(gid!));
    expect(members).not.toBeNull();
    expect(members).toContain(userInfo().username);
  });

  it('returns null for a group id that has no entry, so the caller refuses', () => {
    expect(unixGroupMemberNames(4294967000n)).toBeNull();
  });
});
