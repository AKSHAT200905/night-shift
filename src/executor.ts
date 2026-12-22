import { execFile } from 'node:child_process';
import { nodeBin } from './bin.ts';

export interface ExecutionResult {
  ok: boolean;
  output: string;
}

export type TestExecutor = (file: string) => Promise<ExecutionResult>;

const OUTPUT_LIMIT = 2000;

export type TestExecutorIn = (cwd: string, file: string) => Promise<ExecutionResult>;

export const nodeTestExecutorIn: TestExecutorIn = (cwd, file) =>
  new Promise((resolve) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFile(nodeBin(), ['--test', file], { cwd, env, timeout: 60_000, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      const combined = `${stdout}${stderr}`;
      resolve({
        ok: error === null,
        output: combined.length > OUTPUT_LIMIT ? combined.slice(-OUTPUT_LIMIT) : combined,
      });
    });
  });

export const nodeTestExecutor: TestExecutor = (file) =>
  new Promise((resolve) => {
    execFile(nodeBin(), ['--test', file], { timeout: 60_000, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      const combined = `${stdout}${stderr}`;
      resolve({
        ok: error === null,
        output: combined.length > OUTPUT_LIMIT ? combined.slice(-OUTPUT_LIMIT) : combined,
      });
    });
  });
