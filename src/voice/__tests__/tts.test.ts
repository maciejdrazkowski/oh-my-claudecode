import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { speak, stopSpeaking } from "../tts.js";

function fakeEngine(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("speak", () => {
  let dir: string;
  let savedPath: string | undefined;
  let savedHome: string | undefined;
  let savedToken: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-speak-"));
    savedPath = process.env.PATH;
    savedHome = process.env.OMC_HOME;
    savedToken = process.env.OMC_TELEGRAM_BOT_TOKEN;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    process.env.OMC_HOME = join(dir, "omc-home");
    process.env.OMC_TELEGRAM_BOT_TOKEN = "secret-token-value";
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    if (savedToken === undefined) delete process.env.OMC_TELEGRAM_BOT_TOKEN;
    else process.env.OMC_TELEGRAM_BOT_TOKEN = savedToken;
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes the text to the engine and keeps OMC secrets out of its environment", async () => {
    const out = join(dir, "out.txt");
    const envDump = join(dir, "env.txt");
    fakeEngine(dir, "fake-tts", `cat "$1" > "${out}"; env > "${envDump}"`);

    const pid = speak("Done. See link.", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } });

    expect(pid).toBeTypeOf("number");
    await waitFor(() => existsSync(out) && existsSync(envDump));
    expect(readFileSync(out, "utf8")).toBe("Done. See link.");
    expect(readFileSync(envDump, "utf8")).not.toContain("OMC_TELEGRAM_BOT_TOKEN");
    expect(readFileSync(envDump, "utf8")).not.toContain("secret-token-value");
  });

  it("stops the previous speaker when a new reply starts", async () => {
    const pidFile = join(dir, "engine-1.pid");
    fakeEngine(dir, "sleep-tts", `echo $$ > "${pidFile}"; exec sleep 30`);
    const env = { ...process.env, OMC_VOICE_TTS_CMD: "sleep-tts {text_path}" };

    speak("first", { env });
    await waitFor(() => existsSync(pidFile));
    const firstEngine = Number(readFileSync(pidFile, "utf8").trim());
    expect(isAlive(firstEngine)).toBe(true);

    speak("second", { env });
    await waitFor(() => !isAlive(firstEngine));
    expect(isAlive(firstEngine)).toBe(false);
  });

  it("does not start an engine for empty text", () => {
    expect(speak("", { env: { ...process.env, OMC_VOICE_TTS_CMD: "fake-tts {text_path}" } })).toBeNull();
  });

  it("removes the spoken text when stopSpeaking() interrupts the engine", async () => {
    const stateDir = join(dir, "omc-home", "state");
    const pidFile = join(dir, "long-engine.pid");
    fakeEngine(dir, "long-tts", `echo $$ > "${pidFile}"; exec sleep 30`);
    const env = { ...process.env, OMC_VOICE_TTS_CMD: "long-tts {text_path}" };
    const spokenTexts = () => readdirSync(stateDir).filter((name) => name.startsWith("voice-speech-"));

    speak("a long reply", { env });
    await waitFor(() => existsSync(pidFile));
    const engine = Number(readFileSync(pidFile, "utf8").trim());
    expect(spokenTexts()).toHaveLength(1);

    expect(stopSpeaking()).toBe(true);
    expect(spokenTexts()).toEqual([]);
    await waitFor(() => !isAlive(engine));
  });

  it("removes the speaker record once the engine has ended", async () => {
    const out = join(dir, "done.txt");
    const speakerRecord = join(dir, "omc-home", "state", "voice-speaker.pid");
    fakeEngine(dir, "quick-tts", `cat "$1" > "${out}"`);

    speak("short reply", { env: { ...process.env, OMC_VOICE_TTS_CMD: "quick-tts {text_path}" } });

    await waitFor(() => existsSync(out));
    await waitFor(() => !existsSync(speakerRecord));
  });

  it("does not signal a process that does not hold the start identity in the speaker record", async () => {
    mkdirSync(join(dir, "omc-home", "state"), { recursive: true });
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    other.unref();
    const pid = other.pid as number;
    try {
      // The record names the pid but carries an identity the process does not have: a reused pid.
      writeFileSync(join(dir, "omc-home", "state", "voice-speaker.pid"), `${pid}\n0\n${join(dir, "omc-home", "state", "voice-speech-old.txt")}\n`);

      expect(stopSpeaking()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(isAlive(pid)).toBe(true);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });
});
