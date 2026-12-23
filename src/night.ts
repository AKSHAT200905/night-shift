import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { analyse, readFinding, writeJsonAtomic } from './detective.ts';
import type { TestExecutor, TestExecutorIn } from './executor.ts';
import { createAfterFixChecker } from './afterfix.ts';
import type { AfterFixResult } from './afterfix.ts';
import { BudgetExhaustedError, GateInterruptedError, ModelGate } from './gate.ts';
import { createFixer, listFindings } from './fixer.ts';
import type { Fixer, FixerOptions } from './fixer.ts';
import { createMergeGate } from './merge-gate.ts';
import type { MergeGate, MergeGateDeps } from './merge-gate.ts';
import { isFlaky, listTestFiles, runBatch } from './hunt.ts';
import type { FileTally } from './hunt.ts';
import { writeReport } from './reporter.ts';

export const DEFAULT_MINUTES = 420;

export interface NightState {
  startedAt: number;
  endsAt: number;
  finished: boolean;
  batches: number;
  calls: number;
  lastCallAt: number;
  lastRefreshAt: number;
  nextBatchAt: number;
  tallies: Record<string, FileTally>;
}

export interface NightOptions {
  executor: TestExecutor;
  provider?: ModelProvider;
  minutes?: number;
  batchIntervalMs?: number;
  heartbeatMs?: number;
  minCallIntervalMs?: number;
  maxCalls?: number;
  refreshMs?: number;
  repetitions?: number;
  flakyDir?: string;
  runsDir?: string;
  secrets?: string[];
  report?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
  fixer?: Pick<FixerOptions, 'repoRoot' | 'tirionBin' | 'verifyRuns' | 'waitMs' | 'runTest' | 'worktreesDir'>;
  afterFix?: { runs?: number; run?: TestExecutorIn };
  mergeGate?: boolean;
  mergeGateDeps?: Partial<Omit<MergeGateDeps, 'logFile'>>;
  fixerOverride?: Fixer;
}

export interface NightSummary {
  finished: boolean;
  batches: number;
  calls: number;
  flaky: string[];
}

const ERROR_TEXT_LIMIT = 300;
const QUOTA_WAIT_MS = 60_000;
const OTHER_WAIT_MS = 30_000;

export function classifyError(error: unknown): { kind: 'quota' | 'network' | 'other'; waitMs: number } {
  const status = (error as { status?: unknown } | null)?.status;
  const retryAfterMs = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (status === 429 || /quota|rate.?limit|resource.?exhausted/i.test(text)) {
    return { kind: 'quota', waitMs: Math.max(QUOTA_WAIT_MS, typeof retryAfterMs === 'number' ? retryAfterMs : 0) };
  }
  const code = String((error as { code?: unknown } | null)?.code ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code ?? '');
  if (/^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR)/.test(code) || /fetch failed|network|timed? ?out|socket|abort/i.test(text)) {
    return { kind: 'network', waitMs: OTHER_WAIT_MS };
  }
  return { kind: 'other', waitMs: OTHER_WAIT_MS };
}

function abortableSleep(signal: AbortSignal | undefined): (ms: number) => Promise<void> {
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

async function loadState(file: string): Promise<NightState | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as NightState;
  } catch {
    return undefined;
  }
}

function mergeTally(current: FileTally | undefined, next: FileTally): FileTally {
  const base = current ?? { file: next.file, passes: 0, failures: 0, errors: [] };
  return {
    file: next.file,
    passes: base.passes + next.passes,
    failures: base.failures + next.failures,
    errors: [...base.errors, ...next.errors].slice(-3),
  };
}

