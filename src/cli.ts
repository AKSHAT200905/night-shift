import { nodeTestExecutor } from './executor.ts';
import { hunt } from './hunt.ts';

function readFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

const args = process.argv.slice(2);
const batches = Number(readFlag(args, '--batches') ?? '3');
if (!Number.isInteger(batches) || batches < 1) {
  console.error('--batches must be a positive integer');
  process.exit(2);
}

const summary = await hunt({
  batches,
  executor: nodeTestExecutor,
  runId: readFlag(args, '--run-id'),
});

console.log(`run ${summary.runId}: batches ${summary.completedBatches.join(',') || 'none'} complete`);
for (const tally of summary.tallies) {
  console.log(`${summary.flaky.includes(tally.file) ? 'FLAKY' : 'stable'} ${tally.file} pass=${tally.passes} fail=${tally.failures}`);
}
