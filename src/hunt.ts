import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  OmegaRuntime,
} from '@future-agi/omega-core';
import type { AgentSpec, DurableRunRecord, RunInput, RunOutput } from '@future-agi/omega-core';
import type { TestExecutor } from './executor.ts';

export interface FileTally {
  file: string;
  passes: number;
  failures: number;
  errors: string[];
}

export interface BatchResult {
  batch: number;
  files: FileTally[];
}

export interface HuntOptions {
  batches: number;
  executor: TestExecutor;
  runId?: string;
  repetitions?: number;
  flakyDir?: string;
  codeDir?: string;
  stateDir?: string;
  runsDir?: string;
}

export interface HuntSummary {
  runId: string;
  completedBatches: number[];
  failedBatches: number[];
  executedBatches: number[];
  flaky: string[];
  tallies: FileTally[];
}

const MAX_ERRORS_PER_FILE = 3;

export function isFlaky(tally: { passes: number; failures: number }): boolean {
  return tally.passes > 0 && tally.failures > 0;
}

export async function runBatch(
  batch: number,
  files: string[],
  executor: TestExecutor,
  repetitions: number,
): Promise<BatchResult> {
  const tallies: FileTally[] = [];
  for (const file of files) {
    const tally: FileTally = { file, passes: 0, failures: 0, errors: [] };
    for (let i = 0; i < repetitions; i++) {
      let ok = false;
      let output = '';
      try {
        const result = await executor(file);
        ok = result.ok;
        output = result.output;
      } catch (error) {
        output = error instanceof Error ? error.message : String(error);
      }
      if (ok) {
        tally.passes++;
      } else {
        tally.failures++;
        if (tally.errors.length < MAX_ERRORS_PER_FILE) tally.errors.push(output);
      }
    }
    tallies.push(tally);
  }
  return { batch, files: tallies };
}

export function mergeTallies(results: readonly BatchResult[]): FileTally[] {
  const merged = new Map<string, FileTally>();
  for (const result of results) {
    for (const tally of result.files) {
      const current = merged.get(tally.file) ?? { file: tally.file, passes: 0, failures: 0, errors: [] };
      current.passes += tally.passes;
      current.failures += tally.failures;
      for (const error of tally.errors) {
        if (current.errors.length < MAX_ERRORS_PER_FILE) current.errors.push(error);
      }
      merged.set(tally.file, current);
    }
  }
  return [...merged.values()].sort((a, b) => a.file.localeCompare(b.file));
}

export async function hashCode(dir: string): Promise<string> {
  const entries = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(path.relative(dir, entry));
    hash.update(await readFile(entry));
  }
  return hash.digest('hex').slice(0, 12);
}

export async function listTestFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir);
  return names
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => path.join(dir, name));
}

function readResult(record: DurableRunRecord): BatchResult | undefined {
  const content = record.output?.content;
  if (typeof content !== 'string') return undefined;
  return JSON.parse(content) as BatchResult;
}

function checkpointResult(record: DurableRunRecord): BatchResult | undefined {
  for (const checkpoint of [...record.checkpoints].reverse()) {
    const result = checkpoint.metadata?.result;
    if (result !== undefined && result !== null) return result as unknown as BatchResult;
  }
  return undefined;
}

function toOutput(result: BatchResult, durableRunId: string): RunOutput {
  return {
    id: `batch-${result.batch}-${durableRunId}`,
    traceId: durableRunId,
    agentId: AGENT.id,
    sessionId: durableRunId,
    content: JSON.stringify(result),
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
  } as unknown as RunOutput;
}

class BatchRuntime extends OmegaRuntime {
  private readonly handler: (batch: number, durableRunId: string) => Promise<RunOutput>;

  constructor(handler: (batch: number, durableRunId: string) => Promise<RunOutput>) {
    super({ journal: false });
    this.handler = handler;
  }

  override async run(_agent: AgentSpec, input: RunInput): Promise<RunOutput> {
    const batch = Number(input.metadata?.batch);
    const durableRunId = String(input.metadata?.durableRunId);
    return this.handler(batch, durableRunId);
  }
}

const AGENT: AgentSpec = {
  id: 'flaky-test-hunter',
  name: 'Flaky Test Hunter',
  instructions: 'Runs one batch of repeated test executions.',
  model: 'echo',
};

