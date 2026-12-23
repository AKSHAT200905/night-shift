import { createProviderFromModel } from '@future-agi/omega-core';
import { DETECTIVE_MODEL } from './detective.ts';
import { nodeTestExecutor } from './executor.ts';
import { DEFAULT_MINUTES, runNight } from './night.ts';

try {
  process.loadEnvFile('.env');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

const args = process.argv.slice(2);
const mergeGate = args.includes('--merge-gate');
const index = args.indexOf('--minutes');
const minutes = index === -1 ? DEFAULT_MINUTES : Number(args[index + 1]);
if (!Number.isFinite(minutes) || minutes <= 0) {
  console.error('--minutes must be a positive number');
  process.exit(2);
}

const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
const provider =
  apiKey === '' ? undefined : createProviderFromModel(DETECTIVE_MODEL, { apiKey, retry: false });

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());

const summary = await runNight({
  executor: nodeTestExecutor,
  provider,
  minutes,
  secrets: [apiKey],
  report: true,
  fixer: {},
  mergeGate,
  signal: controller.signal,
  onLog: (line) => console.log(line),
});

console.log(JSON.stringify({ event: 'exit', ...summary }));
