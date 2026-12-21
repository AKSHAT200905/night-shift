import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FileDurableRunStore } from '@future-agi/omega-core';
import { hunt, isFlaky, mergeTallies, runBatch } from '../src/hunt.ts';
import type { TestExecutor } from '../src/executor.ts';

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'hunt-'));
  const flakyDir = path.join(root, 'flaky');
  await mkdir(flakyDir, { recursive: true });
  for (const name of ['a.test.ts', 'b.test.ts']) await writeFile(path.join(flakyDir, name), name);
  return {
    flakyDir,
    codeDir: root,
    stateDir: path.join(root, 'state'),
    runsDir: path.join(root, 'runs'),
    logFile: (id: string) => path.join(root, 'runs', `${id}.jsonl`),
  };
}

async function events(file: string) {
  const text = await readFile(file, 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { ts: string; event: string; batch?: number; file?: string });
}

function scripted(): { executor: TestExecutor; calls: string[] } {
  const calls: string[] = [];
  const counters = new Map<string, number>();
  const executor: TestExecutor = async (file) => {
    const name = path.basename(file);
    calls.push(name);
    const n = (counters.get(name) ?? 0) + 1;
    counters.set(name, n);
    if (name === 'a.test.ts') return { ok: n % 2 === 0, output: `a failed run ${n}` };
    return { ok: true, output: '' };
  };
  return { executor, calls };
}

describe('runBatch', () => {
  it('runs each file the requested number of times and records errors', async () => {
    const { executor, calls } = scripted();
    const result = await runBatch(1, ['x/a.test.ts', 'x/b.test.ts'], executor, 10);
    assert.strictEqual(calls.length, 20);
    const a = result.files[0];
    assert.strictEqual(a.passes, 5);
    assert.strictEqual(a.failures, 5);
    assert.ok(a.errors[0].includes('a failed run'));
    assert.strictEqual(result.files[1].failures, 0);
  });

  it('counts a throwing executor as a failure', async () => {
    const result = await runBatch(1, ['a.test.ts'], async () => {
      throw new Error('boom');
    }, 3);
    assert.strictEqual(result.files[0].failures, 3);
    assert.deepStrictEqual(result.files[0].errors, ['boom', 'boom', 'boom']);
  });
});

describe('flaky detection', () => {
  it('requires both a pass and a failure', () => {
    assert.strictEqual(isFlaky({ passes: 3, failures: 0 }), false);
    assert.strictEqual(isFlaky({ passes: 0, failures: 3 }), false);
    assert.strictEqual(isFlaky({ passes: 1, failures: 1 }), true);
  });

  it('merges tallies across batches', () => {
    const merged = mergeTallies([
      { batch: 1, files: [{ file: 'a', passes: 10, failures: 0, errors: [] }] },
      { batch: 2, files: [{ file: 'a', passes: 0, failures: 10, errors: ['x'] }] },
    ]);
    assert.strictEqual(merged[0].passes, 10);
    assert.strictEqual(merged[0].failures, 10);
    assert.strictEqual(isFlaky(merged[0]), true);
  });
});

describe('hunt', () => {
  it('runs all batches, checkpoints them and logs the events', async () => {
    const ws = await workspace();
    const { executor, calls } = scripted();
    const summary = await hunt({ ...ws, batches: 3, executor, runId: 'r1' });
    assert.deepStrictEqual(summary.completedBatches, [1, 2, 3]);
    assert.strictEqual(calls.length, 60);
    assert.deepStrictEqual(summary.flaky, [path.join(ws.flakyDir, 'a.test.ts')]);
    const log = await events(ws.logFile('r1'));
    const kinds = log.map((entry) => entry.event);
    assert.strictEqual(kinds[0], 'start');
    assert.strictEqual(kinds.filter((kind) => kind === 'batch').length, 3);
    assert.strictEqual(kinds.filter((kind) => kind === 'flaky-found').length, 1);
    assert.strictEqual(kinds[kinds.length - 1], 'finish');
    assert.ok(log.every((entry) => !Number.isNaN(Date.parse(entry.ts))));
    const records = await new FileDurableRunStore(path.join(ws.stateDir, 'runs.json')).list('succeeded');
    assert.strictEqual(records.length, 3);
    for (const record of records) {
      assert.ok(record.checkpoints.some((checkpoint) => /^Batch \d complete\.$/.test(checkpoint.reason)));
    }
  });

  it('resumes after a real kill without repeating finished batches', async () => {
    const ws = await workspace();
    const child = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, 'kill-child.ts'), ws.flakyDir, ws.codeDir, ws.stateDir, ws.runsDir],
      { encoding: 'utf8' },
    );
    assert.strictEqual(child.status, 1);
    const before = await events(ws.logFile('killed'));
    assert.deepStrictEqual(before.filter((e) => e.event === 'batch').map((e) => e.batch), [1, 2]);
    assert.ok(!before.some((e) => e.event === 'finish'));

    const second = scripted();
    const resumed = await hunt({ ...ws, batches: 4, executor: second.executor, runId: 'killed' });
    assert.deepStrictEqual(resumed.completedBatches, [1, 2, 3, 4]);
    assert.deepStrictEqual(resumed.executedBatches, [3, 4]);
    assert.strictEqual(second.calls.length, 40);
    const log = await events(ws.logFile('killed'));
    assert.strictEqual(log.filter((e) => e.event === 'resume').length, 1);
    assert.deepStrictEqual(log.filter((e) => e.event === 'batch').map((e) => e.batch), [1, 2, 3, 4]);
    assert.strictEqual(log.filter((e) => e.event === 'flaky-found').length, 1);
    assert.strictEqual(log[log.length - 1].event, 'finish');
  });
});
