// Background-job gate (OMC_BG_JOBS_GATE=1): the SubagentStop criterion for jobs the agent owns and the main Stop that
// trusts the host's background_tasks and session_crons.
// Stop scenarios run scripts/persistent-mode.mjs as a child process, as Claude Code does.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  flushPendingWrites,
  processSubagentStart,
  processSubagentStop,
  readTrackingState,
  type SubagentStopInput,
} from "../hooks/subagent-tracker/index.js";
import { readReplayEvents } from "../hooks/subagent-tracker/session-replay.js";
import type { OwnedTask } from "../hooks/subagent-tracker/owned-jobs.js";

const SESSION = "sess-bg-jobs-gate";
const REPORT = "Executor report: the change is in place and the focused tests pass.";
const EXECUTOR = "oh-my-claudecode:executor";
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK = join(REPO_ROOT, "scripts", "persistent-mode.mjs");
// The standalone template, run from a hooks directory that holds the scripts/lib helpers it imports (the layout of
// context-text-hook-output.test.mjs).
const TEMPLATE_HOOK_DIR = realpathSync.native(mkdtempSync(join(tmpdir(), "bg-jobs-template-hook-")));
cpSync(join(REPO_ROOT, "scripts"), TEMPLATE_HOOK_DIR, { recursive: true });
copyFileSync(join(REPO_ROOT, "templates", "hooks", "persistent-mode.mjs"), join(TEMPLATE_HOOK_DIR, "persistent-mode.mjs"));
const TEMPLATE_HOOK = join(TEMPLATE_HOOK_DIR, "persistent-mode.mjs");

afterAll(() => {
  rmSync(TEMPLATE_HOOK_DIR, { recursive: true, force: true });
});

let testDir: string;
let previousGate: string | undefined;
let previousBgGate: string | undefined;
// The jobs the PreToolUse hook recorded for the agent a1 (scripts/lib/owned-jobs.mjs); the stop receives them as its owned tasks.
let ownedTasks: OwnedTask[] = [];

function ownNpmTest(): void {
  // As the PreToolUse hook records a shell job: the masked description and the SHA-256 of the whole command.
  const command_sha256 = createHash("sha256").update("npm test").digest("hex");
  ownedTasks = [{ id: "t1", type: "shell", description: "npm test", command_sha256 }];
}

function startAgent(agentId: string): void {
  processSubagentStart({
    session_id: SESSION,
    transcript_path: join(testDir, "transcript.jsonl"),
    cwd: testDir,
    permission_mode: "default",
    hook_event_name: "SubagentStart",
    agent_id: agentId,
    agent_type: EXECUTOR,
    prompt: "do the task",
  });
  flushPendingWrites();
}

function stopAgent(agentId: string, extra: Partial<SubagentStopInput> & { background_tasks?: unknown[] } = {}) {
  const output = processSubagentStop({
    session_id: SESSION,
    transcript_path: join(testDir, "transcript.jsonl"),
    cwd: testDir,
    permission_mode: "default",
    hook_event_name: "SubagentStop",
    agent_id: agentId,
    agent_type: EXECUTOR,
    last_assistant_message: REPORT,
    ...extra,
  } as SubagentStopInput, { ownedTasks });
  flushPendingWrites();
  return output;
}

function agentStatus(agentId: string): string | undefined {
  return readTrackingState(testDir, SESSION).agents.find((a) => a.agent_id === agentId)?.status;
}

// The HUD is read only inside the trusted root, which for the test runner is the repository: the directory lives
// under its .omc/ and the session state it writes is removed afterwards.
const REPO_OMC = join(process.cwd(), ".omc");

