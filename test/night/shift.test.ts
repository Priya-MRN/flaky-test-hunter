import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFile, readJsonOr } from '../../src/night/fsx.js';
import { UsageError } from '../../src/night/cli.js';
import { cycleFiles, readSavedCheckpoint, runOrResumeCycle } from '../../src/night/runner.js';
import { parseShiftFlags, runShift, type ShiftDepsInput, type ShiftState } from '../../src/night/shift.js';
import { NIGHT, fakeNight, type FakeNight } from './fake-tools.js';

const START_MS = Date.parse('2026-12-20T22:00:00.000Z');
const NO_TIMERS = { every: () => () => undefined, after: () => () => undefined };

/** A fake clock: time moves only when the driver sleeps. */
function clock() {
  let nowMs = START_MS;
  const advance = (ms: number) => {
    nowMs += ms;
  };
  return {
    now: () => new Date(nowMs),
    advance,
    sleep: async (ms: number) => advance(ms),
  };
}

function shiftSetup(fake: FakeNight, time: ReturnType<typeof clock>, printed: string[]): ShiftDepsInput {
  return {
    now: time.now,
    sleep: time.sleep,
    timers: NO_TIMERS,
    checkOllama: async () => false,
    print: (line) => printed.push(line),
    runCycle: (request) => runOrResumeCycle(fake.night, request),
    writeReport: (cycleId) => fake.night.callTool('write_report', { nightId: NIGHT, cycleId }),
  };
}

function shiftState(fake: FakeNight): ShiftState | undefined {
  return readJsonOr<ShiftState | undefined>(fake.night.files.shiftFile, undefined);
}

const FLAGS = ['--night', NIGHT, '--hours', '0.05', '--interval-min', '1', '--reruns', '3'];

test('shift: runs cycles to the deadline, heartbeats, writes the morning report; a rerun is already done; a live pid exits 3', async (t) => {
  const time = clock();
  const fake = fakeNight(t, 'echo', time.now);
  const printed: string[] = [];
  const deps = shiftSetup(fake, time, printed);
  const options = parseShiftFlags(FLAGS, time.now(), fake.runsDir, {});

  assert.equal(await runShift(options, deps), 0);
  const state = shiftState(fake);
  assert.equal(state?.phase, 'done');
  assert.equal(state?.cycle, 3, '3 minutes at 1 cycle a minute');
  const lines = fake.logLines();
  assert.ok(lines.filter((line) => line.kind === 'heartbeat').length >= 1);
  assert.equal(lines.filter((line) => line.kind === 'ollama.down').length, 3, 'Ollama down is logged and the cycles run anyway');
  assert.equal(lines.filter((line) => line.kind === 'cycle.ended' && line.status === 'succeeded').length, 3);
  assert.ok(existsSync(fake.night.files.morningReport));
  assert.equal(existsSync(fake.night.files.pidFile), false, 'the pid file is removed on a clean exit');
  assert.ok(printed.some((line) => line.includes('triage-agent')), 'the crew roster is printed at start');

  printed.length = 0;
  assert.equal(await runShift(options, deps), 0);
  assert.deepEqual(printed, [`night ${NIGHT} already done`]);

  atomicWriteFile(fake.night.files.pidFile, `${process.pid}\n`);
  assert.equal(await runShift({ ...options, fresh: true }, { ...deps, pid: process.pid + 1 }), 3);
  assert.equal(shiftState(fake)?.phase, 'done', 'a refused second driver changes nothing');
});

test('shift flags: defaults, npm_config_* fallback (PowerShell npm.ps1 drops "--") and bad input', () => {
  const now = new Date(2026, 11, 20, 22, 0);
  assert.deepEqual(parseShiftFlags([], now, 'runs', {}), { nightId: '2026-12-20', hours: 6.25, reruns: 20, intervalMin: 10, fresh: false, runsDir: 'runs' });
  const env = { npm_config_night: 'true', npm_config_hours: 'true', npm_config_interval_min: 'true', npm_config_reruns: 'true', npm_config_new: 'true' };
  assert.deepEqual(parseShiftFlags(['t5', '0.05', '1', '3'], now, 'runs', env), { nightId: 't5', hours: 0.05, reruns: 3, intervalMin: 1, fresh: true, runsDir: 'runs' });
  assert.throws(() => parseShiftFlags(['t5', '0.05', '1', '3', 'extra'], now, 'runs', env), UsageError);
  assert.throws(() => parseShiftFlags(['t5'], now, 'runs', {}), UsageError);
  assert.throws(() => parseShiftFlags(['--night', '../x'], now, 'runs', {}), UsageError);
  assert.throws(() => parseShiftFlags(['--reruns', '0'], now, 'runs', {}), UsageError);
});

test('shift: Ctrl+C drains the cycle and a restart resumes it to the end', async (t) => {
  const time = clock();
  const fake = fakeNight(t, 'echo', time.now);
  const printed: string[] = [];
  const deps = shiftSetup(fake, time, printed);
  const options = parseShiftFlags(FLAGS, time.now(), fake.runsDir, {});
  const ctrlC = new AbortController();
  fake.hooks.before = (name) => {
    if (name === 'apply_fix' && fake.calls.filter((call) => call.name === 'apply_fix').length === 2) ctrlC.abort();
  };

  assert.equal(await runShift(options, { ...deps, drain: ctrlC.signal }), 0);
  assert.deepEqual({ phase: shiftState(fake)?.phase, cycle: shiftState(fake)?.cycle }, { phase: 'running', cycle: 2 });
  assert.equal(existsSync(fake.night.files.pidFile), false);

  fake.hooks.before = undefined;
  assert.equal(await runShift(options, deps), 0);
  const resumed = fake.logLines().find((line) => line.kind === 'resumed');
  assert.equal(resumed?.cycleId, 'c2');
  assert.deepEqual(resumed?.completedNodeIds, ['input', 'prepare', 'rerun', 'classify', 'diagnose', 'plan_fixes', 'apply_fixes']);
  assert.equal(shiftState(fake)?.phase, 'done');
  assert.equal(shiftState(fake)?.cycle, 3);
});

