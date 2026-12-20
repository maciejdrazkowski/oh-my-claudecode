/**
 * omc-lokalne: advisor calls and the session start, taken from the whole transcript.
 *
 * parseTranscript reads only the last 4 MB of a large transcript, so it cannot give either value. The first refresh of a
 * session reads the transcript from its beginning; every later one reads only the lines completed since. The position,
 * the first timestamp and the advisor block ids are saved per session, next to the other HUD state. A long scan also
 * saves them on its way.
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync, type Stats } from "fs";
import { createHash } from "crypto";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import { resolveSessionStatePaths, validateWorkingDirectory } from "../lib/worktree-paths.js";

const STATE_NAME = "hud-session-counts";
const CHUNK_BYTES = 1024 * 1024;
/** A scan saves after about so many new bytes, so that a process stopped on the way leaves its progress. */
const SAVE_BYTES = 16 * 1024 * 1024;
/** So many bytes at the start of the file and before the saved position must be unchanged for a scan to continue. */
const ANCHOR_BYTES = 4096;
const NEWLINE = 0x0a;
const ADVISOR_MARK = Buffer.from('"advisor"');

export interface SessionCounts {
  advisorCalls: number;
  /** First timestamp in file order; null while no complete line carries one. */
  firstTimestamp: string | null;
}

interface ScanState {
  version: 1;
  transcriptPath: string;
  dev: number;
  ino: number;
  /** Bytes already counted; always the end of a complete line. */
  offset: number;
  anchor: string;
  firstTimestamp: string | null;
  advisorIds: string[];
  advisorCallsWithoutId: number;
}

interface Tally {
  firstTimestamp: string | null;
  advisorIds: Set<string>;
  advisorCallsWithoutId: number;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function readBytes(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  return buffer.subarray(0, readSync(fd, buffer, 0, length, position));
}

function anchorOf(fd: number, offset: number): string {
  const length = Math.min(offset, ANCHOR_BYTES);
  return createHash("sha256")
    .update(readBytes(fd, 0, length))
    .update(readBytes(fd, offset - length, length))
    .digest("hex");
}

/** The saved scan of this very file, or null: none, damaged, of another file, or the file was cut or rewritten. */
function readSavedScan(statePath: string, transcriptPath: string, fd: number, stat: Stats): ScanState | null {
  try {
    const saved = JSON.parse(readFileSync(statePath, "utf-8")) as ScanState | null;
    const usable =
      saved?.version === 1 &&
      saved.transcriptPath === transcriptPath &&
      saved.dev === stat.dev &&
      saved.ino === stat.ino &&
      isCount(saved.offset) &&
      // A cut file, rejected without reading it. The anchor would differ too, as its read comes back short.
      saved.offset <= stat.size &&
      (saved.firstTimestamp === null ||
        (typeof saved.firstTimestamp === "string" && Number.isFinite(Date.parse(saved.firstTimestamp)))) &&
      Array.isArray(saved.advisorIds) &&
      saved.advisorIds.every((id) => typeof id === "string") &&
      isCount(saved.advisorCallsWithoutId) &&
      saved.anchor === anchorOf(fd, saved.offset);
    return usable ? saved : null;
  } catch {
    return null;
  }
}

function countLine(line: Buffer, tally: Tally): void {
  const wantsStart = tally.firstTimestamp === null;
  // Only a line that can change a value is parsed.
  if (!wantsStart && !line.includes(ADVISOR_MARK)) return;

  let entry: { type?: unknown; timestamp?: unknown; message?: { content?: unknown } | null } | null;
  try {
    entry = JSON.parse(line.toString("utf-8"));
  } catch {
    return;
  }
  if (wantsStart && typeof entry?.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp))) {
    tally.firstTimestamp = entry.timestamp;
  }

  // A call is a server_tool_use block named "advisor" in an assistant row, counted once per block id.
  const content = entry?.type === "assistant" ? entry.message?.content : null;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== "server_tool_use" || block.name !== "advisor") continue;
    if (typeof block.id === "string" && block.id) {
      tally.advisorIds.add(block.id);
    } else {
      tally.advisorCallsWithoutId++;
    }
  }
}

/**
 * Counts the complete lines between start and end and returns the position just past the last of them. On the way, save
 * is called with such a position, and the tally then holds exactly the lines before it.
 */
function countCompleteLines(
  fd: number,
  start: number,
  end: number,
  tally: Tally,
  save: (offset: number) => void,
): number {
  const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, end - start));
  const unfinished: Buffer[] = [];
  let counted = start;
  let saved = start;
  let position = start;
  while (position < end) {
    const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
    if (bytes <= 0) break;
    const read = chunk.subarray(0, bytes);
    let from = 0;
    for (let newline = read.indexOf(NEWLINE); newline !== -1; newline = read.indexOf(NEWLINE, from)) {
      const piece = read.subarray(from, newline);
      countLine(unfinished.length > 0 ? Buffer.concat([...unfinished, piece]) : piece, tally);
      unfinished.length = 0;
      from = newline + 1;
      counted = position + from;
    }
    // A copy, because the next read overwrites the chunk.
    if (from < bytes) unfinished.push(Buffer.from(read.subarray(from)));
    position += bytes;
    if (counted - saved >= SAVE_BYTES) {
      save(counted);
      saved = counted;
    }
  }
  return counted;
}

/**
 * Counts over the whole transcript, or null when it cannot be read. Never throws; when the state cannot be saved, the
 * next refresh scans the same bytes again.
 */
export function readSessionCounts(
  transcriptPath: string | undefined,
  directory: string,
  sessionId?: string,
): SessionCounts | null {
  if (!transcriptPath) return null;
  try {
    // The same root as for the HUD state (state.ts): never a repository other than the one the process runs in.
    const statePaths = resolveSessionStatePaths(STATE_NAME, sessionId, validateWorkingDirectory(directory));
    const fd = openSync(transcriptPath, "r");
    try {
      const stat = fstatSync(fd);
      const saved = readSavedScan(statePaths.effectiveRead, transcriptPath, fd, stat);
      const tally: Tally = {
        firstTimestamp: saved?.firstTimestamp ?? null,
        advisorIds: new Set(saved?.advisorIds),
        advisorCallsWithoutId: saved?.advisorCallsWithoutId ?? 0,
      };
      let savedOffset = saved?.offset;
      const save = (offset: number): void => {
        if (offset === savedOffset) return;
        const next: ScanState = {
          version: 1,
          transcriptPath,
          dev: stat.dev,
          ino: stat.ino,
          offset,
          anchor: anchorOf(fd, offset),
          firstTimestamp: tally.firstTimestamp,
          advisorIds: [...tally.advisorIds],
          advisorCallsWithoutId: tally.advisorCallsWithoutId,
        };
        try {
          atomicWriteJsonSync(statePaths.effectiveWrite, next);
          savedOffset = offset;
        } catch (error) {
          if (process.env.OMC_DEBUG) {
            console.error("[HUD] Session count state write error:", error instanceof Error ? error.message : error);
          }
        }
      };
      save(countCompleteLines(fd, saved?.offset ?? 0, stat.size, tally, save));

      return {
        advisorCalls: tally.advisorIds.size + tally.advisorCallsWithoutId,
        firstTimestamp: tally.firstTimestamp,
      };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (process.env.OMC_DEBUG) {
      console.error("[HUD] Session count read error:", error instanceof Error ? error.message : error);
    }
    return null;
  }
}
