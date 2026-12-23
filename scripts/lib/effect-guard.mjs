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
/**
 * The start of a command: the beginning, after an operator, after a PowerShell `$name =`, then an optional quote and any
 * `sudo` or `env` wrapper with its options.
 */
const COMMAND_START = /(?:^|[;|&(){}\r\n]|\$[\w:]+\s*=)\s*['"]?(?:(?:sudo|env)(?:\s+-\S+|\s+\w+=\S+)*\s+)*/.source;
/**
 * Write verbs that are also ordinary words (copy, install, ln, dd, rsync): they count only in command position, so
 * `ls -ln .omc` or `grep install .omc/` is not a write.
 */
const COMMAND_WRITE_WORD = new RegExp(`${COMMAND_START}(?:copy|install|ln|dd|rsync)(?![\\w-])`, 'i');
/**
 * `find` with `-delete` removes what it matches, so it is a write when its command names the journal. Like the words above, it
 * counts only in command position: `find .omc/state -name x` without `-delete` is a read.
 */
const FIND_DELETE = new RegExp(`${COMMAND_START}find\\b[^;|&\\r\\n]*\\s-delete(?![\\w-])`, 'i');
/**
 * The short PowerShell write aliases. They count only in command position, so a bare word `ac` or `sc` in a PowerShell
 * argument or in a Bash command is not a write.
 */
const POWERSHELL_WRITE_ALIAS = new RegExp(`${COMMAND_START}(?:cpi|ac|sc|ni|mi|ri|clc|rni)\\b`, 'i');

/**
 * The read commands. A pipeline of them with plain words cannot write, so a call that names the effect journal may run only
 * when every stage is one of these: a redirection, a substitution, a variable, a separator or a group makes it not a read.
 */
const POSIX_READS = new Set(['cat', 'ls', 'head', 'tail', 'wc', 'grep', 'rg', 'jq', 'stat']);
/** The PowerShell read cmdlets. Their names are case-insensitive. */
const POWERSHELL_READS = new Set(['get-content', 'get-childitem', 'select-string']);
const READ_LIST = 'cat, ls, head, tail, wc, grep, rg, jq, stat, Get-Content, Get-ChildItem, Select-String';
/** The characters that make a call not a plain read, outside single quotes (a backtick and `$` also in double quotes). */
const NOT_PLAIN = new Map([
  ['$', 'a variable'],
  ['`', 'a substitution'],
  [';', 'a separator'],
  ['&', 'a separator'],
  ['<', 'a redirection'],
  ['>', 'a redirection'],
  ['(', 'a group'],
  [')', 'a group'],
  ['{', 'a group'],
  ['}', 'a group'],
  ['@', 'a splat'],
  ['\\', 'a backslash escape'],
]);
/** PowerShell reads U+2018 to U+201F as quotes, so a shell cannot tell where a word ends: such a call is not plain. */
const TYPOGRAPHIC_QUOTE = /[\u2018-\u201f]/;
/** A glob character: the word may expand to any name the pattern matches. */
const GLOB = /[*?[]/;
/** Words that change the working directory, after which a relative word names another place. */
const CHANGE_DIRECTORY = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'push-location', 'pop-location', 'sl']);
/** The journal directory name, as a path segment: `effects/release/...` after a `cd` into the state directory. */
const JOURNAL_SEGMENT = /(?:^effects\/|\/effects(?:\/|$))/i;

/** Whether a word names a read command, for the shell (case-sensitive) or PowerShell (case-insensitive). */
function isReadName(name, powershell) {
  if (POSIX_READS.has(name)) return true;
  if (!powershell) return false;
  const lower = name.toLowerCase();
  return POSIX_READS.has(lower) || POWERSHELL_READS.has(lower);
}

/**
 * The denial reason for an `rg` call that could run a program or take an option from a glob, or undefined. `--pre` and
 * `--hostname-bin` run a program. A glob whose literal part is empty or starts with `-` may expand to a file named like an
 * option (a model can create such a file), so it is not read as a path.
 * @param {{ text: string }[]} args
 * @returns {string | undefined}
 */
function rgOptionReason(args) {
  for (const { text } of args) {
    if (/^--(?:pre|hostname-bin)/.test(text)) return `rg ${text} runs a program`;
    if (GLOB.test(text)) {
      const literal = text.slice(0, text.search(GLOB));
      if (literal === '' || literal.startsWith('-')) return 'rg takes a glob that may expand to an option';
    }
  }
  return undefined;
}

/**
 * Why a shell call is not a plain read, or undefined when it is one: a pipeline of read commands whose words are plain.
 * Quotes are read as the shell reads them: single quotes hold anything; double quotes hold no variable, substitution or
 * (Bash) backslash. A quoted command name, an unclosed quote, a line break, a typographic quote, `||` and an empty stage
 * are not plain. A PowerShell path keeps its backslashes; a Bash backslash is an escape and is not plain.
 * @param {string} command
 * @param {boolean} powershell
 * @returns {string | undefined}
 */
