import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AFTER_FIX_RUNS, createAfterFixChecker } from '../src/afterfix.ts';
import type { TestExecutorIn } from '../src/executor.ts';
import { readFixRecord } from '../src/fixer.ts';
import { git } from '../src/git.ts';
import { runNight } from '../src/night.ts';

const TEST = 'sample-app/flaky/date.test.ts';

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'afterfix-'));
  const repo = path.join(root, 'repo');
  const runsDir = path.join(repo, 'runs');
  const worktreesDir = path.join(repo, '.omega', 'worktrees');
  await mkdir(path.join(repo, 'sample-app', 'flaky'), { recursive: true });
  await mkdir(path.join(runsDir, 'fixes'), { recursive: true });
  await writeFile(path.join(repo, TEST), 'export {};\n');
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  const worktree = path.join(worktreesDir, 'date');
  await mkdir(worktreesDir, { recursive: true });
  await git(repo, ['worktree', 'add', '-q', '-b', 'fix/date', worktree, 'HEAD']);
  const record = {
    name: 'date',
    test: TEST,
    branch: 'fix/date',
    worktree,
    status: 'verified',
    passes: 50,
    runs: 50,
    attempts: 1,
    finishedAt: '2026-12-21T01:00:00.000Z',
  };
  await writeFile(path.join(runsDir, 'fixes', 'date.json'), JSON.stringify(record));
  const events: { event: string; [key: string]: unknown }[] = [];
  const log = (event: string, data: Record<string, unknown> = {}): void => {
    events.push({ event, ...data });
  };
  return { root, repo, runsDir, worktreesDir, worktree, events, log };
}