export async function hunt(options: HuntOptions): Promise<HuntSummary> {
  const repetitions = options.repetitions ?? 10;
  const flakyDir = options.flakyDir ?? 'sample-app/flaky';
  const codeDir = options.codeDir ?? path.dirname(flakyDir);
  const stateDir = options.stateDir ?? '.omega/hunt';
  const runsDir = options.runsDir ?? 'runs';
  const runId = options.runId ?? `hunt-${await hashCode(codeDir)}`;
  const logFile = path.join(runsDir, `${runId}.jsonl`);

  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  process.env.OMEGA_HOME ??= path.resolve(stateDir);
  await mkdir(runsDir, { recursive: true });

  const log = async (event: string, data: Record<string, unknown> = {}): Promise<void> => {
    await appendFile(logFile, `${JSON.stringify({ ts: new Date().toISOString(), event, runId, ...data })}\n`);
  };

  const store = new FileDurableRunStore(path.join(stateDir, 'runs.json'));

  const huntRecords = async (): Promise<DurableRunRecord[]> =>
    (await store.list()).filter((record) => record.metadata?.huntId === runId);

  const loggedFlaky = async (): Promise<Set<string>> => {
    const found = new Set<string>();
    let text = '';
    try {
      text = await readFile(logFile, 'utf8');
    } catch {
      return found;
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      const entry = JSON.parse(line) as { event: string; file?: string };
      if (entry.event === 'flaky-found' && entry.file !== undefined) found.add(entry.file);
    }
    return found;
  };

  const reportFlaky = async (results: readonly BatchResult[], batch: number): Promise<void> => {
    const already = await loggedFlaky();
    for (const tally of mergeTallies(results)) {
      if (isFlaky(tally) && !already.has(tally.file)) {
        await log('flaky-found', {
          batch,
          file: tally.file,
          passes: tally.passes,
          failures: tally.failures,
          errors: tally.errors,
        });
      }
    }
  };

  const executed: number[] = [];

  const runtime = new BatchRuntime(async (batch, durableRunId) => {
    const files = await listTestFiles(flakyDir);
    const result = await runBatch(batch, files, options.executor, repetitions);
    await store.checkpoint(durableRunId, {
      status: 'running',
      reason: `Batch ${batch} complete.`,
      metadata: { result: result as unknown as Record<string, never> },
    });
    executed.push(batch);
    await log('batch', { batch, files: result.files });
    const previous = (await huntRecords())
      .filter((record) => record.status === 'succeeded')
      .map(readResult)
      .filter((value): value is BatchResult => value !== undefined);
    await reportFlaky([...previous, result], batch);
    return toOutput(result, durableRunId);
  });

  const controller = new DurableRunController({ runtime, store });

  const existing = await huntRecords();

  if (existing.length === 0) {
    await log('start', { batches: options.batches, repetitions, flakyDir });
  } else {
    const done = existing.filter((record) => record.status === 'succeeded').map((r) => Number(r.metadata?.batch));
    const pending: number[] = [];
    for (let batch = 1; batch <= options.batches; batch++) {
      if (!done.includes(batch)) pending.push(batch);
    }
    await log('resume', { finished: done.sort((a, b) => a - b), pending, requested: options.batches });
  }

  for (const record of existing) {
    if (record.status === 'succeeded' || record.status === 'failed' || record.status === 'cancelled') continue;
    const saved = checkpointResult(record);
    if (saved !== undefined) {
      await controller.complete(record.id, toOutput(saved, record.id));
    } else if (record.status === 'running') {
      await store.update(record.id, { status: 'queued' });
    }
  }

  const known = new Set((await huntRecords()).map((record) => Number(record.metadata?.batch)));
  for (let batch = 1; batch <= options.batches; batch++) {
    if (known.has(batch)) continue;
    await controller.submit(AGENT, { input: `batch ${batch}`, metadata: { batch } }, {
      metadata: { huntId: runId, batch },
    });
  }

  const worker = new DurableRunWorker({ controller });
  await worker.run();

  const finalRecords = (await huntRecords()).filter((record) => Number(record.metadata?.batch) <= options.batches);
  const results = finalRecords
    .filter((record) => record.status === 'succeeded')
    .sort((a, b) => Number(a.metadata?.batch) - Number(b.metadata?.batch))
    .map(readResult)
    .filter((value): value is BatchResult => value !== undefined);
  const tallies = mergeTallies(results);
  const summary: HuntSummary = {
    runId,
    completedBatches: results.map((result) => result.batch),
    failedBatches: finalRecords.filter((r) => r.status === 'failed').map((r) => Number(r.metadata?.batch)),
    executedBatches: executed,
    flaky: tallies.filter(isFlaky).map((tally) => tally.file),
    tallies,
  };
  await log('finish', {
    completedBatches: summary.completedBatches,
    failedBatches: summary.failedBatches,
    flaky: summary.flaky,
    tallies,
  });
  return summary;
}
