import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { memorySaveTool } from '../../src/tools/memory-save.js';
import { repositoryOf, runOmc } from './adapter-omc.js';
import {
  configText,
  overlayReplyHits,
  runRival,
  storedTextOf,
  structuredReplyHits,
  type ServerCommand,
} from './adapter-rival.js';
import { TOP_K } from './metrics.js';
import type { CompareDataset, CompareEntry, Search } from './run.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'memory-compare');
/** The public sets only: phrasings.json is a list of other texts and has no entries. */
const PUBLIC_SET_FILE = /^(ar|de|en|es|ja|ko|pl|tr|zh)\.json$/;

/** A small invented dataset: one entry of the project, and one of another project that has not consented. */
const SMALL: CompareDataset = {
  language: 'en',
  queries: [],
  entries: [
    {
      id: 't-e1',
      project: 'harbour',
      place: 'project',
      type: 'decision',
      title: 'Cancellation fee: 48-hour rule',
      body: 'Cancelling less than 48 hours before arrival costs half the berth fee.',
      tags: ['cancellation'],
      created: '2026-02-02',
    },
    {
      id: 't-e2',
      project: 'ferry',
      place: 'other-no-consent',
      type: 'procedure',
      title: 'Gate code by text message',
      body: 'The gate code is sent by text two hours before arrival.',
      tags: ['gate'],
      created: '2026-03-03',
    },
    {
      id: 't-e3',
      project: 'marina',
      place: 'other-consent',
      type: 'decision',
      title: 'Cancellation fee: 24-hour rule at the marina',
      body: 'Cancelling less than 24 hours before arrival costs the full berth fee.',
      tags: ['cancellation'],
      created: '2026-04-04',
    },
    {
      id: 't-e4',
      project: 'ferry',
      place: 'other-no-consent',
      type: 'decision',
      title: 'Ferry cancellation: fee refunded within 48 hours',
      body: 'A cancelled ticket is refunded in full when the cancellation reaches the office within 48 hours.',
      tags: ['cancellation'],
      created: '2026-05-05',
    },
  ],
};

/**
 * A stand-in for an MCP server over stdio. It answers initialize, logs every method it receives, and never creates a
 * database, so a client of it must refuse to write.
 */
const FAKE_SERVER = [
  "import { appendFileSync } from 'node:fs';",
  "import { createInterface } from 'node:readline';",
  'const logFile = process.argv[2];',
  "createInterface({ input: process.stdin }).on('line', line => {",
  '  const message = JSON.parse(line);',
  '  appendFileSync(logFile, `${message.method}\\n`);',
  "  if (message.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\\n`);",
  '});',
].join('\n');

/**
 * A stand-in for a memory program over stdio. It keeps its memories in the database named by RIVAL_DB_PATH, logs the content
 * of every memory_write as a JSON line, and supersedes the memory before it when the new content holds SUPERSEDES-PREVIOUS.
 */
const FAKE_DB_SERVER = `import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
const require = createRequire(import.meta.url);
const Database = require(process.argv[3]);
const logFile = process.argv[2];
const db = new Database(process.env.RIVAL_DB_PATH);
db.exec('CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, created_at TEXT, superseded_by TEXT)');
let written = 0;
let last = null;
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method !== 'tools/call') return send(message.id, {});
  if (message.params.name === 'memory_recall') return send(message.id, { structuredContent: { candidates: [] } });
  const content = message.params.arguments.content;
  appendFileSync(logFile, JSON.stringify(content) + '\\n');
  written += 1;
  const id = 'm' + written;
  if (content.includes('SUPERSEDES-PREVIOUS') && last !== null) {
    db.prepare('UPDATE memories SET superseded_by = ? WHERE id = ?').run(id, last);
  }
  db.prepare('INSERT INTO memories (id, content) VALUES (?, ?)').run(id, content);
  last = id;
  send(message.id, { structuredContent: { id } });
});
`;

/** An entry of an invented dataset, for the tests that write it. */
function entryOf(id: string, title: string, body: string, created: string): CompareEntry {
  return { id, project: 'harbour', place: 'project', type: 'decision', title, body, tags: [], created };
}

/**
 * Runs work with the stand-in memory program, which uses the sqlite module of this repository, and with a function that
 * gives the texts the program was sent, in order. The temporary directory is removed afterwards.
 */