describe("SubagentStop: jobs the agent owns (OMC_BG_JOBS_GATE=1, OMC_SUBAGENT_STOP_GATE=1)", () => {
  beforeEach(() => {
    testDir = mkdtempSync(join(REPO_OMC, "bg-jobs-gate-"));
    mkdirSync(join(testDir, ".omc", "state"), { recursive: true });
    previousGate = process.env.OMC_SUBAGENT_STOP_GATE;
    previousBgGate = process.env.OMC_BG_JOBS_GATE;
    ownedTasks = [];
    process.env.OMC_SUBAGENT_STOP_GATE = "1";
    process.env.OMC_BG_JOBS_GATE = "1";
  });

  afterEach(() => {
    flushPendingWrites();
    rmSync(testDir, { recursive: true, force: true });
    rmSync(join(REPO_OMC, "state", "sessions", SESSION), { recursive: true, force: true });
    if (previousGate === undefined) delete process.env.OMC_SUBAGENT_STOP_GATE;
    else process.env.OMC_SUBAGENT_STOP_GATE = previousGate;
    if (previousBgGate === undefined) delete process.env.OMC_BG_JOBS_GATE;
    else process.env.OMC_BG_JOBS_GATE = previousBgGate;
  });

  it("blocks a stop while a job the agent owns is still running, naming the job and TaskStop", () => {
    startAgent("a1");
    ownNpmTest();

    const output = stopAgent("a1", {
      background_tasks: [{ id: "t1", type: "shell", status: "running", command: "npm test" }],
    });

    expect(output.decision).toBe("block");
    expect(output.reason).toContain("t1");
    expect(output.reason).toContain("TaskStop");
    expect(Buffer.byteLength(output.reason ?? "", "utf8")).toBeLessThanOrEqual(600);
    expect(agentStatus("a1")).toBe("running");
  });

  it("matches a host job to the tracked job by command when the ids differ", () => {
    startAgent("a1");
    ownNpmTest();

    const output = stopAgent("a1", {
      background_tasks: [{ id: "b9", type: "shell", status: "running", command: "npm test" }],
    });

    expect(output.decision).toBe("block");
    expect(output.reason).toContain("b9");
  });

  it("lets the fourth stop complete the agent and records the pass in the replay log", () => {
    startAgent("a1");
    ownNpmTest();
    const hostJobs = [{ id: "t1", type: "shell", status: "running", command: "npm test" }];

    for (let i = 0; i < 3; i++) {
      expect(stopAgent("a1", { background_tasks: hostJobs }).decision).toBe("block");
    }
    const fourth = stopAgent("a1", { background_tasks: hostJobs });

    expect(fourth.decision).toBeUndefined();
    expect(fourth.continue).toBe(true);
    expect(agentStatus("a1")).toBe("completed");
    const interventions = readReplayEvents(testDir, SESSION).filter((e) => e.event === "intervention");
    expect(interventions.some((e) => e.agent === "a1" && (e.reason ?? "").includes("t1"))).toBe(true);
  });

  it("holds a host agent that still owns a running job, as it holds an OMC role", () => {
    processSubagentStart({
      session_id: SESSION,
      transcript_path: join(testDir, "transcript.jsonl"),
      cwd: testDir,
      permission_mode: "default",
      hook_event_name: "SubagentStart",
      agent_id: "a1",
      agent_type: "Explore",
      prompt: "explore the code",
    });
    flushPendingWrites();
    ownNpmTest();

    const output = stopAgent("a1", {
      agent_type: "Explore",
      background_tasks: [{ id: "t1", type: "shell", status: "running", command: "npm test" }],
    });

    expect(output.decision).toBe("block");
    expect(output.reason).toContain("t1");
    expect(agentStatus("a1")).toBe("running");
  });

  it("does not block an agent for a job another agent owns", () => {
    startAgent("a1");

    const output = stopAgent("a1", {
      background_tasks: [{ id: "t1", type: "shell", status: "running", command: "npm test" }],
    });

    expect(output.decision).toBeUndefined();
    expect(agentStatus("a1")).toBe("completed");
  });

  it("ignores a tracked job the host does not confirm as running", () => {
    startAgent("a1");
    ownNpmTest();

    const output = stopAgent("a1", { background_tasks: [] });

    expect(output.decision).toBeUndefined();
    expect(agentStatus("a1")).toBe("completed");
  });

  it("does nothing when the switch is off", () => {
    delete process.env.OMC_BG_JOBS_GATE;
    startAgent("a1");
    ownNpmTest();

    const output = stopAgent("a1", {
      background_tasks: [{ id: "t1", type: "shell", status: "running", command: "npm test" }],
    });

    expect(output.decision).toBeUndefined();
    expect(agentStatus("a1")).toBe("completed");
  });
});

