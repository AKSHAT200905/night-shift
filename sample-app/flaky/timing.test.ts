import { test } from 'node:test';
import assert from 'node:assert';
import { startExport } from '../export-job.ts';

test('export is finished after the expected wait', async () => {
  const job = startExport(['a', 'b', 'c']);
  await job.finished;
  assert.ok(job.isDone());
  assert.deepStrictEqual(job.result(), ['A', 'B', 'C']);
});
