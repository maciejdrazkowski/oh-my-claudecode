import { execFileSync } from 'child_process';

/**
 * Who can write through a Unix group: the names in its member list and the users whose primary group it is. Neither
 * list holds the other: macOS keeps primary-group users out of the member list, and `getent group` does the same on
 * Linux. Returns null when the lookup fails, so the caller refuses instead of guessing.
 */
export function unixGroupMemberNames(gid: bigint): string[] | null {
  try {
    return process.platform === 'darwin' ? darwinGroupMembers(gid) : linuxGroupMembers(gid);
  } catch {
    return null;
  }
}

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
}

function linuxGroupMembers(gid: bigint): string[] {
  const id = gid.toString();
  // name:password:gid:member,member
  const group = run('getent', ['group', id]).trim().split(':');
  if (group.length < 4 || group[2] !== id) throw new Error('group entry not found');
  const members = (group[3] ?? '').split(',').filter((name) => name !== '');
  // name:password:uid:gid:gecos:home:shell
  const primary = run('getent', ['passwd']).split('\n').flatMap((line) => {
    const fields = line.split(':');
    return fields.length > 3 && fields[3] === id ? [fields[0]!] : [];
  });
  return [...members, ...primary];
}

function darwinGroupMembers(gid: bigint): string[] {
  const id = gid.toString();
  const groupName = pairs(run('dscl', ['.', '-list', '/Groups', 'PrimaryGroupID'])).find(([, value]) => value === id)?.[0];
  if (groupName === undefined) throw new Error('group entry not found');
  const listed = membershipValues(run('dscl', ['.', '-read', `/Groups/${groupName}`]));
  const primary = pairs(run('dscl', ['.', '-list', '/Users', 'PrimaryGroupID']))
    .filter(([, value]) => value === id)
    .map(([name]) => name);
  return [...listed, ...primary];
}

/** Lines of `dscl . -list` output: a name, whitespace, then a numeric id. */
function pairs(output: string): Array<[string, string]> {
  return output.split('\n').flatMap((line) => {
    const match = /^(.+?)\s+(\d+)$/.exec(line.trim());
    return match ? [[match[1]!, match[2]!] as [string, string]] : [];
  });
}

/** The values of the `GroupMembership` attribute of `dscl . -read`; a value may continue on indented lines. */
function membershipValues(record: string): string[] {
  const lines = record.split('\n');
  const start = lines.findIndex((line) => line.startsWith('GroupMembership:'));
  if (start === -1) return [];
  const values = [lines[start]!.slice('GroupMembership:'.length)];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break;
    values.push(line);
  }
  return values.join(' ').split(/\s+/).filter((name) => name !== '');
}