// ---------------------------------------------------------------------------
// Main Stop and team loop (child process)
// ---------------------------------------------------------------------------

interface StopFixture {
  project: string;
  home: string;
  hook: string;
}

function makeStopFixture(hook: string = HOOK): StopFixture {
  const dir = mkdtempSync(join(tmpdir(), "bg-jobs-stop-"));
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  execFileSync("git", ["init"], { cwd: project, stdio: "pipe" });
  return { project, home: join(dir, "home"), hook };
}

function runStop(f: StopFixture, extra: Record<string, unknown>, switches: Record<string, string>): Record<string, unknown> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const name of Object.keys(env)) if (/^(OMC_|DISABLE_OMC)/.test(name)) delete env[name];
  const input = { hook_event_name: "Stop", session_id: SESSION, cwd: f.project, stop_hook_active: false, ...extra };
  const stdout = execFileSync(process.execPath, [f.hook], {
    cwd: f.project,
    input: JSON.stringify(input),
    encoding: "utf8",
    env: {
      ...env,
      HOME: f.home,
      USERPROFILE: f.home,
      CLAUDE_CONFIG_DIR: join(f.home, "claude-config"),
      OMC_STATE_DIR: "",
      OMC_PERSISTENT_MODE_TIMEOUT_MS: "3000",
      ...switches,
    },
    timeout: 20_000,
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function writeSessionJson(f: StopFixture, file: string, value: unknown): void {
  const path = join(f.project, ".omc", "state", "sessions", SESSION, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function activeTeam(f: StopFixture): void {
  const now = new Date().toISOString();
  writeSessionJson(f, "team-state.json", {
    active: true,
    session_id: SESSION,
    current_phase: "team-exec",
    started_at: now,
    last_checked_at: now,
  });
}

function staleHudJob(f: StopFixture): void {
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  writeSessionJson(f, "hud-state.json", {
    timestamp: threeHoursAgo,
    backgroundTasks: [{ id: "old", description: "old job", status: "running", startedAt: threeHoursAgo, agentType: "bash" }],
  });
}

describe("main Stop: host background_tasks and session_crons decide (OMC_BG_JOBS_GATE=1)", () => {
  let f: StopFixture;

  beforeEach(() => {
    f = makeStopFixture();
  });

  afterEach(() => {
    rmSync(join(f.project, ".."), { recursive: true, force: true });
  });

  it("does not let a stale HUD entry silence the stop when the host lists no jobs", () => {
    activeTeam(f);
    staleHudJob(f);

    const output = runStop(f, { background_tasks: [], session_crons: [] }, { OMC_BG_JOBS_GATE: "1" });

    expect(output.decision).toBe("block");
    expect(String(output.reason)).toContain("[TEAM - Phase: team-exec]");
  });

  it("lets a session cron count the host reports hold the stop even when background_tasks is an empty list", () => {
    activeTeam(f);

    const output = runStop(f, { background_tasks: [], session_crons: 2 }, { OMC_BG_JOBS_GATE: "1" });

    expect(output.continue).toBe(true);
    expect(output.suppressOutput).toBe(true);
    expect(output.decision).toBeUndefined();
  });

  it("lets a host job that is still running hold the stop of the team loop even without a recorded owner", () => {
    activeTeam(f);

    const output = runStop(
      f,
      { background_tasks: [{ id: "b9", type: "shell", status: "running", command: "npm test" }], session_crons: [] },
      { OMC_BG_JOBS_GATE: "1" },
    );

    expect(output.continue).toBe(true);
    expect(output.suppressOutput).toBe(true);
    expect(output.decision).toBeUndefined();
  });

  it("with the switch off, a stale HUD entry still silences the stop, and the host job list is not read", () => {
    activeTeam(f);
    staleHudJob(f);

    const output = runStop(f, { background_tasks: [{ id: "b9", type: "shell", status: "running", command: "npm test" }], session_crons: [] }, {});

    expect(output.continue).toBe(true);
    expect(output.decision).toBeUndefined();
  });
});

describe("main Stop: a background omc team wait ends the turn (no switches)", () => {
  let f: StopFixture;

  beforeEach(() => {
    f = makeStopFixture();
    activeTeam(f);
  });

  afterEach(() => {
    rmSync(join(f.project, ".."), { recursive: true, force: true });
  });

  it("lets the turn end while a running omc team wait is in background_tasks", () => {
    const output = runStop(
      f,
      { background_tasks: [{ id: "b1", type: "shell", status: "running", command: "omc team wait alpha" }] },
      {},
    );

    expect(output.continue).toBe(true);
    expect(output.suppressOutput).toBe(true);
    expect(output.decision).toBeUndefined();
  });

  it("blocks in team-exec once the omc team wait has completed", () => {
    const output = runStop(
      f,
      { background_tasks: [{ id: "b1", type: "shell", status: "completed", command: "omc team wait alpha" }] },
      {},
    );

    expect(output.decision).toBe("block");
    expect(String(output.reason)).toContain("[TEAM - Phase: team-exec]");
  });

  it("blocks in team-exec when the only running background job is npm test", () => {
    const output = runStop(
      f,
      { background_tasks: [{ id: "b2", type: "shell", status: "running", command: "npm test" }] },
      {},
    );

    expect(output.decision).toBe("block");
    expect(String(output.reason)).toContain("[TEAM - Phase: team-exec]");
  });

  it("blocks in team-exec when the payload has no background_tasks list", () => {
    const output = runStop(f, {}, {});

    expect(output.decision).toBe("block");
    expect(String(output.reason)).toContain("[TEAM - Phase: team-exec]");
  });
});

describe.each([
  ["no switches", {}],
  ["OMC_BG_JOBS_GATE=1", { OMC_BG_JOBS_GATE: "1" }],
])("main Stop: a background omc team wait refreshes the live modes' heartbeat (%s)", (_label, switches) => {
  let f: StopFixture;

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const stateFile = (name: string) => join(f.project, ".omc", "state", "sessions", SESSION, name);
  const ralph = (startedAt: string, extra: Record<string, unknown> = {}) => ({
    active: true,
    session_id: SESSION,
    iteration: 3,
    max_iterations: 100,
    prompt: "ship it",
    started_at: startedAt,
    updated_at: startedAt,
    last_checked_at: startedAt,
    ...extra,
  });
  const waitStop = () => runStop(
    f,
    { background_tasks: [{ id: "b1", type: "shell", status: "running", command: "omc team wait alpha" }] },
    switches,
  );

  beforeEach(() => {
    f = makeStopFixture();
  });

  afterEach(() => {
    rmSync(join(f.project, ".."), { recursive: true, force: true });
  });

  it("stamps a ralph state 90 minutes old with a new last_checked_at and keeps its other fields", () => {
    const old = minutesAgo(90);
    const before = ralph(old);
    writeSessionJson(f, "ralph-state.json", before);

    const output = waitStop();

    expect(output.continue).toBe(true);
    const after = JSON.parse(readFileSync(stateFile("ralph-state.json"), "utf8")) as Record<string, unknown>;
    expect(Date.parse(String(after.last_checked_at))).toBeGreaterThan(Date.parse(old));
    expect({ ...after, last_checked_at: old }).toEqual(before);
  });

  it("stamps an ultragoal state 90 minutes old with a new last_checked_at and keeps its other fields", () => {
    const old = minutesAgo(90);
    const before = { active: true, session_id: SESSION, current_phase: "executing", started_at: old, updated_at: old, last_checked_at: old };
    writeSessionJson(f, "ultragoal-state.json", before);

    waitStop();

    const after = JSON.parse(readFileSync(stateFile("ultragoal-state.json"), "utf8")) as Record<string, unknown>;
    expect(Date.parse(String(after.last_checked_at))).toBeGreaterThan(Date.parse(old));
    expect({ ...after, last_checked_at: old }).toEqual(before);
  });

  it("stamps a team state in team-exec 90 minutes old and keeps its other fields", () => {
    const old = minutesAgo(90);
    const before = { active: true, session_id: SESSION, current_phase: "team-exec", started_at: old, last_checked_at: old };
    writeSessionJson(f, "team-state.json", before);

    waitStop();

    const after = JSON.parse(readFileSync(stateFile("team-state.json"), "utf8")) as Record<string, unknown>;
    expect(Date.parse(String(after.last_checked_at))).toBeGreaterThan(Date.parse(old));
    expect({ ...after, last_checked_at: old }).toEqual(before);
  });

  it("leaves a ralph state three hours old untouched", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(180)));
    const before = readFileSync(stateFile("ralph-state.json"), "utf8");

    waitStop();

    expect(readFileSync(stateFile("ralph-state.json"), "utf8")).toBe(before);
  });

  it("leaves an inactive ralph state untouched", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(90), { active: false }));
    const before = readFileSync(stateFile("ralph-state.json"), "utf8");

    waitStop();

    expect(readFileSync(stateFile("ralph-state.json"), "utf8")).toBe(before);
  });

  it("leaves another session's ralph state untouched", () => {
    const path = join(f.project, ".omc", "state", "sessions", "other-session", "ralph-state.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(ralph(minutesAgo(90), { session_id: "other-session" })));
    const before = readFileSync(path, "utf8");

    waitStop();

    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("leaves a live ralph state untouched while a cancel signal is in progress", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(90)));
    const now = Date.now();
    writeSessionJson(f, "cancel-signal-state.json", {
      active: true,
      requested_at: new Date(now).toISOString(),
      expires_at: new Date(now + 20_000).toISOString(),
    });
    const before = readFileSync(stateFile("ralph-state.json"), "utf8");

    waitStop();

    expect(readFileSync(stateFile("ralph-state.json"), "utf8")).toBe(before);
  });
});

