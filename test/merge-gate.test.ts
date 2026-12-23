import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMergeGate, gateLogPath, runGateForDir } from '../src/merge-gate.ts';
import type { GateFix } from '../src/merge-gate.ts';
import { runNight } from '../src/night.ts';
import type { FixRecord } from '../src/fixer.ts';
import { writeReport } from '../src/reporter.ts';

const URL = 'https://github.com/o/r/pull/7';
const FIX: GateFix = { name: 'date', branch: 'fix/date', commit: 'abc123', cause: 'clock dependent', passes: 50, runs: 50 };

type Call = { tool: string; args: string[] };

interface Options {
  existing?: { number: number; url: string; state: string };
  mergeError?: Error;
  statuses?: (number | 'net' | 'NONE' | 'OK' | 'ERROR')[];
}

function fakes(options: Options = {}) {
  const calls: Call[] = [];
  const fetched: string[] = [];
  let t = 1_000_000;
  let polls = 0;
  const run = async (tool: 'git' | 'gh', args: string[]): Promise<string> => {
    calls.push({ tool, args });
    if (tool === 'gh' && args[1] === 'view') {
      if (options.existing === undefined) throw new Error('no pull requests found');
      return JSON.stringify(options.existing);
    }
    if (tool === 'gh' && args[1] === 'create') return `${URL}\n`;
    if (tool === 'gh' && args[1] === 'merge' && options.mergeError !== undefined) throw options.mergeError;
    return '';
  };
  const fakeFetch = (async (url: string) => {
    fetched.push(url);
    const step = options.statuses?.[Math.min(polls++, (options.statuses?.length ?? 1) - 1)] ?? 'OK';
    if (step === 'net') throw new TypeError('fetch failed');
    if (typeof step === 'number') return new Response('{}', { status: step });
    const conditions = step === 'ERROR' ? [{ status: 'ERROR', metricKey: 'new_coverage' }, { status: 'OK', metricKey: 'new_bugs' }] : [];
    return new Response(JSON.stringify({ projectStatus: { status: step, conditions } }), { status: 200 });
  }) as unknown as typeof fetch;
  return {
    calls,
    fetched,
    deps: {
      run,
      fetch: fakeFetch,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      projectKey: 'KEY',
    },
  };
}

async function tmp() {
  const root = await mkdtemp(path.join(tmpdir(), 'gate-'));
  return { root, logFile: path.join(root, 'gate.jsonl') };
}

