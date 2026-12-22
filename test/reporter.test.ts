import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { runNight } from '../src/night.ts';
import { collectFacts, duration, groupProblems, ist, mergeCommands, overclaimsSuccess, plural, renderReport, unknownNumbers, writeReport } from '../src/reporter.ts';

function fakeModel(behaviour: (call: number) => string | Error) {
  const prompts: string[] = [];
  const provider: ModelProvider = {
    id: 'fake:model',
    supports: ['text'],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const last = [...request.messages].reverse().find((message) => message.role === 'user');
      prompts.push(JSON.stringify(last));
      const outcome = behaviour(prompts.length);
      if (outcome instanceof Error) throw outcome;
      return { content: outcome };
    },
  };
  return { provider, prompts };
}

function batch(ts: string, n: number, date: [number, number], timing: [number, number], steady: [number, number]) {
  return {
    ts,
    event: 'batch',
    batch: n,
    files: [
      { file: 'sample-app/flaky/date.test.ts', passes: date[0], failures: date[1] },
      { file: 'sample-app/flaky/timing.test.ts', passes: timing[0], failures: timing[1] },
      { file: 'sample-app/flaky/steady.test.ts', passes: steady[0], failures: steady[1] },
    ],
  };
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'report-'));
  const runsDir = path.join(root, 'runs');
  await mkdir(path.join(runsDir, 'detective'), { recursive: true });
  await mkdir(path.join(runsDir, 'fixes'), { recursive: true });
  const lines = [
    { ts: '2026-12-20T23:00:00.000Z', event: 'start', batches: 0, calls: 0 },
    batch('2026-12-20T23:01:00.000Z', 1, [3, 2], [4, 1], [5, 0]),
    {
      ...batch('2026-12-20T23:03:00.000Z', 2, [4, 1], [5, 0], [5, 0]),
      afterFix: [{ name: 'date', test: 'sample-app/flaky/date.test.ts', runs: 1000, failures: 0 }],
    },
    { ts: '2026-12-20T23:10:00.000Z', event: 'model-error', test: 'x', kind: 'quota', message: 'quota exceeded', waitMs: 60000 },
    { ts: '2026-12-20T23:30:00.000Z', event: 'fix-interrupted', name: 'timing', reason: 'night ends before the wait is over' },
    { ts: '2026-12-21T06:00:00.000Z', event: 'finish', batches: 2, calls: 5 },
  ];
  await writeFile(path.join(runsDir, 'night.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  await writeFile(
    path.join(runsDir, 'detective', 'date.test.ts.json'),
    JSON.stringify({ test: 'sample-app/flaky/date.test.ts', cause: 'clock | dependent', evidence: [], suggestedFix: '', failuresSeen: 3, passesSeen: 7 }),
  );
  await writeFile(
    path.join(runsDir, 'fixes', 'date.json'),
    JSON.stringify({ name: 'date', test: 'sample-app/flaky/date.test.ts', branch: 'fix/date', status: 'verified', passes: 50, runs: 50, attempts: 1, commit: 'abc123', finishedAt: '2026-12-21T01:00:00.000Z' }),
  );
  await writeFile(
    path.join(runsDir, 'fixes', 'timing.json'),
    JSON.stringify({ name: 'timing', test: 'sample-app/flaky/timing.test.ts', branch: 'fix/timing', status: 'rejected', reason: 'removed an assertion', passes: 0, runs: 0, attempts: 2, finishedAt: '2026-12-21T02:00:00.000Z' }),
  );
  return { root, runsDir };
}

const OPENING = 'Quiet shift: 2 batches, 1 fix verified, and the coffee held out.';

