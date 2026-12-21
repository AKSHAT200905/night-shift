import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { DETECTIVE_MODEL, readFinding } from './detective.ts';
import type { Finding } from './detective.ts';
import { findingName, readFixRecord } from './fixer.ts';
import type { FixRecord } from './fixer.ts';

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
  fix?: { status: 'verified' | 'rejected'; passes: number; runs: number; branch: string; reason?: string; inNight: boolean };
}

export interface ProblemFact {
  at: string;
  kind: string;
  message: string;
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
  errors: ProblemFact[];
  interruptions: ProblemFact[];
}

export type Opening = { text: string } | { failed: string };

export interface ReportOptions {
  runsDir: string;
  provider?: ModelProvider;
  file?: string;
  redact?: (text: string) => string;
  calls?: () => number;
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

  const callLine = [...night].reverse().find((line) => typeof line.calls === 'number');
  const modelCalls = typeof callLine?.calls === 'number' ? callLine.calls : 0;

  const records = await readFixRecords(runsDir);
  const startMs = Date.parse(startedAt);
  const inNight = (record: FixRecord): boolean => Date.parse(record.finishedAt) >= startMs;
  const verified = records.filter((record) => record.status === 'verified' && inNight(record));
  const rejected = records.filter((record) => record.status === 'rejected' && inNight(record));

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
      fix:
        record === undefined
          ? undefined
          : { status: record.status, passes: record.passes, runs: record.runs, branch: record.branch, reason: record.reason, inNight: inNight(record) },
    });
  }

  const errors: ProblemFact[] = [];
  const interruptions: ProblemFact[] = [];
  for (const line of night) {
    const at = line.ts;
    if (line.event === 'model-error') errors.push({ at, kind: `model error (${text(line.kind)})`, message: flat(text(line.message)) });
    else if (line.event === 'fix-error') errors.push({ at, kind: `fix error (${text(line.name)})`, message: flat(text(line.message)) });
    else if (line.event === 'fix-wait') errors.push({ at, kind: `fixer waited on ${text(line.kind)} (${text(line.name)})`, message: flat(text(line.message)) });
    else if (line.event === 'budget-exhausted') errors.push({ at, kind: 'model call budget exhausted', message: `limit ${text(line.limit)}` });
    else if (line.event === 'detective-disabled') errors.push({ at, kind: 'detective disabled', message: flat(text(line.reason)) });
    else if (line.event === 'stopped') interruptions.push({ at, kind: 'stopped', message: 'the run was stopped before its time was up' });
    else if (line.event === 'resume') interruptions.push({ at, kind: 'resumed', message: 'the run was cut off earlier and picked up again here' });
    else if (line.event === 'fix-interrupted') interruptions.push({ at, kind: `fix interrupted (${text(line.name)})`, message: flat(text(line.reason)) });
  }

  return { startedAt, endedAt, outcome, runMinutes, batches, testRuns, modelCalls, flaky, verified, rejected, errors, interruptions };
}

export function modelFacts(facts: Facts): Record<string, unknown> {
  return {
    outcome: facts.outcome,
    runLength: duration(facts.runMinutes),
    runMinutes: facts.runMinutes,
    started: ist(facts.startedAt),
    batches: facts.batches,
    testRuns: facts.testRuns,
    modelCalls: facts.modelCalls,
    flakyTestCount: facts.flaky.length,
    flakyTests: facts.flaky.map((item) => ({ name: item.name, failureRatePercent: item.failureRatePercent })),
    fixesVerifiedCount: facts.verified.length,
    fixesVerified: facts.verified.map((item) => ({ name: item.name, passes: item.passes, runs: item.runs, branch: item.branch })),
    fixesRejectedCount: facts.rejected.length,
    fixesRejected: facts.rejected.map((item) => item.name),
    errorCount: facts.errors.length,
    interruptionCount: facts.interruptions.length,
    interruptions: facts.interruptions.map((item) => ({ time: ist(item.at), kind: item.kind })),
  };
}

const INSTRUCTIONS = [
  'You write the opening of a morning report for a developer whose overnight flaky-test hunt just ended.',
  'You are a dry, funny night-shift worker reporting back at dawn.',
  `Write at most ${OPENING_WORD_LIMIT} words of plain prose: no headings, no lists, no markdown.`,
  'You receive a JSON object of facts. Use only those facts.',
  'Every number you write must appear in the facts, written as digits exactly as given. Do not add, subtract, round or derive numbers.',
  'If you are unsure of a number, leave it out. Never invent causes, names or events.',
].join(' ');

