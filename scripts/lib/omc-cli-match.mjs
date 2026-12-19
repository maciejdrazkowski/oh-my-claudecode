/**
 * Matching of an `omc` CLI command line against a subcommand pattern. Shared by the hooks that let a subcommand through by its
 * text (pre-tool-enforcer.mjs) or that react to one after it ran (post-tool-verifier.mjs).
 */

// A bootstrap/exit bypass must apply to one indivisible command only. Reject shell
// chaining/expansion so a recognized token cannot smuggle other commands past the guard
// (e.g. `omc ultragoal checkpoint ... && npm test`). See PR review on #3465.
//
// `quotedArgs` is for a writer that only needs one shell command and takes free text in quoted arguments
// (e.g. `--evidence`). The quoted text is data to the shell, so it may hold `; & |`, a newline or a backtick.
export function isSingleShellCommand(command, { quotedArgs = false } = {}) {
  if (typeof command !== 'string' || command.trim().length === 0) return false;
  return quotedArgs
    ? !hasUnquotedShellSyntax(command)
    : !/[\n\r;&|`]|\$\(|<\(|>\(/.test(command);
}

// Scans a command the way a POSIX shell reads its quotes: single quotes are literal, `$'...'` (ANSI-C) and double
// quotes honour a backslash escape, and a double quote still runs `$(` and backticks. Returns true when an unquoted
// `; & | \n \r`, a backtick, `$(`, `<(` or `>(` appears, or when a double-quoted span holds a backtick or `$(`, or when a
// quote is never closed.
function hasUnquotedShellSyntax(command) {
  let state = ''; // '' unquoted, "'" single, '"' double, 'ansi' for $'...'
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (state === "'") {
      if (ch === "'") state = '';
      continue;
    }
    if (ch === '\\') {
      i += 1; // the escaped character is not syntax
      continue;
    }
    if (state === 'ansi') {
      if (ch === "'") state = '';
      continue;
    }
    if (state === '"') {
      if (ch === '"') state = '';
      else if (ch === '`' || (ch === '$' && next === '(')) return true;
      continue;
    }
    if (ch === '$' && next === "'") {
      state = 'ansi';
      i += 1;
    } else if (ch === '$' && next === '"') {
      state = '"';
      i += 1;
    } else if (ch === "'" || ch === '"') {
      state = ch;
    } else if (/[\n\r;&|`]/.test(ch) || ((ch === '$' || ch === '<' || ch === '>') && next === '(')) {
      return true;
    }
  }
  return state !== '';
}

const OMC_CLI_PREFIX_PATTERN = /^(?:(?:node|nodejs)\s+(?:"[^"\n]*[/\\]oh-my-claudecode\.js"|'[^'\n]*[/\\]oh-my-claudecode\.js'|[^\s;|&`]*[/\\]oh-my-claudecode\.js)|(?:omc|oh-my-claudecode|oh-my-claudecode\.js|gjc))\s+/;

export function matchesOmcCliSubcommand(command, subcommandPattern, options) {
  if (!isSingleShellCommand(command, options)) return false;
  const commandArgs = command.trim().replace(OMC_CLI_PREFIX_PATTERN, '');
  return commandArgs !== command.trim() && subcommandPattern.test(commandArgs);
}
