export const SONAR_TIMEOUT_MS = 10_000;
export const DEFAULT_SONAR_PROJECT = 'AKSHAT200905_night-shift';

export interface QualityGate {
  status: 'passed' | 'failed' | 'unknown';
  checkedAt: string;
  url: string;
  reason?: string;
}

export interface SonarDeps {
  fetch?: typeof fetch;
  now?: () => Date;
  projectKey?: string;
  timeoutMs?: number;
}

function projectKeyFrom(deps: SonarDeps): string {
  const fromEnv = process.env.NIGHT_SHIFT_SONAR_PROJECT?.trim() ?? '';
  return deps.projectKey ?? (fromEnv === '' ? DEFAULT_SONAR_PROJECT : fromEnv);
}

function failedConditions(body: unknown): string[] {
  const status = (body as { projectStatus?: { conditions?: unknown } } | null)?.projectStatus;
  const conditions = Array.isArray(status?.conditions) ? (status.conditions as Record<string, unknown>[]) : [];
  const names: string[] = [];
  for (const condition of conditions) {
    if (condition?.status === 'ERROR' && typeof condition.metricKey === 'string') names.push(condition.metricKey);
  }
  return names;
}

export async function checkQualityGate(deps: SonarDeps = {}): Promise<QualityGate> {
  const key = projectKeyFrom(deps);
  const url = `https://sonarcloud.io/summary/overall?id=${encodeURIComponent(key)}`;
  const timeoutMs = deps.timeoutMs ?? SONAR_TIMEOUT_MS;
  let checkedAt: string;
  try {
    checkedAt = (deps.now?.() ?? new Date()).toISOString();
  } catch {
    checkedAt = new Date().toISOString();
  }
  const unknown = (reason: string): QualityGate => ({ status: 'unknown', checkedAt, url, reason });

  try {
    const doFetch = deps.fetch ?? fetch;
    const api = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(key)}`;
    const response = await doFetch(api, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return unknown(`HTTP ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return unknown('response was not valid JSON');
    }
    const state = (body as { projectStatus?: { status?: unknown } } | null)?.projectStatus?.status;
    if (state === 'OK') return { status: 'passed', checkedAt, url };
    if (state === 'ERROR') {
      const names = failedConditions(body);
      return { status: 'failed', checkedAt, url, reason: names.length === 0 ? 'quality gate failed' : names.join(', ') };
    }
    return unknown('unexpected quality gate status');
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return unknown(`timed out after ${Math.round(timeoutMs / 1000)} s`);
    return unknown('network error');
  }
}
