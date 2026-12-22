import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from './detective.ts';
import { nodeTestExecutorIn } from './executor.ts';
import type { TestExecutorIn } from './executor.ts';
import { readFixRecord } from './fixer.ts';
import type { FixLog, FixRecord } from './fixer.ts';
import { git } from './git.ts';

export const AFTER_FIX_RUNS = 5;

const ERROR_LIMIT = 300;

export interface AfterFixResult {
  name: string;
  test: string;
  runs: number;
  failures: number;
}

export interface AfterFixOptions {
  repoRoot: string;
  runsDir: string;
  worktreesDir: string;
  runs?: number;
  run?: TestExecutorIn;
  now?: () => number;
  log?: FixLog;
  redact?: (text: string) => string;
  signal?: AbortSignal;
}

export interface AfterFixChecker {
  run(batch: number): Promise<AfterFixResult[]>;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function shorten(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > ERROR_LIMIT ? flat.slice(-ERROR_LIMIT) : flat;
}

export async function listVerifiedFixes(runsDir: string): Promise<FixRecord[]> {
  let files: string[];
  try {
    files = (await readdir(path.join(runsDir, 'fixes'))).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const verified: FixRecord[] = [];
  for (const file of files) {
    const record = await readFixRecord(runsDir, file.replace(/\.json$/, ''));
    if (record?.status === 'verified') verified.push(record);
  }
  return verified;
}

export function createAfterFixChecker(options: AfterFixOptions): AfterFixChecker {
  const runs = options.runs ?? AFTER_FIX_RUNS;
  const run = options.run ?? nodeTestExecutorIn;
  const now = options.now ?? Date.now;
  const log: FixLog = options.log ?? (() => undefined);
  const redact = options.redact ?? ((text: string) => text);
  const unrestorable = new Set<string>();

  async function ensureWorktree(record: FixRecord): Promise<string | undefined> {
    const worktree = path.join(options.worktreesDir, record.name);
    if (await exists(worktree)) return worktree;
    try {
      await git(options.repoRoot, ['worktree', 'prune']);
      await git(options.repoRoot, ['worktree', 'add', worktree, record.branch]);
      unrestorable.delete(record.name);
      await log('worktree-restored', { name: record.name, branch: record.branch });
      return worktree;
    } catch (error) {
      if (!unrestorable.has(record.name)) {
        unrestorable.add(record.name);
        await log('fix-error', {
          name: record.name,
          message: redact(`could not recreate the worktree from ${record.branch}: ${shorten(error instanceof Error ? error.message : String(error))}`),
        });
      }
      return undefined;
    }
  }

  async function check(record: FixRecord, batch: number): Promise<AfterFixResult | undefined> {
    const worktree = await ensureWorktree(record);
    if (worktree === undefined) return undefined;
    let failures = 0;
    let executed = 0;
    let firstError = '';
    for (let i = 0; i < runs; i++) {
      if (options.signal?.aborted === true) break;
      let ok = false;
      let output = '';
      try {
        const result = await run(worktree, record.test);
        ok = result.ok;
        output = result.output;
      } catch (error) {
        output = error instanceof Error ? error.message : String(error);
      }
      executed++;
      if (!ok) {
        failures++;
        if (firstError === '') firstError = shorten(output) || 'the test failed with no output';
      }
    }
    if (executed === 0) return undefined;

    const latest = (await readFixRecord(options.runsDir, record.name)) ?? record;
    const next: FixRecord = {
      ...latest,
      afterFix: {
        runs: (latest.afterFix?.runs ?? 0) + executed,
        failures: (latest.afterFix?.failures ?? 0) + failures,
      },
    };
    if (failures > 0) {
      next.regressed = true;
      next.regression ??= { at: new Date(now()).toISOString(), batch, error: redact(firstError) };
    }
    await writeJsonAtomic(path.join(options.runsDir, 'fixes', `${record.name}.json`), next);
    if (failures > 0) {
      await log('fix-regressed', {
        name: record.name,
        test: record.test,
        branch: record.branch,
        batch,
        failures,
        runs: executed,
        error: redact(firstError),
      });
    }
    return { name: record.name, test: record.test, runs: executed, failures };
  }

  return {
    async run(batch) {
      const results: AfterFixResult[] = [];
      for (const record of await listVerifiedFixes(options.runsDir)) {
        if (options.signal?.aborted === true) break;
        const result = await check(record, batch);
        if (result !== undefined) results.push(result);
      }
      return results;
    },
  };
}