async function withDbServer<T>(work: (server: ServerCommand, sent: () => string[]) => Promise<T>): Promise<T> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-compare-test-')));
  try {
    const script = join(dir, 'fake-db-server.mjs');
    const log = join(dir, 'sent.log');
    writeFileSync(script, FAKE_DB_SERVER);
    writeFileSync(log, '');
    const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
    const server: ServerCommand = {
      command: process.execPath,
      args: [script, log, sqlite],
      shell: false,
      envPrefix: 'RIVAL_',
    };
    const sent = (): string[] =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as string);
    return await work(server, sent);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('OMC repositories of the fixtures', () => {
  const files = readdirSync(FIXTURE_DIR).filter(name => PUBLIC_SET_FILE.test(name));

  it('finds the fixture files', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`keeps one kind of consent in each repository of ${file}`, () => {
      const dataset = JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8')) as CompareDataset;
      const kindsByRepository = new Map<string, Set<string>>();
      for (const entry of dataset.entries) {
        if (entry.place !== 'other-consent' && entry.place !== 'other-no-consent') continue;
        const repository = repositoryOf(entry);
        const kinds = kindsByRepository.get(repository) ?? new Set<string>();
        kinds.add(entry.place);
        kindsByRepository.set(repository, kinds);
      }
      for (const kinds of kindsByRepository.values()) expect(kinds.size).toBe(1);
    });
  }
});

describe('rival adapter', () => {
  it('refuses to write when the temporary database was not created', async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-compare-test-')));
    try {
      const script = join(dir, 'fake-server.mjs');
      const log = join(dir, 'calls.log');
      writeFileSync(script, FAKE_SERVER);
      writeFileSync(log, '');
      const server: ServerCommand = { command: process.execPath, args: [script, log], shell: false, envPrefix: 'RIVAL_' };
      await expect(runRival(SMALL, [], 'default', server)).rejects.toThrow(
        'the temporary database of the program is missing or has no memory table',
      );
      expect(readFileSync(log, 'utf8')).not.toContain('tools/call');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rival reply hits', () => {
  it('protects the hit count of a structured reply: its candidates, at most TOP_K', () => {
    const candidates = Array.from({ length: TOP_K + 1 }, (_, i) => ({ content: `memory ${i}`, composite_score: i }));
    expect(structuredReplyHits(JSON.stringify({ candidates: candidates.slice(0, 2) }))).toBe(2);
    expect(structuredReplyHits(JSON.stringify({ candidates }))).toBe(TOP_K);
    expect(() => structuredReplyHits('no entries')).toThrow();
  });

  it('protects the hit count of an overlay reply: its memories whose title is in the dataset', () => {
    const count = overlayReplyHits(SMALL);
    expect(count('no entries')).toBe(0);
    expect(
      count(
        '- 2026-02-02 Cancellation fee: 48-hour rule\nCancelling less than 48 hours costs half the berth fee.\n' +
          '- 2026-03-03 Gate code by text message\nThe gate code is sent by text.',
      ),
    ).toBe(2);
  });

  it('splits an overlay reply at the first line of each stored text, which may be longer than the title', () => {
    const entry = entryOf(
      't-r1',
      'Cancellation fee',
      'Cancellation fee: 48-hour rule\nCancelling less than 48 hours costs half the berth fee.',
      '2026-02-02',
    );
    const count = overlayReplyHits({ language: 'en', queries: [], entries: [entry] });
    expect(count('- Cancellation fee: 48-hour rule\nCancelling less than 48 hours costs half the berth fee.')).toBe(1);
  });
});

describe('rival configuration', () => {
  it('sets no similarity threshold in the no-forget variant, so the default threshold applies', () => {
    const text = configText('no-forget', 'memory.db');
    expect(text).not.toContain('similarity_threshold');
    expect(text).toContain('retention_threshold = -1.0');
  });

  it('sets no similarity threshold in the default variant', () => {
    expect(configText('default', 'memory.db')).not.toContain('similarity_threshold');
  });
});

describe('OMC adapter', () => {
  it('saves entries and finds them by keyword search, without vectors', async () => {
    const before = process.cwd();
    const searches: Search[] = [{ qid: 'q1', project: 'harbour', text: 'cancellation fee 48 hours' }];
    const [hits] = (await runOmc(SMALL, searches, false)).hits;
    expect(hits?.some(hit => hit.text.includes('Cancellation fee: 48-hour rule'))).toBe(true);
    expect(hits?.some(hit => hit.text.includes('Cancellation fee: 24-hour rule at the marina'))).toBe(true);
    expect(hits?.some(hit => hit.text.includes('Ferry cancellation: fee refunded within 48 hours'))).toBe(false);
    expect(hits?.some(hit => hit.text.includes('Gate code by text message'))).toBe(false);
    expect(process.cwd()).toBe(before);
  });

  it('keeps HOME on a temporary home after an error, and gives the next run a home of its own', async () => {
    const envBefore = { ...process.env };
    const tempRoot = realpathSync.native(tmpdir());
    const searches: Search[] = [{ qid: 'q1', project: 'harbour', text: 'cancellation fee 48 hours' }];
    const refused = vi
      .spyOn(memorySaveTool, 'handler')
      .mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: 'refused' }] });
    try {
      await expect(runOmc(SMALL, [], false)).rejects.toThrow('memory_save refused an entry');
      const failedHome = process.env.HOME;
      expect(failedHome).not.toBe(envBefore.HOME);
      expect(dirname(failedHome ?? '')).toBe(tempRoot);
      expect(basename(failedHome ?? '')).toMatch(/^memory-compare-omc-home-/);
      expect(process.env.USERPROFILE).toBe(failedHome);
      expect(process.env.OMC_HOME).toBe(failedHome);

      const [hits] = (await runOmc(SMALL, searches, false)).hits;
      expect(hits?.some(hit => hit.text.includes('Cancellation fee: 48-hour rule'))).toBe(true);
      expect(process.env.HOME).not.toBe(failedHome);
      expect(dirname(process.env.HOME ?? '')).toBe(tempRoot);
    } finally {
      refused.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in envBefore)) delete process.env[key];
      }
      Object.assign(process.env, envBefore);
    }
  });
});

