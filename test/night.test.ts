import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { analyse, importPaths, parseDiagnosis, readFinding } from '../src/detective.ts';
import { classifyError, runNight } from '../src/night.ts';
import type { TestExecutor } from '../src/executor.ts';

const REPLY = JSON.stringify({ cause: 'shared state', evidence: ['let total = 0'], suggestedFix: 'reset it' });

class ModelError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function fakeModel(behaviour: (call: number) => string | Error, clock: () => number = () => 0) {
  const calls: { at: number; prompt: string }[] = [];
  const provider: ModelProvider = {
    id: 'fake:model',
    supports: ['text'],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const last = [...request.messages].reverse().find((message) => message.role === 'user');
      calls.push({ at: clock(), prompt: JSON.stringify(last) });
      const outcome = behaviour(calls.length);
      if (outcome instanceof Error) throw outcome;
      return { content: outcome };
    },
  };
  return { provider, calls };
}

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'night-'));
  const flakyDir = path.join(root, 'flaky');
  await mkdir(flakyDir, { recursive: true });
  await writeFile(path.join(root, 'lib.ts'), 'export const MARKER_FROM_LIB = 1;\n');
  await writeFile(path.join(flakyDir, 'a.test.ts'), "import { MARKER_FROM_LIB } from '../lib.ts';\n");
  await writeFile(path.join(flakyDir, 'b.test.ts'), 'export {};\n');
  return { root, flakyDir, runsDir: path.join(root, 'runs') };
}

function clock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function alternating(): TestExecutor {
  const counts = new Map<string, number>();
  return async (file) => {
    const n = (counts.get(file) ?? 0) + 1;
    counts.set(file, n);
    if (path.basename(file) === 'a.test.ts') return { ok: n % 2 === 0, output: `failure ${n}` };
    return { ok: true, output: '' };
  };
}

async function logEvents(runsDir: string) {
  const text = await readFile(path.join(runsDir, 'night.jsonl'), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { event: string; kind?: string; message?: string });
}

describe('detective', () => {
  it('extracts relative imports only', () => {
    assert.deepStrictEqual(importPaths("import a from './a.ts';\nimport b from 'node:fs';\nimport c from '../c.ts';"), ['./a.ts', '../c.ts']);
  });

  it('handles very long input in linear time', () => {
    const long = `import${' '.repeat(200_000)}x ${'from '.repeat(50_000)}`;
    const started = Date.now();
    assert.deepStrictEqual(importPaths(long), []);
    assert.deepStrictEqual(importPaths(`import${' '.repeat(100_000)}( './a.ts'`), ['./a.ts']);
    assert.ok(Date.now() - started < 2000);
  });

  it('keeps a valid shortCause and shortens an invalid one to 15 words', () => {
    const ok = parseDiagnosis('{"cause":"c","shortCause":"Shared state leaks.","evidence":["e"],"suggestedFix":"f"}');
    assert.strictEqual(ok.shortCause, 'Shared state leaks.');
    const words = Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ');
    const cut = parseDiagnosis(JSON.stringify({ cause: words, shortCause: words, evidence: ['e'], suggestedFix: 'f' }));
    assert.strictEqual(cut.shortCause.split(' ').length, 15);
    assert.ok(cut.shortCause.endsWith('.'));
  });

  it('rejects replies without the required fields', () => {
    assert.throws(() => parseDiagnosis('nothing'));
    assert.throws(() => parseDiagnosis('{"cause":"x"}'));
    assert.deepStrictEqual(parseDiagnosis(`here: ${REPLY}`).evidence, ['let total = 0']);
  });

  it('sends test, imports and failure output and saves JSON', async () => {
    const ws = await workspace();
    const { provider, calls } = fakeModel(() => REPLY);
    const testFile = path.join(ws.flakyDir, 'a.test.ts');
    const finding = await analyse({
      provider,
      testFile,
      tally: { file: testFile, passes: 1, failures: 1, errors: ['UNIQUE_FAILURE_TEXT'] },
      runsDir: ws.runsDir,
    });
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].prompt.includes('MARKER_FROM_LIB'));
    assert.ok(calls[0].prompt.includes('UNIQUE_FAILURE_TEXT'));
    assert.strictEqual(finding.cause, 'shared state');
    assert.strictEqual(finding.shortCause, 'shared state.');
    const saved = await readFinding(ws.runsDir, testFile);
    assert.deepStrictEqual(saved?.evidence, ['let total = 0']);
    assert.strictEqual(saved?.suggestedFix, 'reset it');
  });
});

describe('classifyError', () => {
  it('separates quota, network and other errors', () => {
    assert.strictEqual(classifyError(new ModelError('too many', 429)).kind, 'quota');
    assert.strictEqual(classifyError(new Error('fetch failed')).kind, 'network');
    assert.strictEqual(classifyError(new Error('boom')).kind, 'other');
  });
});

