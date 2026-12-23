import { execFile } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ghBin, gitBin } from './bin.ts';
import { DEFAULT_SONAR_PROJECT } from './sonar.ts';
import { VERIFY_RUNS } from './verifier.ts';

export const GATE_POLL_MS = 20_000;
export const GATE_TIMEOUT_MS = 15 * 60_000;
export const GATE_PENDING_LOG_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MESSAGE_LIMIT = 300;

export interface GateFix {
  name: string;
  branch: string;
  commit?: string;
  cause?: string;
  passes?: number;
  runs?: number;
}

export type GateOutcome = 'merged' | 'failed' | 'timeout' | 'merge-failed' | 'error' | 'aborted';

export interface GateResult {
  name: string;
  outcome: GateOutcome;
  pr?: number;
  url?: string;
}

export interface MergeGateDeps {
  logFile: string;
  run?: (tool: 'git' | 'gh', args: string[], cwd: string) => Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onLog?: (line: string) => void;
  aborted?: () => boolean;
  cwd?: string;
  projectKey?: string;
  pollMs?: number;
  timeoutMs?: number;
}

export interface MergeGate {
  run(fix: GateFix): Promise<GateResult>;
}

export function defaultRun(tool: 'git' | 'gh', args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const bin = tool === 'git' ? gitBin() : ghBin();
    execFile(bin, args, { cwd, maxBuffer: 16_000_000, timeout: 120_000 }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`${tool} ${args[0]} failed: ${stderr.trim() || error.message}`));
        return;
      }
      resolve(stdout);
    });
  });
}

function plainSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const flat = text.split(/\s+/).filter((part) => part !== '').join(' ');
  return flat.length > MESSAGE_LIMIT ? `${flat.slice(0, MESSAGE_LIMIT)}...` : flat;
}