export async function runNight(options: NightOptions): Promise<NightSummary> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep(options.signal);
  const aborted = (): boolean => options.signal?.aborted === true;
  const minutes = options.minutes ?? DEFAULT_MINUTES;
  const batchIntervalMs = options.batchIntervalMs ?? 120_000;
  const heartbeatMs = options.heartbeatMs ?? 300_000;
  const maxCalls = options.maxCalls ?? 60;
  const refreshMs = options.refreshMs ?? 3_600_000;
  const repetitions = options.repetitions ?? 5;
  const flakyDir = options.flakyDir ?? 'sample-app/flaky';
  const runsDir = options.runsDir ?? 'runs';
  const stateFile = path.join(runsDir, 'night-state.json');
  const logFile = path.join(runsDir, 'night.jsonl');
  const secrets = (options.secrets ?? []).filter((secret) => secret.length > 0);

  await mkdir(runsDir, { recursive: true });

  const redact = (text: string): string => {
    let clean = text;
    for (const secret of secrets) clean = clean.split(secret).join('[redacted]');
    return clean.length > ERROR_TEXT_LIMIT ? `${clean.slice(0, ERROR_TEXT_LIMIT)}...` : clean;
  };

  const log = async (event: string, data: Record<string, unknown> = {}): Promise<void> => {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), event, ...data });
    await appendFile(logFile, `${line}\n`);
    options.onLog?.(line);
  };

  const previous = await loadState(stateFile);
  const resumed = previous !== undefined && !previous.finished && previous.endsAt > now();
  const state: NightState = resumed
    ? previous
    : {
        startedAt: now(),
        endsAt: now() + minutes * 60_000,
        finished: false,
        batches: 0,
        calls: 0,
        lastCallAt: 0,
        lastRefreshAt: previous?.lastRefreshAt ?? now(),
        nextBatchAt: now(),
        tallies: previous?.tallies ?? {},
      };
  const save = (): Promise<void> => writeJsonAtomic(stateFile, state);
  await save();
  await log(resumed ? 'resume' : 'start', {
    endsAt: new Date(state.endsAt).toISOString(),
    batches: state.batches,
    calls: state.calls,
  });

  let nextHeartbeat = now() + heartbeatMs;
  let flakyNow = 0;
  const beat = async (): Promise<void> => {
    if (now() < nextHeartbeat) return;
    nextHeartbeat = now() + heartbeatMs;
    await log('heartbeat', {
      batches: state.batches,
      calls: state.calls,
      flaky: flakyNow,
      remainingMinutes: Math.max(0, Math.round((state.endsAt - now()) / 60_000)),
    });
  };

  const wait = async (ms: number): Promise<void> => {
    const until = now() + ms;
    while (!aborted() && now() < until) {
      const chunk = Math.min(until - now(), Math.max(1, nextHeartbeat - now()));
      await sleep(chunk);
      await beat();
    }
  };

  let detectiveEnabled = options.provider !== undefined;
  if (!detectiveEnabled) await log('detective-disabled', { reason: 'no model provider configured' });

  const gate =
    options.provider === undefined
      ? undefined
      : new ModelGate({
          provider: options.provider,
          minIntervalMs: options.minCallIntervalMs ?? 15_000,
          maxCalls,
          calls: state.calls,
          lastCallAt: state.lastCallAt,
          now,
          wait,
          onCall: async (usage) => {
            state.calls = usage.calls;
            state.lastCallAt = usage.lastCallAt;
            await save();
          },
        });

  const fixer =
    options.fixerOverride ??
    (options.fixer === undefined
      ? undefined
      : createFixer({
          ...options.fixer,
          runsDir,
          now,
          sleep,
          signal: options.signal,
          deadline: () => state.endsAt,
          log,
        }));
  const mergeGate: MergeGate | undefined =
    options.mergeGate === true
      ? createMergeGate({
          cwd: options.fixer?.repoRoot,
          now,
          sleep,
          aborted,
          onLog: options.onLog,
          ...options.mergeGateDeps,
          logFile: path.join(runsDir, 'gate.jsonl'),
        })
      : undefined;
  const afterFixRun: TestExecutorIn | undefined =
    options.afterFix?.run ??
    (options.fixer?.runTest === undefined
      ? undefined
      : async (cwd, file) => {
          const ok = await options.fixer!.runTest!(cwd, file);
          return { ok, output: ok ? '' : `${file} failed` };
        });
  const afterFix =
    options.fixer === undefined
      ? undefined
      : createAfterFixChecker({
          repoRoot: path.resolve(options.fixer.repoRoot ?? process.cwd()),
          runsDir: path.resolve(options.fixer.repoRoot ?? process.cwd(), runsDir),
          worktreesDir: path.resolve(options.fixer.repoRoot ?? process.cwd(), options.fixer.worktreesDir ?? '.omega/worktrees'),
          runs: options.afterFix?.runs,
          run: afterFixRun,
          now,
          log,
          redact,
          signal: options.signal,
        });
  const attempted = new Set<string>();
  let fixing: Promise<void> | undefined;
  const scheduleFixes = (): void => {
    if (fixer === undefined || fixing !== undefined || aborted()) return;
    fixing = (async () => {
      try {
        for (const item of await listFindings(runsDir)) {
          if (aborted()) break;
          if (attempted.has(item.name)) continue;
          attempted.add(item.name);
          try {
            const record = await fixer.fix(item);
            if (mergeGate !== undefined && record?.status === 'verified') {
              await mergeGate.run({
                name: record.name,
                branch: record.branch,
                commit: record.commit,
                cause: item.finding.cause,
                passes: record.passes,
                runs: record.runs,
              });
            }
          } catch (error) {
            await log('fix-error', { name: item.name, message: redact(error instanceof Error ? error.message : String(error)) });
          }
        }
      } finally {
        fixing = undefined;
      }
    })();
  };

  const investigate = async (tally: FileTally, mode: 'analyse' | 'refresh'): Promise<boolean> => {
    if (gate === undefined) return false;
    try {
      const earlier = await readFinding(runsDir, tally.file);
      const finding = await analyse({
        provider: gate.provider(),
        testFile: tally.file,
        tally,
        runsDir,
        now: () => new Date(now()),
        previous: mode === 'refresh' ? earlier : undefined,
      });
      await log(mode, { test: tally.file, failures: finding.failuresSeen, calls: state.calls });
      return true;
    } catch (error) {
      if (error instanceof BudgetExhaustedError) {
        if (detectiveEnabled) await log('budget-exhausted', { limit: maxCalls });
        detectiveEnabled = false;
        return false;
      }
      if (error instanceof GateInterruptedError) return false;
      const { kind, waitMs } = classifyError(error);
      const remaining = Math.max(0, state.endsAt - now());
      const pause = Math.min(waitMs, remaining);
      await log('model-error', {
        test: tally.file,
        kind,
        message: redact(error instanceof Error ? error.message : String(error)),
        waitMs: pause,
      });
      await wait(pause);
      return false;
    }
  };

  const detect = async (): Promise<void> => {
    if (!detectiveEnabled || gate === undefined) return;
    const flaky = Object.values(state.tallies).filter(isFlaky);
    for (const tally of flaky) {
      if (aborted() || !detectiveEnabled) return;
      if ((await readFinding(runsDir, tally.file)) !== undefined) continue;
      if (!(await investigate(tally, 'analyse'))) return;
    }
    if (aborted() || !detectiveEnabled || now() - state.lastRefreshAt < refreshMs) return;
    const stale: { tally: FileTally; at: string }[] = [];
    for (const tally of flaky) {
      const finding = await readFinding(runsDir, tally.file);
      if (finding !== undefined && tally.failures > finding.failuresSeen) stale.push({ tally, at: finding.analysedAt });
    }
    stale.sort((a, b) => a.at.localeCompare(b.at));
    if (stale.length === 0) return;
    if (await investigate(stale[0].tally, 'refresh')) {
      state.lastRefreshAt = now();
      await save();
    }
  };

  scheduleFixes();

  while (!aborted() && now() < state.endsAt) {
    if (now() < state.nextBatchAt) {
      await wait(Math.min(state.nextBatchAt, state.endsAt) - now());
      continue;
    }
    const batch = state.batches + 1;
    const files = await listTestFiles(flakyDir);
    const result = await runBatch(batch, files, options.executor, repetitions);
    let after: AfterFixResult[] = [];
    if (afterFix !== undefined) {
      try {
        after = await afterFix.run(batch);
      } catch (error) {
        await log('fix-error', { name: 'after-fix', message: redact(error instanceof Error ? error.message : String(error)) });
      }
    }
    for (const tally of result.files) state.tallies[tally.file] = mergeTally(state.tallies[tally.file], tally);
    state.batches = batch;
    state.nextBatchAt = now() + batchIntervalMs;
    flakyNow = Object.values(state.tallies).filter(isFlaky).length;
    await save();
    await log('batch', {
      batch,
      files: result.files.map((tally) => ({ file: tally.file, passes: tally.passes, failures: tally.failures })),
      ...(after.length === 0 ? {} : { afterFix: after }),
    });
    await beat();
    await detect();
    scheduleFixes();
    await save();
  }

  while (fixing !== undefined) await fixing;

  const finished = !aborted() && now() >= state.endsAt;
  state.finished = finished;
  await save();
  await log(finished ? 'finish' : 'stopped', { batches: state.batches, calls: state.calls });
  if (options.report === true) {
    try {
      const written = await writeReport({
        runsDir,
        provider: gate?.provider(),
        redact,
        calls: () => gate?.calls ?? 0,
      });
      await log('report', { file: written.file, opening: 'text' in written.opening ? 'written' : 'failed', calls: state.calls });
    } catch (error) {
      await log('report-error', { message: redact(error instanceof Error ? error.message : String(error)) });
    }
  }
  return {
    finished,
    batches: state.batches,
    calls: state.calls,
    flaky: Object.values(state.tallies).filter(isFlaky).map((tally) => tally.file),
  };
}