describe("main Stop: another background job leaves the live modes' heartbeat as it is (OMC_BG_JOBS_GATE=1)", () => {
  let f: StopFixture;

  beforeEach(() => {
    f = makeStopFixture();
  });

  afterEach(() => {
    rmSync(join(f.project, ".."), { recursive: true, force: true });
  });

  it("leaves ralph and ultragoal states 90 minutes old untouched while the running job is not an omc team wait", () => {
    const old = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const modes = {
      "ralph-state.json": { active: true, session_id: SESSION, iteration: 3, max_iterations: 100, prompt: "ship it", started_at: old, updated_at: old, last_checked_at: old },
      "ultragoal-state.json": { active: true, session_id: SESSION, current_phase: "executing", started_at: old, updated_at: old, last_checked_at: old },
    };
    for (const [file, state] of Object.entries(modes)) writeSessionJson(f, file, state);
    const paths = Object.keys(modes).map((file) => join(f.project, ".omc", "state", "sessions", SESSION, file));
    const before = paths.map((path) => readFileSync(path, "utf8"));

    const output = runStop(
      f,
      { background_tasks: [{ id: "b9", type: "shell", status: "running", command: "npm test" }] },
      { OMC_BG_JOBS_GATE: "1" },
    );

    expect(output.continue).toBe(true);
    expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(before);
  });
});

