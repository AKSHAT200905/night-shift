import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function searchDirs(): string[] {
  return [
    path.dirname(process.execPath),
    path.join(os.homedir(), '.local', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
}

function resolveProgram(name: string, envName: string): string {
  const override = process.env[envName];
  if (override !== undefined && override !== '') {
    if (!path.isAbsolute(override)) {
      throw new Error(`${envName} must be an absolute path, got "${override}"`);
    }
    if (!isExecutable(override)) {
      throw new Error(`${envName} does not point to an executable file: ${override}`);
    }
    return override;
  }
  for (const dir of searchDirs()) {
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  throw new Error(`cannot find ${name} in ${searchDirs().join(', ')}; set ${envName} to its absolute path`);
}

let gitPath: string | undefined;
let ghPath: string | undefined;
let tirionPath: string | undefined;

export function nodeBin(): string {
  return process.execPath;
}

export function gitBin(): string {
  gitPath ??= resolveProgram('git', 'NIGHT_SHIFT_GIT');
  return gitPath;
}

export function ghBin(): string {
  ghPath ??= resolveProgram('gh', 'NIGHT_SHIFT_GH');
  return ghPath;
}

export function tirionBin(): string {
  tirionPath ??= resolveProgram('tirion', 'NIGHT_SHIFT_TIRION');
  return tirionPath;
}
