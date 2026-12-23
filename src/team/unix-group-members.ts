import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';

// Absolute paths: a directory earlier in PATH must not supply the program that answers who is in a group.
const GETENT = '/usr/bin/getent';
const DSCL = '/usr/bin/dscl';
const NSSWITCH = '/etc/nsswitch.conf';
// A whole account database or a group record can exceed the 1 MiB default of execFileSync. Past this cap the call throws, and the list is refused.
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Who can write through a Unix group: the names in its member list and the users whose primary group it is. Neither
 * list holds the other: macOS keeps primary-group users out of the member list, and `getent group` does the same on
 * Linux. Returns null unless the list is known to be complete: a lookup that fails, a group id held by more than one
 * entry, a directory service in the account sources or on the macOS search path, nested groups, a member without a name, or
 * an empty list. The caller refuses null.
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
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, maxBuffer: MAX_OUTPUT_BYTES });
}

/**
 * Linux: the listing of `getent` is the whole account database only when passwd and group come from local files or
 * systemd. A directory service (SSSD, LDAP, winbind) is not enumerated by default, so its accounts would be missing.
 * glibc reads initgroups from its own line when there is one, so that line is held to the same sources.
 */
function linuxGroupMembers(gid: bigint): string[] {
  const id = gid.toString();
  const nsswitch = readFileSync(NSSWITCH, 'utf8');
  if (!nsswitchLocalOnly(nsswitch, 'passwd') || !nsswitchLocalOnly(nsswitch, 'group') || !nsswitchInitgroupsLocal(nsswitch)) {
    throw new Error('passwd, group or initgroups is read from a directory service');
  }
  return [...getentGroupMembers(run(GETENT, ['group']), id), ...getentPrimaryUsers(run(GETENT, ['passwd']), id)];
}

function darwinGroupMembers(gid: bigint): string[] {
  const id = gid.toString();
  // A directory node on the search path may hold accounts the local listing does not show, so only the local nodes pass.
  if (!dsclSearchPathIsLocal(dscl('/Search', ['-read', '/', 'CSPSearchPath']))) {
    throw new Error('search path has a directory node');
  }
  // The local node and the search path must agree. dscl . sees only the local node, so a directory account that has
  // this group as its primary group, or a directory member of it, shows up on /Search alone and the list is refused.
  const local = namesWithValue(dscl('.', ['-list', '/Groups', 'PrimaryGroupID']), id);
  const search = namesWithValue(dscl('/Search', ['-list', '/Groups', 'PrimaryGroupID']), id);
  if (local.length !== 1 || !sameNames(local, search)) throw new Error('group id is not unique');
  const group = local[0]!;
  const listed = dsclGroupMembership(dscl('.', ['-read', `/Groups/${group}`]));
  const searchRecord = dscl('/Search', ['-read', `/Groups/${group}`]);
  const listedOnSearch = dsclGroupMembership(searchRecord);
  const primary = namesWithValue(dscl('.', ['-list', '/Users', 'PrimaryGroupID']), id);
  const primaryOnSearch = namesWithValue(dscl('/Search', ['-list', '/Users', 'PrimaryGroupID']), id);
  if (!sameNames(listed, listedOnSearch) || !sameNames(primary, primaryOnSearch)) {
    throw new Error('local node and search path disagree');
  }
  // Every GeneratedUID in GroupMembers must belong to an account named in GroupMembership. An identifier that no name holds is
  // a member the list does not show, so it is refused. A name without an identifier is a listed member, and it stays.
  const accounts = new Set(
    listedOnSearch.map((name) => dsclGeneratedUid(dscl('/Search', ['-read', `/Users/${name}`, 'GeneratedUID']))),
  );
  if (dsclGroupMemberIds(searchRecord).some((memberId) => !accounts.has(memberId))) {
    throw new Error('group has a member without a name');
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
 * The source lists of every nsswitch.conf line for `database`: comments and actions in brackets, such as [NOTFOUND=return],
 * are not sources.
 */
function nsswitchSourceLists(text: string, database: string): string[][] {
  return text
    .split('\n')
    .map((line) => line.replace(/#.*$/, ''))
    .filter((line) => line.trimStart().startsWith(`${database}:`))
    .map((line) =>
      line
        .slice(line.indexOf(':') + 1)
        .replace(/\[[^\]]*\]/g, ' ')
        .trim()
        .split(/\s+/),
    );
}

function isLocalSource(source: string): boolean {
  return source === 'files' || source === 'systemd';
}

/**
 * Whether `database` (passwd or group) is read from files and systemd only, as nsswitch.conf names its sources. Missing or
 * duplicate lines are not known, so false.
 */
export function nsswitchLocalOnly(text: string, database: string): boolean {
  const lists = nsswitchSourceLists(text, database);
  return lists.length === 1 && lists[0]!.every(isLocalSource);
}

/** Whether initgroups, when nsswitch.conf has a line for it, is read from files and systemd only. A duplicate line is not known. */
function nsswitchInitgroupsLocal(text: string): boolean {
  const lists = nsswitchSourceLists(text, 'initgroups');
  return lists.length === 0 || (lists.length === 1 && lists[0]!.every(isLocalSource));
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
 * The values of one attribute of a `dscl` record, split on whitespace. A value may continue on indented lines. An absent
 * attribute has no values.
 */
function dsclAttributeValues(record: string, attribute: string): string[] {
  const lines = record.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${attribute}:`));
  if (start === -1) return [];
  const values = [lines[start]!.slice(attribute.length + 1)];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break;
    values.push(line);
  }
  return values.join(' ').split(/\s+/).filter((value) => value !== '');
}

/**
 * The member names of a `dscl . -read /Groups/<name>` record. A record with NestedGroups is refused: its members are
 * groups, and they are not read. A record without GroupMembership has no member names.
 */
export function dsclGroupMembership(record: string): string[] {
  if (/^NestedGroups:/m.test(record)) throw new Error('group has nested groups');
  return dsclAttributeValues(record, 'GroupMembership');
}

/** The GeneratedUIDs in a group record's GroupMembers, in upper case. */
function dsclGroupMemberIds(record: string): string[] {
  return dsclAttributeValues(record, 'GroupMembers').map((id) => id.toUpperCase());
}

/** The GeneratedUID of a `dscl -read /Users/<name>` record, in upper case. Throws when the record has none. */
function dsclGeneratedUid(record: string): string {
  const [id] = dsclAttributeValues(record, 'GeneratedUID');
  if (id === undefined) throw new Error('account has no GeneratedUID');
  return id.toUpperCase();
}

/**
 * Whether a `dscl /Search -read / CSPSearchPath` record names only the local nodes. Any other node, a directory service
 * among them, may hold accounts the local listing does not show. A record without the attribute is not known, so false.
 */
export function dsclSearchPathIsLocal(record: string): boolean {
  const nodes = dsclAttributeValues(record, 'CSPSearchPath');
  return nodes.length > 0 && nodes.every((node) => node === '/Local/Default' || node === '/BSD/local');
}
