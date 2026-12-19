/**
 * Token Redaction Utility
 *
 * Masks sensitive tokens in strings to prevent exposure in logs, error messages,
 * and persisted state. Covers Slack, Telegram, and generic Bearer/Bot tokens.
 *
 * @see https://github.com/Yeachan-Heo/oh-my-claudecode/issues/1162
 */

// Bearer and Bot values. The log redactor masks them, but the words also occur in prose ("Robot arm", "bearer
// token"), so containsCredentialShape leaves these two rules out.
const AUTHORIZATION_RULES: ReadonlyArray<readonly [pattern: RegExp, replacement: string]> = [
  [/(Bearer\s+)\S+/gi, '$1****'],
  [/(Bot\s+)\S+/gi, '$1****'],
];

// The regex rules, in the order they run, each with its replacement: the captured head stays visible and the
// rest of the match becomes ****.
const TOKEN_RULES: ReadonlyArray<readonly [pattern: RegExp, replacement: string]> = [
  // Slack tokens: xoxb-..., xapp-..., xoxp-..., xoxa-...
  [/\b(xox[bpae]-)[A-Za-z0-9-]+/g, '$1****'],
  [/\b(xapp-)[A-Za-z0-9-]+/g, '$1****'],
  // Telegram bot tokens in URL paths: /bot123456:ABC.../
  [/\/bot(\d+):[A-Za-z0-9_-]+/g, '/bot$1:****'],
  // Telegram bot tokens standalone: 123456789:AAHfoo-bar_Baz
  [/\b(\d{8,12}):[A-Za-z0-9_-]{20,}\b/g, '$1:****'],
  // Bearer/Bot authorization values in error strings
  ...AUTHORIZATION_RULES,
  // Anthropic API keys: sk-ant-api...
  [/\b(sk-ant-api)[A-Za-z0-9_-]+/g, '$1****'],
  // GitHub tokens: ghp_, gho_, ghs_, github_pat_
  [/\b(ghp_)[A-Za-z0-9]+/g, '$1****'],
  [/\b(gho_)[A-Za-z0-9]+/g, '$1****'],
  [/\b(ghs_)[A-Za-z0-9]+/g, '$1****'],
  [/\b(github_pat_)[A-Za-z0-9_]+/g, '$1****'],
  // AWS access key IDs: AKIA... and the temporary ASIA...
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '$1****'],
];

const MASK = '****';

/** Whether the opt-in key-shape redaction is on: OMC_REDACT_KEY_SHAPES is exactly `1`. */
export function keyShapesEnabled(): boolean {
  return process.env.OMC_REDACT_KEY_SHAPES === '1';
}

/** A part of the input that is replaced by a mask: [start, end) in the characters of the original input. */
type MaskRange = [start: number, end: number, mask: string];

/**
 * Redact sensitive tokens from a string.
 *
 * Patterns masked:
 * - Slack bot tokens: xoxb-...
 * - Slack app tokens: xapp-...
 * - Slack user/workspace tokens: xoxp-..., xoxa-...
 * - Telegram bot tokens in URL paths: /bot123456:ABC.../method
 * - Telegram bot tokens standalone: 123456789:AAF-abc123...
 * - Bearer and Bot authorization values
 * - With OMC_REDACT_KEY_SHAPES=1 (opt-in): key shapes and NAME=value assignments
 *   (see keyShapeRanges). `options.keyShapes` sets it for one call (true or false) instead of the switch.
 *
 * Without the switch the regex rules run one after the other on the text, as they always did. With it, the
 * rules and the key-shape scan all look at the ORIGINAL text: a rule that has masked a part of it cannot
 * take the name, the quote or the separator of an assignment away from the scan (`ghp_PASSWORD=canary` is
 * an assignment whatever the `ghp_` rule does to its name). Every range they find is masked in one pass.
 */
export function redactTokens(input: string, options: { keyShapes?: boolean } = {}): string {
  if (!(options.keyShapes ?? keyShapesEnabled())) {
    return TOKEN_RULES.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), input);
  }
  const ranges: MaskRange[] = [];
  // The rules run one after the other, each on what the one before left, as without the switch. The text
  // keeps its length (a masked part becomes `*` characters, which no rule treats differently from ****), so
  // the position of every match is a position in the original input.
  let text = input;
  for (const [pattern, replacement] of TOKEN_RULES) {
    text = text.replace(pattern, (match: string, head: string, offset: number) => {
      const kept = replacement.replace('$1', () => head).length - MASK.length; // what stays visible of the match
      ranges.push([offset + kept, offset + match.length, MASK]);
      return match.slice(0, kept) + '*'.repeat(match.length - kept);
    });
  }
  for (const range of keyShapeRanges(input)) ranges.push(range);
  return applyMasks(input, ranges);
}