describe.each([
  ["scripts/persistent-mode.mjs", HOOK],
  ["templates/hooks/persistent-mode.mjs", TEMPLATE_HOOK],
])("main Stop: the gate, the early context releases and the heartbeat of the owned work (%s)", (_label, hook) => {
  let f: StopFixture;

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const stateFile = (name: string) => join(f.project, ".omc", "state", "sessions", SESSION, name);
  const ralph = (startedAt: string) => ({
    active: true,
    session_id: SESSION,
    iteration: 3,
    max_iterations: 100,
    prompt: "ship it",
    started_at: startedAt,
    updated_at: startedAt,
    last_checked_at: startedAt,
  });
  const WAIT = [{ id: "b1", type: "shell", status: "running", command: "omc team wait alpha" }];
  // The context fill the hook reads from the transcript: the last input_tokens over a window of 100 tokens.
  const transcriptAt = (fillPercent: number): string => {
    const path = join(f.project, `transcript-${fillPercent}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ context_window: 100, input_tokens: fillPercent })}\n`);
    return path;
  };
  const lastChecked = (name: string): number => Date.parse(String((JSON.parse(readFileSync(stateFile(name), "utf8")) as Record<string, unknown>).last_checked_at));

  beforeEach(() => {
    f = makeStopFixture(hook);
  });

  afterEach(() => {
    rmSync(join(f.project, ".."), { recursive: true, force: true });
  });

  it("stamps a ralph state 90 minutes old when the Stop is released at the context limit", () => {
    const old = minutesAgo(90);
    writeSessionJson(f, "ralph-state.json", ralph(old));

    const output = runStop(f, { background_tasks: WAIT, stop_reason: "context_limit" }, {});

    expect(output.continue).toBe(true);
    expect(lastChecked("ralph-state.json")).toBeGreaterThan(Date.parse(old));
  });

  it("stamps a ralph state 90 minutes old when the context fill reaches 95 percent", () => {
    const old = minutesAgo(90);
    writeSessionJson(f, "ralph-state.json", ralph(old));

    const output = runStop(f, { background_tasks: WAIT, transcript_path: transcriptAt(95) }, {});

    expect(output.continue).toBe(true);
    expect(lastChecked("ralph-state.json")).toBeGreaterThan(Date.parse(old));
  });

  it("keeps the ralph loop blocking at 94 percent, below the critical fill", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(10)));

    const output = runStop(f, { background_tasks: [], transcript_path: transcriptAt(94) }, {});

    expect(output.decision).toBe("block");
  });

  it("lets a session cron the host reports hold the Stop under OMC_BG_JOBS_GATE=1, so the ralph loop does not block", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(10)));

    const output = runStop(f, { background_tasks: [], session_crons: 2 }, { OMC_BG_JOBS_GATE: "1" });

    expect(output.continue).toBe(true);
    expect(output.decision).toBeUndefined();
  });

  it("blocks the ralph loop with a session cron and the switch off, since the host list is not read", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(10)));

    const output = runStop(f, { background_tasks: [], session_crons: 2 }, {});

    expect(output.decision).toBe("block");
  });

  it("stamps a ralph state 90 minutes old on the owned-work branch too, when a running team wait is listed with fresh background work", () => {
    const old = minutesAgo(90);
    writeSessionJson(f, "ralph-state.json", ralph(old));
    writeSessionJson(f, "hud-state.json", {
      timestamp: minutesAgo(0),
      backgroundTasks: [{ id: "job", description: "job", status: "running", startedAt: minutesAgo(0), agentType: "bash" }],
    });

    const output = runStop(f, { background_tasks: WAIT }, {});

    expect(output.continue).toBe(true);
    expect(lastChecked("ralph-state.json")).toBeGreaterThan(Date.parse(old));
  });

  it("leaves a paused autopilot's heartbeat as it is during a running team wait", () => {
    writeSessionJson(f, "autopilot-state.json", {
      active: true,
      session_id: SESSION,
      phase: "execution",
      started_at: minutesAgo(10),
      updated_at: minutesAgo(10),
      last_checked_at: minutesAgo(10),
      paused_at: minutesAgo(5),
    });
    const before = readFileSync(stateFile("autopilot-state.json"), "utf8");

    const output = runStop(f, { background_tasks: WAIT }, {});

    expect(output.continue).toBe(true);
    expect(readFileSync(stateFile("autopilot-state.json"), "utf8")).toBe(before);
  });

  it("leaves a ralph heartbeat as it is when its workflow slot is tombstoned during a running team wait", () => {
    writeSessionJson(f, "ralph-state.json", ralph(minutesAgo(10)));
    writeSessionJson(f, "skill-active-state.json", {
      active_skills: { ralph: { active: false, completed_at: minutesAgo(1) } },
    });
    const before = readFileSync(stateFile("ralph-state.json"), "utf8");

    const output = runStop(f, { background_tasks: WAIT }, {});

    expect(output.continue).toBe(true);
    expect(readFileSync(stateFile("ralph-state.json"), "utf8")).toBe(before);
  });
});

