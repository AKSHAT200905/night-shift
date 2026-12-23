import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { cutCause, DETECTIVE_MODEL, isShortCause, readFinding } from './detective.ts';
import type { Finding } from './detective.ts';
import { findingName, readFixRecord } from './fixer.ts';
import type { FixRecord } from './fixer.ts';
import type { QualityGate } from './sonar.ts';

export const REPORTER_MODEL = DETECTIVE_MODEL;
export const OPENING_WORD_LIMIT = 80;
export const REPORT_FILE = 'morning-report.md';

const MESSAGE_LIMIT = 300;

export interface LogLine {
  ts: string;
  event: string;
  [key: string]: unknown;
}

export interface FlakyFact {
  name: string;
  test: string;
  passes: number;
  failures: number;
  failureRatePercent: number;
  cause?: string;
  shortCause?: string;
  afterRuns: number;
  afterFailures: number;
  fix?: { status: 'verified' | 'rejected'; passes: number; runs: number; branch: string; reason?: string; inNight: boolean; regressed: boolean };
}

export interface ProblemFact {
  at: string;
  kind: string;
  message: string;
}

export interface RegressedFact {
  name: string;
  branch: string;
  error: string;
}

export interface GateFact {
  name: string;
  pr?: number;
  url?: string;
  sonar: 'passed' | 'failed' | 'timeout' | 'pending';
  conditions: string[];
  merged: boolean;
  mergeFailed: boolean;
  error?: string;
}

export interface Facts {
  startedAt: string;
  endedAt: string;
  outcome: 'finished' | 'stopped' | 'unfinished';
  runMinutes: number;
  batches: number;
  testRuns: number;
  modelCalls: number;
  flaky: FlakyFact[];
  verified: FixRecord[];
  rejected: FixRecord[];
  regressed: RegressedFact[];
  afterFixRuns: number;
  afterFixFailures: number;
  errors: ProblemFact[];
  interruptions: ProblemFact[];
  gates?: GateFact[];
}

export type Opening = { text: string } | { failed: string };

export interface ReportOptions {
  runsDir: string;
  provider?: ModelProvider;
  file?: string;
  redact?: (text: string) => string;
  calls?: () => number;
  sonar?: () => Promise<QualityGate>;
  keepOpening?: boolean;
}

export interface ReportResult {
  file: string;
  facts: Facts;
  opening: Opening;
  openingCalls: number;
}

const ISTFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function ist(iso: string): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return iso;
  const parts = Object.fromEntries(ISTFormat.formatToParts(time).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} IST`;
}

export function duration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${rest} min` : `${hours} h ${String(rest).padStart(2, '0')} min`;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
}

