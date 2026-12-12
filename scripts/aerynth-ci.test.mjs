import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { acceptanceSchema, planBackendShards, windowsAddonCase, workerLossCase } from './aerynth-backend-shards.mjs';

const gate = new URL('./aerynth-ci-gate.mjs', import.meta.url);
const reporter = new URL('./aerynth-test-reporter.mjs', import.meta.url);

test('acceptance producer and required aggregate pin the same Node runtime before running their scripts', () => {
  function runtimeBefore(file, job, script) {
    const workflow = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    const jobBody = workflow.split(/^  (?=[\w-]+:\s*$)/m).find(section => section.startsWith(`${job}:\n`));
    assert.ok(jobBody, `Missing ${job} job in ${file}`);
    const scriptIndex = jobBody.indexOf(`run: node scripts/${script}`);
    assert.ok(scriptIndex >= 0, `Missing ${script} in ${job}`);
    const setup = [...jobBody.slice(0, scriptIndex).matchAll(
      /^      - uses: actions\/setup-node@([a-f0-9]{40})[^\n]*\n        with:\n          node-version: '([\d.]+)'\s*$/gm,
    )];
    assert.equal(setup.length, 1, `${job} must pin one setup-node action and version before ${script}`);
    return setup[0].slice(1);
  }
  const producer = runtimeBefore('aerynth-integration.yml', 'verify', 'run-aerynth-acceptance.mts');
  const validator = runtimeBefore('integrated-backend.yml', 'required', 'aerynth-ci-gate.mjs');
  assert.deepEqual(validator, producer);
  assert.equal(validator[1], '24.18.0');
});

test('required gate rejects a failed, cancelled, skipped or missing job and accepts recovery', t => {
  const directory = mkdtempSync(join(tmpdir(), 'aerynth-ci-gate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const report = join(directory, 'gate.json');
  const identity = {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('../', import.meta.url), encoding: 'utf8' }).trim(),
    runId: '1234', event: 'pull_request', runAttempt: 2,
  };
  const plan = planBackendShards(fileURLToPath(new URL('../prototypes/integrated-backend/', import.meta.url)));
  const group = (directory, cases, backendLanes) => ({
    directory, status: 'passed', exitCode: 0, signal: null, missingRequiredCases: [],
    counts: { tests: cases.length, passed: cases.length, failed: 0, cancelled: 0 },
    tests: cases.map(entry => ({ ...entry, status: 'passed' })), backendLanes,
  });
  const run = (windows, linux = 'success', security = 'success', windowsBackend = 'success') => {
    const result = spawnSync(process.execPath, [fileURLToPath(gate), report, directory], {
      env: { ...process.env, AERYNTH_LINUX: linux, AERYNTH_WINDOWS: windows, AERYNTH_WINDOWS_BACKEND: windowsBackend,
        AERYNTH_SECURITY: security, GITHUB_SHA: identity.revision, GITHUB_RUN_ID: identity.runId,
        GITHUB_EVENT_NAME: identity.event, GITHUB_RUN_ATTEMPT: String(identity.runAttempt) },
      encoding: 'utf8',
      windowsHide: true,
    });
    return { result, report: JSON.parse(readFileSync(report, 'utf8')) };
  };
  for (const value of ['failure', 'cancelled', 'skipped', '']) {
    const observed = run(value);
    assert.equal(observed.result.status, 1);
    assert.equal(observed.report.status, 'failed');
  }
  assert.equal(run('success', 'failure').result.status, 1);
  assert.equal(run('success', 'success', 'failure').result.status, 1);
  assert.equal(run('success', 'success', 'success', '').result.status, 1);
  assert.equal(run('success').report.windowsReports, 'failed');
  for (const [windowsShard, backendLanes] of plan.entries()) {
    mkdirSync(join(directory, String(windowsShard)));
    const groups = [group('integrated-backend', backendLanes.flat().map(file => file === workerLossCase.file ? workerLossCase : { file }),
      backendLanes)];
    if (windowsShard === 0) groups.push(group('visual-experience/cinematic-v3', [windowsAddonCase]));
    writeFileSync(join(directory, String(windowsShard), 'acceptance.json'), JSON.stringify({
      ...identity, windowsShard, schema: acceptanceSchema, environment: { platform: 'win32' }, failures: [], groups,
    }));
  }
  const repaired = run('success');
  assert.equal(repaired.result.status, 0);
  assert.equal(repaired.report.status, 'passed');
  assert.equal(repaired.report.windowsReports, 'passed');
});

function timingFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'aerynth-ci-timings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const input = join(directory, 'jobs.json');
  const output = join(directory, 'timings.json');
  const timings = fileURLToPath(new URL('./aerynth-ci-timings.mjs', import.meta.url));
  const run = pages => {
    writeFileSync(input, JSON.stringify(pages));
    const result = spawnSync(process.execPath, [timings, input, output], {
      cwd: directory,
      env: { ...process.env, GITHUB_SHA: 'fixture-revision', GITHUB_RUN_ATTEMPT: '1' },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ifError(result.error);
    return result;
  };
  return {
    output, run,
    read(pages) {
      const result = run(pages);
      assert.equal(result.status, 0, result.stderr);
      return { report: JSON.parse(readFileSync(output, 'utf8')), stdout: result.stdout };
    },
  };
}

test('Actions timings report invalid or backwards intervals as null', t => {
  const { report } = timingFixture(t).read([{ jobs: [
    {
      name: 'Normal verification', status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-12-01T00:00:00Z',
      started_at: '2026-12-01T00:00:10Z',
      completed_at: '2026-12-01T00:00:30Z',
      steps: [
        { name: 'Setup', started_at: '2026-12-01T00:00:10.00000Z', completed_at: '2026-12-01T01:00:10.0+01:00' },
        { name: 'Verify', started_at: '2026-12-01T00:00:10Z', completed_at: '2026-12-01T00:00:30Z' },
      ],
    },
    {
      name: 'Inconsistent verification', status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-12-01T00:00:40Z',
      started_at: '2026-12-01T00:00:25Z',
      completed_at: '2026-12-01T00:00:20Z',
      steps: [
        { name: 'Backwards step', started_at: '2026-12-01T00:00:25Z', completed_at: '2026-12-01T00:00:20Z' },
        { name: 'Invalid step', started_at: 'invalid', completed_at: '2026-12-01T00:00:20Z' },
        { name: 'Impossible date', started_at: '2026-11-31T00:00:20Z', completed_at: '2026-12-01T00:00:20Z' },
      ],
    },
    {
      name: 'Reversed sub-millisecond intervals', status: 'completed',
      created_at: '2026-12-01T00:00:25.0009Z',
      started_at: '2026-12-01T00:00:25.0008Z',
      completed_at: '2026-12-01T00:00:25.0007Z',
      steps: [
        { name: 'Reversed', started_at: '2026-12-01T00:00:25.0008Z', completed_at: '2026-12-01T00:00:25.0007Z' },
        { name: 'Forward', started_at: '2026-12-01T00:00:25.0007Z', completed_at: '2026-12-01T00:00:25.0008Z' },
      ],
    },
  ] }]);
  assert.equal(report.schema, 'aerynth.ci-timings@1');
  assert.equal(report.parallelWallSeconds, 20);
  assert.equal(report.lastFinishingJob, 'Normal verification');
  assert.deepEqual(report.jobs.map(job => ({
    name: job.name,
    queueSeconds: job.queueSeconds,
    runSeconds: job.runSeconds,
    stepSeconds: job.steps.map(step => step.runSeconds),
  })), [
    { name: 'Normal verification', queueSeconds: 10, runSeconds: 20, stepSeconds: [0, 20] },
    { name: 'Inconsistent verification', queueSeconds: null, runSeconds: null, stepSeconds: [null, null, null] },
    { name: 'Reversed sub-millisecond intervals', queueSeconds: null, runSeconds: null, stepSeconds: [null, 0.0001] },
  ]);
});

test('Actions timings exclude the aggregate job and span multiple response pages', t => {
  const { report, stdout } = timingFixture(t).read([
    { jobs: [
      {
        name: 'Aerynth required checks', status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-12-01T00:00:00Z',
        started_at: '2026-12-01T00:00:45Z',
        completed_at: '2026-12-01T00:02:00Z',
        steps: [],
      },
      {
        name: 'Linux verification', status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-11-30T23:59:50Z',
        started_at: '2026-12-01T00:00:10Z',
        completed_at: '2026-12-01T00:00:30Z',
        steps: [],
      },
    ] },
    { jobs: [
      {
        name: 'Windows verification', status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-12-01T00:00:05Z',
        started_at: '2026-12-01T00:00:20Z',
        completed_at: '2026-12-01T00:00:50Z',
        steps: [],
      },
    ] },
  ]);
  assert.deepEqual(report.jobs.map(({ name, queueSeconds, runSeconds }) => ({ name, queueSeconds, runSeconds })), [
    { name: 'Linux verification', queueSeconds: 20, runSeconds: 20 },
    { name: 'Windows verification', queueSeconds: 15, runSeconds: 30 },
  ]);
  assert.equal(report.parallelWallSeconds, 40);
  assert.equal(report.lastFinishingJob, 'Windows verification');
  assert.equal(report.revision, 'fixture-revision');
  assert.equal(report.runAttempt, 1);
  assert.deepEqual(report.longestQueueWait, { job: 'Linux verification', seconds: 20 });
  assert.deepEqual(report.longestExecution, { job: 'Windows verification', seconds: 30 });
  assert.match(stdout, /Longest runner queue wait: Linux verification \(20s\)/);
  assert.match(stdout, /Longest execution time: Windows verification \(30s\)/);
});

test('Actions timings report available dimensions independently for completed jobs', t => {
  const fixture = timingFixture(t);
  const start = '2026-12-01T00:00:10Z';
  const jobs = [
    { name: 'Queue only', status: 'completed', created_at: '2026-12-01T00:00:00Z', started_at: start, completed_at: null, steps: [] },
    { name: 'Execution only', status: 'completed', created_at: null, started_at: start, completed_at: '2026-12-01T00:00:30Z', steps: [] },
    { name: 'Missing start', status: 'completed', created_at: start, started_at: null, completed_at: start, steps: [] },
  ];
  const unfinished = { name: 'Still running', status: 'in_progress', created_at: '2026-11-30T23:00:00Z',
    started_at: start, completed_at: '2026-12-01T01:00:00Z', steps: [] };
  const expected = [
    [{ job: 'Queue only', seconds: 10 }, null],
    [null, { job: 'Execution only', seconds: 20 }],
    [null, null],
  ];
  for (const [index, job] of jobs.entries()) {
    const { report, stdout } = fixture.read([{ jobs: [job, unfinished] }]);
    assert.deepEqual([report.longestQueueWait, report.longestExecution], expected[index]);
    assert.deepEqual(report.jobs.map(entry => entry.name), [job.name, unfinished.name]);
    if (!expected[index][0]) assert.match(stdout, /Longest runner queue wait: unknown/);
    if (!expected[index][1]) {
      assert.match(stdout, /Longest execution time: unknown/);
      assert.equal(report.parallelWallSeconds, null);
      assert.equal(report.lastFinishingJob, null);
    }
  }
});

test('Actions timings recognize equal instants and break ties independently of page order', t => {
  const fixture = timingFixture(t);
  const pages = ['Zulu verification', 'Alpha verification'].map(name => ({ jobs: [{
    name, status: 'completed', created_at: '2026-12-01T01:00:00.123400+01:00',
    started_at: '2026-12-01T00:00:00.1234Z', completed_at: '2026-11-30T23:00:00.12340-01:00', steps: [],
  }] }));
  for (const orderedPages of [pages, pages.toReversed()]) {
    const { report } = fixture.read(orderedPages);
    const expected = { job: 'Alpha verification', seconds: 0 };
    assert.deepEqual(report.longestQueueWait, expected);
    assert.deepEqual(report.longestExecution, expected);
    assert.equal(report.parallelWallSeconds, 0);
    assert.equal(report.lastFinishingJob, 'Alpha verification');
  }
});

test('Actions timings rank exact durations across pages before rounding for output', t => {
  const fixture = timingFixture(t);
  const pages = [
    ['Alpha verification', '00Z', '01Z', '02Z'],
    ['Zulu queue verification', '00Z', '01.00000000000000001Z', '02.00000000000000001Z'],
    ['Zulu execution verification', '00Z', '01Z', '02.000000000000000001Z'],
  ].map(([name, created, started, completed]) => ({ jobs: [{
    name, status: 'completed', created_at: `2026-12-01T00:00:${created}`,
    started_at: `2026-12-01T00:00:${started}`, completed_at: `2026-12-01T00:00:${completed}`, steps: [],
  }] }));

  for (const orderedPages of [pages, pages.toReversed()]) {
    const { report, stdout } = fixture.read(orderedPages);
    assert.deepEqual(report.jobs.map(({ queueSeconds, runSeconds }) => [queueSeconds, runSeconds]), [[1, 1], [1, 1], [1, 1]]);
    assert.deepEqual(report.longestQueueWait, { job: 'Zulu queue verification', seconds: 1 });
    assert.deepEqual(report.longestExecution, { job: 'Zulu execution verification', seconds: 1 });
    assert.match(stdout, /Longest runner queue wait: Zulu queue verification \(1s\)/);
    assert.match(stdout, /Longest execution time: Zulu execution verification \(1s\)/);
  }
});

test('Actions timings reject an incomplete verification job alongside the completed aggregate', t => {
  const { run, output } = timingFixture(t);
  const result = run([{ jobs: [
    {
      name: 'Linux verification', status: 'in_progress', conclusion: null, run_attempt: 1,
      created_at: '2026-12-01T00:00:00Z',
      started_at: '2026-12-01T00:00:10Z',
      completed_at: '2026-12-01T00:01:00Z',
      steps: [],
    },
    {
      name: 'Aerynth required checks', status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-12-01T00:00:00Z',
      started_at: '2026-12-01T00:00:05Z',
      completed_at: '2026-12-01T00:00:30Z',
      steps: [],
    },
  ] }]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^Error: No completed verification jobs in workflow timing response\r?$/m);
  assert.throws(() => lstatSync(output), { code: 'ENOENT' });
});

test('Node reporter identifies failing and skipped tests without serializing error messages', t => {
  const directory = mkdtempSync(join(tmpdir(), 'aerynth-ci-reporter-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const report = join(directory, 'tests.json');
  const fixture = join(directory, 'fixture.test.mjs');
  writeFileSync(fixture, [
    "import { after, describe, test } from 'node:test';",
    "test('successful synthetic scenario', () => {});",
    "test('failed synthetic scenario', () => { throw new Error('private fixture detail'); });",
    "test('skipped synthetic scenario', { skip: 'private skip detail' }, () => {});",
    "describe('suite with failed teardown', () => { test('passing case', () => {}); after(() => { throw new Error('private fixture detail'); }); });",
  ].join('\n'));
  const env = { ...process.env, AERYNTH_TEST_REPORT: report };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter', reporter.href, fixture], {
    cwd: directory, env, encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const raw = readFileSync(report, 'utf8');
  assert.doesNotMatch(raw, /private (fixture|skip) detail/);
  const data = JSON.parse(raw);
  assert.equal(data.counts.failed, 1);
  assert.equal(data.counts.skipped, 1);
  assert.ok(data.tests.some(entry => entry.name === 'failed synthetic scenario' && entry.status === 'failed'));
  assert.ok(data.tests.some(entry => entry.name === 'skipped synthetic scenario' && entry.status === 'skipped'));
  assert.ok(data.tests.some(entry => entry.name === 'suite with failed teardown' && entry.status === 'failed'));
});
