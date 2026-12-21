import { test } from 'node:test';
import assert from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import { startExport } from '../export-job.ts';

test('export is finished after the expected wait', async () => {
  const job = startExport(['a', 'b', 'c']);
  await sleep(80);
  assert.ok(job.isDone());
  assert.deepStrictEqual(job.result(), ['A', 'B', 'C']);
});
