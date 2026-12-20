/**
 * Provider keys that follow an underscore (`env_<key>`): a word boundary sees no start there. The masks of the Jev state and
 * logs (jev-mask.mjs and its copy in shell-checks.mjs), of a series (jev-series-mask.mjs) and of the task list read such a
 * key when no letter or digit stands before its prefix. Every key here is invented and assembled from parts.
 */
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { maskSecrets as shellChecksMaskSecrets } from '../../scripts/lib/shell-checks.mjs';
import { archiveMaskedLong, cleanForJevLong, maskResidualLines } from '../../scripts/lib/jev-series-mask.mjs';
import { maskListText } from '../../scripts/lib/jev-task-list.mjs';

const join = (...parts) => parts.join('');
const BODY16 = join('QZ7RT4LM', '2XPB9KWD');
const BODY12 = join('a1B2c3', 'D4e5F6');
const BODY8 = join('a1B2', 'c3D4');
const BODY20 = join('a1B2c3D4e5', 'F6g7H8i9J0');
const AKIA = join('AK', 'IA');
const ASIA = join('AS', 'IA');
const GSK = join('gs', 'k_');
const XAI = join('xa', 'i-');

const WORD_MASKS = [['jev-mask.mjs', maskSecrets], ['shell-checks.mjs', shellChecksMaskSecrets]];
const SERIES_MASKS = [['cleanForJevLong', cleanForJevLong], ['archiveMaskedLong', archiveMaskedLong]];

describe.each(WORD_MASKS)('maskSecrets of %s: a key behind an underscore', (_, mask) => {
  it.each([
    ['a long term AWS key id', `env_${AKIA}${BODY16}`, `env_${AKIA}***`],
    ['a temporary AWS key id', `env_${ASIA}${BODY16}`, `env_${ASIA}***`],
    ['a gsk_ key of 20 letters and digits', `env_${GSK}${BODY20}`, `env_${GSK}***`],
    ['an xai- key of 20 letters and digits', `env_${XAI}${BODY20}`, `env_${XAI}***`],
    ['an AWS key id before an underscore', `cat ${ASIA}${BODY16}_old`, `cat ${ASIA}***_old`],
    ['an AWS key id between underscores', `cat x_${AKIA}${BODY16}_old`, `cat x_${AKIA}***_old`],
    ['a path part', `/x/skills/env_${ASIA}${BODY16}/a`, `/x/skills/env_${ASIA}***/a`],
    ['two keys in one text', `a_${AKIA}${BODY16} b_${XAI}${BODY20}`, `a_${AKIA}*** b_${XAI}***`],
  ])('%s', (_name, text, masked) => {
    expect(mask(text)).toBe(masked);
  });

  it('leaves names and words as they are', () => {
    for (const text of [
      'makiaveli_notes.md and SLOVAKIA_REGION_2024 stay',
      `x${AKIA}${BODY16} and 1${ASIA}${BODY16} follow a letter or a digit`,
      `task${GSK}${BODY20} and 7${XAI}${BODY20}`,
      `env_${AKIA}${BODY16}Q and env_${ASIA}${BODY16}7 are longer than a key`,
      `env_${AKIA}${BODY16.slice(1)} is shorter than a key`,
      'data_asia_pacific.csv, REGION_ASIA_SOUTH, user_akia, load_ASIAPACIFIC_TABLE',
      `lib_${GSK}renderer_new_for_surface (GskRenderer *renderer)`,
      `pip_${XAI}compatible-provider-config`,
    ]) expect({ text, out: mask(text) }).toEqual({ text, out: text });
  });

  // omc-lokalne: behind `_` an xai- key of at least 12 letters and digits behind the prefix is hidden. A gsk_ key behind `_` keeps the
  // omc-lokalne: threshold 20 of the upstream rule: the upstream test jev-mask-split-values pins a gsk_ key of 19 characters behind `_` as kept.
  it.each([ // omc-lokalne
    ['an xai- key of 16 letters behind MY_', `MY_${XAI}abcdefghijklmnop`, `MY_${XAI}***`], // omc-lokalne
    ['a gsk_ key of 19 letters behind env_ stays (upstream threshold 20)', `env_${GSK}${BODY20.slice(1)}`, `env_${GSK}${BODY20.slice(1)}`], // omc-lokalne
    ['an xai- key of exactly 12 letters behind env_', `env_${XAI}${BODY12}`, `env_${XAI}***`], // omc-lokalne
  ])('%s', (_name, text, masked) => { // omc-lokalne
    expect(mask(text)).toBe(masked); // omc-lokalne
  }); // omc-lokalne

  // omc-lokalne: the upstream rules read a key behind `_` before the long-run rule, so the run around the key is split and stays (not a key)
  it('masks the key inside a long run of letters and digits', () => {
    const run = join(BODY20, `_${AKIA}`, BODY16, '_', BODY12);
    expect(mask(`id ${run}`)).toBe(`id ${BODY20}_${AKIA}***_${BODY12}`);
    expect(mask(`id ${BODY20}_${GSK}${BODY20}`)).toBe(`id ${BODY20}_${GSK}***`);
  });
});

