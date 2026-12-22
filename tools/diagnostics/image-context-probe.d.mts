export const PROBE_SIZES: number[];
export const PROBE_OUTPUT: string;

export interface ProbeReply {
  text: string;
  inputTokens: number | undefined;
}

export function probeTranscript(items?: number): { text: string; answers: { question: string; expected: string }[] };
export function probeTable(rows: { size_px: number; input_tokens: number }[]): string;
export function runImageContextProbe(options: {
  complete: (request: { prompt: string; images?: Buffer[] }) => Promise<ProbeReply>;
  write: (path: string, text: string) => unknown;
  sizes?: number[];
}): Promise<{ exitCode: number; table: string; result: Record<string, unknown> }>;
export function register(on: (...args: unknown[]) => unknown): void;
