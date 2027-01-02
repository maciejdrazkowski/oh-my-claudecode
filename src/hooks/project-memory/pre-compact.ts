/**
 * PreCompact Handler for Project Memory
 * Ensures project memory (especially user directives) survives compaction
 */

import { isTunerOn } from '../../features/tuner/state.js';
import { resolveHookMemoryRoot } from './root.js';
import { loadProjectMemory } from './storage.js';
import { activeDirectives } from './directive-lifecycle.js';
import { isServedByPage } from './types.js';
import { isAutomaticNote, shownTextOf } from '../memory-recall/candidates.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import {
  formatContextSummary,
  formatContextSummaryWithFrame,
  projectMemoryFrameEnabled,
} from './formatter.js';

export interface PreCompactInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: 'PreCompact';
  trigger: 'manual' | 'auto';
  custom_instructions?: string;
}

export interface PreCompactOutput {
  continue: boolean;
  systemMessage?: string;
}

/**
 * Process PreCompact hook - inject project memory into system message
 * This ensures user directives and project context survive compaction
 */
export async function processPreCompact(input: PreCompactInput): Promise<PreCompactOutput> {
  try {
    const projectRoot = resolveHookMemoryRoot(input.cwd);
    if (!projectRoot) {
      return { continue: true };
    }

    const loaded = await loadProjectMemory(projectRoot);
    if (!loaded) {
      return { continue: true };
    }
    // Under OMC_MEMORY=1 the message holds no directives and no manual notes: they need an approval this hook does not read.
    // Only automatic notes stay. A note moved to a wiki page is left out while its text is the one moved, as at session start.
    const memorySwitchOn = memorySwitch('memory');
    const memory = {
      ...loaded,
      userDirectives: memorySwitchOn ? [] : loaded.userDirectives,
      customNotes: loaded.customNotes
        .filter((note) => !isServedByPage(projectRoot, note) && (!memorySwitchOn || isAutomaticNote(note)))
        // Under the switch every note left is automatic: it carries the label the session start gives such a note.
        .map((note) => (memorySwitchOn ? { ...note, content: shownTextOf({ text: note.content, automatic: true }) } : note)),
    };

    // Check if there's critical info to preserve
    const hasCriticalInfo =
      activeDirectives(memory.userDirectives, Date.now()).length > 0 ||
      memory.hotPaths.length > 0 ||
      memory.techStack.languages.length > 0 ||
      memory.customNotes.length > 0;

    if (!hasCriticalInfo) {
      return { continue: true };
    }

    // Format memory for re-injection
    // Opt-in (OMC_PROJECT_MEMORY_FRAME=1 or true): framed summary and the matching wording.
    // With the switch off the message is the same as before.
    const frameOn = projectMemoryFrameEnabled();
    // The switch is read where the session runs: `omc tune on` in a linked worktree writes it for that worktree.
    const context = { tunerOn: isTunerOn(input.cwd) };
    const contextSummary = frameOn
      ? await formatContextSummaryWithFrame(memory, context)
      : formatContextSummary(memory, context);

    // Build system message for post-compaction. Under OMC_MEMORY=1 there are no directives in it, so the closing paragraph about them is left out.
    const closing = frameOn
      ? "**IMPORTANT:** Recorded directives are reference material (see the frame above); the current task and the user's latest instruction take precedence."
      : '**IMPORTANT:** These user directives must be followed throughout the session, even after compaction.';
    // Under OMC_MEMORY=1 the message holds no directives, so its first line names the project context only.
    const firstLine = memorySwitchOn
      ? 'The following project context is preserved after compaction for reference:'
      : frameOn
        ? 'The following project context and recorded user directives are preserved after compaction for reference:'
        : 'The following project context and user directives must be preserved after compaction:';
    const systemMessage = [
      '# Project Memory (Post-Compaction Recovery)',
      '',
      firstLine,
      '',
      contextSummary,
      ...(memorySwitchOn ? [] : ['', closing]),
    ].join('\n');

    return {
      continue: true,
      systemMessage,
    };
  } catch (error) {
    console.error('Error in project memory PreCompact handler:', error);
    return { continue: true };
  }
}