/**
 * Whether `input` holds a credential shape that is unlikely in code and docs. The artifact publish gate uses this
 * rather than redactTokens: the key-shape scan also masks the value of any NAME: value or NAME=value whose name
 * contains KEY or PASS, so minified code (`{key:null}`) and prose (`Key: value`) would be refused. The shapes here
 * are the prefixed tokens (the Slack, Telegram, GitHub, Anthropic and AWS rules), the key prefixes (GATE_KEY_PREFIXES),
 * JWTs, the Authorization Bearer and Bot headers, and an assignment whose name contains a credential word (the same
 * names as the log scan, see keyShapeRanges) and whose value is a credential (see isCredentialValue; the password
 * words PASSWORD, PASSWD, PWD, CREDENTIALS and SECRET accept shorter values with symbols). The Bearer and
 * Bot rules of the log scan are left out of the first group (see AUTHORIZATION_RULES).
 */
export function containsCredentialShape(input: string): boolean {
  if (CREDENTIAL_SHAPE_RULES.some(([pattern]) => input.search(pattern) !== -1)) return true;
  if (GATE_AUTHORIZATION_PATTERNS.some((pattern) => pattern.test(input))) return true;
  if (hasPrefixedKey(input) || hasJwt(input)) return true;
  const values: AssignedValue[] = [];
  keyShapeRanges(input, values);
  return values.some((value) => isCredentialValue(input, value));
}

/** The value of one NAME=value or NAME: value: where it starts and ends, and whether NAME is a password word. */
interface AssignedValue {
  start: number;
  end: number;
  strong: boolean;
}

// The names whose values are checked with isStrongCredentialValue: password words, which are often short or have symbols.
const STRONG_CREDENTIAL_NAME = /PASSWORD|PASSWD|PWD|CREDENTIALS|SECRET/i;

const CREDENTIAL_SHAPE_RULES = TOKEN_RULES.filter((rule) => !AUTHORIZATION_RULES.includes(rule));

// Authorization headers. Bearer is also caught without the header, but only with a long value, so that prose such
// as "use a bearer token" stays publishable.
const GATE_AUTHORIZATION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bAuthorization:\s*(?:Bearer|Bot)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/i,
];

// A value of a key, token or pass name is a credential when it has at least 16 characters of the value class with a
// digit and a letter. A placeholder such as `your-api-key-here` has no digit and is published. The scan is capped at
// 256 characters per value, so the total cost stays linear in the input.
const CREDENTIAL_VALUE = /[A-Za-z0-9_+/=.-]{0,256}/y;

function isCredentialValue(input: string, { start, end, strong }: AssignedValue): boolean {
  if (strong) return isStrongCredentialValue(input.slice(start, end));
  CREDENTIAL_VALUE.lastIndex = start;
  const value = CREDENTIAL_VALUE.exec(input)?.[0] ?? '';
  return value.length >= 16 && /\d/.test(value) && /[A-Za-z]/.test(value);
}