function flat(value: string, limit = MESSAGE_LIMIT): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}...` : clean;
}

export function plural(count: number, one: string, many: string): string {
  return `${number(count)} ${count === 1 ? one : many}`;
}

function waitText(ms: unknown): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  return value < 120_000 ? `${Math.round(value / 1000)} s` : `${Math.round(value / 60_000)} min`;
}

function clock(iso: string): string {
  return ist(iso).slice(11);
}

function capital(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function plainDetail(value: string, limit = 100): string {
  const clean = flat(value, limit);
  return /^[{[]/.test(clean) ? '' : clean;
}

function shortCauseText(shortCause: string | undefined, cause: string | undefined): string {
  if (shortCause !== undefined && isShortCause(shortCause)) return shortCause.trim();
  return cutCause(cause ?? 'not diagnosed');
}

function number(value: number): string {
  return value.toLocaleString('en-US');
}

function modelProblem(kind: string, message: string, waitMs: unknown): string {
  const waited = waitText(waitMs);
  const ending = waited === '' ? ', the crew carried on' : `, the crew waited ${waited} and carried on`;
  if (/overload|unavailable|\b503\b|capacity/i.test(message)) return `Gemini was overloaded${ending}`;
  if (kind === 'quota') return `Gemini hit its rate limit${ending}`;
  if (kind === 'network') return `the network to Gemini dropped${ending}`;
  return `Gemini returned an error${ending}`;
}

function fixWaitProblem(kind: string, name: string, waitMs: unknown): string {
  const cause = kind === 'usage-limit' ? 'its usage limit' : kind === 'network' ? 'a network problem' : 'a timeout';
  const waited = waitText(waitMs);
  return `the fixer hit ${cause} on the ${name} fix${waited === '' ? ', the crew carried on' : `, the crew waited ${waited} and carried on`}`;
}

function percent(failures: number, passes: number): number {
  const total = failures + passes;
  return total === 0 ? 0 : Math.round((failures / total) * 100);
}

async function readLog(runsDir: string): Promise<LogLine[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(runsDir, 'night.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const lines: LogLine[] = [];
  for (const row of raw.split('\n')) {
    if (row.trim() === '') continue;
    try {
      const parsed = JSON.parse(row) as LogLine;
      if (typeof parsed.ts === 'string' && typeof parsed.event === 'string') lines.push(parsed);
    } catch {
      continue;
    }
  }
  return lines;
}

async function readGates(runsDir: string, since: number): Promise<GateFact[] | undefined> {
  let raw: string;
  try {
    raw = await readFile(path.join(runsDir, 'gate.jsonl'), 'utf8');
  } catch {
    return undefined;
  }
  const gates = new Map<string, GateFact>();
  for (const row of raw.split('\n')) {
    if (row.trim() === '') continue;
    let line: LogLine;
    try {
      line = JSON.parse(row) as LogLine;
    } catch {
      continue;
    }
    if (typeof line.event !== 'string' || typeof line.name !== 'string' || !(Date.parse(line.ts) >= since)) continue;
    const name = line.name;
    if (line.event === 'gate-start') {
      gates.set(name, { name, sonar: 'pending', conditions: [], merged: false, mergeFailed: false });
      continue;
    }
    const gate = gates.get(name);
    if (gate === undefined) continue;
    if (typeof line.pr === 'number') gate.pr = line.pr;
    if (typeof line.url === 'string' && line.url.startsWith('https://')) gate.url = line.url;
    if (line.event === 'gate-passed') gate.sonar = 'passed';
    else if (line.event === 'gate-failed') {
      gate.sonar = 'failed';
      gate.conditions = Array.isArray(line.conditions) ? line.conditions.map((item) => text(item)) : [];
    } else if (line.event === 'gate-timeout') gate.sonar = 'timeout';
    else if (line.event === 'merged') {
      gate.merged = true;
      gate.mergeFailed = false;
    } else if (line.event === 'merge-failed') gate.mergeFailed = true;
    else if (line.event === 'gate-error') gate.error = flat(text(line.message), 120);
  }
  return [...gates.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function readFixRecords(runsDir: string): Promise<FixRecord[]> {
  let files: string[];
  try {
    files = (await readdir(path.join(runsDir, 'fixes'))).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const records: FixRecord[] = [];
  for (const file of files) {
    const record = await readFixRecord(runsDir, file.replace(/\.json$/, ''));
    if (record !== undefined) records.push(record);
  }
  return records;
}

export async function collectFacts(runsDir: string): Promise<Facts> {
  const lines = await readLog(runsDir);
  const begin = Math.max(0, lines.map((line) => line.event).lastIndexOf('start'));
  const night = lines.slice(begin);
  if (night.length === 0) throw new Error(`no night run found in ${path.join(runsDir, 'night.jsonl')}`);

  const startedAt = night[0].ts;
  const endLine = [...night].reverse().find((line) => line.event === 'finish' || line.event === 'stopped');
  const outcome = endLine === undefined ? 'unfinished' : endLine.event === 'finish' ? 'finished' : 'stopped';
  const endedAt = endLine?.ts ?? night[night.length - 1].ts;
  const runMinutes = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 60_000));

  const tallies = new Map<string, { passes: number; failures: number }>();
  let batches = 0;
  let testRuns = 0;
  for (const line of night) {
    if (line.event !== 'batch') continue;
    batches++;
    for (const entry of Array.isArray(line.files) ? (line.files as Record<string, unknown>[]) : []) {
      const file = text(entry.file);
      const passes = Number(entry.passes) || 0;
      const failures = Number(entry.failures) || 0;
      testRuns += passes + failures;
      const current = tallies.get(file) ?? { passes: 0, failures: 0 };
      tallies.set(file, { passes: current.passes + passes, failures: current.failures + failures });
    }
  }

  const finishLine = [...night].reverse().find((line) => line.event === 'finish' && typeof line.calls === 'number');
  let modelCalls = 0;
  if (typeof finishLine?.calls === 'number') modelCalls = finishLine.calls;
  else {
    const counted = night.filter((line) => line.event !== 'report' && typeof line.calls === 'number').map((line) => line.calls as number);
    if (counted.length > 0) modelCalls = Math.max(0, counted[counted.length - 1] - counted[0]);
  }

  const afterFix = new Map<string, { runs: number; failures: number }>();
  for (const line of night) {
    if (line.event !== 'batch') continue;
    for (const entry of Array.isArray(line.afterFix) ? (line.afterFix as Record<string, unknown>[]) : []) {
      const name = text(entry.name);
      const current = afterFix.get(name) ?? { runs: 0, failures: 0 };
      afterFix.set(name, { runs: current.runs + (Number(entry.runs) || 0), failures: current.failures + (Number(entry.failures) || 0) });
    }
  }

  const records = await readFixRecords(runsDir);
  const startMs = Date.parse(startedAt);
  const inNight = (record: FixRecord): boolean => Date.parse(record.finishedAt) >= startMs;
  const verified = records.filter((record) => record.status === 'verified' && inNight(record));
  const rejected = records.filter((record) => record.status === 'rejected' && inNight(record));
  const regressed: RegressedFact[] = records
    .filter((record) => record.status === 'verified' && record.regressed === true)
    .map((record) => ({ name: record.name, branch: record.branch, error: record.regression?.error ?? '' }));

  const flaky: FlakyFact[] = [];
  for (const [test, tally] of [...tallies].sort(([a], [b]) => a.localeCompare(b))) {
    if (tally.passes === 0 || tally.failures === 0) continue;
    const name = findingName(path.basename(test));
    const finding: Finding | undefined = await readFinding(runsDir, test);
    const record = records.find((item) => item.name === name);
    flaky.push({
      name,
      test,
      passes: tally.passes,
      failures: tally.failures,
      failureRatePercent: percent(tally.failures, tally.passes),
      cause: finding?.cause,
      shortCause: finding?.shortCause,
      afterRuns: afterFix.get(name)?.runs ?? 0,
      afterFailures: afterFix.get(name)?.failures ?? 0,
      fix:
        record === undefined
          ? undefined
          : {
              status: record.status,
              passes: record.passes,
              runs: record.runs,
              branch: record.branch,
              reason: record.reason,
              inNight: inNight(record),
              regressed: record.regressed === true,
            },
    });
  }

  const errors: ProblemFact[] = [];
  const interruptions: ProblemFact[] = [];
  for (const line of night) {
    const at = line.ts;
    if (line.event === 'model-error') errors.push({ at, kind: 'model-error', message: modelProblem(text(line.kind), text(line.message), line.waitMs) });
    else if (line.event === 'fix-error') {
      const detail = plainDetail(text(line.message));
      errors.push({ at, kind: 'fix-error', message: `the ${text(line.name)} fix hit a problem${detail === '' ? '' : `: ${detail}`}, the crew carried on` });
    } else if (line.event === 'fix-wait') errors.push({ at, kind: 'fix-wait', message: fixWaitProblem(text(line.kind), text(line.name), line.waitMs) });
    else if (line.event === 'budget-exhausted') errors.push({ at, kind: 'budget-exhausted', message: `the budget of ${text(line.limit)} model calls ran out, so no more diagnoses were made` });
    else if (line.event === 'detective-disabled') errors.push({ at, kind: 'detective-disabled', message: `the detective was switched off (${plainDetail(text(line.reason))})` });
    else if (line.event === 'stopped') interruptions.push({ at, kind: 'stopped', message: 'the run was stopped before its time was up' });
    else if (line.event === 'resume') interruptions.push({ at, kind: 'resumed', message: 'the run was cut off earlier and picked up again here' });
    else if (line.event === 'fix-interrupted') interruptions.push({ at, kind: 'fix-interrupted', message: `the ${text(line.name)} fix was cut short because the night was ending` });
  }

  let afterFixRuns = 0;
  let afterFixFailures = 0;
  for (const value of afterFix.values()) {
    afterFixRuns += value.runs;
    afterFixFailures += value.failures;
  }

  return {
    startedAt,
    endedAt,
    outcome,
    runMinutes,
    batches,
    testRuns,
    modelCalls,
    flaky,
    verified,
    rejected,
    regressed,
    afterFixRuns,
    afterFixFailures,
    errors,
    interruptions,
    gates: await readGates(runsDir, startMs),
  };
}

export function failedModelCalls(facts: Facts): number {
  return facts.errors.filter((item) => item.kind === 'model-error').length;
}

export function successfulModelCalls(facts: Facts): number {
  return Math.max(0, facts.modelCalls - failedModelCalls(facts));
}

export function errorsByKind(facts: Facts): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of facts.errors) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  return counts;
}

export function overclaimsSuccess(opening: string, facts: Facts): boolean {
  if (facts.errors.length === 0) return false;
  const words = wordTokens(opening.toLowerCase());
  const isSuccess = (word: string): boolean => SUCCESS_WORDS.includes(word);
  for (let i = 0; i < words.length; i++) {
    const reach = Math.min(words.length - 1, i + 5);
    for (let j = i + 1; j <= reach; j++) {
      if (words[i] === 'all' && isSuccess(words[j])) return true;
      if (isSuccess(words[i]) && words[j] === 'all') return true;
    }
    if (words[i] === 'no' && words[i + 1] === 'errors') return true;
  }
  return false;
}

const SUCCESS_WORDS = ['success', 'successful', 'successfully', 'completed'];

function isWordChar(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '_';
}

function wordTokens(text: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    const inWord = i < text.length && isWordChar(text[i]);
    if (inWord && start === -1) start = i;
    if (!inWord && start !== -1) {
      tokens.push(text.slice(start, i));
      start = -1;
    }
  }
  return tokens;
}

export function modelFacts(facts: Facts): Record<string, unknown> {
  return {
    outcome: facts.outcome,
    runLength: duration(facts.runMinutes),
    runMinutes: facts.runMinutes,
    started: ist(facts.startedAt),
    batches: facts.batches,
    testRuns: facts.testRuns,
    successfulModelCalls: successfulModelCalls(facts),
    failedModelCalls: failedModelCalls(facts),
    errorsByKind: errorsByKind(facts),
    flakyTestCount: facts.flaky.length,
    flakyTests: facts.flaky.map((item) => ({ name: item.name, failureRatePercent: item.failureRatePercent })),
    fixesVerifiedCount: facts.verified.length,
    fixesVerified: facts.verified.map((item) => ({ name: item.name, passes: item.passes, runs: item.runs, branch: item.branch })),
    fixesRejectedCount: facts.rejected.length,
    fixesRejected: facts.rejected.map((item) => item.name),
    afterFixRuns: facts.afterFixRuns,
    afterFixFailures: facts.afterFixFailures,
    fixesRegressedCount: facts.regressed.length,
    fixesRegressed: facts.regressed.map((item) => item.name),
    errorCount: facts.errors.length,
    interruptionCount: facts.interruptions.length,
    interruptions: facts.interruptions.map((item) => ({ time: ist(item.at), kind: item.kind })),
  };
}

const INSTRUCTIONS = [
  'You write the opening of a morning report for a developer whose overnight flaky-test hunt just ended.',
  'You are a tired but proud night-shift worker handing the building over to the day shift.',
  'Include exactly one joke, a light one about the night shift, tests or coffee, and keep it kind.',
  `Write at most ${OPENING_WORD_LIMIT} words of plain prose: no headings, no lists, no markdown.`,
  'You receive a JSON object of facts. Use only those facts.',
  'Every number you write must appear in the facts, written as digits exactly as given. Do not add, subtract, round or derive numbers.',
  'If you are unsure of a number, leave it out. Never invent causes, names or events.',
  'The facts give successfulModelCalls, failedModelCalls and errorsByKind separately. Never say everything succeeded when anything failed.',
].join(' ');

function numbersIn(value: string): string[] {
  return (value.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g) ?? []).map((item) => item.replace(/,/g, ''));
}

export function unknownNumbers(opening: string, facts: Facts): string[] {
  const known = new Set(numbersIn(JSON.stringify(modelFacts(facts))).map(Number));
  return numbersIn(opening).filter((number) => !known.has(Number(number)));
}

export function wordCount(value: string): number {
  return value.trim() === '' ? 0 : value.trim().split(/\s+/).length;
}

export async function writeOpening(provider: ModelProvider, facts: Facts, redact: (text: string) => string = (value) => value): Promise<Opening> {
  let failure: unknown;
  const probe = Object.create(provider, {
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        try {
          return await provider.generate(request);
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    },
    stream: { value: undefined },
  }) as ModelProvider;
  const agent: AgentSpec = { id: 'morning-reporter', name: 'Morning Reporter', instructions: INSTRUCTIONS, model: provider.id };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(probe), journal: false });
  try {
    let content: unknown;
    try {
      content = (await runtime.run(agent, { input: JSON.stringify(modelFacts(facts), null, 2) })).content;
    } catch (error) {
      throw failure ?? error;
    }
    if (failure !== undefined) throw failure;
    if (typeof content !== 'string' || content.trim() === '') throw new Error('model reply is empty or not text');
    const opening = content.trim();
    const words = wordCount(opening);
    if (words > OPENING_WORD_LIMIT) throw new Error(`opening dropped: ${words} words, limit is ${OPENING_WORD_LIMIT}`);
    const unknown = unknownNumbers(opening, facts);
    if (unknown.length > 0) throw new Error(`opening dropped: it states numbers not in the facts (${unknown.join(', ')})`);
    if (overclaimsSuccess(opening, facts)) throw new Error('opening dropped: it claims success although errors were logged');
    return { text: opening };
  } catch (error) {
    return { failed: flat(redact(error instanceof Error ? error.message : String(error))) };
  }
}

function cell(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
}

function outcomeText(facts: Facts): string {
  if (facts.outcome === 'finished') return 'finished its full time';
  if (facts.outcome === 'stopped') return 'was stopped early';
  return 'has no finish event (still running, or it died without saying so)';
}

export function groupProblems(items: ProblemFact[]): string[] {
  const groups = new Map<string, { first: string; last: string; count: number }>();
  for (const item of [...items].sort((a, b) => a.at.localeCompare(b.at))) {
    const group = groups.get(item.message);
    if (group === undefined) groups.set(item.message, { first: item.at, last: item.at, count: 1 });
    else {
      group.last = item.at;
      group.count++;
    }
  }
  return [...groups].map(([message, group]) =>
    group.count === 1
      ? `- ${clock(group.first)}: ${capital(message)}`
      : `- ${clock(group.first)} to ${clock(group.last)}: ${capital(message)} (${group.count} times)`,
  );
}

export function mergeCommands(branches: string[]): string[] {
  return branches.map((branch) => `git merge ${branch}`);
}

export function sonarLine(gate: QualityGate): string {
  if (gate.status === 'passed') return `**SonarQube quality gate:** Passed on main (checked ${ist(gate.checkedAt)}, [project](${gate.url}))`;
  if (gate.status === 'failed') return `**SonarQube quality gate:** Failed on main: ${flat(gate.reason ?? 'no reason given', 200)}`;
  return `**SonarQube quality gate:** Could not be checked: ${flat(gate.reason ?? 'no reason given', 200)}`;
}

function sonarProblem(gate: QualityGate): string | undefined {
  if (gate.status === 'failed') return `- SonarQube quality gate failed on main: ${flat(gate.reason ?? 'no reason given', 200)}`;
  if (gate.status === 'unknown') return `- SonarQube quality gate could not be checked: ${flat(gate.reason ?? 'no reason given', 200)}`;
  return undefined;
}

function prLink(gate: GateFact): string {
  if (gate.pr === undefined) return 'none';
  return gate.url === undefined ? `#${gate.pr}` : `[#${gate.pr}](${gate.url})`;
}