describe.each(SERIES_MASKS)('series mask %s: a key behind an underscore', (_, mask) => {
  it.each([
    ['a long term AWS key id', `env_${AKIA}${BODY16}`, `env_${AKIA}***`],
    ['a temporary AWS key id', `env_${ASIA}${BODY16}`, `env_${ASIA}***`],
    ['a gsk_ key', `env_${GSK}${BODY12}`, `env_${GSK}***`],
    ['an xai- key', `env_${XAI}${BODY12}`, `env_${XAI}***`],
    ['a gsk_ key of exactly 8 characters', `env_${GSK}${BODY8}`, `env_${GSK}***`],
    ['an xai- key of exactly 8 characters', `env_${XAI}${BODY8}`, `env_${XAI}***`],
    ['a temporary AWS key id after a space', `id ${ASIA}${BODY16}`, `id ${ASIA}***`],
    ['a gsk_ key after a space', `key ${GSK}${BODY12}`, `key ${GSK}***`],
    ['an AWS key id between underscores', `cat x_${AKIA}${BODY16}_old`, `cat x_${AKIA}***_old`],
    ['a part of an MCP name', `run mcp__srv__${XAI}${BODY12}`, `run mcp__srv__${XAI}***`],
    ['a value in JSON text', JSON.stringify({ a: `env_${GSK}${BODY12}` }), JSON.stringify({ a: `env_${GSK}***` })],
    ['a key behind a line break of a JSON value', JSON.stringify({ a: `x\n${GSK}${BODY12}` }), JSON.stringify({ a: `x\n${GSK}***` })],
    ['a key behind a control character of a JSON value', JSON.stringify({ a: `x\u0001${ASIA}${BODY16}` }), JSON.stringify({ a: `x\u0001${ASIA}***` })],
  ])('%s', (_name, text, masked) => {
    expect(mask(text)).toBe(masked);
  });

  it('leaves names and words as they are', () => {
    for (const text of [
      'makiaveli_notes.md and SLOVAKIA_REGION_2024 stay',
      `x${AKIA}${BODY16} and 1${ASIA}${BODY16} follow a letter or a digit`,
      `task${GSK}${BODY12} and 7${XAI}${BODY12}`,
      `env_${AKIA}${BODY16}Q and env_${ASIA}${BODY16}7 are longer than a key`,
      `env_${ASIA}${BODY16.slice(1)} is shorter than a key`,
      'data_asia_pacific.csv, REGION_ASIA_SOUTH, user_akia, load_ASIAPACIFIC_TABLE',
      `env_${GSK}abcdEF1 and env_${XAI}abcdEF1`,
      'run_tasks_gsk.sh and xai_client-v2.ts',
    ]) expect({ text, out: mask(text) }).toEqual({ text, out: text });
  });

  // Names of the word mask test: the series rule needs no digit, as in the source of the layer, so a series hides such names.
  it.each([
    [`lib_${GSK}renderer_new_for_surface (GskRenderer *renderer)`, `lib_${GSK}*** (GskRenderer *renderer)`],
    [`pip_${XAI}compatible-provider-config`, `pip_${XAI}***`],
    [`MY_${GSK}abcdefghijklmnop`, `MY_${GSK}***`],
  ])('hides an ordinary name of that shape: %#', (text, masked) => {
    expect(mask(text)).toBe(masked);
  });

  it('does not take away what the earlier rules mask', () => {
    // the prefix rule reads the name of an assignment too: it runs after the rules that need that name
    const assigned = mask(`env_${GSK}abcdefgh_TOKEN=plainwordvalue`);
    expect(assigned).not.toContain('plainwordvalue');
    const header = mask(`env_${XAI}abcdefgh-password: plainwordvalue`);
    expect(header).not.toContain('plainwordvalue');
    // a value after a secret word, whose only digit stands in the key shape
    expect(mask(`password env_${GSK}1abcdefg.tailword`)).not.toContain('tailword');
    // omc-lokalne: the key of the AWS shape is read first, as in the word masks (see the long run above)
    expect(mask(`id ${BODY20}_${AKIA}${BODY16}_${BODY12}`)).toBe(`id ${BODY20}_${AKIA}***_${BODY12}`);
  });
});