// A value of a password word is a credential from six characters, unless it is code or a reference: a call, an index,
// a template, a placeholder such as `your-password`, or a dotted name such as `process.env.DB_PASSWORD`.
function isStrongCredentialValue(value: string): boolean {
  return value.length >= 6 && !/[([{<$`]/.test(value) && !/^your/i.test(value) && !/^[A-Za-z_]\w*(\.\w+)+$/.test(value);
}

/** Whether a key with one of GATE_KEY_PREFIXES starts at a word boundary and is long enough (see keyShapeRanges). */
function hasPrefixedKey(input: string): boolean {
  const n = input.length;
  for (let i = 0; i < n; i++) {
    if (i > 0 && isWordChar(input.charCodeAt(i - 1))) continue; // not a word boundary (\b)
    for (const [prefix, minLength] of GATE_KEY_PREFIXES) {
      if (!input.startsWith(prefix, i)) continue;
      let j = i + prefix.length;
      while (j < n && isTokenChar(input.charCodeAt(j))) j++;
      if (j - (i + prefix.length) >= minLength) return true;
      break; // at most one prefix can match at a position
    }
  }
  return false;
}

/** Whether `input` holds a JWT: three base64url segments, the first starting with eyJ (see keyShapeRanges). */
function hasJwt(input: string): boolean {
  const n = input.length;
  let skipUntil = 0; // a start inside a run that was already read ends the same run and fails the same way
  for (let i = 0; i < n; i++) {
    if (i < skipUntil || (i > 0 && isWordChar(input.charCodeAt(i - 1))) || !input.startsWith('eyJ', i)) continue;
    let j = i + 3;
    while (j < n && isTokenChar(input.charCodeAt(j))) j++;
    skipUntil = j;
    if (j - i < 11 || input[j] !== '.') continue;
    let k = j + 1;
    while (k < n && isTokenChar(input.charCodeAt(k))) k++;
    if (k - (j + 1) < 8 || input[k] !== '.') continue;
    let m = k + 1;
    while (m < n && isTokenChar(input.charCodeAt(m))) m++;
    if (m - (k + 1) >= 8) return true;
  }
  return false;
}

/**
 * The first `max` characters of `text` for a log line or an error message.
 *
 * With OMC_REDACT_KEY_SHAPES=1 the whole text is redacted before it is cut, so a key that starts shortly
 * before the cut cannot leave a fragment that is too short to be recognized. Without the switch the
 * text is cut first, and the caller's own redaction masks what is left, so the output does not change.
 *
 * `finish` is a transformation of the text that the caller applies before it logs it and that adds syntax the
 * scan would misread (escapes: `\"` becomes `\\"` and ends a quoted value). It runs on the redacted text,
 * before the cut, so the redaction always sees the text as it was before the transformation.
 */
export function redactedPrefix(
  text: string,
  max: number,
  finish: (redacted: string) => string = (redacted) => redacted,
): string {
  return finish(keyShapesEnabled() ? redactTokens(text) : text).slice(0, max);
}

/**
 * The start of `text` for a log line: its first `max` characters (see redactedPrefix), followed by `...` when
 * there is more. `cut` is how many characters of `text` the caller really uses (for example what it types
 * into a pane); the rest is ignored. `finish` is the one of redactedPrefix.
 */
export function redactedPreview(
  text: string,
  max: number,
  cut: number = text.length,
  finish?: (redacted: string) => string,
): string {
  const shown = redactedPrefix(text, cut, finish);
  return `${shown.slice(0, max)}${shown.length > max ? '...' : ''}`;
}

// Key prefixes and the minimum number of characters that must follow each prefix.
const REDACT_KEY_SHAPES_PREFIXES: ReadonlyArray<readonly [prefix: string, minLength: number]> = [
  ['sk-', 8],
  ['sk_live_', 16],
  ['sk_test_', 16],
  ['rk_', 16],
  ['AIza', 20],
  ['gsk_', 20],
  ['xai-', 20],
  ['hf_', 20],
];

// The key prefixes of the gate: REDACT_KEY_SHAPES_PREFIXES with sk- at 20 characters. The log scan keeps 8, but
// `sk-folding-cube` (a CSS class) is 12 characters after the prefix and real keys are much longer.
const GATE_KEY_PREFIXES: ReadonlyArray<readonly [prefix: string, minLength: number]> = REDACT_KEY_SHAPES_PREFIXES.map(
  ([prefix, minLength]): readonly [string, number] => [prefix, prefix === 'sk-' ? 20 : minLength],
);

// Name fragments that make a NAME=value or NAME: value assignment a candidate (matched case-insensitively).
const REDACT_KEY_SHAPES_PHRASES = ['KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'PASSWD', 'PASS', 'PWD', 'CREDENTIALS'];

function isWordChar(code: number): boolean {
  return code === 95 || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122); // [A-Za-z0-9_]
}

function isTokenChar(code: number): boolean {
  return code === 45 || isWordChar(code); // [A-Za-z0-9_-]
}

/**
 * The end of the NAME that starts at word boundary `i`, or -1 when no assignment name starts there. NAME is
 * the whole run of letters, digits and underscores (whatever its length) and contains one of the phrases.
 * Every run is read once, from its own boundary, so the total cost over an input is linear.
 */
function assignmentNameEnd(input: string, i: number): number {
  const n = input.length;
  let j = i;
  while (j < n && isWordChar(input.charCodeAt(j))) j++;
  if (j - i < 3) return -1; // shorter than every phrase
  const name = input.slice(i, j).toUpperCase();
  return REDACT_KEY_SHAPES_PHRASES.some((phrase) => name.includes(phrase)) ? j : -1;
}

/** Tables over one input that are built the first time an assignment needs them. */
interface KeyShapeTables {
  /** Per quote character: for every position, the end of a value scanned from there (see valueEnds). */
  ends: Map<string, Int32Array>;
  /** For every position p, the index of the first `]` at or after p, or -1. */
  closeFrom?: Int32Array;
  /** Per quote character: the ends of a quoted index key, in which a backslash escapes the next character in both kinds of quote. */
  keyEnds: Map<string, Int32Array>;
  /** Positions of the quote and bracket run after a name that have been followed already. */
  followed?: Uint8Array;
}

function isSkippable(c: string | undefined): boolean {
  return c === '"' || c === "'" || c === '[' || c === ']';
}

/**
 * The positions of the separators (`=` or `:`) that can belong to the NAME that ends at `from`. Quotes, `]` and
 * `[index]` parts of any length may stand between the name and the separator, and spaces and tabs may stand
 * anywhere between those parts (`NAME ["a"] ["b"] = x`). A `[` is read both ways: as the start of an index,
 * which is jumped over up to the next `]`, and as an ordinary character, so that an index that swallows the
 * separator (`PASSWORD[=x ]`) cannot hide it. A `[` followed by a quoted key is also read as an index that
 * ends at the first `]` after the closing quote, so a `]` inside the key (`CREDENTIALS["a]b"]=x`) does not end
 * the index; the key is read with and without backslash escapes (the escape is optional in single quotes).
 * Every position is followed at most once for the whole input (a position gives the same separators
 * whichever name led to it), so the total cost is linear however many names and brackets there are. A run of spaces and tabs is entered only at its start (the character before
 * it is never a space or a tab), so skipping it does not make the scan quadratic.
 */
function separatorsAfter(input: string, from: number, tables: KeyShapeTables): number[] {
  const n = input.length;
  const found: number[] = [];
  const skipBlanks = (start: number): number => {
    let k = start;
    while (k < n && (input[k] === ' ' || input[k] === '\t')) k++;
    return k;
  };
  const first = skipBlanks(from);
  if (!isSkippable(input[first])) { // the usual case: nothing stands between the name and the separator
    if (input[first] === '=' || input[first] === ':') found.push(first);
    return found;
  }
  const followed = (tables.followed ??= new Uint8Array(n + 1));
  const stack = [first];
  while (stack.length > 0) {
    const entry = stack.pop() as number;
    if (followed[entry]) continue;
    followed[entry] = 1;
    const k = skipBlanks(entry);
    if (!isSkippable(input[k])) {
      if (input[k] === '=' || input[k] === ':') found.push(k);
      continue;
    }
    if (input[k] === '[') {
      const close = (tables.closeFrom ??= closeIndexes(input))[k + 1];
      if (close >= 0) stack.push(close + 1);
      const open = skipBlanks(k + 1);
      const quote = input[open];
      if (quote === '"' || quote === "'") {
        for (const escaped of quote === '"' ? [true] : [false, true]) {
          const map: Map<string, Int32Array> = quote === "'" && escaped ? tables.keyEnds : tables.ends; // double quotes: the table of values
          let table: Int32Array | undefined = map.get(quote);
          if (!table) {
            table = valueEnds(input, quote, escaped);
            map.set(quote, table);
          }
          const end: number = table[open + 1];
          if (input[end] !== quote) continue; // the key is not closed on this line
          const after = skipBlanks(end + 1);
          if (input[after] === ']') stack.push(after + 1);
        }
      }
    }
    stack.push(k + 1);
  }
  return found;
}

function closeIndexes(input: string): Int32Array {
  const n = input.length;
  const closeFrom = new Int32Array(n + 1);
  closeFrom[n] = -1;
  for (let p = n - 1; p >= 0; p--) closeFrom[p] = input.charCodeAt(p) === 93 ? p : closeFrom[p + 1];
  return closeFrom;
}

/**
 * For every position p of `input`, the end of a value that is scanned from p (`ends[p]`), so that the end of
 * any value is found in constant time and values that contain other values never make the scan quadratic.
 * A quoted value ends at the next matching quote or line break; in double quotes a backslash escapes the
 * next character, but never a line break; in single quotes it is literal. A bare value ends at a space, tab,
 * line break, quote, `&`, `;`, `|`, `,`, `)` or `}`. With `escapes` set, a backslash also escapes in single
 * quotes (a quoted index key).
 */
function valueEnds(input: string, quote: string, escapes: boolean = quote === '"'): Int32Array {
  const n = input.length;
  const ends = new Int32Array(n + 1);
  ends[n] = n;
  for (let p = n - 1; p >= 0; p--) {
    const c = input[p];
    if (quote ? c === quote || c === '\n' : ' \t\r\n"\'&;|,)}'.includes(c)) ends[p] = p;
    else if (quote && escapes && c === '\\' && p + 1 < n && input[p + 1] !== '\n') ends[p] = ends[p + 2];
    else ends[p] = ends[p + 1];
  }
  return ends;
}

/**
 * The parts of `input` that hold key shapes, found in linear time (no regular expressions, so no
 * backtracking) on the original text, before any other rule has changed it (see redactTokens).
 *
 * - Prefixed keys: the prefix stays visible and the rest is replaced by `****`
 *   (for example `sk-****`). The minimum length counts the characters after the prefix.
 * - JWTs: three base64url segments, the first starting with `eyJ`; masked as `eyJ***`.
 * - NAME=value and NAME: value, where NAME contains KEY, TOKEN, SECRET, PASSWORD,
 *   PASSWD, PASS, PWD or CREDENTIALS (matched case-insensitively, anywhere in the name). The name and the
 *   quotes and `[index]` parts between it, and the spaces and tabs around them, have no length limit (see
 *   separatorsAfter).
 *   A quoted value runs to the matching quote on the same line, or to the end of the line when the quote is
 *   missing (a truncated preview); see valueEnds for escapes and for where a bare value ends.
 *
 * Every word boundary is examined on its own, by all three rules, so that nothing a rule has already matched
 * can hide a later one: a value can contain the name of another assignment (a quote that opens the next value
 * was taken as the closing quote, `abc:TOKEN="x"`), and a key can be followed by one (`sk-...-PASSWORD=x`).
 * Masks that overlap are merged into one. The only starts that are skipped are those that provably end where
 * the start before them ended (inside the run of characters of a key or of a JWT's first segment), so their
 * masks lie inside masks that were already made.
 */
function keyShapeRanges(input: string, values?: AssignedValue[]): MaskRange[] {
  const n = input.length;
  const ranges: MaskRange[] = [];
  const tables: KeyShapeTables = { ends: new Map(), keyEnds: new Map() };
  let keySkipUntil = 0;
  let jwtSkipUntil = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && isWordChar(input.charCodeAt(i - 1))) continue; // not a word boundary (\b)
    const nameEnd = assignmentNameEnd(input, i);
    if (nameEnd >= 0) {
      const strong = STRONG_CREDENTIAL_NAME.test(input.slice(i, nameEnd));
      for (const separator of separatorsAfter(input, nameEnd, tables)) {
        let valueStart = separator + 1;
        while (valueStart < n && (input[valueStart] === ' ' || input[valueStart] === '\t')) valueStart++;
        const quote = input[valueStart] === '"' || input[valueStart] === "'" ? input[valueStart] : '';
        if (quote) valueStart++;
        let table = tables.ends.get(quote);
        if (!table) tables.ends.set(quote, (table = valueEnds(input, quote)));
        values?.push({ start: valueStart, end: table[valueStart], strong });
        if (table[valueStart] > valueStart) ranges.push([valueStart, table[valueStart], MASK]);
      }
    }
    if (i >= keySkipUntil) {
      for (const [prefix, minLength] of REDACT_KEY_SHAPES_PREFIXES) {
        if (!input.startsWith(prefix, i)) continue;
        let j = i + prefix.length;
        while (j < n && isTokenChar(input.charCodeAt(j))) j++;
        if (j - (i + prefix.length) >= minLength) {
          ranges.push([i + prefix.length, j, MASK]);
          keySkipUntil = j;
        }
        break; // at most one prefix can match at a position
      }
    }
    if (i >= jwtSkipUntil && input.startsWith('eyJ', i)) {
      let j = i + 3;
      while (j < n && isTokenChar(input.charCodeAt(j))) j++;
      jwtSkipUntil = j; // an "eyJ" inside this run ends its first segment at j as well and meets the same later segments
      if (j - i >= 11 && input[j] === '.') {
        let k = j + 1;
        while (k < n && isTokenChar(input.charCodeAt(k))) k++;
        if (k - (j + 1) >= 8 && input[k] === '.') {
          let m = k + 1;
          while (m < n && isTokenChar(input.charCodeAt(m))) m++;
          if (m - (k + 1) >= 8) ranges.push([i + 3, m, '***']);
        }
      }
    }
  }
  return ranges;
}

/** `input` with every range replaced by its mask; ranges that overlap are merged into the earlier mask. */
function applyMasks(input: string, ranges: MaskRange[]): string {
  if (ranges.length === 0) return input;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = '';
  let pos = 0;
  for (const [start, end, mask] of ranges) {
    if (start < pos) { // overlap: merge into the earlier mask
      if (end > pos) pos = end;
      continue;
    }
    out += input.slice(pos, start) + mask;
    pos = end;
  }
  return out + input.slice(pos);
}
