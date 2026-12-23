import type { PathOrFileDescriptor } from 'fs';
import { userInfo } from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dsclGroupMembership,
  dsclPairs,
  dsclSearchPathIsLocal,
  getentGroupMembers,
  getentPrimaryUsers,
  nsswitchLocalOnly,
  unixGroupMemberNames,
} from '../unix-group-members.js';

// The programs and nsswitch.conf answer from the fixtures below when a test sets them.
const fake = vi.hoisted(() => ({
  run: null as null | ((command: string, args: string[]) => string),
  nsswitch: null as null | string,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: ((command: string, args: string[], options: unknown) =>
      fake.run ? fake.run(command, args) : actual.execFileSync(command, args, options as never)) as typeof actual.execFileSync,
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: ((path: PathOrFileDescriptor, options: unknown) =>
      path === '/etc/nsswitch.conf' && fake.nsswitch !== null
        ? fake.nsswitch
        : actual.readFileSync(path, options as never)) as typeof actual.readFileSync,
  };
});

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
function onPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

afterEach(() => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  fake.run = null;
  fake.nsswitch = null;
});

// Output of `getent group` and `getent passwd` in the layout glibc prints for the files source. The names are invented.
const GETENT_GROUP = ['root:x:0:', 'staff:x:20:alice,bob', 'team:x:1001:carol', 'empty:x:30:', ''].join('\n');
const GETENT_PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  'alice:x:1000:20:Alice:/home/alice:/bin/bash',
  'bob:x:1002:20::/home/bob:/bin/sh',
  'carol:x:1003:1001:Carol:/home/carol:/bin/bash',
  'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
  '',
].join('\n');
const NSSWITCH_LOCAL = 'passwd: files systemd\ngroup:  files systemd\nshadow: files\n';

// Output of `dscl . -list /Groups PrimaryGroupID`, `dscl . -read /Groups/staff` and `dscl . -list /Users PrimaryGroupID`,
// in the layout dscl prints on macOS. The records are written from that layout, not copied from a Mac, and the names are invented.
const DSCL_GROUPS = ['admin                 80', 'staff                 20', 'nobody                -2', '_lpadmin              26', ''].join('\n');
// GroupMembers holds one GeneratedUID per member: alice and bob.
const DSCL_STAFF = [
  'AppleMetaNodeLocation: /Local/Default',
  'GeneratedUID: 6A1B9C2E-0000-0000-0000-000000000014',
  'GroupMembers: 6A1B9C2E-0000-0000-0000-000000000101 6A1B9C2E-0000-0000-0000-000000000102',
  'GroupMembership: alice',
  '\tbob',
  'Password: *',
  'PrimaryGroupID: 20',
  'RealName: Staff',
  'RecordName: staff',
  'RecordType: dsRecTypeStandard:Groups',
  '',
].join('\n');
// Bob removed from both the names and the GeneratedUIDs, as the record reads when bob is not in the group.
const DSCL_STAFF_WITHOUT_BOB = DSCL_STAFF.replace('\tbob\n', '').replace(' 6A1B9C2E-0000-0000-0000-000000000102', '');
const DSCL_USERS = ['dave                  20', 'root                  0', 'nobody                -2', ''].join('\n');

function darwinAnswers(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    '. -list /Groups PrimaryGroupID': DSCL_GROUPS,
    '/Search -list /Groups PrimaryGroupID': DSCL_GROUPS,
    '. -read /Groups/staff': DSCL_STAFF,
    '/Search -read /Groups/staff': DSCL_STAFF,
    '. -list /Users PrimaryGroupID': DSCL_USERS,
    '/Search -list /Users PrimaryGroupID': DSCL_USERS,
    '/Search -read / CSPSearchPath': 'CSPSearchPath: /Local/Default\n /BSD/local\n',
    '/Search -read /Users/alice GeneratedUID': 'GeneratedUID: 6A1B9C2E-0000-0000-0000-000000000101\n',
    '/Search -read /Users/bob GeneratedUID': 'GeneratedUID: 6A1B9C2E-0000-0000-0000-000000000102\n',
    ...overrides,
  };
}

/** Answers each `command args` line from `answers`; a line without an answer fails the lookup, as an unknown command would. */
function answering(answers: Record<string, string>, log: string[] = []): (command: string, args: string[]) => string {
  return (command, args) => {
    const key = [command, ...args].join(' ');
    log.push(command);
    const answer = answers[args.join(' ')];
    if (answer === undefined) throw new Error(`no answer for ${key}`);
    return answer;
  };
}

function linuxAnswers(): (command: string, args: string[]) => string {
  return answering({ group: GETENT_GROUP, passwd: GETENT_PASSWD });
}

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

