// PreToolUse guard of the effect acceptance rules: a call that a rule of .omc/effect-accept.json covers is denied, so the
// effect is performed by effect_commit through the provider (or by the owner), never by the model's own tool call. The
// rules file itself is owner-managed: a model call that writes it or the file it links to is denied, and so is a call
// that would remove or forge the journal records it relies on.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EFFECT_ACCEPT_RULES_FILE, findProtectedRule, isEffectRulesWrite, isGuardedToolName, loadEffectAcceptRules } from './effect-accept.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** A tool name that can rewrite a path, including ast_grep_replace and an MCP write tool. */
const MUTATING_TOOL = /(write|edit|replace|patch|delete|remove|move|rename|apply|append|create)/i;
/**
 * A shell command that can replace, remove or redirect content. Used only together with a protected path. These names are
 * not common words, so they count anywhere in the command. The PowerShell names move-item, rename-item and tee-object also
 * match through their verb (move, rename, tee).
 */
const WRITE_OR_REMOVE =
  /(\b(?:rm|rmdir|unlink|mv|move|ren|rename|del|erase|rd|truncate|set-content|out-file|new-item|clean|remove-item|tee|cp|touch|sed|perl|python|node|open|write|copy-item|add-content|clear-content|move-item|rename-item|tee-object)\b|>>?)/i;
/** Marks a command position in the command view (see commandView). */
const MARK = '\u0001';
/** Marks a group, a substitution or a backtick in the command view: a command position that does not end a command. */
const GROUP = '\u0002';
/**
 * The start of a command in the command view: a MARK, then optional quotes and whitespace, then the words that run the
 * next word as a command: wrappers (sudo, env, then, do, time, nohup, command, xargs), options and `NAME=value`.
 */
/** Words that run the next word as a command: wrappers. */
const WRAPPER_WORDS =
  'sudo|env|then|do|else|if|elif|while|until|!|time|nohup|command(?!\\s+-[vV]\\b)|xargs|exec|builtin|coproc|nice|ionice|setsid|stdbuf|doas|busybox';
/** Write verbs: an option argument must not swallow one, so `xargs -n 1 install` keeps `install` as the command. */
const VERB_WORDS = 'copy|install|ln|dd|rsync|find|cpi|ac|sc|ni|mi|ri|clc|rni';
const COMMAND_START = `[${MARK}${GROUP}]['"\\s${MARK}${GROUP}]*(?:(?:${WRAPPER_WORDS}|timeout\\s+\\d[\\w.]*|\\w+=\\S*|-\\S+|-[ILnPdEsaugCrtTUDhpS]\\s+(?!-|\\w+=|(?:${WRAPPER_WORDS}|${VERB_WORDS})(?![\\w-]))\\S+)\\s+)*`;
/**
 * Write verbs that are also ordinary words (copy, install, ln, dd, rsync): they count only in command position, so
 * `ls -ln .omc` or `grep install .omc/` is not a write.
 */
const COMMAND_WRITE_WORD = new RegExp(`${COMMAND_START}['"]?(?:[^\\s${MARK}${GROUP}]*\\/)?(?:copy|install|ln|dd|rsync)(?![\\w-])`, 'i');
/**
 * `find` with `-delete` removes what it matches, so it is a write when its command names the journal. Like the words above, it
 * counts only in command position: `find .omc/state -name x` without `-delete` is a read.
 */
const FIND_DELETE = new RegExp(`${COMMAND_START}find\\b[^${MARK}]*\\s-delete(?![\\w-])`, 'i');
/**
 * The short PowerShell write aliases. They count only in command position, so a bare word `ac` or `sc` in a PowerShell
 * argument or in a Bash command is not a write.
 */
const POWERSHELL_WRITE_ALIAS = new RegExp(`${COMMAND_START}(?:cpi|ac|sc|ni|mi|ri|clc|rni)\\b`, 'i');

/** A shell or PowerShell call, or `eval`, whose argument is a command: a MARK goes in front of that argument. */
const SHELL_COMMAND_ARG =
  /\b(?:eval|(?:sh|bash|zsh|dash|ksh|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?)(?:\s+-\S+)*\s+(?:-(?:[a-z]*c|command)|\/c))\s+/gi;
