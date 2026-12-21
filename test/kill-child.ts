import path from 'node:path';
import { hunt } from '../src/hunt.ts';

const [flakyDir, codeDir, stateDir, runsDir] = process.argv.slice(2);
let calls = 0;

await hunt({
  flakyDir,
  codeDir,
  stateDir,
  runsDir,
  batches: 4,
  runId: 'killed',
  executor: async (file) => {
    calls++;
    if (calls === 45) process.exit(1);
    const n = calls;
    return { ok: path.basename(file) !== 'a.test.ts' || n % 2 === 0, output: 'a failed' };
  },
});
