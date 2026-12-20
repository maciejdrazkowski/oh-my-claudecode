// omc-lokalne: SubagentStart additionalContext suffix from the file named by OMC_DORADCA_ZDARZENIA_PLIK.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { flushPendingWrites, processSubagentStart } from "../index.js";

const EVENTS_VAR = "OMC_DORADCA_ZDARZENIA_PLIK";
const DISABLE_VAR = "CLAUDE_CODE_DISABLE_ADVISOR_TOOL";

describe("advisor events suffix on SubagentStart", () => {
  let testDir: string;
  let savedEvents: string | undefined;
  let savedDisable: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), "subagent-advisor-"));
    mkdirSync(join(testDir, ".omc", "state"), { recursive: true });
    savedEvents = process.env[EVENTS_VAR];
    savedDisable = process.env[DISABLE_VAR];
    delete process.env[EVENTS_VAR];
    delete process.env[DISABLE_VAR];
  });

  afterEach(() => {
    flushPendingWrites();
    rmSync(testDir, { recursive: true, force: true });
    if (savedEvents === undefined) delete process.env[EVENTS_VAR];
    else process.env[EVENTS_VAR] = savedEvents;
    if (savedDisable === undefined) delete process.env[DISABLE_VAR];
    else process.env[DISABLE_VAR] = savedDisable;
  });

  function start(agentId: string): string | undefined {
    const out = processSubagentStart({
      session_id: "session-advisor",
      transcript_path: join(testDir, "transcript.jsonl"),
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart" as const,
      agent_id: agentId,
      agent_type: "oh-my-claudecode:executor",
      prompt: "task",
      model: "sonnet",
    });
    expect(out.continue).toBe(true);
    return out.hookSpecificOutput?.additionalContext;
  }

  it("keeps the upstream text byte for byte when the variable is unset or empty", () => {
    expect(start("a1")).toBe("Agent oh-my-claudecode:executor started (a1)");
    process.env[EVENTS_VAR] = "";
    expect(start("a2")).toBe("Agent oh-my-claudecode:executor started (a2)");
  });

  it("appends the trimmed file content after a blank line", () => {
    const file = join(testDir, "events.txt");
    writeFileSync(file, "\n  advisor: 2 calls  \n\n", "utf8");
    process.env[EVENTS_VAR] = file;
    expect(start("a3")).toBe("Agent oh-my-claudecode:executor started (a3)\n\nadvisor: 2 calls");
  });

  it("cuts the suffix to 4000 characters", () => {
    const file = join(testDir, "events.txt");
    writeFileSync(file, "x".repeat(5000), "utf8");
    process.env[EVENTS_VAR] = file;
    const context = start("a4") ?? "";
    expect(context.endsWith("\n\n" + "x".repeat(4000))).toBe(true);
  });

  it("adds nothing for a missing file, an empty file, or a disabled advisor tool", () => {
    const base = (id: string) => `Agent oh-my-claudecode:executor started (${id})`;
    process.env[EVENTS_VAR] = join(testDir, "missing.txt");
    expect(start("a5")).toBe(base("a5"));

    const empty = join(testDir, "empty.txt");
    writeFileSync(empty, "  \n ", "utf8");
    process.env[EVENTS_VAR] = empty;
    expect(start("a6")).toBe(base("a6"));

    const file = join(testDir, "events.txt");
    writeFileSync(file, "advisor: 1 call", "utf8");
    process.env[EVENTS_VAR] = file;
    process.env[DISABLE_VAR] = "1";
    expect(start("a7")).toBe(base("a7"));
  });
});
