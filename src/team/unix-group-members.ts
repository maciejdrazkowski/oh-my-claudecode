import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';

// Absolute paths: a directory earlier in PATH must not supply the program that answers who is in a group.
const GETENT = '/usr/bin/getent';
const DSCL = '/usr/bin/dscl';
const NSSWITCH = '/etc/nsswitch.conf';

/**
 * Who can write through a Unix group: the names in its member list and the users whose primary group it is. Neither
 * list holds the other: macOS keeps primary-group users out of the member list, and `getent group` does the same on
 * Linux. Returns null unless the list is known to be complete: a lookup that fails, a group id held by more than one
 * entry, a directory service in the account sources, nested groups, or an empty list. The caller refuses null.
 */
export function unixGroupMemberNames(gid: bigint): string[] | null {
  try {
    const members = process.platform === 'darwin' ? darwinGroupMembers(gid) : linuxGroupMembers(gid);
    return members.length > 0 ? [...new Set(members)] : null;
  } catch {
    return null;
  }
}

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
}

/**
 * Linux: the listing of `getent` is the whole account database only when passwd and group come from local files or
 * systemd. A directory service (SSSD, LDAP, winbind) is not enumerated by default, so its accounts would be missing.
 */
function linuxGroupMembers(gid: bigint): string[] {
  const id = gid.toString();
  const nsswitch = readFileSync(NSSWITCH, 'utf8');
  if (!nsswitchLocalOnly(nsswitch, 'passwd') || !nsswitchLocalOnly(nsswitch, 'group')) {
    throw new Error('passwd or group is read from a directory service');
  }
  return [...getentGroupMembers(run(GETENT, ['group']), id), ...getentPrimaryUsers(run(GETENT, ['passwd']), id)];
}

function darwinGroupMembers(gid: bigint): string[] {
  const id = gid.toString();
  // The local node and the search path must agree. dscl . sees only the local node, so a directory account that has
  // this group as its primary group, or a directory member of it, shows up on /Search alone and the list is refused.
  const local = namesWithValue(dscl('.', ['-list', '/Groups', 'PrimaryGroupID']), id);
  const search = namesWithValue(dscl('/Search', ['-list', '/Groups', 'PrimaryGroupID']), id);
  if (local.length !== 1 || !sameNames(local, search)) throw new Error('group id is not unique');
  const group = local[0]!;
  const listed = dsclGroupMembership(dscl('.', ['-read', `/Groups/${group}`]));
  const listedOnSearch = dsclGroupMembership(dscl('/Search', ['-read', `/Groups/${group}`]));
  const primary = namesWithValue(dscl('.', ['-list', '/Users', 'PrimaryGroupID']), id);
  const primaryOnSearch = namesWithValue(dscl('/Search', ['-list', '/Users', 'PrimaryGroupID']), id);
  if (!sameNames(listed, listedOnSearch) || !sameNames(primary, primaryOnSearch)) {
    throw new Error('local node and search path disagree');
  }
  return [...listed, ...primary];
}

function dscl(node: string, args: string[]): string {
  return run(DSCL, [node, ...args]);
}

function sameNames(a: string[], b: string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

/**
 * Whether `database` (passwd or group) is read from files and systemd only, as nsswitch.conf names its sources. An
 * action in brackets, such as [NOTFOUND=return], is not a source. Missing or duplicate lines are not known, so false.
 */
export function nsswitchLocalOnly(text: string, database: string): boolean {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/#.*$/, ''))
    .filter((line) => line.trimStart().startsWith(`${database}:`));
  if (lines.length !== 1) return false;
  const sources = lines[0]!
    .slice(lines[0]!.indexOf(':') + 1)
    .replace(/\[[^\]]*\]/g, ' ')
    .trim()
    .split(/\s+/);
  return sources.every((source) => source === 'files' || source === 'systemd');
}

/** The members of the one `getent group` entry with this gid. Throws unless exactly one entry has it. */
export function getentGroupMembers(output: string, gid: string): string[] {
  // name:password:gid:member,member
  const entries = output
    .split('\n')
    .map((line) => line.split(':'))
    .filter((fields) => fields.length >= 3 && fields[2] === gid);
  if (entries.length === 0) throw new Error('group entry not found');
  if (entries.length > 1) throw new Error('group id is not unique');
  return (entries[0]![3] ?? '').split(',').filter((name) => name !== '');
}

/** The names of the `getent passwd` entries whose primary group is this gid. */
export function getentPrimaryUsers(output: string, gid: string): string[] {
  // name:password:uid:gid:gecos:home:shell
  return output.split('\n').flatMap((line) => {
    const fields = line.split(':');
    const name = fields[0] ?? '';
    return name !== '' && fields[3] === gid ? [name] : [];
  });
}

/** The name and id pairs of `dscl . -list` output: a name, whitespace, then a numeric id (a negative id too). */
export function dsclPairs(output: string): Array<[string, string]> {
  return output.split('\n').flatMap((line) => {
    const match = /^(.+?)\s+(-?\d+)$/.exec(line.trim());
    return match ? [[match[1]!, match[2]!] as [string, string]] : [];
  });
}

function namesWithValue(output: string, value: string): string[] {
  return dsclPairs(output).flatMap(([name, id]) => (id === value ? [name] : []));
}

/**
 * The member names of a `dscl . -read /Groups/<name>` record. A record with NestedGroups is refused: its members are
 * groups, and they are not read. A record without GroupMembership has no member names.
 */
export function dsclGroupMembership(record: string): string[] {
  if (/^NestedGroups:/m.test(record)) throw new Error('group has nested groups');
  const lines = record.split('\n');
  const start = lines.findIndex((line) => line.startsWith('GroupMembership:'));
  if (start === -1) return [];
  // A value may continue on indented lines.
  const values = [lines[start]!.slice('GroupMembership:'.length)];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break;
    values.push(line);
  }
  return values.join(' ').split(/\s+/).filter((name) => name !== '');
}