describe('series mask of a file: the rules that run again on its own output', () => {
  it('still read the name that a key shape stands in', () => {
    expect(archiveMaskedLong(`env_${XAI}abcdefgh-password: |plainwordvalue`)).not.toContain('plainwordvalue');
  });
});

describe('series mask of a file: a line that the residual net replaces', () => {
  const REPLACED = '*** [line with a possible secret replaced]';
  const file = (text) => maskResidualLines(archiveMaskedLong(text));
  const VALUE = join('abc123', '45xyz');

  it.each([
    ['an AWS key id', `${AKIA}${BODY16}`],
    ['a temporary AWS key id', `${ASIA}${BODY16}`],
    ['a gsk_ key', `${GSK}${BODY12}`],
    ['an xai- key', `${XAI}${BODY12}`],
  ])('stays replaced when %s is glued to the value', (_name, key) => {
    const line = `credential ${VALUE}/env_${key} end`;
    expect(file(line)).toBe(REPLACED);
    expect(file(`first line\n${line}\nlast line`)).toBe(`first line\n${REPLACED}\nlast line`);
    expect(archiveMaskedLong(line)).toBe(REPLACED);
  });

  it('only masks the key of a line the net leaves, and keeps the other lines for the net', () => {
    expect(file(`cat env_${AKIA}${BODY16} end`)).toBe(`cat env_${AKIA}*** end`);
    const plain = `credential ${VALUE} end`;
    expect(archiveMaskedLong(`${plain}\nenv_${GSK}${BODY12}`)).toBe(`${plain}\nenv_${GSK}***`);
    expect(file(plain)).toBe(REPLACED);
  });
});

describe('the recorded name of a skill: both masks in a row', () => {
  it.each([
    [`env_${AKIA}${BODY16}`, `env_${AKIA}***`],
    [`env_${ASIA}${BODY16}`, `env_${ASIA}***`],
    [`env_${GSK}${BODY12}`, `env_${GSK}***`],
    [`env_${XAI}${BODY12}`, `env_${XAI}***`],
  ])('%#', (name, masked) => {
    expect(cleanForJevLong(maskSecrets(name))).toBe(masked);
  });
});

describe('maskListText: an AWS key id behind an underscore', () => {
  it('masks it and leaves names as they are', () => {
    expect(maskListText(`Rotate env_${AKIA}${BODY16} today`)).toBe(`Rotate env_${AKIA}*** today`);
    for (const text of [`Check x${AKIA}${BODY16}`, `Check 1${AKIA}${BODY16}`, 'Read user_akia and SLOVAKIA_REGION_2024', `Port env_${AKIA}ABC`]) {
      expect(maskListText(text)).toBe(text);
    }
  });
});

describe('time on hostile texts', () => {
  const repeat = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const SHAPES = [
    (n) => repeat(`_${GSK}`, n),
    (n) => repeat(`_${XAI}`, n),
    (n) => repeat(`_${AKIA}`, n),
    (n) => repeat(`_${GSK}${BODY20.slice(1)} `, n),
    (n) => repeat(`_${ASIA}${BODY16}A `, n),
    (n) => repeat(`_${XAI}${BODY12} `, n),
    (n) => `_${GSK}${'a'.repeat(n)}`,
    (n) => `_${AKIA}${'A'.repeat(n)}`,
    (n) => '_'.repeat(n),
  ];

  it.each([...WORD_MASKS, ...SERIES_MASKS, ['maskListText', maskListText]])('%s reads 400 000 characters of each shape in under 2 s', (_, mask) => {
    for (const shape of SHAPES) {
      const text = shape(400000);
      const started = performance.now();
      mask(text);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  }, 120000);
});
