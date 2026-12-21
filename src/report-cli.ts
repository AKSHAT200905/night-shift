import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProviderFromModel } from '@future-agi/omega-core';
import { writeJsonAtomic } from './detective.ts';
import { ModelGate } from './gate.ts';
import type { NightState } from './night.ts';
import { REPORTER_MODEL, writeReport } from './reporter.ts';

try {
  process.loadEnvFile('.env');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

const runsDir = 'runs';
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
const base = apiKey === '' ? undefined : createProviderFromModel(REPORTER_MODEL, { apiKey, retry: false });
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
  });
  console.log(JSON.stringify({ event: 'report', file: result.file, opening: 'text' in result.opening ? 'written' : result.opening.failed }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
