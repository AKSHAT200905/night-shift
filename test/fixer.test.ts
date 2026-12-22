import { describe, it } from 'node:test';
import assert from 'node:assert';
import { chmod, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git } from '../src/git.ts';
import { buildTask, classifyTirionFailure, createFixer, readFixRecord } from '../src/fixer.ts';
import type { FixRecord, NamedFinding } from '../src/fixer.ts';
import { verifyFix, VERIFY_RUNS } from '../src/verifier.ts';
import { runNight } from '../src/night.ts';

const FAKE_TIRION = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const plan = process.env.FAKE_PLAN;
const argv = process.argv.slice(2);
const countFile = plan + '.count';
let call = 0;
try { call = Number(fs.readFileSync(countFile, 'utf8')); } catch {}
fs.writeFileSync(countFile, String(call + 1));
const steps = JSON.parse(fs.readFileSync(plan, 'utf8'));
const step = steps[Math.min(call, steps.length - 1)];
const dir = argv[argv.indexOf('-C') + 1];
const promptFile = argv[argv.indexOf('--prompt') + 1].slice(1);
fs.appendFileSync(plan + '.log', JSON.stringify({ argv, cwd: process.cwd(), prompt: fs.readFileSync(promptFile, 'utf8') }) + '\\n');
for (const [file, content] of Object.entries(step.write || {})) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}
if (step.stderr) process.stderr.write(step.stderr);
process.stdout.write(JSON.stringify({ ok: true }));
process.exit(step.exit || 0);
`;

const GOOD_VALUE = 'export function value(): number {\n  return 1;\n}\n';
const BAD_VALUE = 'export function value(): number {\n  return 2;\n}\n';
const FLAKY_TEST =
  "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { value } from '../value.ts';\n\ntest('value', () => {\n  assert.strictEqual(value(), 1);\n});\n";
const CART_TEST_SOURCE = "import { test } from 'node:test';\nimport assert from 'node:assert';\n\ntest('cart', () => {\n  assert.ok(true);\n});\n";

interface Step {
  write?: Record<string, string>;
  stderr?: string;
  exit?: number;
}

async function setup(steps: Step[]) {
  const root = await mkdtemp(path.join(tmpdir(), 'fixer-'));
  const repo = path.join(root, 'repo');
  await mkdir(path.join(repo, 'sample-app', 'flaky'), { recursive: true });
  await mkdir(path.join(repo, 'runs', 'detective'), { recursive: true });
  await writeFile(path.join(repo, 'sample-app', 'value.ts'), BAD_VALUE);
  await writeFile(path.join(repo, 'sample-app', 'flaky', 'date.test.ts'), FLAKY_TEST);
  await writeFile(path.join(repo, 'sample-app', 'cart.test.ts'), CART_TEST_SOURCE);
  await writeFile(path.join(repo, 'README.md'), 'readme\n');
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  const plan = path.join(root, 'plan.json');
  await writeFile(plan, JSON.stringify(steps));
  const bin = path.join(root, 'tirion');
  await writeFile(bin, FAKE_TIRION);
  await chmod(bin, 0o755);
  process.env.FAKE_PLAN = plan;
  const finding = {
    test: 'sample-app/flaky/date.test.ts',
    cause: 'the value is wrong',
    evidence: ['return 2'],
    suggestedFix: 'return 1',
  };
  const item = { name: 'date', finding } as NamedFinding;
  const events: { event: string; [key: string]: unknown }[] = [];
  const waits: number[] = [];
  let clock = 1_000;
  const fixer = createFixer({
    repoRoot: repo,
    tirionBin: bin,
    verifyRuns: 3,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
    log: (event, data) => {
      events.push({ event, ...data });
    },
  });
  const calls = async () =>
    (await readFile(`${plan}.log`, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { argv: string[]; cwd: string; prompt: string });
  return { root, repo, plan, item, fixer, events, waits, calls };
}

const fixValue = { write: { 'sample-app/value.ts': GOOD_VALUE } };

describe('fixer and verifier', () => {
  it('spawns tirion with the required flags, verifies and commits on the branch', async () => {
    const ws = await setup([fixValue]);
    const record = await ws.fixer.fix(ws.item);
    assert.strictEqual(record?.status, 'verified');
    assert.strictEqual(record?.attempts, 1);
    assert.strictEqual(record?.passes, 3);
    assert.strictEqual(record?.cartPassed, true);
    assert.ok(record?.diff.includes('+  return 1;'));
    const [call] = await ws.calls();
    const worktree = path.join(ws.repo, '.omega', 'worktrees', 'date');
    assert.deepStrictEqual(call.argv.slice(0, 4), ['-C', worktree, '--prompt', `@${path.join(ws.repo, '.omega', 'worktrees', 'date.task.md')}`]);
    assert.deepStrictEqual(call.argv.slice(4), [
      '--access', 'workspace',
      '--shell-sandbox', 'required',
      '--build-provider-profile', 'claude-plan',
      '--build-base-model', 'claude-sonnet-5-5',
      '--reasoning-effort', 'low',
      '--max-model-requests', '15',
      '--timeout', '300',
      '--no-subagents',
      '--no-memory-auto-save',
      '--ephemeral',
      '--format', 'result-json',
    ]);
    assert.ok(call.prompt.includes('the value is wrong'));
    assert.ok(call.prompt.includes('Do not run git'));
    assert.strictEqual((await git(ws.repo, ['log', '-1', '--format=%s', 'fix/date'])).trim(), 'fix(date): make sample-app/flaky/date.test.ts deterministic');
    assert.strictEqual((await git(ws.repo, ['rev-list', '--count', 'main'])).trim(), '1');
    assert.strictEqual((await git(ws.repo, ['rev-list', '--count', 'fix/date'])).trim(), '2');
    assert.deepStrictEqual(
      ws.events.map((event) => event.event),
      ['fix-start', 'fix-verified'],
    );
    const saved = JSON.parse(await readFile(path.join(ws.repo, 'runs', 'fixes', 'date.json'), 'utf8')) as FixRecord;
    assert.strictEqual(saved.status, 'verified');
    assert.ok(saved.commit);
  });

  it('reads the tirion provider profile and model from the environment', async () => {
    process.env.NIGHT_SHIFT_TIRION_PROFILE = 'other-profile';
    process.env.NIGHT_SHIFT_TIRION_MODEL = 'other-model';
    try {
      const ws = await setup([fixValue]);
      await ws.fixer.fix(ws.item);
      const [call] = await ws.calls();
      const { argv } = call;
      assert.strictEqual(argv[argv.indexOf('--build-provider-profile') + 1], 'other-profile');
      assert.strictEqual(argv[argv.indexOf('--build-base-model') + 1], 'other-model');
    } finally {
      delete process.env.NIGHT_SHIFT_TIRION_PROFILE;
      delete process.env.NIGHT_SHIFT_TIRION_MODEL;
    }
  });

  it('never redoes a verified fix', async () => {
    const ws = await setup([fixValue]);
    await ws.fixer.fix(ws.item);
    const again = await ws.fixer.fix(ws.item);
    assert.strictEqual(again?.status, 'verified');
    assert.strictEqual((await ws.calls()).length, 1);
    assert.strictEqual(ws.events.filter((event) => event.event === 'fix-start').length, 1);
  });

  it('passes the rejection reason to the second attempt', async () => {
    const ws = await setup([
      { write: { 'README.md': 'changed\n', 'sample-app/value.ts': GOOD_VALUE } },
      fixValue,
    ]);
    const record = await ws.fixer.fix(ws.item);
    assert.strictEqual(record?.status, 'verified');
    assert.strictEqual(record?.attempts, 2);
    const calls = await ws.calls();
    assert.ok(!calls[0].prompt.includes('previous attempt'));
    assert.ok(calls[1].prompt.includes('outside sample-app/: README.md'));
    assert.strictEqual(record?.files.includes('README.md'), false);
  });

  it('rejects after two failed attempts and records it', async () => {
    const ws = await setup([{ write: { 'sample-app/value.ts': BAD_VALUE.replace('2', '3') } }]);
    const record = await ws.fixer.fix(ws.item);
    assert.strictEqual(record?.status, 'rejected');
    assert.strictEqual(record?.attempts, 2);
    assert.strictEqual(record?.passes, 0);
    assert.strictEqual(record?.rejections.length, 2);
    assert.ok(record?.reason?.includes('failed on run 1'));
    assert.ok(ws.events.some((event) => event.event === 'fix-rejected'));
    assert.strictEqual((await readFixRecord(path.join(ws.repo, 'runs'), 'date'))?.status, 'rejected');
    assert.strictEqual((await git(ws.repo, ['rev-list', '--count', 'fix/date'])).trim(), '1');
  });

  it('waits 30 minutes on a usage limit without counting an attempt', async () => {
    const ws = await setup([{ stderr: 'usage limit reached', exit: 1 }, fixValue]);
    const record = await ws.fixer.fix(ws.item);
    assert.strictEqual(record?.status, 'verified');
    assert.strictEqual(record?.attempts, 1);
    assert.deepStrictEqual(ws.waits, [30 * 60_000]);
    assert.ok(ws.events.some((event) => event.event === 'fix-wait' && event.kind === 'usage-limit'));
    assert.strictEqual((await ws.calls()).length, 2);
  });

  it('counts an ordinary tirion failure as an attempt', async () => {
    const ws = await setup([{ stderr: 'bad request', exit: 1 }, fixValue]);
    const record = await ws.fixer.fix(ws.item);
    assert.strictEqual(record?.attempts, 2);
    assert.strictEqual(record?.status, 'verified');
    assert.deepStrictEqual(ws.waits, []);
    assert.ok((await ws.calls())[1].prompt.includes('tirion failed'));
  });

  it('classifies infrastructure failures', () => {
    assert.strictEqual(classifyTirionFailure('Usage limit hit', false), 'usage-limit');
    assert.strictEqual(classifyTirionFailure('getaddrinfo ENOTFOUND', false), 'network');
    assert.strictEqual(classifyTirionFailure('request timed out', false), 'timeout');
    assert.strictEqual(classifyTirionFailure('whatever', true), 'timeout');
    assert.strictEqual(classifyTirionFailure('syntax error', false), undefined);
  });

  it('asks for the root cause and forbids shortcuts', () => {
    const task = buildTask({ cause: 'c', evidence: ['e'], suggestedFix: 's' } as NamedFinding['finding'], 'sample-app/flaky/x.test.ts');
    for (const text of ['root cause', 'sample-app/', 'Do not run git', 'skip', 'retries', 'assertions', 'concurrency']) {
      assert.ok(task.includes(text), text);
    }
  });

  it('runs 50 times by default', () => {
    assert.strictEqual(VERIFY_RUNS, 50);
  });

  it('rejects forbidden changes', async () => {
    const cases: [string, Record<string, string>, string][] = [
      ['skip', { 'sample-app/flaky/date.test.ts': FLAKY_TEST.replace("test('value'", "test.skip('value'") }, 'forbidden'],
      ['Math.random', { 'sample-app/value.ts': 'export const value = () => Math.floor(Math.random() * 0) + 1;\n' }, 'forbidden'],
      ['retry', { 'sample-app/value.ts': 'export const retries = 3;\n' + GOOD_VALUE }, 'forbidden'],
      ['assertions', { 'sample-app/flaky/date.test.ts': FLAKY_TEST.replace('  assert.strictEqual(value(), 1);\n', '') }, 'fewer assertions'],
    ];
    for (const [label, write, expected] of cases) {
      const ws = await setup([]);
      const worktree = path.join(ws.root, 'wt');
      await git(ws.repo, ['worktree', 'add', '-b', `x/${label.replace(/\W/g, '')}`, worktree, 'HEAD']);
      for (const [file, content] of Object.entries(write)) await writeFile(path.join(worktree, file), content);
      const result = await verifyFix({ worktree, test: 'sample-app/flaky/date.test.ts', runs: 2 });
      assert.strictEqual(result.accepted, false, label);
      assert.ok(result.reason?.includes(expected), `${label}: ${result.reason}`);
    }
  });

  it('rejects removing concurrency: true', async () => {
    const ws = await setup([]);
    await writeFile(path.join(ws.repo, 'sample-app', 'flaky', 'date.test.ts'), `${FLAKY_TEST}// concurrency: true\n`);
    await git(ws.repo, ['add', '-A']);
    await git(ws.repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'concurrency']);
    const worktree = path.join(ws.root, 'wt');
    await git(ws.repo, ['worktree', 'add', '-b', 'x/c', worktree, 'HEAD']);
    await writeFile(path.join(worktree, 'sample-app', 'flaky', 'date.test.ts'), FLAKY_TEST);
    const result = await verifyFix({ worktree, test: 'sample-app/flaky/date.test.ts', runs: 2 });
    assert.strictEqual(result.accepted, false);
    assert.ok(result.reason?.includes('concurrency: true'));
  });

  it('rejects when fewer than all runs pass or cart.test.ts fails', async () => {
    const ws = await setup([]);
    const worktree = path.join(ws.root, 'wt');
    await git(ws.repo, ['worktree', 'add', '-b', 'x/r', worktree, 'HEAD']);
    await writeFile(path.join(worktree, 'sample-app', 'value.ts'), GOOD_VALUE);
    let seen = 0;
    const flaky = await verifyFix({ worktree, test: 'sample-app/flaky/date.test.ts', runs: 5, runTest: async () => ++seen !== 4 });
    assert.strictEqual(flaky.accepted, false);
    assert.strictEqual(flaky.passes, 3);
    const cart = await verifyFix({ worktree, test: 'sample-app/flaky/date.test.ts', runs: 2, runTest: async (_cwd, file) => !file.endsWith('cart.test.ts') });
    assert.strictEqual(cart.accepted, false);
    assert.strictEqual(cart.passes, 2);
    assert.ok(cart.reason?.includes('cart.test.ts'));
    const ok = await verifyFix({ worktree, test: 'sample-app/flaky/date.test.ts', runs: 2, runTest: async () => true });
    assert.strictEqual(ok.accepted, true);
  });

  it('runs inside the night loop without blocking and logs the fix events', async () => {
    const ws = await setup([fixValue]);
    await writeFile(path.join(ws.repo, 'runs', 'detective', 'date.test.ts.json'), JSON.stringify(ws.item.finding));
    const flakyDir = path.join(ws.repo, 'sample-app', 'flaky');
    let t = 1_000_000;
    const summary = await runNight({
      executor: async () => ({ ok: true, output: '' }),
      minutes: 6,
      repetitions: 1,
      flakyDir,
      runsDir: path.join(ws.repo, 'runs'),
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      fixer: { repoRoot: ws.repo, tirionBin: path.join(ws.root, 'tirion'), verifyRuns: 2 },
    });
    assert.strictEqual(summary.finished, true);
    assert.ok(summary.batches >= 3);
    const log = await readFile(path.join(ws.repo, 'runs', 'night.jsonl'), 'utf8');
    assert.ok(log.includes('"fix-start"'));
    assert.ok(log.includes('"fix-verified"'));
    assert.strictEqual((await readFixRecord(path.join(ws.repo, 'runs'), 'date'))?.status, 'verified');
  });
});
