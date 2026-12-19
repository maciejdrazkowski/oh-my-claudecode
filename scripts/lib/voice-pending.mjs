/* global process */
// The note text follows oh-my-pi src/live/prompts/voice-request.md (MIT).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { processStartIdentity } from './state-lock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Written by `omc voice listen` when a spoken request reached a pane. */
export const VOICE_PENDING_FILE = 'voice-pending.json';
/** Written by the speech engine runner (src/voice/tts.ts). */
export const VOICE_SPEAKER_PID_FILE = 'voice-speaker.pid';
export const VOICE_PENDING_MAX_AGE_MS = 60_000;
export const SPOKEN_REQUEST_NOTE =
  'Spoken request: answer in up to 3 short sentences, no tables or code, ask one question at a time.';

/**
 * Stops the speech whose record is in stateRoot. The record is two lines: the runner's pid, then its start
 * identity (src/voice/tts.ts). The group is signalled only while the pid still has that identity: a reused pid
 * belongs to another process.
 */
function interruptSpeech(stateRoot) {
  const pidPath = join(stateRoot, VOICE_SPEAKER_PID_FILE);
  if (!existsSync(pidPath)) return;
  const [pidText = '', identity = ''] = readFileSync(pidPath, 'utf8').split('\n');
  rmSync(pidPath, { force: true });
  const pid = Number.parseInt(pidText, 10);
  const startIdentity = identity.trim();
  if (!Number.isInteger(pid) || pid <= 0 || startIdentity === '') return;
  if (processStartIdentity(pid) !== startIdentity) return;
  try {
    // The speech runner leads its own process group; the group holds the engine.
    process.kill(-pid, 'SIGTERM');
  } catch {
    // Already finished.
  }
}

/**
 * Consumes the marker in stateRoot. Returns the note for a request spoken less
 * than 60 seconds ago, and interrupts the speech then; an older or unreadable
 * marker is removed without a note.
 */
export function consumeVoicePending(stateRoot, now) {
  const markerPath = join(stateRoot, VOICE_PENDING_FILE);
  if (!existsSync(markerPath)) return null;
  let createdAt = Number.NaN;
  try {
    createdAt = JSON.parse(readFileSync(markerPath, 'utf8')).createdAt;
  } catch {
    // Unreadable marker: treated as stale below.
  }
  rmSync(markerPath, { force: true });
  const age = now - createdAt;
  if (!Number.isFinite(age) || age < 0 || age > VOICE_PENDING_MAX_AGE_MS) return null;
  interruptSpeech(stateRoot);
  // The blank line ends this note as the other prompt notes do; without it the next note is glued to it.
  return `${SPOKEN_REQUEST_NOTE}\n\n`;
}

/** Resolves the global state root from the compiled helper, then consumes the marker. */
export async function consumeSpokenRequestNote(now) {
  const pathsModule = join(__dirname, '..', '..', 'dist', 'utils', 'paths.js');
  if (!existsSync(pathsModule)) return null;
  const { getGlobalOmcStateRoot } = await import(pathToFileURL(pathsModule).href);
  return consumeVoicePending(getGlobalOmcStateRoot(), now);
}
