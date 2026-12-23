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

export type GateStatus =
  | { ok: true; state: 'OK' | 'ERROR' | 'other'; conditions: string[] }
  | { ok: false; reason: string };

export interface GateStatusOptions {
  fetch?: typeof fetch;
  projectKey: string;
  pullRequest?: number;
  timeoutMs: number;
}

export async function fetchGateStatus(options: GateStatusOptions): Promise<GateStatus> {
  const { projectKey, pullRequest, timeoutMs } = options;
  try {
    const doFetch = options.fetch ?? fetch;
    const pr = pullRequest === undefined ? '' : `&pullRequest=${pullRequest}`;
    const api = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}${pr}`;
    const response = await doFetch(api, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, reason: 'response was not valid JSON' };
    }
    const state = (body as { projectStatus?: { status?: unknown } } | null)?.projectStatus?.status;
    if (state === 'OK') return { ok: true, state: 'OK', conditions: [] };
    if (state === 'ERROR') return { ok: true, state: 'ERROR', conditions: failedConditions(body) };
    return { ok: true, state: 'other', conditions: [] };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, reason: `timed out after ${Math.round(timeoutMs / 1000)} s` };
    return { ok: false, reason: 'network error' };
  }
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

  const result = await fetchGateStatus({ fetch: deps.fetch, projectKey: key, timeoutMs });
  if (!result.ok) return unknown(result.reason);
  if (result.state === 'OK') return { status: 'passed', checkedAt, url };
  if (result.state === 'ERROR') {
    const names = result.conditions;
    return { status: 'failed', checkedAt, url, reason: names.length === 0 ? 'quality gate failed' : names.join(', ') };
  }
  return unknown('unexpected quality gate status');
}