test('shift: with no time for a cycle the morning report still gets its three lines', async (t) => {
  const time = clock();
  const fake = fakeNight(t, 'echo', time.now);
  const options = { ...parseShiftFlags(FLAGS, time.now(), fake.runsDir, {}), hours: 0 };

  assert.equal(await runShift(options, shiftSetup(fake, time, [])), 0);
  assert.equal(shiftState(fake)?.phase, 'done');
  assert.equal(shiftState(fake)?.cycle, 0);
  assert.deepEqual(fake.calls, [], 'no cycle ran and no cycle report was written');
  const report = readFileSync(fake.night.files.morningReport, 'utf8');
  assert.equal(report.trimEnd().split('\n').length, 3);
});

test('shift: a cycle drained at the deadline before classify logs report.skipped, not report.failed; the morning report still comes from the last classified cycle', async (t) => {
  const time = clock();
  const fake = fakeNight(t, 'echo', time.now);
  const options = parseShiftFlags(FLAGS, time.now(), fake.runsDir, {});
  let deadline: (() => void) | undefined;
  const timers = {
    every: NO_TIMERS.every,
    after: (ms: number, fn: () => void) => {
      deadline = () => {
        time.advance(ms);
        fn();
      };
      return () => undefined;
    },
  };
  fake.hooks.before = (name) => {
    if (name === 'run_suite' && fake.calls.filter((call) => call.name === 'run_suite').length === 2) deadline?.();
  };
  const base = shiftSetup(fake, time, []);
  const reported: string[] = [];
  // Like the real write_report: a cycle with no classification throws.
  const writeReport = async (cycleId: string) => {
    if (cycleId === 'c2') throw new Error(`Cycle "${cycleId}" has no classification; run classify_results first.`);
    reported.push(cycleId);
    return base.writeReport(cycleId);
  };

  assert.equal(await runShift(options, { ...base, writeReport, timers }), 0);
  const saved = readSavedCheckpoint(cycleFiles(fake.runsDir, NIGHT, 'c2').checkpointFile);
  assert.equal(saved?.checkpoint.completedNodeIds.includes('classify'), false, 'c2 drained before classify');
  const lines = fake.logLines();
  assert.deepEqual(lines.filter((line) => line.kind === 'report.failed'), []);
  assert.deepEqual(
    lines.filter((line) => line.kind === 'report.skipped').map((line) => [line.cycleId, line.reason]),
    [['c2', 'cycle drained before classify']],
  );
  assert.ok(reported.includes('c1'), 'the morning report comes from c1');
  assert.ok(existsSync(fake.night.files.morningReport));
  assert.ok(lines.some((line) => line.kind === 'shift.done'));

  fake.hooks.before = undefined;
  const resumed = await fake.run('c2');
  assert.deepEqual({ status: resumed.status, resumed: resumed.resumed }, { status: 'succeeded', resumed: true }, 'the drained cycle still resumes');
});

test('shift: the deadline firing mid-cycle drains it, starts no new cycle and still writes the morning report', async (t) => {
  const time = clock();
  const fake = fakeNight(t, 'echo', time.now);
  const options = parseShiftFlags(FLAGS, time.now(), fake.runsDir, {});
  let deadline: (() => void) | undefined;
  const timers = {
    every: NO_TIMERS.every,
    // Like a real timer: when it fires, the clock has reached the deadline.
    after: (ms: number, fn: () => void) => {
      deadline = () => {
        time.advance(ms);
        fn();
      };
      return () => undefined;
    },
  };
  fake.hooks.before = (name) => {
    if (name === 'apply_fix') deadline?.();
  };

  assert.equal(await runShift(options, { ...shiftSetup(fake, time, []), timers }), 0);
  assert.deepEqual({ phase: shiftState(fake)?.phase, cycle: shiftState(fake)?.cycle }, { phase: 'done', cycle: 1 });
  const lines = fake.logLines();
  assert.deepEqual(
    lines.filter((line) => line.kind === 'cycle.started').map((line) => line.cycleId),
    ['c1'],
    'no new cycle starts after the deadline',
  );
  assert.deepEqual(
    lines.filter((line) => line.kind === 'cycle.ended').map((line) => [line.cycleId, line.status]),
    [['c1', 'waiting']],
  );
  assert.equal(fake.calls.filter((call) => call.name === 'verify_fix').length, 0, 'the cycle stopped after its current step');
  const saved = readSavedCheckpoint(cycleFiles(fake.runsDir, NIGHT, 'c1').checkpointFile);
  assert.notEqual(saved?.checkpoint.phase, 'finished');
  assert.deepEqual(saved?.checkpoint.completedNodeIds, ['input', 'prepare', 'rerun', 'classify', 'diagnose', 'plan_fixes', 'apply_fixes']);
  assert.ok(existsSync(fake.night.files.morningReport), 'the morning report is written');
  assert.ok(lines.some((line) => line.kind === 'shift.done'));

  fake.hooks.before = undefined;
  const resumed = await fake.run('c1');
  assert.deepEqual({ status: resumed.status, resumed: resumed.resumed }, { status: 'succeeded', resumed: true }, 'the drained checkpoint resumes');
});
