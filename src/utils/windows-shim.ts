import { existsSync } from 'fs';
import { delimiter, dirname, join } from 'path';

/**
 * npm writes a `.cmd` shim next to each global command on Windows. Node 20.12+ does not start a `.cmd` or `.bat` file
 * without cmd.exe, and a shell would let the arguments inject commands. So the script a shim runs is started under
 * process.execPath instead, which needs no shell.
 */

/**
 * The .cmd or .bat shim that a command resolves to on Windows, or null. A bare name is looked up in PATH; a command that
 * already names a .cmd or .bat file is that shim when it exists.
 */
export function windowsShimOf(command: string, env: NodeJS.ProcessEnv): string | null {
  const shimName = /\.(cmd|bat)$/i.test(command);
  if (/[\\/]/.test(command)) return shimName && existsSync(command) ? command : null;
  const names = shimName ? [command] : [`${command}.cmd`, `${command}.bat`];
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of pathValue.split(delimiter)) {
    if (dir === '') continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The node script that a global npm package runs, beside its shim: `<shim folder>/node_modules/<packagePath>`. Null when
 * the script is not there.
 */
export function npmShimScript(shim: string, packagePath: string[], exists: (path: string) => boolean = existsSync): string | null {
  const script = join(dirname(shim), 'node_modules', ...packagePath);
  return exists(script) ? script : null;
}

/**
 * npm's npx-cli.js, which runs under the node that runs the caller: a standard Node install keeps node.exe next to npm.
 * Null when it is not there.
 */
export function npxCliScript(execPath: string = process.execPath, exists: (path: string) => boolean = existsSync): string | null {
  const cli = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return exists(cli) ? cli : null;
}