function plainReadReason(command, powershell) {
  if (/[\r\n]/.test(command)) return 'it spans several lines';
  if (TYPOGRAPHIC_QUOTE.test(command)) return 'it has a typographic quote';
  const stages = [];
  let stage = [];
  let word = null;
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) {
        quote = '';
      } else if (quote === '"' && (c === '$' || c === '`' || (!powershell && c === '\\'))) {
        return `it has ${NOT_PLAIN.get(c)} in double quotes`;
      } else {
        word.text += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      word ??= { text: '', quoted: false };
      word.quoted = true;
    } else if (c === ' ' || c === '\t') {
      if (word) stage.push(word);
      word = null;
    } else if (c === '|') {
      if (command[i + 1] === '|') return 'it has a separator, ||';
      if (word) stage.push(word);
      word = null;
      if (stage.length === 0) return 'a pipeline stage is empty';
      stages.push(stage);
      stage = [];
    } else if (NOT_PLAIN.has(c) && (c !== '\\' || !powershell)) {
      return `it has ${NOT_PLAIN.get(c)}`;
    } else {
      word ??= { text: '', quoted: false };
      word.text += c;
    }
  }
  if (quote) return 'a quote is not closed';
  if (word) stage.push(word);
  if (stage.length === 0) return 'a pipeline stage is empty';
  stages.push(stage);
  for (const [name, ...args] of stages) {
    if (name.quoted || !isReadName(name.text, powershell)) return `"${name.text}" is not a read command`;
    if (name.text.toLowerCase() === 'rg') {
      const reason = rgOptionReason(args);
      if (reason) return reason;
    }
  }
  return undefined;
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

/**
 * Whether a shell command names the effect journal, and so may run only as a plain read. It names the journal when a word is
 * the journal directory or lies under it, when a glob's directory is related to it (it can match a record or hold the
 * journal), or when a word has a journal path segment. A `cd` into the state tree, or a `cd` with a variable, can make a
 * later relative word the journal, so it names the journal too. The state directory alone does not: `install.sh --dir
 * .omc/state` is not a journal call.
 * @param {string} command
 * @param {string} effectsDir
 * @param {string} baseDir
 * @returns {boolean}
 */
function namesJournal(command, effectsDir, baseDir) {
  const effects = resolve(effectsDir);
  const omcRoot = dirname(dirname(effects));
  const base = resolve(baseDir);
  let changesDirectory = false;
  let reachesOmc = false;
  let dynamic = false;
  for (const raw of shellTokens(command)) {
    const token = raw.replace(OPERAND_PREFIX, '');
    if (CHANGE_DIRECTORY.has(token.toLowerCase())) changesDirectory = true;
    if (token.includes('$')) dynamic = true;
    if (JOURNAL_SEGMENT.test(token)) return true;
    if (GLOB.test(token)) {
      const literal = token.slice(0, token.search(GLOB));
      const dir = literal.includes('/') ? literal.slice(0, literal.lastIndexOf('/')) : '';
      if (dir !== '') {
        const real = resolve(baseDir, dir);
        if (real !== base && (real === effects || isWithin(real, effects) || isWithin(effects, real))) return true;
      }
      continue;
    }
    const target = resolve(baseDir, token);
    if (target === effects || isWithin(effects, target)) return true;
    if (target === omcRoot || isWithin(omcRoot, target)) reachesOmc = true;
  }
  return changesDirectory && (reachesOmc || dynamic);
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
    const command = input.command;
    const powershell = toolName === 'PowerShell';
    // Undefined when the call is a plain read pipeline: such a call cannot write, whatever path it names.
    const notRead = plainReadReason(command, powershell);
    if (namesJournal(command, effectsDir, baseDir)) {
      if (notRead === undefined) return undefined;
      return (
        `[EFFECT GUARD] this ${toolName} call names the effect journal under ${effectsDir} and is not a plain read (${notRead}). ` +
        `Only a pipeline of read commands (${READ_LIST}) with plain words may name the journal. Only effect_commit writes the journal.`
      );
    }
    if (notRead !== undefined && mentionsJournal(command, effectsDir, baseDir) && hasWriteVerb(toolName, command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove an effect journal record under ${effectsDir}. Only effect_commit writes the journal.`;
    }
  }
  return undefined;
}

/** Whether a shell command has a write verb: the shared names anywhere, the others only in command position. */
function hasWriteVerb(toolName, command) {
  if (WRITE_OR_REMOVE.test(command) || COMMAND_WRITE_WORD.test(command) || FIND_DELETE.test(command)) return true;
  return toolName === 'PowerShell' && POWERSHELL_WRITE_ALIAS.test(command);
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
