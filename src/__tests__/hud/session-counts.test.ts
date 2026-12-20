// omc-lokalne: the "doradca N" and "konsultant N" counters cover the whole session, also when the transcript is larger
// than the 4 MB window that parseTranscript reads.
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readSessionCounts } from "../../hud/session-counts.js";
import { parseTranscript } from "../../hud/transcript.js";
import type { HudRenderContext } from "../../hud/types.js";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const STATE_FILE = "hud-session-counts-state.json";
const FIRST_MINUTE = Date.UTC(2026, 0, 1, 10, 0, 0);
const TAIL_WINDOW_BYTES = 4 * 1024 * 1024;

const tempDirs: string[] = [];
/** How often the entry point asked for a scan during the last refresh. */
let scans = 0;

afterEach(() => {
  vi.doUnmock("../../hud/stdin.js");
  vi.doUnmock("../../hud/usage-api.js");
  vi.doUnmock("../../hud/render.js");
  vi.doUnmock("../../hud/session-counts.js");
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface Session {
  home: string;
  project: string;
  transcript: string;
  stateDir: string;
}

function newSession(): Session {
  const root = mkdtempSync(join(tmpdir(), "omc-hud-session-counts-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const project = join(root, "project");
  for (const journal of ["golem", "jev"]) {
    mkdirSync(join(home, ".omc", "state", journal), { recursive: true });
  }
  mkdirSync(project);
  execFileSync("git", ["init", "-q"], { cwd: project });
  const session = {
    home,
    project,
    transcript: join(root, `${SESSION_ID}.jsonl`),
    stateDir: join(project, ".omc", "state", "sessions", SESSION_ID),
  };
  useSessionEnv(session);
  return session;
}

function useSessionEnv(session: Session): void {
  vi.stubEnv("HOME", session.home);
  vi.stubEnv("USERPROFILE", session.home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(session.home, ".claude"));
  vi.stubEnv("OMC_STATE_DIR", "");
  // a workspace marker above the temporary directory must not move the state
  vi.stubEnv("OMC_DISABLE_MULTIREPO", "1");
  vi.stubEnv("OMC_DEBUG", "");
  // the HUD keeps its state under the repository the process runs in
  vi.spyOn(process, "cwd").mockReturnValue(session.project);
}

/** Timestamp of the given minute of the session. */
function at(minute: number): string {
  return new Date(FIRST_MINUTE + minute * 60_000).toISOString();
}

function lines(rows: unknown[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

function advisorRow(id: string, minute: number, type = "assistant") {
  return {
    type,
    timestamp: at(minute),
    message: { role: "assistant", content: [{ type: "server_tool_use", id, name: "advisor", input: {} }] },
  };
}

function toolRow(id: string, name: string, minute: number) {
  return {
    type: "assistant",
    timestamp: at(minute),
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] },
  };
}

/** 100 rows of 50 kB, one per minute: about 5 MB, more than the tail window on its own. */
function fillerRows(fromMinute: number) {
  const text = "x".repeat(50 * 1024);
  return Array.from({ length: 100 }, (_, i) => ({
    type: "user",
    timestamp: at(fromMinute + i),
    message: { role: "user", content: text },
  }));
}

const HEAD_ROWS = [
  { type: "summary", summary: "a row without a timestamp" },
  { type: "user", timestamp: at(0), message: { role: "user", content: "start" } },
  advisorRow("srvtoolu_a", 1),
  advisorRow("srvtoolu_b", 2),
  toolRow("toolu_head", "Skill", 3),
];

function writeLargeTranscript(session: Session, tailRows: unknown[]): void {
  const head = lines(HEAD_ROWS);
  writeFileSync(session.transcript, head + lines(fillerRows(10)) + lines(tailRows));
  // Precondition of every large case: the head rows lie before the tail window.
  expect(statSync(session.transcript).size - Buffer.byteLength(head)).toBeGreaterThan(TAIL_WINDOW_BYTES);
}

/** An advisor call whose block has no id, after a text of the given length. */
function unnamedAdvisorRow(minute: number, textBytes = 0) {
  return {
    type: "assistant",
    timestamp: at(minute),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "u".repeat(textBytes) }, { type: "server_tool_use", name: "advisor" }],
    },
  };
}

function journalRow(minute: number, status = "ok", typ?: string) {
  return { ts: at(minute), status, ...(typ ? { typ } : {}) };
}

function addJournalRows(session: Session, journal: "golem" | "jev", rows: unknown[]): void {
  appendFileSync(join(session.home, ".omc", "state", journal, "konsultacje.jsonl"), lines(rows));
}

/** One row before the session start, two between the start and the tail window, one inside the window, three not calls. */
function writeJournals(session: Session): void {
  addJournalRows(session, "jev", [
    journalRow(-60),
    journalRow(5),
    journalRow(115, "niewazne-cytaty"),
    journalRow(116, "ok", "start"),
    journalRow(117, "ok", "cache"),
    journalRow(118, "timeout"),
  ]);
  addJournalRows(session, "golem", [journalRow(8, "stale")]);
}

/**
 * One status line refresh through the entry point, as a new process would run it. With scanTarget the scan is given
 * that path in place of the transcript, while the rest of the status line still reads the transcript.
 */
async function refresh(
  session: Session,
  switches: { advisor?: string; consultant?: string } = { advisor: "on", consultant: "on" },
  scanTarget?: string,
): Promise<HudRenderContext> {
  vi.resetModules();
  vi.restoreAllMocks();
  useSessionEnv(session);
  vi.stubEnv("OMC_HUD_DORADCA", switches.advisor);
  vi.stubEnv("OMC_HUD_KONSULTANT", switches.consultant);
  scans = 0;
  vi.doMock("../../hud/session-counts.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../hud/session-counts.js")>();
    return {
      ...original,
      readSessionCounts: (...[path, directory, sessionId]: Parameters<typeof original.readSessionCounts>) => {
        scans++;
        return original.readSessionCounts(scanTarget ?? path, directory, sessionId);
      },
    };
  });
  const contexts: HudRenderContext[] = [];
  vi.doMock("../../hud/stdin.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../hud/stdin.js")>()),
    readStdin: vi.fn(async () => ({
      cwd: session.project,
      transcript_path: session.transcript,
      model: { id: "claude-test", display_name: "claude-test" },
    })),
    readStdinCache: vi.fn(() => null),
    writeStdinCache: vi.fn(),
  }));
  vi.doMock("../../hud/usage-api.js", () => ({
    getUsage: vi.fn(async () => null),
    getSubscriptionInfo: vi.fn(() => null),
  }));
  vi.doMock("../../hud/render.js", () => ({
    render: vi.fn(async (context: HudRenderContext) => {
      contexts.push(context);
      return "hud";
    }),
  }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const printed = new Promise<void>((resolve) => {
    vi.spyOn(console, "log").mockImplementation(() => resolve());
  });
  await import("../../hud/index.js"); // the module runs one refresh when it is imported
  await printed;
  expect(contexts).toHaveLength(1);
  return contexts[0];
}

function counts(context: HudRenderContext) {
  return { advisor: context.advisorCallCount, consultant: context.consultantCallCount };
}

describe("HUD session counters on a transcript larger than the tail window", () => {
  it("counts advisor calls made before the tail window", async () => {
    const session = newSession();
    writeLargeTranscript(session, []);
    expect(counts(await refresh(session)).advisor).toBe(2);
  });

  it("counts advisor calls before and inside the tail window, one per block id", async () => {
    const session = newSession();
    // the last row repeats the first block, more than 4 MB further down
    writeLargeTranscript(session, [advisorRow("srvtoolu_c", 120), advisorRow("srvtoolu_a", 121)]);
    expect(counts(await refresh(session)).advisor).toBe(3);
  });

  it("counts consultations from the first timestamp of the transcript file", async () => {
    const session = newSession();
    writeLargeTranscript(session, []);
    writeJournals(session);
    expect(counts(await refresh(session)).consultant).toBe(3);
  });

  it("adds what was appended before the second refresh", async () => {
    const session = newSession();
    writeLargeTranscript(session, [advisorRow("srvtoolu_c", 120)]);
    writeJournals(session);
    expect(counts(await refresh(session))).toEqual({ advisor: 3, consultant: 3 });

    appendFileSync(session.transcript, lines([advisorRow("srvtoolu_d", 130), advisorRow("srvtoolu_b", 131)]));
    addJournalRows(session, "jev", [journalRow(132)]);
    expect(counts(await refresh(session))).toEqual({ advisor: 4, consultant: 4 });
  });

  it("counts a shortened transcript again from its beginning", async () => {
    const session = newSession();
    writeLargeTranscript(session, [advisorRow("srvtoolu_c", 120)]);
    writeJournals(session);
    await refresh(session);

    writeFileSync(
      session.transcript,
      lines([{ type: "user", timestamp: at(117), message: { role: "user", content: "new" } }, advisorRow("srvtoolu_z", 118)]),
    );
    // journal rows at minute 117 and later that are calls: none of the old ones, only the new one
    addJournalRows(session, "jev", [journalRow(119)]);
    expect(counts(await refresh(session))).toEqual({ advisor: 1, consultant: 1 });
  });

  it("waits for the end of an unfinished last line", async () => {
    const session = newSession();
    writeLargeTranscript(session, [advisorRow("srvtoolu_c", 120)]);
    const row = lines([advisorRow("srvtoolu_d", 130)]);
    appendFileSync(session.transcript, row.slice(0, 60));
    expect(counts(await refresh(session)).advisor).toBe(3);

    appendFileSync(session.transcript, row.slice(60));
    expect(counts(await refresh(session)).advisor).toBe(4);
  });

  it("leaves the upstream counters and the session duration as they are with the switches off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at(200)));
    const tail = [toolRow("toolu_tail", "Agent", 120), advisorRow("srvtoolu_c", 121)];
    const upstream = (context: HudRenderContext) => ({
      tools: context.toolCallCount,
      agents: context.agentCallCount,
      skills: context.skillCallCount,
      tokens: context.sessionTotalTokens,
      health: context.sessionHealth,
    });
    const off = newSession();
    writeLargeTranscript(off, tail);
    const on = newSession();
    writeLargeTranscript(on, tail);
    expect(upstream(await refresh(on))).toEqual(upstream(await refresh(off, {})));
    expect(upstream(await refresh(on))).toEqual(upstream(await refresh(off, {})));
  });
});

