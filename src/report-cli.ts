import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProviderFromModel } from '@future-agi/omega-core';
import { writeJsonAtomic } from './detective.ts';
import { ModelGate } from './gate.ts';
import type { NightState } from './night.ts';
import { REPORTER_MODEL, writeReport } from './reporter.ts';
import { checkQualityGate } from './sonar.ts';

try {
  process.loadEnvFile('.env');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

function parseArgs(args: string[]): { dir: string; keepOpening: boolean } {
  let dir = 'runs';
  let keepOpening = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--keep-opening') keepOpening = true;
    else if (arg === '--dir') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) throw new Error('--dir needs a folder');
      dir = value;
    } else if (arg.startsWith('--dir=')) dir = arg.slice('--dir='.length);
    else throw new Error(`unknown option: ${arg}`);
  }
  if (dir === '') throw new Error('--dir needs a folder');
  return { dir, keepOpening };
}

let options: { dir: string; keepOpening: boolean };
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const runsDir = options.dir;
const stateFile = path.join(runsDir, 'night-state.json');
const MAX_CALLS = 60;
const MIN_INTERVAL_MS = 15_000;

let state: Partial<NightState> = {};
try {
  state = JSON.parse(await readFile(stateFile, 'utf8')) as Partial<NightState>;
} catch {
  state = {};
}

const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
const base = apiKey === '' || options.keepOpening ? undefined : createProviderFromModel(REPORTER_MODEL, { apiKey, retry: false });
const gate =
  base === undefined
    ? undefined
    : new ModelGate({
        provider: base,
        minIntervalMs: MIN_INTERVAL_MS,
        maxCalls: MAX_CALLS,
        calls: state.calls ?? 0,
        lastCallAt: state.lastCallAt ?? 0,
        now: Date.now,
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        onCall: async (usage) => {
          state = { ...state, calls: usage.calls, lastCallAt: usage.lastCallAt };
          await writeJsonAtomic(stateFile, state);
        },
      });

try {
  const result = await writeReport({
    runsDir,
    provider: gate?.provider(),
    redact: (text) => (apiKey === '' ? text : text.split(apiKey).join('[redacted]')),
    calls: () => gate?.calls ?? 0,
    keepOpening: options.keepOpening,
    sonar: () => checkQualityGate(),
  });
  console.log(JSON.stringify({ event: 'report', file: result.file, opening: 'text' in result.opening ? 'written' : result.opening.failed }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