function sonarResult(gate: GateFact): string {
  if (gate.sonar === 'passed') return 'Passed';
  if (gate.sonar === 'failed') return gate.conditions.length === 0 ? 'Failed' : `Failed: ${gate.conditions.join(', ')}`;
  if (gate.sonar === 'timeout') return 'Timed out, no result';
  return gate.error === undefined ? 'Not checked' : 'Not checked (error)';
}

function gateProblem(gate: GateFact): string | undefined {
  const pr = gate.pr === undefined ? '' : ` on PR ${prLink(gate)}`;
  if (gate.error !== undefined && !gate.merged) return `- Merge gate for ${gate.name} hit an error: ${gate.error}`;
  if (gate.sonar === 'failed') return `- SonarQube failed the ${gate.name} fix${pr}${gate.conditions.length === 0 ? '' : `: ${gate.conditions.join(', ')}`}`;
  if (gate.sonar === 'timeout') return `- SonarQube gave no result for the ${gate.name} fix${pr} within 15 minutes`;
  if (gate.mergeFailed && !gate.merged) return `- Merging the ${gate.name} fix${pr} failed (merge-failed)`;
  return undefined;
}

export function renderReport(facts: Facts, opening: Opening, openingCalls = 0, gate?: QualityGate): string {
  const out: string[] = [];
  out.push(`# Morning report: ${ist(facts.startedAt)}`, '');
  if ('text' in opening) out.push(opening.text, '');
  else out.push(`_The opening was not written: ${opening.failed}_`, '');

  out.push(
    `**Result:** the night ${outcomeText(facts)} after ${duration(facts.runMinutes)} (${ist(facts.startedAt)} to ${ist(facts.endedAt)}): ` +
      `${plural(facts.batches, 'batch', 'batches')}, ${plural(facts.testRuns, 'test run', 'test runs')}, ${plural(facts.flaky.length, 'flaky test', 'flaky tests')}, ` +
      `${plural(facts.verified.length, 'fix', 'fixes')} verified, ${facts.rejected.length} rejected, ` +
      `${plural(facts.modelCalls, 'model call', 'model calls')}${openingCalls > 0 ? ` (plus ${openingCalls} for this report)` : ''}, ${plural(facts.errors.length, 'error', 'errors')}, ${plural(facts.interruptions.length, 'interruption', 'interruptions')}.`,
    '',
    ...(gate === undefined ? [] : [sonarLine(gate), '']),
    '## Flaky tests',
    '',
  );
  if (facts.flaky.length === 0) out.push('No flaky tests were seen.', '');
  else {
    out.push('| Test | Cause | Failure rate before | After-fix runs and failures overnight | Branch |', '| --- | --- | --- | --- | --- |');
    for (const item of facts.flaky) {
      const before = `${item.failureRatePercent}% (${number(item.failures)} of ${number(item.failures + item.passes)} runs failed)`;
      let after = 'no fix';
      if (item.fix?.status === 'verified') after = `${number(item.afterFailures)} of ${number(item.afterRuns)} failed`;
      else if (item.fix?.status === 'rejected') after = 'fix rejected';
      out.push(`| ${cell(item.name)} | ${cell(shortCauseText(item.shortCause, item.cause))} | ${cell(before)} | ${cell(after)} | ${cell(item.fix?.branch ?? 'none')} |`);
    }
    out.push('');
  }

  if (facts.gates !== undefined) {
    out.push('## Merge gate (SonarQube)', '');
    if (facts.gates.length === 0) out.push('No fixes went through the merge gate.', '');
    else {
      out.push('| Fix | Pull request | SonarQube result on the PR | Merged |', '| --- | --- | --- | --- |');
      for (const gate of facts.gates) out.push(`| ${cell(gate.name)} | ${prLink(gate)} | ${cell(sonarResult(gate))} | ${gate.merged ? 'yes' : 'no'} |`);
      out.push('');
    }
  }

  out.push('## What went wrong', '');
  const wrong: string[] = groupProblems([...facts.errors, ...facts.interruptions]);
  for (const record of facts.rejected) wrong.push(`- Fix for ${record.name} was rejected after ${plural(record.attempts, 'attempt', 'attempts')}: ${flat(record.reason ?? 'no reason recorded', 120)}`);
  for (const item of facts.regressed) {
    const detail = plainDetail(item.error);
    wrong.push(`- Fix for ${item.name} failed again after it was verified${detail === '' ? '' : `: ${detail}`}`);
  }
  for (const gate of facts.gates ?? []) {
    const problem = gateProblem(gate);
    if (problem !== undefined) wrong.push(problem);
  }
  if (facts.outcome === 'unfinished') wrong.push('- The log has no finish or stopped event for this night.');
  if (!('text' in opening)) wrong.push(`- The opening could not be written: ${opening.failed}`);
  const problem = gate === undefined ? undefined : sonarProblem(gate);
  if (problem !== undefined) wrong.push(problem);
  out.push(...(wrong.length === 0 ? ['Nothing was logged as going wrong.'] : wrong), '');

  out.push('## What needs you', '');
  const needs: string[] = [];
  const regressedNames = new Set(facts.regressed.map((item) => item.name));
  const gated = new Set((facts.gates ?? []).filter((gate) => gate.merged || gate.pr !== undefined).map((gate) => gate.name));
  const toReview = facts.verified.filter((record) => !regressedNames.has(record.name) && !gated.has(record.name)).map((record) => record.branch);
  if (toReview.length > 0) {
    needs.push(`- Review ${plural(toReview.length, 'branch', 'branches')}: ${toReview.map((branch) => `\`${branch}\``).join(', ')}. To merge ${toReview.length === 1 ? 'it' : 'them'}, run:`);
    needs.push('', '```sh', ...mergeCommands(toReview), '```', '');
  }
  for (const gate of facts.gates ?? []) {
    if (gate.merged || gate.pr === undefined) continue;
    needs.push(`- Review the open pull request ${prLink(gate)} for ${gate.name}: SonarQube result ${sonarResult(gate).toLowerCase()}, not merged.`);
  }
  for (const item of facts.regressed) needs.push(`- Do not merge \`${item.branch}\` yet: its fix failed again after it was verified.`);
  for (const record of facts.rejected) needs.push(`- Decide what to do about ${record.name}: its fix was rejected, branch \`${record.branch}\` holds the last attempt.`);
  for (const item of facts.flaky) if (item.fix === undefined) needs.push(`- ${item.name} is flaky and has no fix.`);
  if (facts.outcome !== 'finished') needs.push('- The night did not finish cleanly; check the log in runs/night.jsonl and rerun `npm run night`.');
  out.push(...(needs.length === 0 ? ['Nothing needs you.'] : needs), '');
  return out.join('\n');
}