function numbersIn(value: string): string[] {
  return value.match(/\d+(?:\.\d+)?/g) ?? [];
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

export function renderReport(facts: Facts, opening: Opening, openingCalls = 0): string {
  const out: string[] = [];
  out.push(`# Morning report: ${ist(facts.startedAt)}`, '');
  if ('text' in opening) out.push(opening.text, '');
  else out.push(`_The opening was not written: ${opening.failed}_`, '');

  out.push(
    `**Result:** the night ${outcomeText(facts)} after ${duration(facts.runMinutes)} (${ist(facts.startedAt)} to ${ist(facts.endedAt)}): ` +
      `${facts.batches} batches, ${facts.testRuns} test runs, ${facts.flaky.length} flaky tests, ` +
      `${facts.verified.length} fixes verified, ${facts.rejected.length} rejected, ` +
      `${facts.modelCalls} model calls${openingCalls > 0 ? ` (plus ${openingCalls} for this report)` : ''}, ${facts.errors.length} errors, ${facts.interruptions.length} interruptions.`,
    '',
    '## Flaky tests',
    '',
  );
  if (facts.flaky.length === 0) out.push('No flaky tests were seen.', '');
  else {
    out.push('| Test | Cause | Failure rate before | After the fix | Branch |', '| --- | --- | --- | --- | --- |');
    for (const item of facts.flaky) {
      const before = `${item.failureRatePercent}% (${item.failures} of ${item.failures + item.passes} runs failed)`;
      let after = 'no fix attempted';
      if (item.fix?.status === 'verified') after = `verified: ${item.fix.passes} of ${item.fix.runs} runs passed`;
      else if (item.fix?.status === 'rejected') after = `rejected: ${flat(item.fix.reason ?? 'no reason recorded', 120)}`;
      out.push(`| ${cell(item.name)} | ${cell(item.cause ?? 'not diagnosed')} | ${cell(before)} | ${cell(after)} | ${cell(item.fix?.branch ?? 'none')} |`);
    }
    out.push('');
  }

  out.push('## What went wrong', '');
  const wrong: string[] = [];
  for (const item of facts.errors) wrong.push(`- ${ist(item.at)}: ${item.kind}: ${item.message}`);
  for (const item of facts.interruptions) wrong.push(`- ${ist(item.at)}: ${item.kind}: ${item.message}`);
  for (const record of facts.rejected) wrong.push(`- Fix for ${record.name} rejected after ${record.attempts} attempts: ${flat(record.reason ?? 'no reason recorded')}`);
  if (facts.outcome === 'unfinished') wrong.push('- The log has no finish or stopped event for this night.');
  if (!('text' in opening)) wrong.push(`- The opening could not be written: ${opening.failed}`);
  out.push(...(wrong.length === 0 ? ['Nothing was logged as going wrong.'] : wrong), '');

  out.push('## What needs you', '');
  const needs: string[] = [];
  for (const record of facts.verified) needs.push(`- Review branch \`${record.branch}\` (fix for ${record.name}, commit ${record.commit ?? 'unknown'}), then merge or discard it.`);
  for (const record of facts.rejected) needs.push(`- Decide what to do about ${record.name}: its fix was rejected, branch \`${record.branch}\` holds the last attempt.`);
  for (const item of facts.flaky) if (item.fix === undefined) needs.push(`- ${item.name} is flaky and has no fix.`);
  if (facts.outcome !== 'finished') needs.push('- The night did not finish cleanly; check the log in runs/night.jsonl and rerun `npm run night`.');
  out.push(...(needs.length === 0 ? ['Nothing needs you.'] : needs), '');
  return out.join('\n');
}

export async function writeReport(options: ReportOptions): Promise<ReportResult> {
  const facts = await collectFacts(options.runsDir);
  const callsBefore = options.calls?.() ?? 0;
  const opening: Opening =
    options.provider === undefined
      ? { failed: 'no model provider configured' }
      : await writeOpening(options.provider, facts, options.redact);
  const openingCalls = (options.calls?.() ?? 0) - callsBefore;
  const file = options.file ?? path.join(options.runsDir, REPORT_FILE);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, renderReport(facts, opening, openingCalls));
  await rename(temp, file);
  return { file, facts, opening, openingCalls };
}