describe('getent parsers on saved output', () => {
  it('reads the member list of the one group entry with the gid', () => {
    expect(getentGroupMembers(GETENT_GROUP, '20')).toEqual(['alice', 'bob']);
    expect(getentGroupMembers(GETENT_GROUP, '1001')).toEqual(['carol']);
    expect(getentGroupMembers(GETENT_GROUP, '30')).toEqual([]);
  });

  it('refuses a gid held by two entries, and a gid with no entry', () => {
    expect(() => getentGroupMembers(`${GETENT_GROUP}mallory:x:20:eve\n`, '20')).toThrow('group id is not unique');
    expect(() => getentGroupMembers(GETENT_GROUP, '4294967000')).toThrow('group entry not found');
    expect(() => getentGroupMembers(GETENT_GROUP, '2')).toThrow('group entry not found');
  });

  it('reads the names of the passwd entries whose primary group is the gid', () => {
    expect(getentPrimaryUsers(GETENT_PASSWD, '20')).toEqual(['alice', 'bob']);
    expect(getentPrimaryUsers(GETENT_PASSWD, '1001')).toEqual(['carol']);
    expect(getentPrimaryUsers(GETENT_PASSWD, '30')).toEqual([]);
  });

  it('accepts only nsswitch sources that are local files or systemd', () => {
    expect(nsswitchLocalOnly(NSSWITCH_LOCAL, 'passwd')).toBe(true);
    expect(nsswitchLocalOnly(NSSWITCH_LOCAL, 'group')).toBe(true);
    expect(nsswitchLocalOnly('passwd: files [SUCCESS=merge UNAVAIL=continue] systemd # local\n', 'passwd')).toBe(true);
    expect(nsswitchLocalOnly('passwd: files sss\n', 'passwd')).toBe(false);
    expect(nsswitchLocalOnly('group: files ldap\n', 'group')).toBe(false);
    expect(nsswitchLocalOnly('group: files winbind\n', 'group')).toBe(false);
    expect(nsswitchLocalOnly('hosts: files\n', 'passwd')).toBe(false);
    expect(nsswitchLocalOnly('passwd: files\npasswd: systemd\n', 'passwd')).toBe(false);
    expect(nsswitchLocalOnly('passwd:\n', 'passwd')).toBe(false);
  });
});

describe('dscl parsers on saved output', () => {
  it('reads the name and id pairs, a negative id too', () => {
    expect(dsclPairs(DSCL_GROUPS)).toEqual([
      ['admin', '80'],
      ['staff', '20'],
      ['nobody', '-2'],
      ['_lpadmin', '26'],
    ]);
  });

  it('reads the GroupMembership values, including the indented continuation lines', () => {
    expect(dsclGroupMembership(DSCL_STAFF)).toEqual(['alice', 'bob']);
    expect(dsclGroupMembership('PrimaryGroupID: 20\nRecordName: staff\n')).toEqual([]);
  });

  it('refuses a record with NestedGroups, since its members are groups', () => {
    expect(() => dsclGroupMembership(`NestedGroups: 6A1B9C2E\n${DSCL_STAFF}`)).toThrow('group has nested groups');
  });

  it('reads the search path, and accepts only the local nodes', () => {
    expect(dsclSearchPathIsLocal('CSPSearchPath: /Local/Default\n /BSD/local\n')).toBe(true);
    expect(dsclSearchPathIsLocal('CSPSearchPath: /Local/Default\n /BSD/local\n /Active Directory/CORP\n')).toBe(false);
    expect(dsclSearchPathIsLocal('CSPSearchPath: /Local/Default /LDAPv3/ldap.example.com\n')).toBe(false);
    expect(dsclSearchPathIsLocal('CSPSearchPath:\n')).toBe(false);
    expect(dsclSearchPathIsLocal('')).toBe(false);
  });
});