/** A PowerShell variable assignment target: a command follows its `=`. */
const POWERSHELL_ASSIGN = /\$[\w:]+\s*$/;
/** Characters that end a command outside quotes. */
const OPERATORS = new Set([';', '|', '&', '\r', '\n']);
/** Characters that open or close a group, a substitution or a backtick. */
const GROUPS = new Set(['(', ')', '{', '}', '`']);
/** Characters that are not plain text inside quotes. */
const SPECIAL = new Set([...OPERATORS, ...GROUPS, MARK, GROUP]);

/**
 * The command with a MARK at each command position, for the write-verb patterns. Operators inside single quotes, and inside
 * double quotes except `$(` and (in Bash) backticks, are plain text: `grep -rnE "copy|install" .omc/` has no command
 * position. A quote opened at a command position keeps its contents as a command (`"dd" ...`, `& 'ac'`, `sh -c "dd ..."`).
 * An escape character (`\` in Bash, a backtick in PowerShell) makes the next character plain. One pass: linear in length.
 * @param {string} command
 * @param {boolean} powershell
 * @returns {string}
 */
function commandView(command, powershell) {
  const text = command.replace(SHELL_COMMAND_ARG, (match) => `${match}${MARK}`);
  const escape = powershell ? '`' : '\\';
  // Open frames, innermost last: a quote, a script (a quote at a command position, read as commands), a backtick, or
  // `$(` with its parenthesis depth.
  const frames = [];
  let out = MARK;
  let atStart = true;
  let dollar = false; // the previous character was an unescaped `$`
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = frames[frames.length - 1];
    const afterDollar = dollar;
    dollar = false;
    if (top?.kind === 'script' && c === top.end) {
      frames.pop();
      out += c;
      atStart = false;
    } else if (c === escape && top?.kind !== "'") {
      const next = text[i + 1] ?? '';
      i++;
      // A line continuation joins the lines. An escaped character is plain text, so `\dd` is not a command.
      out += next === '\n' || next === '\r' ? ' ' : SPECIAL.has(next) ? '_' : next;
      atStart = false;
    } else if (top?.kind === '"') {
      if (c === '"') {
        frames.pop();
        out += c;
        atStart = false;
      } else if (c === '`' && !powershell) {
        frames.push({ kind: '`' });
        out += GROUP;
        atStart = true;
      } else if (c === '(' && afterDollar) {
        frames.push({ kind: '$(', depth: 1 });
        out += GROUP;
        atStart = true;
      } else {
        dollar = c === '$';
        out += SPECIAL.has(c) ? '_' : c;
      }
    } else if (top?.kind === "'") {
      if (c === "'") {
        frames.pop();
        out += c;
        atStart = false;
      } else {
        out += SPECIAL.has(c) ? '_' : c;
      }
    } else if (c === '"' || c === "'") {
      // A quote without its closing quote on the same line is plain text: a comment, or a here-document.
      const close = text.indexOf(c, i + 1);
      const lineEnd = text.indexOf('\n', i + 1);
      if (close === -1 || (lineEnd !== -1 && close > lineEnd)) {
        out += c;
        atStart = false;
      } else if (atStart) {
        frames.push({ kind: 'script', end: c });
        out += c + MARK;
        atStart = true;
      } else {
        frames.push({ kind: c });
        out += c;
        atStart = false;
      }
    } else if (c === '`' && !powershell) {
      if (top?.kind === '`') frames.pop();
      else frames.push({ kind: '`' });
      out += GROUP;
      atStart = true;
    } else if (c === '(' && top?.kind === '$(') {
      top.depth++;
      out += GROUP;
      atStart = true;
    } else if (c === '(' && afterDollar) {
      frames.push({ kind: '$(', depth: 1 });
      out += GROUP;
      atStart = true;
    } else if (c === ')' && top?.kind === '$(') {
      top.depth--;
      if (top.depth === 0) frames.pop();
      out += frames[frames.length - 1]?.kind === '"' ? '_' : GROUP;
      atStart = true;
    } else if (GROUPS.has(c)) {
      out += GROUP;
      atStart = true;
    } else if (OPERATORS.has(c) || c === MARK) {
      out += MARK;
      atStart = true;
    } else if (c === '=' && POWERSHELL_ASSIGN.test(out.slice(-80))) {
      out += MARK;
      atStart = true;
    } else {
      dollar = c === '$';
      out += c;
      if (!/\s/.test(c)) atStart = false;
    }
  }
  return out;
}

