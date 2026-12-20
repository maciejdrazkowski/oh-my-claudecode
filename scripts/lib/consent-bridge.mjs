// omc-lokalne: bridge from a blocking PreToolUse guard to the owner consent module, a Python file kept next to the owner's own hooks.
//
// A guard that has decided to refuse a call asks here first. When the owner consented to exactly this call (the word "zgoda" in a
// message the owner typed; the module judges that from the session transcript), the call passes once. Otherwise the refusal
// stands and the text of the module, a request to ask the owner, is appended to it. The module does all the judging; this file
// only carries the question to it in a child process with a time limit.
//
// A missing module, a missing interpreter, an error, a time out and an answer that is not exactly { "allowed": true } all mean no
// consent and no text: the guard refuses as it did before this file existed.
//
// Settings (all optional). The directory and the interpreter decide whether a call passes, so they are read only from the "env" block
// of the settings file of the user (<Claude config dir>/settings.json, the file the module reads its own switches from), never from
// the environment of the hook process: the assistant can start a session of its own with variables of its choice, but it cannot put a
// value into that file without the owner's consent. A missing or broken file, or a missing name, means the default.
//   OMC_OWNER_CONSENT_DIR         directory that holds owner_consent.py (default: <Claude config dir>/hooks)
//   OMC_OWNER_CONSENT_PYTHON      interpreter, one program name or path (default: python3, and python on Windows)
// The time limit can only end in a refusal, so it is read from the environment of the hook process:
//   OMC_OWNER_CONSENT_TIMEOUT_MS  time limit of the child process, 500-30000 (default 5000)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getClaudeConfigDir } from './config-dir.mjs';

const MODULE_FILE = 'owner_consent.py';
const DEFAULT_TIMEOUT_MS = 5000;
const SETTINGS_MAX_BYTES = 1024 * 1024;
const NO_CONSENT = Object.freeze({ allowed: false, text: '' });

// The program of the child: one JSON request on stdin, one JSON answer on stdout. Isolated mode (-I) keeps the working directory and
// the user site out of the import path; the module directory is the only argument and comes first on the path.
const CHILD_PROGRAM = [
  'import json, sys',
  'sys.path.insert(0, sys.argv[1])',
  'import owner_consent',
  'req = json.load(sys.stdin)',
  'ok, text = owner_consent.consent_or_deny(req["session_id"], req["hook"], req["tool_name"], req["tool_input"], req["summary"], agent_id=req.get("agent_id"), transcript_path=req.get("transcript_path"), scope=req.get("scope"))',
  'json.dump({"allowed": ok is True, "text": text if isinstance(text, str) else ""}, sys.stdout)',
].join('\n');

function timeoutMs(env) {
  const value = Number(env.OMC_OWNER_CONSENT_TIMEOUT_MS);
  return Number.isInteger(value) && value >= 500 && value <= 30000 ? value : DEFAULT_TIMEOUT_MS;
}

// The value of a name in the "env" block of the settings file of the user, as the module reads it (a string, a number or a boolean
// becomes a string), else ''. The environment of the hook process is never looked at.
function settingsEnv(name) {
  try {
    const path = join(getClaudeConfigDir(), 'settings.json');
    if (statSync(path).size > SETTINGS_MAX_BYTES) return '';
    const env = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')).env;
    const value = env?.[name];
    return ['string', 'number', 'boolean'].includes(typeof value) ? String(value).trim() : '';
  } catch {
    return '';
  }
}

// The request is plain ASCII JSON, so the encoding of the stdin of the interpreter (a code page on Windows) cannot change a key.
const asciiJson = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

// request: { hook, toolName, toolInput, summary, data, scope }. hook names the guard in the records of the module, toolInput is what a
// consent is bound to (the module hashes it with the tool name), summary says in one line what was stopped, data is the hook input,
// scope (optional JSON) is what the verdict of the guard rests on besides the call: a consent given for one scope does not pass another.
// Returns { allowed, text }: allowed true means the owner consented to exactly this call and the consent is used up; otherwise
// text (may be empty) goes to the end of the refusal.
export function ownerConsentOrDeny({ hook, toolName, toolInput, summary, data, scope }) {
  try {
    const env = process.env;
    const sessionId = data?.session_id ?? data?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return NO_CONSENT;
    const moduleDir = settingsEnv('OMC_OWNER_CONSENT_DIR') || join(getClaudeConfigDir(), 'hooks');
    if (!existsSync(join(moduleDir, MODULE_FILE))) return NO_CONSENT;
    const python = settingsEnv('OMC_OWNER_CONSENT_PYTHON') || (process.platform === 'win32' ? 'python' : 'python3');
    const agentId = data?.agent_id ?? data?.agentId;
    const transcriptPath = data?.transcript_path ?? data?.transcriptPath;
    const result = spawnSync(python, ['-I', '-c', CHILD_PROGRAM, moduleDir], {
      input: asciiJson({
        session_id: sessionId,
        hook,
        tool_name: toolName,
        tool_input: toolInput,
        summary,
        scope: scope ?? null,
        agent_id: typeof agentId === 'string' ? agentId : null,
        transcript_path: typeof transcriptPath === 'string' ? transcriptPath : null,
      }),
      encoding: 'utf8',
      timeout: timeoutMs(env),
      killSignal: 'SIGKILL',
      maxBuffer: 1 << 20,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return NO_CONSENT;
    const answer = JSON.parse(result.stdout);
    if (answer?.allowed === true) return { allowed: true, text: '' };
    return typeof answer?.text === 'string' ? { allowed: false, text: answer.text } : NO_CONSENT;
  } catch {
    return NO_CONSENT;
  }
}