describe("HUD session counters switches", () => {
  it.each([
    ["unset", {}],
    ["another value", { advisor: "off", consultant: "1" }],
  ])("keeps no scan state and shows nothing with both switches %s", async (_label, switches) => {
    const session = newSession();
    writeLargeTranscript(session, [advisorRow("srvtoolu_c", 120)]);
    writeJournals(session);
    expect(counts(await refresh(session, switches))).toEqual({ advisor: 0, consultant: 0 });
    expect(scans).toBe(0);
    const written = existsSync(session.stateDir) ? readdirSync(session.stateDir) : [];
    expect(written).not.toContain(STATE_FILE);
  });

  it.each([
    ["advisor", { advisor: "on" }, { advisor: 3, consultant: 0 }],
    ["consultant", { consultant: "on" }, { advisor: 0, consultant: 3 }],
  ])("counts the whole session with only the %s switch on", async (_label, switches, expected) => {
    const session = newSession();
    writeLargeTranscript(session, [advisorRow("srvtoolu_c", 120)]);
    writeJournals(session);
    expect(counts(await refresh(session, switches))).toEqual(expected);
    expect(scans).toBe(1);
    expect(readdirSync(session.stateDir)).toContain(STATE_FILE);
  });
});

describe("HUD session counters on a transcript that cannot be read", () => {
  it("shows no calls when the transcript cannot be read at all", async () => {
    const session = newSession();
    mkdirSync(session.transcript);
    writeJournals(session);
    expect(counts(await refresh(session))).toEqual({ advisor: 0, consultant: 0 });
    expect(scans).toBe(1);
  });

  it("shows no consultations when only the scan fails, whatever start the tail window gives", async () => {
    const session = newSession();
    writeLargeTranscript(session, []);
    writeJournals(session);
    const unreadable = join(session.home, "unreadable");
    mkdirSync(unreadable);
    // the tail window has a start of its own, and a journal call lies after it
    expect((await parseTranscript(session.transcript)).sessionStart?.getTime()).toBeLessThan(Date.parse(at(115)));

    expect(counts(await refresh(session, { consultant: "on" }, unreadable))).toEqual({ advisor: 0, consultant: 0 });
    expect(scans).toBe(1);
  });
});