describe('storedTextOf', () => {
  it('gives the body alone when it begins with the title, and the title above the body otherwise', () => {
    const repeated = entryOf('t-s1', 'Gate code', 'Gate code\nThe gate code is sent by text.', '2026-03-03');
    const plain = entryOf('t-s2', 'Gate code', 'The gate code is sent by text.', '2026-03-03');
    expect(storedTextOf(repeated)).toBe(repeated.body);
    expect(storedTextOf(plain)).toBe('Gate code\nThe gate code is sent by text.');
  });
});

describe('rival database', () => {
  const FIRST = entryOf(
    't-f1',
    'Cancellation fee: 48-hour rule',
    'Cancellation fee: 48-hour rule\nCancelling less than 48 hours costs half the berth fee.',
    '2026-02-02',
  );
  const SECOND = entryOf('t-f2', 'Gate code', 'The gate code is sent by text two hours before arrival.', '2026-03-03');
  // Written after FIRST, and superseding it in the stand-in program.
  const LATER = entryOf('t-f3', 'Gate code', 'SUPERSEDES-PREVIOUS The gate code is sent by text.', '2026-03-03');

  it('sends a text once when its body begins with its title, and puts the title first otherwise', async () => {
    await withDbServer(async (server, sent) => {
      await runRival({ language: 'en', queries: [], entries: [FIRST, SECOND] }, [], 'default', server);
      expect(sent()).toEqual([FIRST.body, `${SECOND.title}\n${SECOND.body}`]);
    });
  });

  it('fails a no-forget run that loses an entry while writing', async () => {
    await withDbServer(async server => {
      const dataset = { language: 'en', queries: [], entries: [FIRST, LATER] };
      await expect(runRival(dataset, [], 'no-forget', server)).rejects.toThrow('the program kept 1 of 2 written entries');
    });
  });

  it('counts the current entries of a default run, which may replace a memory without failing', async () => {
    await withDbServer(async server => {
      const run = await runRival({ language: 'en', queries: [], entries: [FIRST, LATER] }, [], 'default', server);
      expect(run.stored).toEqual({ written: 2, current: 1 });
    });
  });

  it('reports every entry as current when a no-forget run keeps them all', async () => {
    await withDbServer(async server => {
      const run = await runRival({ language: 'en', queries: [], entries: [FIRST, SECOND] }, [], 'no-forget', server);
      expect(run.stored).toEqual({ written: 2, current: 2 });
    });
  });
});