describe('reporter', () => {
  it('computes facts from the log, findings and fixes', async () => {
    const { runsDir } = await fixture();
    const facts = await collectFacts(runsDir);
    assert.strictEqual(facts.outcome, 'finished');
    assert.strictEqual(facts.runMinutes, 420);
    assert.strictEqual(facts.batches, 2);
    assert.strictEqual(facts.testRuns, 30);
    assert.strictEqual(facts.modelCalls, 5);
    assert.deepStrictEqual(facts.flaky.map((item) => [item.name, item.failureRatePercent]), [['date', 30], ['timing', 10]]);
    assert.strictEqual(facts.verified.length, 1);
    assert.strictEqual(facts.rejected.length, 1);
    assert.strictEqual(facts.errors.length, 1);
    assert.strictEqual(facts.interruptions.length, 1);
  });

  it('uses singular and plural correctly', () => {
    assert.strictEqual(plural(1, 'fix', 'fixes'), '1 fix');
    assert.strictEqual(plural(0, 'fix', 'fixes'), '0 fixes');
    assert.strictEqual(plural(2, 'batch', 'batches'), '2 batches');
  });

  it('groups repeated problems into one plain line', () => {
    const lines = groupProblems([
      { at: '2026-12-20T14:45:00.000Z', kind: 'model-error', message: 'Gemini was overloaded, the crew waited 30 s and carried on' },
      { at: '2026-12-20T15:10:00.000Z', kind: 'model-error', message: 'Gemini was overloaded, the crew waited 30 s and carried on' },
      { at: '2026-12-20T16:00:00.000Z', kind: 'stopped', message: 'the run was stopped before its time was up' },
    ]);
    assert.deepStrictEqual(lines, [
      '- 20:15 IST to 20:40 IST: Gemini was overloaded, the crew waited 30 s and carried on (2 times)',
      '- 21:30 IST: The run was stopped before its time was up',
    ]);
  });

  it('turns model errors from the log into plain sentences without raw JSON', async () => {
    const { runsDir } = await fixture();
    const raw = '{"error":{"code":503,"message":"The model is overloaded"}}';
    const extra = [
      { ts: '2026-12-21T01:00:00.000Z', event: 'model-error', kind: 'other', message: raw, waitMs: 30000 },
      { ts: '2026-12-21T01:05:00.000Z', event: 'model-error', kind: 'other', message: raw, waitMs: 30000 },
    ];
    const file = path.join(runsDir, 'night.jsonl');
    const text = await readFile(file, 'utf8');
    const lines = text.trimEnd().split('\n');
    lines.splice(lines.length - 1, 0, ...extra.map((line) => JSON.stringify(line)));
    await writeFile(file, `${lines.join('\n')}\n`);
    const facts = await collectFacts(runsDir);
    const report = renderReport(facts, { text: OPENING });
    assert.ok(report.includes('06:30 IST to 06:35 IST: Gemini was overloaded, the crew waited 30 s and carried on (2 times)'));
    assert.ok(!report.includes('"code"'));
  });

  it('lists regressed fixes and keeps them out of the merge commands', async () => {
    const { runsDir } = await fixture();
    await writeFile(
      path.join(runsDir, 'fixes', 'date.json'),
      JSON.stringify({
        name: 'date',
        test: 'sample-app/flaky/date.test.ts',
        branch: 'fix/date',
        status: 'verified',
        passes: 50,
        runs: 50,
        attempts: 1,
        finishedAt: '2026-12-21T01:00:00.000Z',
        regressed: true,
        regression: { at: '2026-12-21T03:00:00.000Z', batch: 2, error: 'expected 1 but got 2' },
      }),
    );
    await writeFile(
      path.join(runsDir, 'fixes', 'timing.json'),
      JSON.stringify({ name: 'timing', test: 'sample-app/flaky/timing.test.ts', branch: 'fix/timing', status: 'verified', passes: 50, runs: 50, attempts: 1, finishedAt: '2026-12-21T02:00:00.000Z' }),
    );
    const facts = await collectFacts(runsDir);
    assert.deepStrictEqual(facts.regressed.map((item) => item.name), ['date']);
    const report = renderReport(facts, { text: OPENING });
    assert.ok(report.includes('Fix for date failed again after it was verified: expected 1 but got 2'));
    assert.ok(report.includes('Review 1 branch: `fix/timing`'));
    assert.ok(report.includes('git merge fix/timing'));
    assert.ok(!report.includes('git merge fix/date'));
    assert.ok(report.includes('Do not merge `fix/date` yet'));
    assert.deepStrictEqual(mergeCommands(['fix/a', 'fix/b']), ['git merge fix/a', 'git merge fix/b']);
  });

  it('accepts thousands separators in the opening when the number is in the facts', async () => {
    const { runsDir } = await fixture();
    const facts = await collectFacts(runsDir);
    assert.deepStrictEqual(unknownNumbers('1,000 after-fix runs, 0 failed', facts), []);
    assert.deepStrictEqual(unknownNumbers('2,000 runs', facts), ['2000']);
    assert.deepStrictEqual(unknownNumbers('1,010 runs and 5,050 calls', { ...facts, testRuns: 1010, modelCalls: 5051 }), []);
  });

  it('takes the night call count from the finish event and ignores later report lines', async () => {
    const { runsDir } = await fixture();
    const file = path.join(runsDir, 'night.jsonl');
    await writeFile(file, `${await readFile(file, 'utf8')}${JSON.stringify({ ts: '2026-12-21T06:01:00.000Z', event: 'report', calls: 6 })}\n`);
    assert.strictEqual((await collectFacts(runsDir)).modelCalls, 5);
    await writeFile(path.join(runsDir, 'night-state.json'), JSON.stringify({ calls: 99 }));
    assert.strictEqual((await collectFacts(runsDir)).modelCalls, 5);
  });

  it('counts calls from start to the last event when there is no finish', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'report-nofinish-'));
    const runsDir = path.join(root, 'runs');
    await mkdir(runsDir, { recursive: true });
    const lines = [
      { ts: '2026-12-20T23:00:00.000Z', event: 'start', calls: 2 },
      { ts: '2026-12-20T23:05:00.000Z', event: 'analysed', calls: 5 },
      { ts: '2026-12-20T23:06:00.000Z', event: 'report', calls: 9 },
    ];
    await writeFile(path.join(runsDir, 'night.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    assert.strictEqual((await collectFacts(runsDir)).modelCalls, 3);
  });

  it('uses shortCause when valid and otherwise cuts the cause at a sentence or word', async () => {
    const { runsDir } = await fixture();
    const finding = path.join(runsDir, 'detective', 'date.test.ts.json');
    const base = { test: 'sample-app/flaky/date.test.ts', evidence: [], suggestedFix: '', failuresSeen: 3, passesSeen: 7 };
    await writeFile(finding, JSON.stringify({ ...base, cause: 'long cause here', shortCause: 'The clock moves between runs.' }));
    let report = renderReport(await collectFacts(runsDir), { text: OPENING });
    assert.ok(report.includes('| date | The clock moves between runs. |'));
    const long = 'The test reads the wall clock twice and compares the two readings which can differ across a second boundary so it fails sometimes';
    await writeFile(finding, JSON.stringify({ ...base, cause: `${long}. Second sentence.` }));
    report = renderReport(await collectFacts(runsDir), { text: OPENING });
    assert.ok(report.includes('| date | The test reads the wall clock twice and compares the two readings which can differ. |'));
    await writeFile(finding, JSON.stringify({ ...base, cause: 'Short one. Another one.', shortCause: 'one. two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen' }));
    report = renderReport(await collectFacts(runsDir), { text: OPENING });
    assert.ok(report.includes('| date | Short one. |'));
  });

  it('formats numbers of 1,000 or more with commas', () => {
    assert.strictEqual(plural(5050, 'model call', 'model calls'), '5,050 model calls');
    assert.strictEqual(plural(999, 'batch', 'batches'), '999 batches');
  });

  it('formats times in IST', () => {
    assert.strictEqual(ist('2026-12-20T23:00:00.000Z'), '2026-12-21 04:30 IST');
    assert.strictEqual(duration(425), '7 h 05 min');
    assert.strictEqual(duration(9), '9 min');
  });

  it('writes the opening, table, problems and to-dos', async () => {
    const { runsDir } = await fixture();
    const { provider, prompts } = fakeModel(() => OPENING);
    const result = await writeReport({ runsDir, provider });
    assert.strictEqual(prompts.length, 1);
    assert.ok(!prompts[0].includes('clock'));
    const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
    assert.strictEqual(result.file, path.join(runsDir, 'morning-report.md'));
    assert.ok(report.includes(OPENING));
    assert.ok(report.includes('**Result:**'));
    assert.ok(report.includes('2026-12-21 04:30 IST'));
    assert.ok(report.includes('| date | clock \\| dependent | 30% (3 of 10 runs failed) | 0 of 1,000 failed | fix/date |'));
    assert.ok(report.includes('| timing | not diagnosed | 10% (1 of 10 runs failed) | fix rejected | fix/timing |'));
    assert.ok(report.includes('After-fix runs and failures overnight'));
    assert.ok(report.includes('Gemini hit its rate limit, the crew waited 60 s and carried on'));
    assert.ok(report.includes('The timing fix was cut short'));
    assert.ok(report.includes('Review 1 branch: `fix/date`'));
    assert.ok(report.includes('git merge fix/date'));
    assert.ok(!report.includes('1 fixes'));
    assert.ok(report.includes('1 fix verified'));
  });

  it('says so when the model call fails and still writes the report', async () => {
    const { runsDir } = await fixture();
    const { provider } = fakeModel(() => new Error('upstream exploded'));
    const result = await writeReport({ runsDir, provider, redact: (text) => text.replace('exploded', '[redacted]') });
    assert.ok('failed' in result.opening);
    const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
    assert.ok(report.includes('The opening was not written: upstream [redacted]'));
    assert.ok(report.includes('The opening could not be written'));
    assert.ok(report.includes('## Flaky tests'));
  });

  it('drops an opening that states a number outside the facts or runs too long', async () => {
    const { runsDir } = await fixture();
    const invented = await writeReport({ runsDir, provider: fakeModel(() => 'We ran 99 batches.').provider });
    assert.ok('failed' in invented.opening);
    assert.ok(JSON.stringify(invented.opening).includes('99'));
    const long = await writeReport({ runsDir, provider: fakeModel(() => Array(81).fill('word').join(' ')).provider });
    assert.ok('failed' in long.opening);
    const facts = await collectFacts(runsDir);
    assert.deepStrictEqual(unknownNumbers('2 batches and 13 ghosts', facts), ['13']);
  });

  it('drops an opening that claims success while errors were logged', async () => {
    const { runsDir } = await fixture();
    for (const reply of ['All model calls were successful, 2 batches.', 'Everything completed, all completed fine.', 'A calm night with no errors.']) {
      const result = await writeReport({ runsDir, provider: fakeModel(() => reply).provider });
      assert.ok('failed' in result.opening, reply);
      const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
      assert.ok(!report.includes(reply));
      assert.ok(report.includes('## Flaky tests'));
    }
  });

  it('keeps an honest opening and passes the call facts separately', async () => {
    const { runsDir } = await fixture();
    const { provider, prompts } = fakeModel(() => OPENING);
    const result = await writeReport({ runsDir, provider });
    assert.ok('text' in result.opening);
    assert.ok(prompts[0].includes('successfulModelCalls'));
    assert.ok(prompts[0].includes('failedModelCalls'));
    assert.ok(prompts[0].includes('errorsByKind'));
    const facts = await collectFacts(runsDir);
    assert.strictEqual(overclaimsSuccess('All calls successful.', { ...facts, errors: [] }), false);
  });

  it('writes the report without an opening when no model is configured', async () => {
    const { runsDir } = await fixture();
    const result = await writeReport({ runsDir });
    assert.deepStrictEqual(result.opening, { failed: 'no model provider configured' });
    const facts = await collectFacts(runsDir);
    assert.ok(renderReport(facts, result.opening).includes('no model provider configured'));
  });

  it('fails plainly when there is no night log', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'report-empty-'));
    await assert.rejects(writeReport({ runsDir: path.join(root, 'runs') }), /no night run found/);
  });

  it('runNight writes the report at the end and counts its call in the gate', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'report-night-'));
    const flakyDir = path.join(root, 'flaky');
    const runsDir = path.join(root, 'runs');
    await mkdir(flakyDir, { recursive: true });
    await writeFile(path.join(flakyDir, 'a.test.ts'), 'export {};\n');
    let t = 1_000_000;
    const { provider, prompts } = fakeModel(() => 'Dull night: 0 flaky tests.');
    const summary = await runNight({
      executor: async () => ({ ok: true, output: '' }),
      provider,
      minutes: 5,
      repetitions: 1,
      flakyDir,
      runsDir,
      report: true,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    assert.strictEqual(summary.finished, true);
    assert.strictEqual(prompts.length, 1);
    const state = JSON.parse(await readFile(path.join(runsDir, 'night-state.json'), 'utf8')) as { calls: number };
    assert.strictEqual(state.calls, 1);
    const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
    assert.ok(report.includes('Dull night: 0 flaky tests.'));
    assert.ok(report.includes('(plus 1 for this report)'));
    const log = await readFile(path.join(runsDir, 'night.jsonl'), 'utf8');
    assert.ok(log.includes('"event":"report"'));
  });
});