describe("readSessionCounts", () => {
  const scan = (session: Session) => readSessionCounts(session.transcript, session.project, SESSION_ID);
  const statePath = (session: Session) => join(session.stateDir, STATE_FILE);
  const userRow = (minute: number, text = "text") => ({
    type: "user",
    timestamp: at(minute),
    message: { role: "user", content: text },
  });
  /** A row far larger than the compared bytes at either end of a scan. */
  const padding = (minute: number) => userRow(minute, "y".repeat(16 * 1024));

  /** Overwrites, at its place in the file, the name of the given advisor block, so that it is no call any more. */
  function spoilInPlace(path: string, id: string): void {
    const content = readFileSync(path, "utf-8");
    const name = content.indexOf('"advisor"', content.indexOf(id));
    const fd = openSync(path, "r+");
    try {
      writeSync(fd, '"advisoX"', Buffer.byteLength(content.slice(0, name)));
    } finally {
      closeSync(fd);
    }
  }

  it("counts advisor blocks of assistant rows once per id and leaves toolCallCount alone", async () => {
    const session = newSession();
    writeFileSync(
      session.transcript,
      lines([
        advisorRow("srvtoolu_1", 1),
        // a copy of the same block must not count twice
        advisorRow("srvtoolu_1", 2),
        advisorRow("srvtoolu_2", 3),
        // rows of other types carry copies of request bodies, not calls
        advisorRow("srvtoolu_blob", 4, "api-request-blob"),
        advisorRow("srvtoolu_user", 5, "user"),
        {
          type: "assistant",
          timestamp: at(6),
          message: { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_3", name: "web_search" }] },
        },
        userRow(7, 'a text that mentions "advisor"'),
        toolRow("toolu_1", "Read", 8),
      ]),
    );
    expect(scan(session)).toEqual({ advisorCalls: 2, firstTimestamp: at(1) });
    expect((await parseTranscript(session.transcript)).toolCallCount).toBe(1);
  });

  it("counts every advisor block that has no id", () => {
    const session = newSession();
    const row = {
      type: "assistant",
      timestamp: at(1),
      message: { role: "assistant", content: [{ type: "server_tool_use", name: "advisor" }] },
    };
    writeFileSync(session.transcript, lines([row, row]));
    expect(scan(session)?.advisorCalls).toBe(2);
    appendFileSync(session.transcript, lines([row]));
    expect(scan(session)?.advisorCalls).toBe(3);
  });

  it("takes the first timestamp in file order, skipping damaged lines and rows without one", () => {
    const session = newSession();
    writeFileSync(
      session.transcript,
      `not json\nnull\n${lines([{ type: "summary" }, { type: "user", timestamp: "never" }, userRow(30), userRow(10)])}`,
    );
    expect(scan(session)).toEqual({ advisorCalls: 0, firstTimestamp: at(30) });
    appendFileSync(session.transcript, lines([userRow(5)]));
    expect(scan(session)?.firstTimestamp).toBe(at(30));
  });

  it("reads only what was appended since the last scan", () => {
    const session = newSession();
    writeFileSync(
      session.transcript,
      lines([padding(1), advisorRow("srvtoolu_1", 2), padding(3)]),
    );
    expect(scan(session)?.advisorCalls).toBe(1);
    expect(JSON.parse(readFileSync(statePath(session), "utf-8")).offset).toBe(statSync(session.transcript).size);

    // A scan from the beginning would no longer see the first call.
    spoilInPlace(session.transcript, "srvtoolu_1");
    appendFileSync(session.transcript, lines([advisorRow("srvtoolu_2", 4)]));
    expect(scan(session)?.advisorCalls).toBe(2);
  });

  it("keeps the saved position before an unfinished line", () => {
    const session = newSession();
    const complete = lines([advisorRow("srvtoolu_1", 1)]);
    const next = lines([advisorRow("srvtoolu_2", 2)]);
    writeFileSync(session.transcript, complete + next.slice(0, -1));
    expect(scan(session)?.advisorCalls).toBe(1);
    expect(JSON.parse(readFileSync(statePath(session), "utf-8")).offset).toBe(Buffer.byteLength(complete));
    appendFileSync(session.transcript, "\n");
    expect(scan(session)?.advisorCalls).toBe(2);
  });

  it("does not rewrite the state when no line was completed", () => {
    const session = newSession();
    writeFileSync(session.transcript, lines([advisorRow("srvtoolu_1", 1)]));
    scan(session);
    // an atomic write replaces the file, so the same inode means no write
    const before = statSync(statePath(session)).ino;
    appendFileSync(session.transcript, '{"type":"user"');
    expect(scan(session)?.advisorCalls).toBe(1);
    expect(statSync(statePath(session)).ino).toBe(before);
    expect(readdirSync(session.stateDir)).toEqual([STATE_FILE]);
  });

  it("reads lines that are longer than one read", () => {
    const session = newSession();
    const long = advisorRow("srvtoolu_long", 1) as { message: { content: unknown[] } };
    long.message.content.unshift({ type: "text", text: "z".repeat(3 * 1024 * 1024) });
    writeFileSync(session.transcript, lines([userRow(0), long, advisorRow("srvtoolu_next", 2)]));
    expect(scan(session)).toEqual({ advisorCalls: 2, firstTimestamp: at(0) });
  });

  it("starts over when another file takes the place of the transcript", () => {
    const session = newSession();
    const rows = lines([padding(1), advisorRow("srvtoolu_1", 2), padding(3)]);
    writeFileSync(session.transcript, rows);
    expect(scan(session)?.advisorCalls).toBe(1);

    // same bytes at both ends of the scanned part, longer, another inode
    const replacement = `${session.transcript}.new`;
    writeFileSync(replacement, rows + lines([userRow(4)]));
    spoilInPlace(replacement, "srvtoolu_1");
    renameSync(replacement, session.transcript);
    expect(scan(session)?.advisorCalls).toBe(0);
  });

  it.each([
    ["its beginning", [padding(50), advisorRow("srvtoolu_1", 2), padding(3)]],
    ["the bytes before the saved position", [padding(1), advisorRow("srvtoolu_1", 2), userRow(3, "w".repeat(16 * 1024))]],
  ])("starts over when the file is rewritten in place with other content at %s", (_label, rewritten) => {
    const session = newSession();
    writeFileSync(session.transcript, lines([padding(1), advisorRow("srvtoolu_1", 2), padding(3)]));
    expect(scan(session)?.advisorCalls).toBe(1);

    writeFileSync(session.transcript, lines([...rewritten, advisorRow("srvtoolu_2", 60), padding(61)]));
    spoilInPlace(session.transcript, "srvtoolu_1");
    expect(scan(session)).toMatchObject({ advisorCalls: 1 });
  });

  it.each([
    ["is not JSON", () => "{"],
    ["is null", () => "null"],
    ["belongs to another transcript", (saved: Record<string, unknown>) => ({ ...saved, transcriptPath: "/elsewhere.jsonl" })],
    ["has another version", (saved: Record<string, unknown>) => ({ ...saved, version: 2 })],
    ["was taken on another device", (saved: Record<string, unknown>) => ({ ...saved, dev: Number(saved.dev) + 1 })],
    ["points past the end", (saved: Record<string, unknown>) => ({ ...saved, offset: 1e9 })],
    ["has a negative position", (saved: Record<string, unknown>) => ({ ...saved, offset: -1 })],
    ["has a damaged timestamp", (saved: Record<string, unknown>) => ({ ...saved, firstTimestamp: "damaged" })],
    ["has a number for a timestamp", (saved: Record<string, unknown>) => ({ ...saved, firstTimestamp: 5 })],
    ["has damaged ids", (saved: Record<string, unknown>) => ({ ...saved, advisorIds: "srvtoolu_fake" })],
    ["has an id that is no string", (saved: Record<string, unknown>) => ({ ...saved, advisorIds: [7] })],
    ["has a damaged counter", (saved: Record<string, unknown>) => ({ ...saved, advisorCallsWithoutId: "9" })],
  ])("starts over when the saved state %s", (_label, damage) => {
    const session = newSession();
    writeFileSync(session.transcript, lines([userRow(0), advisorRow("srvtoolu_1", 1)]));
    scan(session);
    const saved = JSON.parse(readFileSync(statePath(session), "utf-8"));
    // an extra id shows whether the damaged state was taken over
    const damaged = damage({ ...saved, advisorIds: [...saved.advisorIds, "srvtoolu_fake"] });
    writeFileSync(statePath(session), typeof damaged === "string" ? damaged : JSON.stringify(damaged));
    expect(scan(session)).toEqual({ advisorCalls: 1, firstTimestamp: at(0) });
    expect(JSON.parse(readFileSync(statePath(session), "utf-8"))).toEqual(saved);
  });

  it("saves the state for a transcript without a session id", () => {
    const session = newSession();
    writeFileSync(session.transcript, lines([advisorRow("srvtoolu_1", 1)]));
    expect(readSessionCounts(session.transcript, session.project)?.advisorCalls).toBe(1);
    expect(existsSync(join(session.project, ".omc", "state", STATE_FILE))).toBe(true);
  });

  it("counts nothing twice when an older saved state comes back after an append", () => {
    const session = newSession();
    writeFileSync(session.transcript, lines([userRow(0), advisorRow("srvtoolu_1", 1), unnamedAdvisorRow(2)]));
    expect(scan(session)?.advisorCalls).toBe(2);
    const older = readFileSync(statePath(session), "utf-8");

    appendFileSync(
      session.transcript,
      lines([advisorRow("srvtoolu_1", 3), advisorRow("srvtoolu_2", 4), unnamedAdvisorRow(5)]),
    );
    expect(scan(session)?.advisorCalls).toBe(4);
    const newer = readFileSync(statePath(session), "utf-8");

    // another status line process, which started its scan before the append, saves last
    writeFileSync(statePath(session), older);
    expect(scan(session)).toEqual({ advisorCalls: 4, firstTimestamp: at(0) });
    expect(readFileSync(statePath(session), "utf-8")).toBe(newer);
    expect(scan(session)?.advisorCalls).toBe(4);
  });

  it("keeps apart two transcripts that are scanned in turn without a session id", () => {
    const session = newSession();
    const other = `${session.transcript}.other.jsonl`;
    writeFileSync(
      session.transcript,
      lines([userRow(0), advisorRow("srvtoolu_a1", 1), advisorRow("srvtoolu_a2", 2)]),
    );
    writeFileSync(other, lines([userRow(10), advisorRow("srvtoolu_b1", 11)]));
    const read = (path: string) => readSessionCounts(path, session.project);

    expect(read(session.transcript)).toEqual({ advisorCalls: 2, firstTimestamp: at(0) });
    expect(read(other)).toEqual({ advisorCalls: 1, firstTimestamp: at(10) });
    appendFileSync(session.transcript, lines([advisorRow("srvtoolu_a3", 20)]));
    appendFileSync(other, lines([unnamedAdvisorRow(21)]));
    expect(read(session.transcript)).toEqual({ advisorCalls: 3, firstTimestamp: at(0) });
    expect(read(other)).toEqual({ advisorCalls: 2, firstTimestamp: at(10) });
    expect(read(session.transcript)).toEqual({ advisorCalls: 3, firstTimestamp: at(0) });
    // both share one state file
    const shared = join(session.project, ".omc", "state", STATE_FILE);
    expect(JSON.parse(readFileSync(shared, "utf-8")).transcriptPath).toBe(session.transcript);
  });

  it("saves its state under the repository the HUD keeps its own state in", () => {
    const launch = newSession();
    const session = newSession();
    // the status line process runs in one repository, its input names another
    vi.spyOn(process, "cwd").mockReturnValue(launch.project);
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(session.transcript, lines([advisorRow("srvtoolu_1", 1)]));
    expect(scan(session)?.advisorCalls).toBe(1);
    expect(existsSync(statePath(launch))).toBe(true);
    expect(existsSync(statePath(session))).toBe(false);
  });

  it("still counts when the state cannot be saved", () => {
    const session = newSession();
    writeFileSync(session.transcript, lines([advisorRow("srvtoolu_1", 1)]));
    // a file where the state directory belongs
    mkdirSync(join(session.stateDir, ".."), { recursive: true });
    writeFileSync(session.stateDir, "");
    expect(scan(session)?.advisorCalls).toBe(1);
    expect(scan(session)?.advisorCalls).toBe(1);
  });

  it("gives null, without throwing, for a transcript it cannot read", () => {
    const session = newSession();
    expect(readSessionCounts(undefined, session.project, SESSION_ID)).toBeNull();
    expect(scan(session)).toBeNull();
    mkdirSync(session.transcript);
    appendFileSync(join(session.transcript, "child"), "");
    expect(scan(session)).toBeNull();
  });
});

describe("readSessionCounts saves its progress during a long scan", () => {
  const MB = 1024 * 1024;
  const ROWS = 140;
  const statePath = (session: Session) => join(session.stateDir, STATE_FILE);
  const savedState = (session: Session) => JSON.parse(readFileSync(statePath(session), "utf-8"));

  /**
   * About 42 MB of 300 kB rows, each with one advisor block without an id: such a block counts once for every time its
   * row is read, so a row read twice or left out shows in the total.
   */
  function writeLongTranscript(session: Session): void {
    writeFileSync(
      session.transcript,
      lines(Array.from({ length: ROWS }, (_, i) => unnamedAdvisorRow(i, 300 * 1024))),
    );
    expect(statSync(session.transcript).size).toBeGreaterThan(40 * MB);
  }

  /** Runs one scan with a hook on every file read of the scanner. */
  async function scanWatched(session: Session, onRead: (position: number, length: number) => void) {
    vi.resetModules();
    vi.doMock("fs", async (importOriginal) => {
      const original = await importOriginal<typeof import("fs")>();
      return {
        ...original,
        readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
          onRead(position, length);
          return original.readSync(fd, buffer, offset, length, position);
        },
      };
    });
    try {
      const watched = await import("../../hud/session-counts.js");
      return watched.readSessionCounts(session.transcript, session.project, SESSION_ID);
    } finally {
      vi.doUnmock("fs");
      vi.resetModules();
    }
  }

  /** A scan that ends at its first read at or past the given position, with nothing written after it, as when killed. */
  async function scanStoppedAt(session: Session, limit: number): Promise<void> {
    let stopped = false;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await scanWatched(session, (position) => {
      stopped ||= position >= limit;
      if (stopped) throw new Error("stopped");
    });
    expect(stopped).toBe(true);
    expect(result).toBeNull();
  }

  it("leaves a state that matches the rows before its position, about 16 MB in", async () => {
    const session = newSession();
    writeLongTranscript(session);
    await scanStoppedAt(session, 20 * MB);

    const state = savedState(session);
    expect(state.offset).toBeGreaterThanOrEqual(16 * MB);
    // at most one read and one row later
    expect(state.offset).toBeLessThan(18 * MB);
    const before = readFileSync(session.transcript).subarray(0, state.offset).toString("utf-8");
    expect(before.endsWith("\n")).toBe(true);
    expect(state.advisorCallsWithoutId).toBe(before.split("\n").length - 1);
  });

  it("has saved nothing when stopped within the first 16 MB", async () => {
    const session = newSession();
    writeLongTranscript(session);
    await scanStoppedAt(session, 8 * MB);
    expect(existsSync(statePath(session))).toBe(false);
  });

  it.each([
    ["once", [20 * MB]],
    ["twice", [20 * MB, 36 * MB]],
  ])("continues from the saved position after being stopped %s and ends like an uninterrupted scan", async (_label, limits) => {
    const session = newSession();
    writeLongTranscript(session);
    let position = 0;
    for (const limit of limits) {
      await scanStoppedAt(session, limit);
      expect(savedState(session).offset).toBeGreaterThan(position);
      position = savedState(session).offset;
    }

    // reads longer than the compared bytes are those of the scan itself
    const reads: number[] = [];
    const resumed = await scanWatched(session, (at, length) => {
      if (length > 4096) reads.push(at);
    });
    expect(reads[0]).toBe(position);
    expect(Math.min(...reads)).toBe(position);
    expect(resumed).toEqual({ advisorCalls: ROWS, firstTimestamp: at(0) });
    const resumedState = savedState(session);

    rmSync(statePath(session));
    expect(readSessionCounts(session.transcript, session.project, SESSION_ID)).toEqual(resumed);
    expect(savedState(session)).toEqual(resumedState);
    expect(resumedState.offset).toBe(statSync(session.transcript).size);
  });
});