describe('after-fix checks', () => {
  it('defaults to 5 runs', () => {
    assert.strictEqual(AFTER_FIX_RUNS, 5);
  });

  it('runs the fixed test inside its worktree and records cumulative results', async () => {
    const ws = await setup();
    const cwds: string[] = [];
    const run: TestExecutorIn = async (cwd, file) => {
      cwds.push(`${cwd}|${file}`);
      return { ok: true, output: '' };
    };
    const checker = createAfterFixChecker({ repoRoot: ws.repo, runsDir: ws.runsDir, worktreesDir: ws.worktreesDir, run, log: ws.log });
    assert.deepStrictEqual(await checker.run(1), [{ name: 'date', test: TEST, runs: 5, failures: 0 }]);
    await checker.run(2);
    assert.strictEqual(cwds.length, 10);
    assert.ok(cwds.every((entry) => entry === `${ws.worktree}|${TEST}`));
    const record = await readFixRecord(ws.runsDir, 'date');
    assert.deepStrictEqual(record?.afterFix, { runs: 10, failures: 0 });
    assert.strictEqual(record?.regressed, undefined);
    assert.strictEqual(ws.events.length, 0);
  });

  it('logs fix-regressed with the error and marks the record', async () => {
    const ws = await setup();
    let n = 0;
    const run: TestExecutorIn = async () => (++n === 3 ? { ok: false, output: 'AssertionError: expected 1 but got 2' } : { ok: true, output: '' });
    const checker = createAfterFixChecker({
      repoRoot: ws.repo,
      runsDir: ws.runsDir,
      worktreesDir: ws.worktreesDir,
      run,
      runs: 4,
      log: ws.log,
      now: () => Date.parse('2026-12-21T02:00:00.000Z'),
    });
    const [result] = await checker.run(7);
    assert.strictEqual(result.failures, 1);
    assert.strictEqual(result.runs, 4);
    const regressed = ws.events.filter((event) => event.event === 'fix-regressed');
    assert.strictEqual(regressed.length, 1);
    assert.strictEqual(regressed[0].name, 'date');
    assert.strictEqual(regressed[0].branch, 'fix/date');
    assert.ok(String(regressed[0].error).includes('expected 1 but got 2'));
    const record = await readFixRecord(ws.runsDir, 'date');
    assert.strictEqual(record?.regressed, true);
    assert.strictEqual(record?.regression?.batch, 7);
    assert.deepStrictEqual(record?.afterFix, { runs: 4, failures: 1 });
  });

  it('counts a thrown runner as a failure', async () => {
    const ws = await setup();
    const run: TestExecutorIn = async () => {
      throw new Error('spawn broke');
    };
    const checker = createAfterFixChecker({ repoRoot: ws.repo, runsDir: ws.runsDir, worktreesDir: ws.worktreesDir, run, runs: 2, log: ws.log });
    const [result] = await checker.run(1);
    assert.strictEqual(result.failures, 2);
    assert.ok(String(ws.events[0].error).includes('spawn broke'));
  });

  it('recreates a missing worktree from its fix branch', async () => {
    const ws = await setup();
    await git(ws.repo, ['worktree', 'remove', '--force', ws.worktree]);
    await rm(ws.worktree, { recursive: true, force: true });
    const seen: string[] = [];
    const run: TestExecutorIn = async (cwd) => {
      await stat(cwd);
      seen.push(cwd);
      return { ok: true, output: '' };
    };
    const checker = createAfterFixChecker({ repoRoot: ws.repo, runsDir: ws.runsDir, worktreesDir: ws.worktreesDir, run, runs: 1, log: ws.log });
    const [result] = await checker.run(1);
    assert.strictEqual(result.runs, 1);
    assert.deepStrictEqual(seen, [ws.worktree]);
    assert.strictEqual((await git(ws.worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'fix/date');
    assert.ok(ws.events.some((event) => event.event === 'worktree-restored'));
  });

  it('logs once and skips a fix whose branch is gone', async () => {
    const ws = await setup();
    await git(ws.repo, ['worktree', 'remove', '--force', ws.worktree]);
    await git(ws.repo, ['branch', '-D', 'fix/date']);
    const checker = createAfterFixChecker({ repoRoot: ws.repo, runsDir: ws.runsDir, worktreesDir: ws.worktreesDir, run: async () => ({ ok: true, output: '' }), log: ws.log });
    assert.deepStrictEqual(await checker.run(1), []);
    assert.deepStrictEqual(await checker.run(2), []);
    assert.strictEqual(ws.events.filter((event) => event.event === 'fix-error').length, 1);
  });

  it('ignores rejected fixes', async () => {
    const ws = await setup();
    await writeFile(path.join(ws.runsDir, 'fixes', 'date.json'), JSON.stringify({ name: 'date', test: TEST, branch: 'fix/date', status: 'rejected' }));
    const checker = createAfterFixChecker({ repoRoot: ws.repo, runsDir: ws.runsDir, worktreesDir: ws.worktreesDir, run: async () => ({ ok: true, output: '' }), log: ws.log });
    assert.deepStrictEqual(await checker.run(1), []);
  });
});

describe('after-fix checks in the night loop', () => {
  it('adds after-fix results to every batch line and reports a regression', async () => {
    const ws = await setup();
    let t = 1_000_000;
    let runs = 0;
    const summary = await runNight({
      executor: async () => ({ ok: true, output: '' }),
      minutes: 5,
      repetitions: 1,
      flakyDir: path.join(ws.repo, 'sample-app', 'flaky'),
      runsDir: ws.runsDir,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      fixer: { repoRoot: ws.repo, tirionBin: path.join(ws.root, 'none') },
      afterFix: { runs: 5, run: async () => (++runs === 8 ? { ok: false, output: 'boom' } : { ok: true, output: '' }) },
    });
    assert.strictEqual(summary.finished, true);
    const lines = (await readFile(path.join(ws.runsDir, 'night.jsonl'), 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { event: string; afterFix?: { name: string; runs: number; failures: number }[]; error?: string });
    const batches = lines.filter((line) => line.event === 'batch');
    assert.ok(batches.length >= 2);
    for (const line of batches) assert.strictEqual(line.afterFix?.[0].runs, 5);
    assert.strictEqual(batches[1].afterFix?.[0].failures, 1);
    const regressed = lines.filter((line) => line.event === 'fix-regressed');
    assert.strictEqual(regressed.length, 1);
    assert.strictEqual(regressed[0].error, 'boom');
    assert.strictEqual((await readFixRecord(ws.runsDir, 'date'))?.regressed, true);
  });
});
