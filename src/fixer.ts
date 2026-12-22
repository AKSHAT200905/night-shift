import { execFile } from 'node:child_process';
import { tirionBin as defaultTirionBin } from './bin.ts';
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from './detective.ts';
import type { Finding } from './detective.ts';
import { git } from './git.ts';
import { nodeTestRunner, verifyFix, VERIFY_RUNS } from './verifier.ts';
import type { TestRunner } from './verifier.ts';

export const MAX_ATTEMPTS = 2;
export const INFRA_WAIT_MS = 30 * 60_000;
export const TIRION_TIMEOUT_SECONDS = 300;

const DIFF_LIMIT = 200_000;
const REASON_LIMIT = 300;

export type FixLog = (event: string, data?: Record<string, unknown>) => Promise<void> | void;

export interface FixerOptions {
  repoRoot?: string;
  runsDir?: string;
  worktreesDir?: string;
  tirionBin?: string;
  maxAttempts?: number;
  verifyRuns?: number;
  waitMs?: number;
  runTest?: TestRunner;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  deadline?: () => number;
  log?: FixLog;
}

export interface FixRecord {
  name: string;
  test: string;
  branch: string;
  worktree: string;
  status: 'verified' | 'rejected';
  reason?: string;
  rejections: string[];
  diff: string;
  files: string[];
  passes: number;
  runs: number;
  cartPassed: boolean;
  attempts: number;
  durationMs: number;
  commit?: string;
  finishedAt: string;
  afterFix?: { runs: number; failures: number };
  regressed?: boolean;
  regression?: { at: string; batch: number; error: string };
}

export interface NamedFinding {
  name: string;
  finding: Finding;
}

export interface Fixer {
  fix(item: NamedFinding): Promise<FixRecord | undefined>;
}

export function abortableSleep(signal: AbortSignal | undefined): (ms: number) => Promise<void> {
  return (ms) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
}

export function findingName(file: string): string {
  return path.basename(file).replace(/\.json$/, '').replace(/\.test\.ts$/, '');
}

export async function listFindings(runsDir: string): Promise<NamedFinding[]> {
  const dir = path.join(runsDir, 'detective');
  let files: string[];
  try {
    files = (await readdir(dir)).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const found: NamedFinding[] = [];
  for (const file of files) {
    try {
      const finding = JSON.parse(await readFile(path.join(dir, file), 'utf8')) as Finding;
      if (typeof finding.test === 'string') found.push({ name: findingName(file), finding });
    } catch {
      continue;
    }
  }
  return found;
}

export async function readFixRecord(runsDir: string, name: string): Promise<FixRecord | undefined> {
  try {
    return JSON.parse(await readFile(path.join(runsDir, 'fixes', `${name}.json`), 'utf8')) as FixRecord;
  } catch {
    return undefined;
  }
}

export function buildTask(finding: Finding, testPath: string, rejection?: string): string {
  const lines = [
    `Fix the flaky test ${testPath}.`,
    '',
    'A detective analysed the test and reported this finding:',
    `Cause: ${finding.cause}`,
    'Evidence:',
    ...finding.evidence.map((item) => `- ${item}`),
    `Suggested fix: ${finding.suggestedFix}`,
    '',
    'Rules:',
    '- Fix the root cause in the code under sample-app/ so that the test passes every time.',
    '- Change files only inside sample-app/.',
    '- Do not run git. Do not commit, branch, stash or reset.',
    '- Never skip tests, never mark them todo, never add retries and never use Math.random.',
    '- Never remove or weaken assertions.',
    '- Never remove "concurrency: true" or any other concurrency.',
  ];
  if (rejection !== undefined) {
    lines.push('', 'Your previous attempt was rejected by the verifier for this reason:', rejection, 'Fix that problem this time.');
  }
  return `${lines.join('\n')}\n`;
}

type InfraKind = 'timeout' | 'usage-limit' | 'network';

export function classifyTirionFailure(text: string, timedOut: boolean): InfraKind | undefined {
  if (timedOut) return 'timeout';
  if (/usage.?limit|rate.?limit|quota|\b429\b|resource.?exhausted|too many requests|overloaded|limit reached/i.test(text)) {
    return 'usage-limit';
  }
  if (/timed? ?out|timeout/i.test(text)) return 'timeout';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR|fetch failed|network|socket hang|getaddrinfo/i.test(text)) return 'network';
  return undefined;
}

type TirionOutcome = { kind: 'ok' } | { kind: 'infra'; infra: InfraKind; detail: string } | { kind: 'failed'; reason: string };

function tail(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > REASON_LIMIT ? flat.slice(-REASON_LIMIT) : flat;
}

function reportedFailure(stdout: string): boolean {
  try {
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown> | null;
    if (parsed === null || typeof parsed !== 'object') return false;
    return parsed.is_error === true || parsed.ok === false || parsed.status === 'error' || parsed.status === 'failed';
  } catch {
    return false;
  }
}

function runTirion(bin: string, args: string[], timeoutMs: number): Promise<TirionOutcome> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 32_000_000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (typeof code === 'string' && /^(ENOENT|EACCES)$/.test(code)) {
        reject(new Error(`cannot start ${bin}: ${code}`));
        return;
      }
      const text = `${stdout}\n${stderr}`;
      if (error === null && !reportedFailure(stdout)) {
        resolve({ kind: 'ok' });
        return;
      }
      const infra = classifyTirionFailure(text, error?.killed === true);
      if (infra !== undefined) {
        resolve({ kind: 'infra', infra, detail: tail(text) });
        return;
      }
      resolve({ kind: 'failed', reason: `tirion failed (exit ${String(code ?? 0)}): ${tail(text)}` });
    });
  });
}