/** Whether a shell command has a write verb: the shared names anywhere, the others only in command position. */
function hasWriteVerb(toolName, command) {
  if (WRITE_OR_REMOVE.test(command)) return true;
  const powershell = toolName === 'PowerShell';
  const view = commandView(command, powershell);
  if (COMMAND_WRITE_WORD.test(view) || FIND_DELETE.test(view)) return true;
  return powershell && POWERSHELL_WRITE_ALIAS.test(view);
}

/** The real path when it exists, following links; undefined for a missing path or a broken link. */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isWithin(parent, path) {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether `target` is an existing directory that contains `path`; a recursive tool would reach the protected file there. */
function isDirectoryAncestor(target, path) {
  const real = canonicalPath(target);
  if (real === undefined) return false;
  try {
    if (!statSync(real).isDirectory()) return false;
  } catch {
    return false;
  }
  return isWithin(real, path);
}

function resolvedTarget(path, baseDir) {
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

/**
 * The path tokens of a shell command. A PowerShell path separates with `\`, so `\` becomes `/` before a trailing glob is
 * removed: `.omc\state\*` names the state directory.
 */
function shellTokens(command) {
  return command
    .split(/[\s'"`;&|()<>]+/)
    .filter(Boolean)
    .map((token) => token.replace(/\\/g, '/').replace(/\/\*+$/, '').replace(/\/+$/, ''));
}

/**
 * A prefix that names the operand of a command: `of=` (dd), `--option=` (GNU), `-Name:` (PowerShell). `--exclude...=` is
 * left out: it names what a recursive read skips, not a write target.
 */
const OPERAND_PREFIX = /^(?:of=|--(?!exclude)[\w-]+=|-[A-Za-z][\w-]*:)/;

/** `git clean` with force and directories or ignored files, aimed at the whole working tree rather than a named path. */
function isDirectoryWideCleanup(command) {
  const tokens = shellTokens(command);
  if (tokens[0] !== 'git' || tokens[1] !== 'clean') return false;
  let force = false;
  let directories = false;
  let ignored = false;
  let namedPath = false;
  for (const token of tokens.slice(2)) {
    if (token.startsWith('-')) {
      if (token.includes('f') || token === '--force') force = true;
      if (token.includes('d')) directories = true;
      if (token.includes('x')) ignored = true;
    } else if (token !== '.' && token !== './') {
      namedPath = true;
    }
  }
  return force && (directories || ignored) && !namedPath;
}

/** Whether a destructive command names the journal directory, one of its ancestors, or a record/permission below it. */
function mentionsJournal(command, effectsDir, baseDir) {
  const effects = resolve(effectsDir);
  const stateDir = dirname(effects);
  const roots = new Set([resolve(dirname(stateDir)), stateDir, effects]);
  for (const token of shellTokens(command)) {
    const target = resolve(baseDir, token.replace(OPERAND_PREFIX, ''));
    if (roots.has(target) || isWithin(effects, target)) return true;
  }
  return false;
}

/** Whether a call can rewrite a path; a dry-run preview cannot. */
function isMutating(toolName, input) {
  if (WRITE_TOOLS.has(toolName)) return true;
  if (input.dryRun === true || !MUTATING_TOOL.test(toolName)) return false;
  if (toolName.startsWith('mcp__')) {
    // An MCP name such as mcp__calendar__create is not a file write unless it names a path or asks for a dry run.
    return ['file_path', 'notebook_path', 'path', 'target', 'file'].some((field) => typeof input[field] === 'string') || typeof input.dryRun === 'boolean';
  }
  return true;
}

/** Whether the tool can rewrite JSON: ast_grep_replace is limited to its language; other file tools are not. */
function affectsJson(toolName, input) {
  return toolName !== 'ast_grep_replace' || input.language === 'json';
}

/** The paths a mutating call can rewrite, or [] for a read-only tool. No path means the tool's working-directory default. */
function mutationTargets(toolName, input, baseDir) {
  if (!isMutating(toolName, input)) return [];
  const fields = ['file_path', 'notebook_path', 'path', 'target', 'file'].filter((field) => typeof input[field] === 'string');
  if (fields.length > 0) return fields.map((field) => input[field]);
  // Only a recursive file tool (ast_grep_replace, or one that declares dryRun) defaults to the working directory.
  // TaskCreate or TodoWrite also match a mutating verb but never touch project files.
  if (toolName === 'ast_grep_replace' || typeof input.dryRun === 'boolean') return [baseDir];
  return [];
}

/**
 * The denial for a write to the effect journal, where a forged terminal record would be replayed without the provider.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} effectsDir
 * @param {string} baseDir
 * @returns {string | undefined}
 */
function journalWriteReason(toolName, toolInput, effectsDir, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    const effectsReal = canonicalPath(effectsDir) ?? effectsDir;
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      const atRoot = target === effectsReal && affectsJson(toolName, input);
      const ancestor = isDirectoryAncestor(target, effectsReal) && affectsJson(toolName, input);
      if (isWithin(effectsReal, target) || atRoot || ancestor) {
        return `[EFFECT GUARD] ${toolName} writes an effect journal record under ${effectsDir}. The journal is written only by effect_commit; a model-written receipt would be replayed without the provider.`;
      }
    }
    return undefined;
  }
  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string') {
    if (mentionsJournal(input.command, effectsDir, baseDir) && hasWriteVerb(toolName, input.command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove an effect journal record under ${effectsDir}. Only effect_commit writes the journal.`;
    }
  }
  return undefined;
}

/**
 * The denial for a write to the real target of a symlinked rules file. The basename check covers the link; this covers
 * the file it points at, which would otherwise let a model empty the policy through the target's own name.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} rulesPath
 * @param {string} baseDir
 * @returns {string | undefined}
 */
function policyTargetReason(toolName, toolInput, rulesPath, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesReal = canonicalPath(rulesPath) ?? resolve(rulesPath);
  const targetName = basename(rulesReal).toLowerCase();
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      if (target === rulesReal || (isDirectoryAncestor(target, rulesReal) && affectsJson(toolName, input))) {
        return `[EFFECT GUARD] ${toolName} writes the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed: only the owner edits it.`;
      }
    }
    return undefined;
  }
  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string' && targetName !== EFFECT_ACCEPT_RULES_FILE) {
    if (input.command.toLowerCase().includes(targetName) && hasWriteVerb(toolName, input.command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed.`;
    }
  }
  return undefined;
}

/**
 * The denial for a call the rules file covers, or undefined when the call may run. A guarded call while the rules file
 * cannot be read is denied: a policy that cannot be read must not be mistaken for a policy that does not exist.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} omcRoot the .omc root, where the rules file and state live
 * @param {string} baseDir the project directory that relative write paths resolve against
 * @returns {{ reason: string } | undefined}
 */
export function evaluateEffectGuard(toolName, toolInput, omcRoot, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesPath = join(omcRoot, EFFECT_ACCEPT_RULES_FILE);
  const targetWrite = policyTargetReason(toolName, toolInput, rulesPath, baseDir);
  if (targetWrite) return { reason: targetWrite };
  if (isEffectRulesWrite(toolName, toolInput)) {
    return {
      reason:
        `[EFFECT GUARD] ${toolName} writes ${EFFECT_ACCEPT_RULES_FILE} or its directory. The effect rules file is owner-managed: ` +
        'only the owner edits it, so the model cannot remove the guard it applies.',
    };
  }
  const journalWrite = journalWriteReason(toolName, toolInput, join(omcRoot, 'state', 'effects'), baseDir);
  if (journalWrite) return { reason: journalWrite };
  if (
    SHELL_TOOLS.has(toolName) &&
    typeof input.command === 'string' &&
    isDirectoryWideCleanup(input.command) &&
    (existsSync(rulesPath) || existsSync(join(omcRoot, 'state', 'effects')))
  ) {
    return {
      reason:
        `[EFFECT GUARD] this ${toolName} call cleans the whole working tree, which would remove ${EFFECT_ACCEPT_RULES_FILE} ` +
        'or the effect journal. Run it with an explicit path that does not contain owner-managed effect state.',
    };
  }
  if (!isGuardedToolName(toolName)) return undefined;
  const loaded = loadEffectAcceptRules(rulesPath);
  if (loaded.error) {
    return {
      reason:
        `[EFFECT GUARD] the effect rules file is invalid: ${loaded.error}. ` +
        `The ${toolName} call was not run; the owner must fix or remove ${EFFECT_ACCEPT_RULES_FILE}.`,
    };
  }
  const rule = findProtectedRule(loaded.rules, toolName, toolInput);
  if (!rule) return undefined;
  return {
    reason:
      `[EFFECT GUARD] this ${toolName} call performs the protected effect kind "${rule.effect_kind}". ` +
      'Do not run it directly: call effect_commit with effect_kind, a unique effect_id and args, so the provider ' +
      'checks its policy and the journal records the receipt. effect_commit needs OMC_EFFECT_ACCEPT=1.',
  };
}