describe('runNight', () => {
  it('runs batches every 2 minutes, analyses once and respects the call spacing', async () => {
    const ws = await workspace();
    const time = clock();
    const { provider, calls } = fakeModel(() => REPLY, time.now);
    const summary = await runNight({
      executor: alternating(),
      provider,
      minutes: 10,
      repetitions: 2,
      flakyDir: ws.flakyDir,
      runsDir: ws.runsDir,
      refreshMs: 3_600_000,
      now: time.now,
      sleep: time.sleep,
    });
    assert.strictEqual(summary.finished, true);
    assert.strictEqual(summary.batches, 5);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(summary.flaky.length, 1);
    const events = await logEvents(ws.runsDir);
    assert.strictEqual(events.filter((event) => event.event === 'analyse').length, 1);
    assert.ok(events.filter((event) => event.event === 'heartbeat').length >= 1);
  });

  it('refreshes one test per refresh interval and never exceeds the call budget', async () => {
    const ws = await workspace();
    const time = clock();
    const { provider, calls } = fakeModel(() => REPLY, time.now);
    const summary = await runNight({
      executor: alternating(),
      provider,
      minutes: 200,
      repetitions: 2,
      flakyDir: ws.flakyDir,
      runsDir: ws.runsDir,
      refreshMs: 3_600_000,
      maxCalls: 2,
      now: time.now,
      sleep: time.sleep,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(summary.calls, 2);
    const finding = await readFinding(ws.runsDir, path.join(ws.flakyDir, 'a.test.ts'));
    assert.strictEqual(finding?.analyses, 2);
    const events = await logEvents(ws.runsDir);
    assert.ok(events.some((event) => event.event === 'budget-exhausted'));
  });

  it('spaces model calls at least 15 seconds apart after errors', async () => {
    const ws = await workspace();
    const time = clock();
    const { provider, calls } = fakeModel((n) => (n < 3 ? new ModelError('quota exceeded', 429) : REPLY), time.now);
    const summary = await runNight({
      executor: alternating(),
      provider,
      minutes: 20,
      repetitions: 2,
      flakyDir: ws.flakyDir,
      runsDir: ws.runsDir,
      now: time.now,
      sleep: time.sleep,
    });
    assert.strictEqual(summary.finished, true);
    assert.ok(calls.length >= 3);
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 15_000);
    const events = await logEvents(ws.runsDir);
    assert.strictEqual(events.filter((event) => event.event === 'model-error' && event.kind === 'quota').length, 2);
    assert.ok(await readFinding(ws.runsDir, path.join(ws.flakyDir, 'a.test.ts')));
  });

  it('logs network errors, redacts secrets and keeps going', async () => {
    const ws = await workspace();
    const time = clock();
    const { provider } = fakeModel((n) => (n === 1 ? new Error('fetch failed for key SECRET-VALUE') : REPLY), time.now);
    const summary = await runNight({
      executor: alternating(),
      provider,
      minutes: 10,
      repetitions: 2,
      flakyDir: ws.flakyDir,
      runsDir: ws.runsDir,
      secrets: ['SECRET-VALUE'],
      now: time.now,
      sleep: time.sleep,
    });
    assert.strictEqual(summary.finished, true);
    const raw = await readFile(path.join(ws.runsDir, 'night.jsonl'), 'utf8');
    assert.ok(!raw.includes('SECRET-VALUE'));
    const events = await logEvents(ws.runsDir);
    assert.ok(events.some((event) => event.event === 'model-error' && event.kind === 'network'));
    assert.ok(await readFinding(ws.runsDir, path.join(ws.flakyDir, 'a.test.ts')));
  });

  it('resumes an unfinished night from the saved state', async () => {
    const ws = await workspace();
    const time = clock();
    const first = new AbortController();
    let batches = 0;
    const base = alternating();
    const executor: TestExecutor = async (file) => {
      if (path.basename(file) === 'b.test.ts' && ++batches === 4) first.abort();
      return base(file);
    };
    const one = await runNight({
      executor,
      minutes: 30,
      repetitions: 2,
      flakyDir: ws.flakyDir,
      runsDir: ws.runsDir,
      now: time.now,
      sleep: time.sleep,
      signal: first.signal,
    });
    assert.strictEqual(one.finished, false);
    const done = one.batches;
    assert.ok(done >= 1);
    const two = await runNight({
      executor: alternating(),
      minutes: 30,
      repetitions: 2,
      flakyDir: ws.flakyDir,
      runsDir: ws.runsDir,
      now: time.now,
      sleep: time.sleep,
    });
    assert.strictEqual(two.finished, true);
    assert.ok(two.batches > done);
    const events = await logEvents(ws.runsDir);
    assert.ok(events.some((event) => event.event === 'resume'));
  });
});
