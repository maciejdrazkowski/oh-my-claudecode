import { describe, expect, it } from 'vitest';

import { pngSize } from '../../scripts/lib/png-resize.mjs';
import { PROBE_OUTPUT, PROBE_SIZES, probeTable, probeTranscript, runImageContextProbe } from '../../tools/diagnostics/image-context-probe.mjs';

/** A host stand-in: an image costs about its pixel count, a text about its length; the reader answers a question with the code it asks for. */
function fakeHost() {
  const requests: { prompt: string; images?: Buffer[] }[] = [];
  const written: [string, string][] = [];
  const codes = new Map(probeTranscript().answers.map((a) => [a.question, a.expected]));
  const complete = async (request: { prompt: string; images?: Buffer[] }) => {
    requests.push(request);
    const images = request.images ?? [];
    const imageTokens = images.reduce((sum, png) => {
      const size = pngSize(png);
      return sum + Math.round(((size?.width ?? 0) * (size?.height ?? 0)) / 750);
    }, 0);
    const code = codes.get(request.prompt);
    return { text: code ?? 'OK', inputTokens: 20 + imageTokens + Math.round(request.prompt.length / 4) };
  };
  const write = (path: string, text: string) => {
    written.push([path, text]);
  };
  return { complete, write, requests, written };
}

describe('image context probe', () => {
  it('builds a transcript whose codes are distinct and in the questions', () => {
    const transcript = probeTranscript();
    expect(transcript.answers).toHaveLength(20);
    expect(new Set(transcript.answers.map((a) => a.expected)).size).toBe(20);
    for (const a of transcript.answers) expect(transcript.text).toContain(a.expected);
    expect(transcript.text.length).toBeGreaterThan(2000);
  });

  it('prints a size and token table and exits 0 when the largest size costs more than 512 px', async () => {
    const host = fakeHost();
    const run = await runImageContextProbe({ complete: host.complete, write: host.write });
    expect(run.exitCode).toBe(0);
    const lines = run.table.split('\n');
    expect(lines[0]).toBe('size_px,input_tokens');
    expect(lines).toHaveLength(PROBE_SIZES.length + 1);
    const tokens = (size: number) => Number(lines.find((l) => l.startsWith(`${size},`))?.split(',')[1]);
    expect(tokens(1568)).toBeGreaterThan(tokens(512));
  });

  it('measures the literal reading as the share of answers that carry the code', async () => {
    const host = fakeHost();
    const run = await runImageContextProbe({ complete: host.complete, write: host.write });
    expect(run.result.literal_accuracy).toBe(1);
    expect(run.result.screenshot_accuracy).toEqual({ 1568: 1, 768: 1, 512: 1 });
    expect(run.result.messages_image).toBe('owner');
    expect(host.written).toHaveLength(1);
    expect(host.written[0][0]).toBe(PROBE_OUTPUT);
    expect(JSON.parse(host.written[0][1]).literal_accuracy).toBe(1);
  });

  it('exits 1 when a size is missing from the measurement', async () => {
    const host = fakeHost();
    const run = await runImageContextProbe({ complete: host.complete, write: host.write, sizes: [256, 512] });
    expect(run.exitCode).toBe(1);
  });

  it('formats the table of rows', () => {
    expect(probeTable([{ size_px: 256, input_tokens: 90 }, { size_px: 512, input_tokens: 310 }])).toBe('size_px,input_tokens\n256,90\n512,310');
  });
});