export function createFixer(options: FixerOptions = {}): Fixer {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const runsDir = path.resolve(repoRoot, options.runsDir ?? 'runs');
  const worktreesDir = path.resolve(repoRoot, options.worktreesDir ?? '.omega/worktrees');
  const tirionBin = options.tirionBin ?? defaultTirionBin();
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
  const waitMs = options.waitMs ?? INFRA_WAIT_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep(options.signal);
  const aborted = (): boolean => options.signal?.aborted === true;
  const log: FixLog = options.log ?? (() => undefined);

  async function prepareWorktree(name: string, worktree: string, branch: string): Promise<void> {
    try {
      await git(repoRoot, ['worktree', 'remove', '--force', worktree]);
    } catch {
      await rm(worktree, { recursive: true, force: true });
    }
    await git(repoRoot, ['worktree', 'prune']);
    try {
      await git(repoRoot, ['branch', '-D', branch]);
    } catch {}
    await mkdir(worktreesDir, { recursive: true });
    await git(repoRoot, ['worktree', 'add', '-b', branch, worktree, 'HEAD']);
  }

  async function fix(item: NamedFinding): Promise<FixRecord | undefined> {
    const { name, finding } = item;
    const existing = await readFixRecord(runsDir, name);
    if (existing?.status === 'verified') return existing;

    const branch = `fix/${name}`;
    const worktree = path.join(worktreesDir, name);
    const taskFile = path.join(worktreesDir, `${name}.task.md`);
    const testPath = path.isAbsolute(finding.test) ? path.relative(repoRoot, finding.test) : finding.test;
    const started = now();

    await log('fix-start', { name, test: testPath, branch });
    await prepareWorktree(name, worktree, branch);

    const rejections: string[] = [];
    let attempts = 0;
    let last: Awaited<ReturnType<typeof verifyFix>> | undefined;

    while (attempts < maxAttempts) {
      if (aborted()) return undefined;
      if (attempts > 0) {
        await git(worktree, ['reset', '--hard', 'HEAD']);
        await git(worktree, ['clean', '-fdx']);
      }
      await writeFile(taskFile, buildTask(finding, testPath, rejections[rejections.length - 1]));
      const args = [
        '-C', worktree,
        '--prompt', `@${taskFile}`,
        '--access', 'workspace',
        '--shell-sandbox', 'required',
        '--build-provider-profile', process.env.NIGHT_SHIFT_TIRION_PROFILE || 'claude-plan',
        '--build-base-model', process.env.NIGHT_SHIFT_TIRION_MODEL || 'claude-sonnet-5-5',
        '--reasoning-effort', 'low',
        '--max-model-requests', '15',
        '--timeout', String(TIRION_TIMEOUT_SECONDS),
        '--no-subagents',
        '--no-memory-auto-save',
        '--ephemeral',
        '--format', 'result-json',
      ];

      let outcome: TirionOutcome;
      for (;;) {
        outcome = await runTirion(tirionBin, args, (TIRION_TIMEOUT_SECONDS + 60) * 1000);
        if (outcome.kind !== 'infra') break;
        await log('fix-wait', { name, kind: outcome.infra, message: outcome.detail, waitMs });
        const limit = options.deadline?.();
        if (limit !== undefined && now() + waitMs > limit) {
          await log('fix-interrupted', { name, reason: 'night ends before the wait is over' });
          return undefined;
        }
        await sleep(waitMs);
        if (aborted()) return undefined;
      }

      attempts++;
      if (outcome.kind === 'failed') {
        rejections.push(outcome.reason);
        last = undefined;
        continue;
      }

      last = await verifyFix({ worktree, test: testPath, runs: options.verifyRuns ?? VERIFY_RUNS, runTest: options.runTest ?? nodeTestRunner });
      if (last.accepted) break;
      rejections.push(last.reason ?? 'rejected');
    }

    const diff = last?.diff ?? '';
    const base = {
      name,
      test: testPath,
      branch,
      worktree,
      rejections,
      diff: diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n[truncated]` : diff,
      files: last?.files ?? [],
      passes: last?.passes ?? 0,
      runs: last?.runs ?? 0,
      cartPassed: last?.cartPassed ?? false,
      attempts,
    };

    if (last?.accepted === true) {
      await git(worktree, ['-c', 'user.name=night-shift', '-c', 'user.email=night-shift@localhost', 'commit', '-m', `fix(${name}): make ${testPath} deterministic`]);
      const commit = (await git(worktree, ['rev-parse', 'HEAD'])).trim();
      const record: FixRecord = { ...base, status: 'verified', commit, durationMs: now() - started, finishedAt: new Date(now()).toISOString() };
      await writeJsonAtomic(path.join(runsDir, 'fixes', `${name}.json`), record);
      await log('fix-verified', { name, branch, commit, passes: record.passes, attempts, durationMs: record.durationMs });
      return record;
    }

    const reason = rejections[rejections.length - 1] ?? 'rejected';
    const record: FixRecord = { ...base, status: 'rejected', reason, durationMs: now() - started, finishedAt: new Date(now()).toISOString() };
    await writeJsonAtomic(path.join(runsDir, 'fixes', `${name}.json`), record);
    await log('fix-rejected', { name, branch, reason, attempts, durationMs: record.durationMs });
    return record;
  }

  return { fix };
}

export function fileLogger(runsDir: string, now: () => number = Date.now, echo?: (line: string) => void): FixLog {
  const file = path.join(runsDir, 'night.jsonl');
  return async (event, data = {}) => {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), event, ...data });
    await mkdir(runsDir, { recursive: true });
    await appendFile(file, `${line}\n`);
    echo?.(line);
  };
}
