/**
 * omc-lokalne: writes the golden file of the JEV_STAGES and OWNER_TAIL tests (jev-compaction-ours-d3b.golden.json) from a given module.
 * Usage: node src/__tests__/jev-compaction-ours-d3b-golden-gen.mjs <module path> <output path>
 * The module is loaded the way the harness loads it (load, goldenInputs, goldenRun from jev-compaction-ours-d3b-harness.mjs); every input of goldenInputs()
 * is run with the switches unset (goldenRun with no extra environment) and the result is stored under the input's name.
 */
import process from 'node:process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { goldenInputs, goldenRun } from './jev-compaction-ours-d3b-harness.mjs';

const [modulePath, outputPath] = process.argv.slice(2);
if (!modulePath || !outputPath) {
  process.stderr.write('usage: node jev-compaction-ours-d3b-golden-gen.mjs <module path> <output path>\n');
  process.exit(2);
}

const mod = await import(pathToFileURL(resolve(modulePath)).href);
const golden = {};
for (const input of goldenInputs()) golden[input.name] = await goldenRun(mod, input, {});
writeFileSync(resolve(outputPath), `${JSON.stringify(golden, null, 2)}\n`);
