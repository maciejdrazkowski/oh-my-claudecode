export interface NpxLaunch {
  command: string;
  prefix: string[];
}

/** How to start npx: the arguments go after `prefix`; null when npx cannot be found. See browser-profiles.mjs. */
export function resolveNpx(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  exists?: (path: string) => boolean;
}): NpxLaunch | null;
