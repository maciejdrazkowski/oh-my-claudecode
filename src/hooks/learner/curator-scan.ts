/**
 * Skill curator: lists the learned skills on disk. Kept apart from curator.ts because the skill finder lives in
 * bridge.ts, which imports the usage counter from curator.ts.
 */

import { readFileSync, statSync } from 'fs';

import { findSkillFiles, parseSkillFile } from './bridge.js';
import type { CuratorSkill, SkillSource } from './curator.js';

const SOURCES: ReadonlySet<string> = new Set<SkillSource>(['extracted', 'promoted', 'manual']);

/** Lists the learned skill files of a scope with their source and modification time. */
export function scanCuratorSkills(projectRoot: string, scope: 'user' | 'project' | 'all' = 'all'): CuratorSkill[] {
  return findSkillFiles(projectRoot, { scope }).map((candidate): CuratorSkill => {
    const parsed = parseSkillFile(readFileSync(candidate.path, 'utf8'));
    const source = (parsed?.metadata as { source?: unknown } | undefined)?.source;
    return {
      path: candidate.path,
      scope: candidate.scope,
      source: typeof source === 'string' && SOURCES.has(source) ? (source as SkillSource) : null,
      mtimeMs: statSync(candidate.path).mtimeMs,
    };
  });
}
