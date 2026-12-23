import { gateLogPath, runGateForDir } from './merge-gate.ts';

try {
  process.loadEnvFile('.env');
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

function parseArgs(args: string[]): { fixes: string } {
  let fixes = 'runs/fixes';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--fixes') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) throw new Error('--fixes needs a folder');
      fixes = value;
    } else if (arg.startsWith('--fixes=')) fixes = arg.slice('--fixes='.length);
    else throw new Error(`unknown option: ${arg}`);
  }
  if (fixes === '') throw new Error('--fixes needs a folder');
  return { fixes };
}

let fixesDir: string;
try {
  fixesDir = parseArgs(process.argv.slice(2)).fixes;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

try {
  const results = await runGateForDir(fixesDir, { onLog: (line) => console.log(line) });
  console.log(JSON.stringify({ event: 'exit', log: gateLogPath(fixesDir), fixes: results.length, merged: results.filter((item) => item.outcome === 'merged').length }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
