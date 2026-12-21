import { createFixer, fileLogger, listFindings } from './fixer.ts';

const args = process.argv.slice(2);
const index = args.indexOf('--test');
const wanted = index === -1 ? undefined : args[index + 1];
if (index !== -1 && (wanted === undefined || wanted.startsWith('--'))) {
  console.error('--test needs a test name such as date');
  process.exit(2);
}

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());

const fixer = createFixer({
  signal: controller.signal,
  log: fileLogger('runs', Date.now, (line) => console.log(line)),
});

const findings = (await listFindings('runs')).filter(
  (item) => wanted === undefined || item.name === wanted.replace(/\.test\.ts$/, ''),
);
if (findings.length === 0) {
  console.error(wanted === undefined ? 'no findings in runs/detective' : `no finding named ${wanted} in runs/detective`);
  process.exit(1);
}

let failed = false;
for (const item of findings) {
  if (controller.signal.aborted) break;
  const record = await fixer.fix(item);
  if (record === undefined || record.status !== 'verified') failed = true;
  console.log(JSON.stringify({ name: item.name, status: record?.status ?? 'interrupted', attempts: record?.attempts, passes: record?.passes }));
}
process.exit(failed ? 1 : 0);