function prNumberFromUrl(url: string): number | undefined {
  const last = url.trim().split('\n').pop()?.trim().split('/').pop() ?? '';
  const value = Number(last);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function failedConditions(body: unknown): string[] {
  const status = (body as { projectStatus?: { conditions?: unknown } } | null)?.projectStatus;
  const conditions = Array.isArray(status?.conditions) ? (status.conditions as Record<string, unknown>[]) : [];
  const names: string[] = [];
  for (const condition of conditions) {
    if (condition?.status === 'ERROR' && typeof condition.metricKey === 'string') names.push(condition.metricKey);
  }
  return names;
}

type Poll = { state: 'OK' } | { state: 'ERROR'; conditions: string[] } | { state: 'pending' };

export function createMergeGate(deps: MergeGateDeps): MergeGate {
  const run = deps.run ?? defaultRun;
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? plainSleep;
  const now = deps.now ?? Date.now;
  const cwd = deps.cwd ?? process.cwd();
  const pollMs = deps.pollMs ?? GATE_POLL_MS;
  const timeoutMs = deps.timeoutMs ?? GATE_TIMEOUT_MS;
  const aborted = deps.aborted ?? ((): boolean => false);
  const fromEnv = process.env.NIGHT_SHIFT_SONAR_PROJECT?.trim() ?? '';
  const projectKey = deps.projectKey ?? (fromEnv === '' ? DEFAULT_SONAR_PROJECT : fromEnv);

  async function log(event: string, data: Record<string, unknown>): Promise<void> {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), event, ...data });
    await mkdir(path.dirname(deps.logFile), { recursive: true });
    await appendFile(deps.logFile, `${line}\n`);
    deps.onLog?.(line);
  }

  async function poll(pr: number): Promise<Poll> {
    const api = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${pr}`;
    try {
      const response = await doFetch(api, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) return { state: 'pending' };
      const body: unknown = await response.json();
      const status = (body as { projectStatus?: { status?: unknown } } | null)?.projectStatus?.status;
      if (status === 'OK') return { state: 'OK' };
      if (status === 'ERROR') return { state: 'ERROR', conditions: failedConditions(body) };
      return { state: 'pending' };
    } catch {
      return { state: 'pending' };
    }
  }

  async function openPr(fix: GateFix): Promise<{ number: number; url: string; reused: boolean; merged: boolean }> {
    const head = `gate/${fix.name}`;
    await run('git', ['push', 'origin', `${fix.commit ?? fix.branch}:refs/heads/${head}`, '--force-with-lease'], cwd);
    try {
      const view = JSON.parse(await run('gh', ['pr', 'view', head, '--json', 'number,url,state'], cwd)) as {
        number?: unknown;
        url?: unknown;
        state?: unknown;
      };
      if (typeof view.number === 'number' && typeof view.url === 'string' && view.state !== 'CLOSED') {
        return { number: view.number, url: view.url, reused: true, merged: view.state === 'MERGED' };
      }
    } catch {
      // no pull request for this head yet
    }
    const body = [
      `Cause: ${fix.cause ?? 'not recorded'}`,
      '',
      `Verifier result: ${fix.passes ?? VERIFY_RUNS}/${fix.runs ?? VERIFY_RUNS} runs passed.`,
      '',
      'Merges only after the SonarQube quality gate passes on this pull request.',
    ].join('\n');
    const created = await run(
      'gh',
      ['pr', 'create', '--base', 'main', '--head', head, '--title', `fix(${fix.name}): verified flaky-test fix`, '--body', body],
      cwd,
    );
    const url = created.trim().split('\n').pop()?.trim() ?? '';
    const number = prNumberFromUrl(url);
    if (number === undefined) throw new Error(`could not read the pull request number from: ${message(created)}`);
    return { number, url, reused: false, merged: false };
  }

  async function gate(fix: GateFix): Promise<GateResult> {
    const base = { name: fix.name, branch: fix.branch };
    await log('gate-start', base);
    let pr: { number: number; url: string };
    try {
      const opened = await openPr(fix);
      pr = opened;
      await log(opened.reused ? 'pr-reused' : 'pr-opened', { ...base, pr: opened.number, url: opened.url });
      if (opened.merged) {
        await log('merged', { ...base, pr: opened.number, url: opened.url });
        return { name: fix.name, outcome: 'merged', pr: opened.number, url: opened.url };
      }
    } catch (error) {
      await log('gate-error', { ...base, message: message(error) });
      return { name: fix.name, outcome: 'error' };
    }
    const where = { ...base, pr: pr.number, url: pr.url };
    const result = (outcome: GateOutcome): GateResult => ({ name: fix.name, outcome, pr: pr.number, url: pr.url });

    const deadline = now() + timeoutMs;
    let lastPendingLog = Number.NEGATIVE_INFINITY;
    for (;;) {
      if (aborted()) return result('aborted');
      const state = await poll(pr.number);
      if (state.state === 'ERROR') {
        await log('gate-failed', { ...where, conditions: state.conditions });
        return result('failed');
      }
      if (state.state === 'OK') {
        await log('gate-passed', where);
        break;
      }
      if (now() - lastPendingLog >= GATE_PENDING_LOG_MS) {
        lastPendingLog = now();
        await log('gate-pending', where);
      }
      if (now() + pollMs > deadline) {
        await log('gate-timeout', where);
        return result('timeout');
      }
      await sleep(pollMs);
    }

    try {
      await run('gh', ['pr', 'merge', String(pr.number), '--squash'], cwd);
    } catch (error) {
      await log('merge-failed', { ...where, message: message(error) });
      return result('merge-failed');
    }
    await log('merged', where);
    return result('merged');
  }

  return { run: gate };
}

export function gateLogPath(fixesDir: string): string {
  return path.join(path.dirname(path.resolve(fixesDir)), 'gate.jsonl');
}

export async function readVerifiedFixes(fixesDir: string): Promise<GateFix[]> {
  let files: string[];
  try {
    files = (await readdir(fixesDir)).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const fixes: GateFix[] = [];
  for (const file of files) {
    try {
      const record = JSON.parse(await readFile(path.join(fixesDir, file), 'utf8')) as Record<string, unknown>;
      if (record.status !== 'verified' || typeof record.branch !== 'string') continue;
      fixes.push(fixFromRecord({ ...record, name: typeof record.name === 'string' ? record.name : file.slice(0, -'.json'.length) }));
    } catch {
      continue;
    }
  }
  return fixes;
}

export function fixFromRecord(record: Record<string, unknown>, cause?: string): GateFix {
  return {
    name: String(record.name),
    branch: String(record.branch),
    commit: typeof record.commit === 'string' ? record.commit : undefined,
    cause,
    passes: typeof record.passes === 'number' ? record.passes : undefined,
    runs: typeof record.runs === 'number' ? record.runs : undefined,
  };
}

export async function readCause(fixesDir: string, record: GateFix, testPath?: string): Promise<string | undefined> {
  if (testPath === undefined) return undefined;
  try {
    const finding = JSON.parse(await readFile(path.join(path.dirname(path.resolve(fixesDir)), 'detective', `${path.basename(testPath)}.json`), 'utf8')) as {
      cause?: unknown;
    };
    return typeof finding.cause === 'string' ? finding.cause : record.cause;
  } catch {
    return record.cause;
  }
}

export async function runGateForDir(fixesDir: string, deps: Omit<MergeGateDeps, 'logFile'> & { logFile?: string }): Promise<GateResult[]> {
  const gate = createMergeGate({ ...deps, logFile: deps.logFile ?? gateLogPath(fixesDir) });
  const results: GateResult[] = [];
  for (const fix of await readVerifiedFixes(fixesDir)) {
    const raw = JSON.parse(await readFile(path.join(fixesDir, `${fix.name}.json`), 'utf8').catch(() => '{}')) as { test?: unknown };
    const cause = await readCause(fixesDir, fix, typeof raw.test === 'string' ? raw.test : undefined);
    results.push(await gate.run({ ...fix, cause }));
  }
  return results;
}
