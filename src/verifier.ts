import { execFile } from 'node:child_process';
import { nodeBin } from './bin.ts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from './git.ts';

export const VERIFY_RUNS = 50;
export const CART_TEST = 'sample-app/cart.test.ts';
export const ALLOWED_PREFIX = 'sample-app/';

const FORBIDDEN_ADDITION = /skip|todo|retr(?:y|ies)|Math\.random/i;
const ASSERTION = /\bassert(?:\.\w+)?\s*\(/g;
const CONCURRENCY = /concurrency:\s*true/g;

export type TestRunner = (cwd: string, file: string) => Promise<boolean>;

export const nodeTestRunner: TestRunner = (cwd, file) =>
  new Promise((resolve) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFile(nodeBin(), ['--test', file], { cwd, env, timeout: 60_000, maxBuffer: 4_000_000 }, (error) => {
      resolve(error === null);
    });
  });

export interface VerifyOptions {
  worktree: string;
  test: string;
  runs?: number;
  runTest?: TestRunner;
}

export interface VerifyResult {
  accepted: boolean;
  reason?: string;
  diff: string;
  files: string[];
  passes: number;
  runs: number;
  cartPassed: boolean;
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

async function before(worktree: string, file: string): Promise<string> {
  try {
    return await git(worktree, ['show', `HEAD:${file}`]);
  } catch {
    return '';
  }
}

async function after(worktree: string, file: string): Promise<string> {
  try {
    return await readFile(path.join(worktree, file), 'utf8');
  } catch {
    return '';
  }
}

export async function verifyFix(options: VerifyOptions): Promise<VerifyResult> {
  const runs = options.runs ?? VERIFY_RUNS;
  const runTest = options.runTest ?? nodeTestRunner;
  const result: VerifyResult = { accepted: false, diff: '', files: [], passes: 0, runs, cartPassed: false };
  const reject = (reason: string): VerifyResult => ({ ...result, reason });

  await git(options.worktree, ['add', '-A']);
  const names = await git(options.worktree, ['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD']);
  result.files = names.split('\0').filter((name) => name !== '');
  result.diff = await git(options.worktree, ['diff', '--cached', '--no-renames', '--no-ext-diff', 'HEAD']);

  if (result.files.length === 0) return reject('the fix changed no files');

  const outside = result.files.filter((file) => !file.startsWith(ALLOWED_PREFIX));
  if (outside.length > 0) return reject(`the fix changed files outside sample-app/: ${outside.join(', ')}`);

  for (const line of result.diff.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (FORBIDDEN_ADDITION.test(line)) {
      return reject(`the fix adds forbidden text (skip, todo, retry or Math.random): ${line.slice(1).trim().slice(0, 120)}`);
    }
  }

  let assertionsBefore = 0;
  let assertionsAfter = 0;
  for (const file of result.files) {
    const old = await before(options.worktree, file);
    const current = await after(options.worktree, file);
    assertionsBefore += count(old, ASSERTION);
    assertionsAfter += count(current, ASSERTION);
    if (count(current, CONCURRENCY) < count(old, CONCURRENCY)) {
      return reject(`the fix removes "concurrency: true" in ${file}`);
    }
  }
  if (assertionsAfter < assertionsBefore) {
    return reject(`the fix has fewer assertions (${assertionsAfter} instead of ${assertionsBefore})`);
  }

  for (let run = 0; run < runs; run++) {
    if (!(await runTest(options.worktree, options.test))) {
      return reject(`${options.test} failed on run ${run + 1} of ${runs} after ${result.passes} passes`);
    }
    result.passes++;
  }

  result.cartPassed = await runTest(options.worktree, CART_TEST);
  if (!result.cartPassed) return reject(`${CART_TEST} failed in the worktree`);

  return { ...result, accepted: true };
}
