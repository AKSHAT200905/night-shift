import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { writeReport } from '../src/reporter.ts';
import { checkQualityGate } from '../src/sonar.ts';

const NOW = () => new Date('2026-12-21T01:00:00.000Z');
const OPENING = 'Quiet shift: 1 batch and the coffee held out.';

function fakeFetch(body: unknown, status = 200) {
  const urls: string[] = [];
  const fn = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fn, urls };
}

function fakeModel() {
  let calls = 0;
  const provider: ModelProvider = {
    id: 'fake:model',
    supports: ['text'],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      calls++;
      return { content: OPENING };
    },
  };
  return { provider, calls: () => calls };
}

async function fixture(name = 'night2') {
  const root = await mkdtemp(path.join(tmpdir(), 'sonar-'));
  const runsDir = path.join(root, name);
  await mkdir(runsDir, { recursive: true });
  const lines = [
    { ts: '2026-12-20T23:00:00.000Z', event: 'start', calls: 0 },
    { ts: '2026-12-20T23:01:00.000Z', event: 'batch', files: [{ file: 'a.test.ts', passes: 3, failures: 0 }] },
    { ts: '2026-12-21T00:00:00.000Z', event: 'finish', calls: 13 },
  ];
  await writeFile(path.join(runsDir, 'night.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return runsDir;
}

describe('checkQualityGate', () => {
  it('maps OK to passed and builds the project url', async () => {
    const { fn, urls } = fakeFetch({ projectStatus: { status: 'OK' } });
    const gate = await checkQualityGate({ fetch: fn, now: NOW, projectKey: 'my_key' });
    assert.deepStrictEqual(gate, { status: 'passed', checkedAt: '2026-12-21T01:00:00.000Z', url: 'https://sonarcloud.io/summary/overall?id=my_key' });
    assert.strictEqual(urls[0], 'https://sonarcloud.io/api/qualitygates/project_status?projectKey=my_key');
  });

  it('maps ERROR to failed with the failed condition names', async () => {
    const { fn } = fakeFetch({
      projectStatus: {
        status: 'ERROR',
        conditions: [
          { status: 'OK', metricKey: 'coverage' },
          { status: 'ERROR', metricKey: 'new_duplicated_lines_density' },
          { status: 'ERROR', metricKey: 'new_security_hotspots_reviewed' },
        ],
      },
    });
    const gate = await checkQualityGate({ fetch: fn, now: NOW, projectKey: 'k' });
    assert.strictEqual(gate.status, 'failed');
    assert.strictEqual(gate.reason, 'new_duplicated_lines_density, new_security_hotspots_reviewed');
  });

  it('never throws: HTTP errors, network failures, timeouts, bad JSON and odd statuses are unknown', async () => {
    const http = await checkQualityGate({ fetch: fakeFetch({}, 503).fn, now: NOW, projectKey: 'k' });
    assert.deepStrictEqual([http.status, http.reason], ['unknown', 'HTTP 503']);
    const network = await checkQualityGate({ fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, now: NOW, projectKey: 'k' });
    assert.deepStrictEqual([network.status, network.reason], ['unknown', 'network error']);
    const timeout = await checkQualityGate({ fetch: (async () => { throw new DOMException('t', 'TimeoutError'); }) as typeof fetch, now: NOW, projectKey: 'k' });
    assert.strictEqual(timeout.reason, 'timed out after 10 s');
    const bad = await checkQualityGate({ fetch: (async () => new Response('not json')) as typeof fetch, now: NOW, projectKey: 'k' });
    assert.deepStrictEqual([bad.status, bad.reason], ['unknown', 'response was not valid JSON']);
    const odd = await checkQualityGate({ fetch: fakeFetch({ projectStatus: { status: 'NONE' } }).fn, now: NOW, projectKey: 'k' });
    assert.strictEqual(odd.status, 'unknown');
  });
});

describe('report with the SonarQube quality gate', () => {
  it('writes a Passed line right after Result and nothing under What went wrong', async () => {
    const runsDir = await fixture();
    const { fn } = fakeFetch({ projectStatus: { status: 'OK' } });
    await writeReport({ runsDir, sonar: () => checkQualityGate({ fetch: fn, now: NOW, projectKey: 'k' }) });
    const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
    const lines = report.split('\n');
    const result = lines.findIndex((line) => line.startsWith('**Result:**'));
    assert.strictEqual(lines[result + 2], '**SonarQube quality gate:** Passed on main (checked 2026-12-21 06:30 IST, [project](https://sonarcloud.io/summary/overall?id=k))');
    assert.ok(!report.includes('SonarQube quality gate failed'));
    assert.ok(!report.includes('could not be checked'));
  });

  it('writes a Failed line and a What went wrong line', async () => {
    const runsDir = await fixture();
    const { fn } = fakeFetch({ projectStatus: { status: 'ERROR', conditions: [{ status: 'ERROR', metricKey: 'new_coverage' }] } });
    await writeReport({ runsDir, sonar: () => checkQualityGate({ fetch: fn, now: NOW, projectKey: 'k' }) });
    const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
    assert.ok(report.includes('**SonarQube quality gate:** Failed on main: new_coverage'));
    const wrong = report.slice(report.indexOf('## What went wrong'), report.indexOf('## What needs you'));
    assert.ok(wrong.includes('- SonarQube quality gate failed on main: new_coverage'));
  });

  it('says it could not be checked after a network failure', async () => {
    const runsDir = await fixture();
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await writeReport({ runsDir, sonar: () => checkQualityGate({ fetch: down, now: NOW, projectKey: 'k' }) });
    const report = await readFile(path.join(runsDir, 'morning-report.md'), 'utf8');
    assert.ok(report.includes('**SonarQube quality gate:** Could not be checked: network error'));
    const wrong = report.slice(report.indexOf('## What went wrong'), report.indexOf('## What needs you'));
    assert.ok(wrong.includes('- SonarQube quality gate could not be checked: network error'));
  });

  it('calls the check once per report', async () => {
    const runsDir = await fixture();
    let checks = 0;
    await writeReport({
      runsDir,
      sonar: async () => {
        checks++;
        return { status: 'passed', checkedAt: NOW().toISOString(), url: 'u' };
      },
    });
    assert.strictEqual(checks, 1);
  });
});

describe('--keep-opening', () => {
  it('reuses the old opening word for word, makes no model call and keeps the call count', async () => {
    const runsDir = await fixture();
    let t = 0;
    const first = fakeModel();
    await writeReport({ runsDir, provider: first.provider, calls: () => t++ > 0 ? 1 : 0 });
    const file = path.join(runsDir, 'morning-report.md');
    const before = await readFile(file, 'utf8');
    assert.ok(before.includes(OPENING));
    assert.ok(before.includes('13 model calls (plus 1 for this report)'));

    const second = fakeModel();
    const { fn } = fakeFetch({ projectStatus: { status: 'OK' } });
    const result = await writeReport({
      runsDir,
      provider: second.provider,
      keepOpening: true,
      sonar: () => checkQualityGate({ fetch: fn, now: NOW, projectKey: 'k' }),
    });
    assert.strictEqual(second.calls(), 0);
    assert.deepStrictEqual(result.opening, { text: OPENING });
    const after = await readFile(file, 'utf8');
    assert.ok(after.includes(`${OPENING}\n`));
    assert.ok(after.includes('13 model calls (plus 1 for this report)'));
    assert.ok(after.includes('**SonarQube quality gate:** Passed on main'));
  });

  it('fails plainly when there is no report to keep the opening from', async () => {
    const runsDir = await fixture();
    const model = fakeModel();
    await assert.rejects(writeReport({ runsDir, provider: model.provider, keepOpening: true }), /no existing report/);
    assert.strictEqual(model.calls(), 0);
  });
});