const FAILED_OPENING_PREFIX = '_The opening was not written: ';
const PLUS_MARK = '(plus ';
const PLUS_END = ' for this report)';

export function readOldOpening(report: string): { opening: Opening; openingCalls: number } {
  const lines = report.split('\n');
  const resultAt = lines.findIndex((line) => line.startsWith('**Result:**'));
  if (resultAt < 2 || !lines[0].startsWith('# Morning report')) throw new Error('the existing morning report has no opening to keep');
  const body = lines.slice(1, resultAt).join('\n').trim();
  if (body === '') throw new Error('the existing morning report has no opening to keep');
  let openingCalls = 0;
  const from = lines[resultAt].indexOf(PLUS_MARK);
  const to = lines[resultAt].indexOf(PLUS_END, from);
  if (from !== -1 && to !== -1) {
    const value = Number(lines[resultAt].slice(from + PLUS_MARK.length, to));
    if (Number.isInteger(value) && value > 0) openingCalls = value;
  }
  if (body.startsWith(FAILED_OPENING_PREFIX) && body.endsWith('_')) {
    return { opening: { failed: body.slice(FAILED_OPENING_PREFIX.length, -1) }, openingCalls };
  }
  return { opening: { text: body }, openingCalls };
}

export async function writeReport(options: ReportOptions): Promise<ReportResult> {
  const file = options.file ?? path.join(options.runsDir, REPORT_FILE);
  const facts = await collectFacts(options.runsDir);
  let opening: Opening;
  let openingCalls: number;
  if (options.keepOpening === true) {
    let old: string;
    try {
      old = await readFile(file, 'utf8');
    } catch {
      throw new Error(`no existing report to keep the opening from: ${file}`);
    }
    ({ opening, openingCalls } = readOldOpening(old));
  } else {
    const callsBefore = options.calls?.() ?? 0;
    opening =
      options.provider === undefined
        ? { failed: 'no model provider configured' }
        : await writeOpening(options.provider, facts, options.redact);
    openingCalls = (options.calls?.() ?? 0) - callsBefore;
  }
  const gate = options.sonar === undefined ? undefined : await options.sonar();
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, renderReport(facts, opening, openingCalls, gate));
  await rename(temp, file);
  return { file, facts, opening, openingCalls };
}
