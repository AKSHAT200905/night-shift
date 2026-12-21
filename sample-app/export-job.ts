import { networkDelay } from './network.ts';

export type ExportJob = {
  isDone(): boolean;
  result(): string[];
  finished: Promise<string[]>;
};

export function startExport(rows: string[]): ExportJob {
  let done = false;
  let output: string[] = [];
  const finished = networkDelay(20, 105).then(() => {
    output = rows.map(r => r.toUpperCase());
    done = true;
    return output;
  });
  return {
    isDone: () => done,
    result: () => output,
    finished,
  };
}
