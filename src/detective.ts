import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import type { FileTally } from './hunt.ts';

export const DETECTIVE_MODEL = 'google:gemini-3.5-flash-lite';

const SOURCE_LIMIT = 20_000;
const IMPORT_KEYWORDS = ['from', 'import'];

function isSpace(char: string | undefined): boolean {
  return char !== undefined && char.trim() === '';
}

function isQuote(char: string | undefined): boolean {
  return char === "'" || char === '"';
}

function readImportAt(source: string, keywordEnd: number): { path: string; end: number } | undefined {
  let pos = keywordEnd;
  while (isSpace(source[pos])) pos++;
  if (source[pos] === '(') {
    pos++;
    while (isSpace(source[pos])) pos++;
  }
  if (!isQuote(source[pos])) return undefined;
  pos++;
  const start = pos;
  let dots = 0;
  while (source[pos] === '.' && dots < 2) {
    dots++;
    pos++;
  }
  if (dots === 0 || source[pos] !== '/') return undefined;
  pos++;
  const bodyStart = pos;
  while (pos < source.length && !isQuote(source[pos])) pos++;
  if (pos === bodyStart || pos >= source.length) return undefined;
  return { path: source.slice(start, pos), end: pos + 1 };
}

function trimTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === ',' || value[end - 1] === ';' || value[end - 1] === ':' || value[end - 1] === '-' || isSpace(value[end - 1]))) end--;
  return value.slice(0, end);
}

export const SHORT_CAUSE_WORDS = 15;

export interface Finding {
  test: string;
  cause: string;
  shortCause: string;
  evidence: string[];
  suggestedFix: string;
  analysedAt: string;
  failuresSeen: number;
  passesSeen: number;
  analyses: number;
  model: string;
  imports: string[];
}

export interface Diagnosis {
  cause: string;
  shortCause: string;
  evidence: string[];
  suggestedFix: string;
}

export interface AnalyseOptions {
  provider: ModelProvider;
  testFile: string;
  tally: FileTally;
  runsDir: string;
  now?: () => Date;
  previous?: Finding;
}

const INSTRUCTIONS = [
  'You are a flaky test detective.',
  'You receive one test file, the source files it imports and the output of failed runs.',
  'Explain why the test passes on some runs and fails on others.',
  'Reply with one JSON object and nothing else, with exactly these keys:',
  '"cause": a short string naming the root cause,',
  `"shortCause": the cause as one complete sentence of at most ${SHORT_CAUSE_WORDS} words,`,
  '"evidence": an array of short strings quoting the lines of code or output that support the cause,',
  '"suggestedFix": a short string describing the change that makes the test deterministic.',
].join(' ');

export function findingPath(runsDir: string, testFile: string): string {
  const slug = path.basename(testFile).replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(runsDir, 'detective', `${slug}.json`);
}

export async function readFinding(runsDir: string, testFile: string): Promise<Finding | undefined> {
  try {
    return JSON.parse(await readFile(findingPath(runsDir, testFile), 'utf8')) as Finding;
  } catch {
    return undefined;
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, file);
}

export function importPaths(source: string): string[] {
  const found: string[] = [];
  let index = 0;
  while (index < source.length) {
    const keyword = IMPORT_KEYWORDS.find((word) => source.startsWith(word, index));
    const read = keyword === undefined ? undefined : readImportAt(source, index + keyword.length);
    if (read === undefined) {
      index++;
      continue;
    }
    if (!found.includes(read.path)) found.push(read.path);
    index = read.end;
  }
  return found;
}

async function readLimited(file: string): Promise<string | undefined> {
  try {
    const text = await readFile(file, 'utf8');
    return text.length > SOURCE_LIMIT ? `${text.slice(0, SOURCE_LIMIT)}\n[truncated]` : text;
  } catch {
    return undefined;
  }
}

