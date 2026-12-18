/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off), except the `omc skill-curator` command.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */

import { mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';

import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

export type SkillSource = 'extracted' | 'promoted' | 'manual';

/** Usage and policy record of one learned skill, keyed by its absolute path in usage.json. */
export interface SkillUsageRecord {
  /** Number of sessions in which the skill was injected. */
  injections: number;
  /** Epoch milliseconds of the first recorded injection. */
  firstSeen: number;
  /** Epoch milliseconds of the last injection, or null when never injected. */
  lastInjected: number | null;
  pinned: boolean;
  locked: boolean;
  adopted: boolean;
  state: 'active' | 'stale' | 'archived';
}

export type SkillUsageMap = Record<string, SkillUsageRecord>;

export function isSkillCuratorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_SKILL_CURATOR === '1';
}

export function skillCuratorPaths(): {
  root: string;
  usageFile: string;
  ledgerFile: string;
  stateFile: string;
  archiveDir: string;
  backupsDir: string;
} {
  const root = getGlobalOmcStatePath('skill-curator');
  return {
    root,
    usageFile: join(root, 'usage.json'),
    ledgerFile: join(root, 'ledger.jsonl'),
    stateFile: join(root, 'state.json'),
    archiveDir: join(root, 'archive'),
    backupsDir: join(root, 'backups'),
  };
}

export function readSkillUsage(): SkillUsageMap {
  try {
    const parsed: unknown = JSON.parse(readFileSync(skillCuratorPaths().usageFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as SkillUsageMap) : {};
  } catch {
    return {};
  }
}

function writeSkillUsage(usage: SkillUsageMap): void {
  const { usageFile } = skillCuratorPaths();
  mkdirSync(dirname(usageFile), { recursive: true });
  atomicWriteJsonSync(usageFile, usage);
}

function newUsageRecord(now: number): SkillUsageRecord {
  return {
    injections: 0,
    firstSeen: now,
    lastInjected: null,
    pinned: false,
    locked: false,
    adopted: false,
    state: 'active',
  };
}

/** Counts one injection for each path. Called once per session and path by markSkillsInjected. */
export function recordSkillUsage(paths: string[], now: number): void {
  if (paths.length === 0) return;
  const usage = readSkillUsage();
  for (const path of paths) {
    const record = usage[path] ?? newUsageRecord(now);
    record.injections += 1;
    record.lastInjected = now;
    record.state = 'active';
    usage[path] = record;
  }
  writeSkillUsage(usage);
}
