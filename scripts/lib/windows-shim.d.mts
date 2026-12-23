export interface CommandInvocation {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

export interface CommandInvocationOptions {
  platform?: NodeJS.Platform;
  comspec?: string;
}

/** The package bin script a .cmd or .bat shim starts, or null. A shim can name other files (node.exe), so every target is tried. */
export function binScriptOf(shim: string): string | null;

/**
 * How spawn starts a program with its arguments on this platform. Throws, before anything starts, when a .cmd or .bat path or
 * argument holds a character cmd.exe would read.
 */
export function commandInvocation(program: string, args: string[], options?: CommandInvocationOptions): CommandInvocation;

/** The .cmd or .bat shim that a command resolves to on Windows, or null. */
export function windowsShimOf(command: string, env?: NodeJS.ProcessEnv): string | null;

/** A program a bare command names on PATH: a native .exe (`script` is null), or a .cmd or .bat with its package bin script. */
export interface WindowsCommand {
  file: string;
  script: string | null;
}

/** The program a bare command names on PATH, folder by folder; null when nothing matches. */
export function windowsCommandOf(name: string, env?: NodeJS.ProcessEnv): WindowsCommand | null;