export async function loadImports(testFile: string, source: string): Promise<{ file: string; source: string }[]> {
  const loaded: { file: string; source: string }[] = [];
  for (const specifier of importPaths(source)) {
    const base = path.resolve(path.dirname(testFile), specifier);
    const candidates = path.extname(base) === '' ? [`${base}.ts`, `${base}.js`, path.join(base, 'index.ts')] : [base];
    for (const candidate of candidates) {
      const text = await readLimited(candidate);
      if (text !== undefined) {
        loaded.push({ file: candidate, source: text });
        break;
      }
    }
  }
  return loaded;
}

export function buildPrompt(
  testFile: string,
  testSource: string,
  imports: readonly { file: string; source: string }[],
  tally: FileTally,
  previous?: Finding,
): string {
  const parts = [
    `Test file: ${testFile}`,
    `Runs observed: ${tally.passes} passed, ${tally.failures} failed.`,
    `--- test source ---\n${testSource}`,
  ];
  for (const imported of imports) parts.push(`--- imported source: ${imported.file} ---\n${imported.source}`);
  tally.errors.forEach((error, index) => parts.push(`--- failure output ${index + 1} ---\n${error}`));
  if (previous !== undefined) {
    parts.push(`--- earlier diagnosis ---\n${JSON.stringify({ cause: previous.cause, suggestedFix: previous.suggestedFix })}`);
    parts.push('Revise the diagnosis using the new failure output.');
  }
  return parts.join('\n\n');
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function cutCause(value: string, maxWords = SHORT_CAUSE_WORDS): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  const stop = clean.search(/[.!?](\s|$)/);
  const sentence = stop === -1 ? clean : clean.slice(0, stop + 1);
  const words = sentence.split(' ').filter((word) => word !== '');
  if (words.length <= maxWords) return sentence;
  return `${trimTrailingPunctuation(words.slice(0, maxWords).join(' '))}.`;
}

export function isShortCause(value: string): boolean {
  const clean = value.trim();
  return /[.!?]$/.test(clean) && cutCause(clean) === clean;
}

export function parseDiagnosis(content: string): Diagnosis {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('model reply holds no JSON object');
  const raw = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
  const cause = asText(raw.cause);
  const suggestedFix = asText(raw.suggestedFix);
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : [raw.evidence])
    .map(asText)
    .filter((item): item is string => item !== undefined);
  if (cause === undefined || suggestedFix === undefined || evidence.length === 0) {
    throw new Error('model reply lacks cause, evidence or suggestedFix');
  }
  const given = asText(raw.shortCause);
  let shortCause = given !== undefined && isShortCause(given) ? given : cutCause(cause);
  if (!/[.!?]$/.test(shortCause)) shortCause = `${shortCause}.`;
  return { cause, shortCause, evidence, suggestedFix };
}

export async function analyse(options: AnalyseOptions): Promise<Finding> {
  const testSource = await readFile(options.testFile, 'utf8');
  const imports = await loadImports(options.testFile, testSource);
  const prompt = buildPrompt(options.testFile, testSource, imports, options.tally, options.previous);

  let failure: unknown;
  const probe = Object.create(options.provider, {
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        try {
          return await options.provider.generate(request);
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    },
    stream: { value: undefined },
  }) as ModelProvider;

  const agent: AgentSpec = {
    id: 'flaky-test-detective',
    name: 'Flaky Test Detective',
    instructions: INSTRUCTIONS,
    model: options.provider.id,
  };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(probe), journal: false });

  let content: unknown;
  try {
    content = (await runtime.run(agent, { input: prompt })).content;
  } catch (error) {
    throw failure ?? error;
  }
  if (failure !== undefined) throw failure;
  if (typeof content !== 'string') throw new Error('model reply is not text');

  const diagnosis = parseDiagnosis(content);
  const finding: Finding = {
    test: options.testFile,
    ...diagnosis,
    analysedAt: (options.now ?? (() => new Date()))().toISOString(),
    failuresSeen: options.tally.failures,
    passesSeen: options.tally.passes,
    analyses: (options.previous?.analyses ?? 0) + 1,
    model: options.provider.id,
    imports: imports.map((item) => item.file),
  };
  await writeJsonAtomic(findingPath(options.runsDir, options.testFile), finding);
  return finding;
}