describe('unixGroupMemberNames on Linux, from the saved output', () => {
  it('lists the group members and the primary-group users of the gid, each once', () => {
    onPlatform('linux');
    fake.nsswitch = NSSWITCH_LOCAL;
    fake.run = linuxAnswers();
    expect(unixGroupMemberNames(20n)).toEqual(['alice', 'bob']);
  });

  it('refuses when passwd or group is read from a directory service, which getent does not list in full', () => {
    onPlatform('linux');
    fake.nsswitch = 'passwd: files sss\ngroup: files systemd\n';
    fake.run = linuxAnswers();
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a gid held by two entries', () => {
    onPlatform('linux');
    fake.nsswitch = NSSWITCH_LOCAL;
    fake.run = answering({ group: `${GETENT_GROUP}mallory:x:20:eve\n`, passwd: GETENT_PASSWD });
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses an empty list, so a group with no members is refused as before', () => {
    onPlatform('linux');
    fake.nsswitch = NSSWITCH_LOCAL;
    fake.run = linuxAnswers();
    expect(unixGroupMemberNames(30n)).toBeNull();
  });

  it('refuses when initgroups is read from a directory service, as glibc would read the list from there', () => {
    onPlatform('linux');
    fake.nsswitch = `${NSSWITCH_LOCAL}initgroups: files sss\n`;
    fake.run = linuxAnswers();
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('accepts an initgroups line that reads local sources only, and refuses two such lines', () => {
    onPlatform('linux');
    fake.nsswitch = `${NSSWITCH_LOCAL}initgroups: files systemd\n`;
    fake.run = linuxAnswers();
    expect(unixGroupMemberNames(20n)).toEqual(['alice', 'bob']);
    fake.nsswitch = `${NSSWITCH_LOCAL}initgroups: files\ninitgroups: files\n`;
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses when a lookup command fails', () => {
    onPlatform('linux');
    fake.nsswitch = NSSWITCH_LOCAL;
    fake.run = () => {
      throw new Error('getent failed');
    };
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('runs getent by its absolute path, so a program earlier in PATH is not used', () => {
    onPlatform('linux');
    fake.nsswitch = NSSWITCH_LOCAL;
    const log: string[] = [];
    fake.run = answering({ group: GETENT_GROUP, passwd: GETENT_PASSWD }, log);
    unixGroupMemberNames(20n);
    expect(log).toEqual(['/usr/bin/getent', '/usr/bin/getent']);
  });
});

describe('unixGroupMemberNames on macOS, from the saved output', () => {
  it('lists the members of the group and the users whose primary group it is', () => {
    onPlatform('darwin');
    const log: string[] = [];
    fake.run = answering(darwinAnswers(), log);
    expect(unixGroupMemberNames(20n)).toEqual(['alice', 'bob', 'dave']);
    expect(log.every((command) => command === '/usr/bin/dscl')).toBe(true);
  });

  it('refuses a primary-group user the search path shows and the local node does not', () => {
    onPlatform('darwin');
    fake.run = answering(darwinAnswers({ '/Search -list /Users PrimaryGroupID': `${DSCL_USERS}erin                  20\n` }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a group whose record differs between the local node and the search path', () => {
    onPlatform('darwin');
    fake.run = answering(darwinAnswers({ '/Search -read /Groups/staff': DSCL_STAFF_WITHOUT_BOB }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a group record with NestedGroups', () => {
    onPlatform('darwin');
    fake.run = answering(darwinAnswers({ '. -read /Groups/staff': `NestedGroups: 6A1B9C2E\n${DSCL_STAFF}` }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a group whose member is named only by GeneratedUID', () => {
    onPlatform('darwin');
    const record = DSCL_STAFF.replace('\tbob\n', '');
    fake.run = answering(darwinAnswers({ '. -read /Groups/staff': record, '/Search -read /Groups/staff': record }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a GeneratedUID in GroupMembers that no name in GroupMembership holds', () => {
    onPlatform('darwin');
    const record = DSCL_STAFF.replace(' 6A1B9C2E-0000-0000-0000-000000000102', ' 6A1B9C2E-0000-0000-0000-000000000999');
    fake.run = answering(darwinAnswers({ '. -read /Groups/staff': record, '/Search -read /Groups/staff': record }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('accepts a name in GroupMembership that has no GeneratedUID, since the name is listed', () => {
    onPlatform('darwin');
    const record = DSCL_STAFF.replace(' 6A1B9C2E-0000-0000-0000-000000000102', '');
    fake.run = answering(darwinAnswers({ '. -read /Groups/staff': record, '/Search -read /Groups/staff': record }));
    expect(unixGroupMemberNames(20n)).toEqual(['alice', 'bob', 'dave']);
  });

  it('refuses a search path that holds a directory node, since its accounts are not listed locally', () => {
    onPlatform('darwin');
    fake.run = answering(
      darwinAnswers({ '/Search -read / CSPSearchPath': 'CSPSearchPath: /Local/Default\n /BSD/local\n /Active Directory/CORP\n' }),
    );
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a search path that does not name its nodes', () => {
    onPlatform('darwin');
    fake.run = answering(darwinAnswers({ '/Search -read / CSPSearchPath': '' }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses a gid held by two local groups', () => {
    onPlatform('darwin');
    const groups = `${DSCL_GROUPS}team                  20\n`;
    fake.run = answering(darwinAnswers({ '. -list /Groups PrimaryGroupID': groups, '/Search -list /Groups PrimaryGroupID': groups }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses an empty list', () => {
    onPlatform('darwin');
    fake.run = answering(darwinAnswers({ '. -read /Groups/staff': 'PrimaryGroupID: 20\n', '. -list /Users PrimaryGroupID': 'root 0\n', '/Search -list /Users PrimaryGroupID': 'root 0\n', '/Search -read /Groups/staff': 'PrimaryGroupID: 20\n' }));
    expect(unixGroupMemberNames(20n)).toBeNull();
  });

  it('refuses when dscl fails', () => {
    onPlatform('darwin');
    fake.run = () => {
      throw new Error('dscl failed');
    };
    expect(unixGroupMemberNames(20n)).toBeNull();
  });
});