async function events(file: string) {
  return (await readFile(file, 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { ts: string; event: string; name: string; pr?: number; url?: string; conditions?: string[] });
}

describe('merge gate', () => {
  it('pushes, opens a PR, waits for the quality gate and merges', async () => {
    const { logFile } = await tmp();
    const f = fakes({ statuses: [404, 'OK'] });
    const result = await createMergeGate({ ...f.deps, logFile }).run(FIX);
    assert.deepStrictEqual(result, { name: 'date', outcome: 'merged', pr: 7, url: URL });
    assert.deepStrictEqual(f.calls[0], { tool: 'git', args: ['push', 'origin', 'abc123:refs/heads/gate/date', '--force-with-lease'] });
    assert.deepStrictEqual(f.calls[1].args, ['pr', 'view', 'gate/date', '--json', 'number,url,state']);
    const create = f.calls[2].args;
    assert.deepStrictEqual(create.slice(0, 7), ['pr', 'create', '--base', 'main', '--head', 'gate/date', '--title']);
    assert.strictEqual(create[7], 'fix(date): verified flaky-test fix');
    assert.match(create[9], /clock dependent/);
    assert.match(create[9], /50\/50/);
    assert.match(create[9], /Merges only after the SonarQube quality gate passes on this pull request\./);
    assert.deepStrictEqual(f.calls[3], { tool: 'gh', args: ['pr', 'merge', '7', '--squash'] });
    assert.strictEqual(f.fetched.length, 2);
    assert.strictEqual(f.fetched[0], 'https://sonarcloud.io/api/qualitygates/project_status?projectKey=KEY&pullRequest=7');
    const log = await events(logFile);
    assert.deepStrictEqual(log.map((line) => line.event), ['gate-start', 'pr-opened', 'gate-pending', 'gate-passed', 'merged']);
    assert.strictEqual(log[4].pr, 7);
    assert.strictEqual(log[4].url, URL);
  });

  it('uses the branch when there is no commit', async () => {
    const { logFile } = await tmp();
    const f = fakes();
    await createMergeGate({ ...f.deps, logFile }).run({ name: 'date', branch: 'fix/date' });
    assert.strictEqual(f.calls[0].args[2], 'fix/date:refs/heads/gate/date');
  });

  it('leaves the PR open and records the failed conditions on ERROR', async () => {
    const { logFile } = await tmp();
    const f = fakes({ statuses: ['ERROR'] });
    const result = await createMergeGate({ ...f.deps, logFile }).run(FIX);
    assert.strictEqual(result.outcome, 'failed');
    assert.ok(!f.calls.some((call) => call.args[1] === 'merge'));
    const failed = (await events(logFile)).find((line) => line.event === 'gate-failed');
    assert.deepStrictEqual(failed?.conditions, ['new_coverage']);
  });

  it('treats network errors and NONE as pending, logs pending once a minute, then times out', async () => {
    const { logFile } = await tmp();
    const f = fakes({ statuses: ['net', 'NONE', 500] });
    const result = await createMergeGate({ ...f.deps, logFile }).run(FIX);
    assert.strictEqual(result.outcome, 'timeout');
    assert.ok(!f.calls.some((call) => call.args[1] === 'merge'));
    const log = await events(logFile);
    assert.strictEqual(log[log.length - 1].event, 'gate-timeout');
    assert.strictEqual(f.fetched.length, 46);
    const pending = log.filter((line) => line.event === 'gate-pending');
    assert.strictEqual(pending.length, 16);
    for (let i = 1; i < pending.length; i++) assert.ok(Date.parse(pending[i].ts) - Date.parse(pending[i - 1].ts) >= 60_000);
  });

  it('reuses an existing open PR', async () => {
    const { logFile } = await tmp();
    const f = fakes({ existing: { number: 9, url: 'https://github.com/o/r/pull/9', state: 'OPEN' } });
    const result = await createMergeGate({ ...f.deps, logFile }).run(FIX);
    assert.strictEqual(result.pr, 9);
    assert.ok(!f.calls.some((call) => call.args[1] === 'create'));
    assert.deepStrictEqual(f.calls[f.calls.length - 1].args, ['pr', 'merge', '9', '--squash']);
    assert.strictEqual((await events(logFile))[1].event, 'pr-reused');
  });

  it('records merge-failed and carries on with the next fix', async () => {
    const dir = await tmp();
    const fixes = path.join(dir.root, 'night2', 'fixes');
    await mkdir(fixes, { recursive: true });
    for (const name of ['b', 'a']) {
      await writeFile(path.join(fixes, `${name}.json`), JSON.stringify({ name, branch: `fix/${name}`, status: 'verified', commit: name, passes: 50, runs: 50 }));
    }
    await writeFile(path.join(fixes, 'c.json'), JSON.stringify({ name: 'c', branch: 'fix/c', status: 'rejected' }));
    const f = fakes();
    const baseRun = f.deps.run;
    let merges = 0;
    const lines: string[] = [];
    const results = await runGateForDir(fixes, {
      ...f.deps,
      run: async (tool, args, cwd) => {
        if (args[1] === 'merge' && merges++ === 0) throw new Error('merge conflict');
        return baseRun(tool, args);
      },
      onLog: (line) => lines.push(line),
    });
    assert.deepStrictEqual(results.map((item) => `${item.name}:${item.outcome}`), ['a:merge-failed', 'b:merged']);
    const logFile = path.join(dir.root, 'night2', 'gate.jsonl');
    assert.strictEqual(gateLogPath(fixes), logFile);
    const log = await events(logFile);
    assert.ok(log.some((line) => line.event === 'merge-failed' && line.name === 'a'));
    assert.ok(log.some((line) => line.event === 'merged' && line.name === 'b'));
    assert.strictEqual(lines.length, log.length);
    assert.ok(!log.some((line) => line.name === 'c'));
  });

  it('night --merge-gate runs the gate right after a verified fix', async () => {
    const { root } = await tmp();
    const runsDir = path.join(root, 'runs');
    const flakyDir = path.join(root, 'flaky');
    await mkdir(path.join(runsDir, 'detective'), { recursive: true });
    await mkdir(flakyDir, { recursive: true });
    await writeFile(path.join(runsDir, 'detective', 'date.test.ts.json'), JSON.stringify({ test: 'flaky/date.test.ts', cause: 'clock', evidence: [], suggestedFix: '', failuresSeen: 1, passesSeen: 1 }));
    const f = fakes();
    const order: string[] = [];
    let t = 5_000_000;
    const record = { name: 'date', test: 'flaky/date.test.ts', branch: 'fix/date', status: 'verified', commit: 'abc', passes: 50, runs: 50 } as FixRecord;
    const summary = await runNight({
      executor: async () => ({ ok: true, output: '' }),
      minutes: 1,
      flakyDir,
      runsDir,
      batchIntervalMs: 10_000,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      mergeGate: true,
      mergeGateDeps: { ...f.deps, now: () => t, sleep: async (ms) => void (t += ms) },
      fixerOverride: {
        async fix() {
          order.push('fix');
          return record;
        },
      },
      onLog: (line) => order.push(JSON.parse(line).event),
    });
    assert.ok(summary.finished);
    assert.ok(order.indexOf('fix') < order.indexOf('merged'));
    assert.deepStrictEqual(f.calls.map((call) => call.args[0]), ['push', 'pr', 'pr', 'pr']);
    assert.ok((await events(path.join(runsDir, 'gate.jsonl'))).some((line) => line.event === 'merged'));
  });

  it('night without --merge-gate never calls the gate', async () => {
    const { root } = await tmp();
    const runsDir = path.join(root, 'runs');
    const flakyDir = path.join(root, 'flaky');
    await mkdir(path.join(runsDir, 'detective'), { recursive: true });
    await mkdir(flakyDir, { recursive: true });
    await writeFile(path.join(runsDir, 'detective', 'date.test.ts.json'), JSON.stringify({ test: 'x', cause: 'c', evidence: [], suggestedFix: '' }));
    const f = fakes();
    let t = 0;
    await runNight({
      executor: async () => ({ ok: true, output: '' }),
      minutes: 1,
      flakyDir,
      runsDir,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      mergeGateDeps: f.deps,
      fixerOverride: { fix: async () => ({ name: 'date', branch: 'fix/date', status: 'verified' }) as FixRecord },
    });
    assert.strictEqual(f.calls.length, 0);
  });
});

describe('report merge gate section', () => {
  async function reportFixture(gateLines: Record<string, unknown>[]) {
    const { root } = await tmp();
    const runsDir = path.join(root, 'runs');
    await mkdir(path.join(runsDir, 'fixes'), { recursive: true });
    const night = [
      { ts: '2026-12-20T23:00:00.000Z', event: 'start' },
      { ts: '2026-12-20T23:01:00.000Z', event: 'batch', files: [{ file: 'sample-app/flaky/date.test.ts', passes: 3, failures: 2 }] },
      { ts: '2026-12-21T06:00:00.000Z', event: 'finish', batches: 1, calls: 0 },
    ];
    await writeFile(path.join(runsDir, 'night.jsonl'), `${night.map((line) => JSON.stringify(line)).join('\n')}\n`);
    for (const name of ['date', 'timing']) {
      await writeFile(
        path.join(runsDir, 'fixes', `${name}.json`),
        JSON.stringify({ name, test: `sample-app/flaky/${name}.test.ts`, branch: `fix/${name}`, status: 'verified', passes: 50, runs: 50, attempts: 1, commit: 'c', finishedAt: '2026-12-21T01:00:00.000Z' }),
      );
    }
    await writeFile(path.join(runsDir, 'gate.jsonl'), `${gateLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    return runsDir;
  }

  const lines = [
    { ts: '2026-12-21T01:01:00.000Z', event: 'gate-start', name: 'date', branch: 'fix/date' },
    { ts: '2026-12-21T01:01:05.000Z', event: 'pr-opened', name: 'date', pr: 7, url: 'https://github.com/o/r/pull/7' },
    { ts: '2026-12-21T01:02:00.000Z', event: 'gate-passed', name: 'date', pr: 7 },
    { ts: '2026-12-21T01:02:05.000Z', event: 'merged', name: 'date', pr: 7 },
    { ts: '2026-12-21T01:10:00.000Z', event: 'gate-start', name: 'timing', branch: 'fix/timing' },
    { ts: '2026-12-21T01:10:05.000Z', event: 'pr-opened', name: 'timing', pr: 8, url: 'https://github.com/o/r/pull/8' },
    { ts: '2026-12-21T01:11:00.000Z', event: 'gate-failed', name: 'timing', pr: 8, conditions: ['new_coverage'] },
    { ts: '2020-01-01T00:00:00.000Z', event: 'gate-start', name: 'old', branch: 'fix/old' },
  ];

  it('lists gates, problems and open PRs, and drops merged fixes from What needs you', async () => {
    const runsDir = await reportFixture(lines);
    const { file } = await writeReport({ runsDir });
    const report = await readFile(file, 'utf8');
    const gate = report.slice(report.indexOf('## Merge gate (SonarQube)'), report.indexOf('## What went wrong'));
    assert.ok(report.indexOf('## Flaky tests') < report.indexOf('## Merge gate (SonarQube)'));
    assert.match(gate, /\| date \| \[#7\]\(https:\/\/github.com\/o\/r\/pull\/7\) \| Passed \| yes \|/);
    assert.match(gate, /\| timing \| \[#8\]\(https:\/\/github.com\/o\/r\/pull\/8\) \| Failed: new_coverage \| no \|/);
    assert.ok(!gate.includes('old'));
    const wrong = report.slice(report.indexOf('## What went wrong'), report.indexOf('## What needs you'));
    assert.match(wrong, /SonarQube failed the timing fix on PR \[#8\]/);
    const needs = report.slice(report.indexOf('## What needs you'));
    assert.ok(!needs.includes('fix/date'));
    assert.ok(!needs.includes('git merge'));
    assert.match(needs, /open pull request \[#8\]\(https:\/\/github.com\/o\/r\/pull\/8\) for timing/);
  });

  it('reports timeouts and merge failures, and keeps --keep-opening working', async () => {
    const runsDir = await reportFixture([
      { ts: '2026-12-21T01:01:00.000Z', event: 'gate-start', name: 'date', branch: 'fix/date' },
      { ts: '2026-12-21T01:01:05.000Z', event: 'pr-opened', name: 'date', pr: 7, url: 'https://github.com/o/r/pull/7' },
      { ts: '2026-12-21T01:20:00.000Z', event: 'gate-timeout', name: 'date', pr: 7 },
      { ts: '2026-12-21T01:30:00.000Z', event: 'gate-start', name: 'timing', branch: 'fix/timing' },
      { ts: '2026-12-21T01:30:05.000Z', event: 'pr-opened', name: 'timing', pr: 8, url: 'https://github.com/o/r/pull/8' },
      { ts: '2026-12-21T01:31:00.000Z', event: 'gate-passed', name: 'timing', pr: 8 },
      { ts: '2026-12-21T01:31:05.000Z', event: 'merge-failed', name: 'timing', pr: 8, message: 'conflict' },
    ]);
    const first = await writeReport({ runsDir });
    const kept = await writeReport({ runsDir, keepOpening: true });
    const report = await readFile(kept.file, 'utf8');
    assert.strictEqual(first.file, kept.file);
    assert.match(report, /no result, no|Timed out, no result/);
    assert.match(report, /SonarQube gave no result for the date fix/);
    assert.match(report, /Merging the timing fix on PR \[#8\].*merge-failed/);
    assert.match(report, /open pull request \[#7\]/);
    assert.match(report, /open pull request \[#8\]/);
  });

  it('has no section when gate.jsonl does not exist', async () => {
    const runsDir = await reportFixture([]);
    await import('node:fs/promises').then((fs) => fs.rm(path.join(runsDir, 'gate.jsonl')));
    const report = await readFile((await writeReport({ runsDir })).file, 'utf8');
    assert.ok(!report.includes('Merge gate'));
    assert.match(report, /git merge fix\/date/);
  });
});
