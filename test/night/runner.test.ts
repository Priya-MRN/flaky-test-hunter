import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FileWorkflowRunStore } from '@future-agi/omega-core';
import { atomicWriteJson } from '../../src/night/fsx.js';
import { cycleFiles, nextCycleId, readSavedCheckpoint } from '../../src/night/runner.js';
import { FLAKY_FIX_KEY, NIGHT, fakeNight, type FakeNight } from './fake-tools.js';

const UP_TO_PLAN = ['input', 'prepare', 'rerun', 'classify', 'diagnose', 'plan_fixes'];

function toolNamesSince(fake: FakeNight, from: number): string[] {
  return fake.calls.slice(from).map((call) => call.name);
}

async function storedRuns(fake: FakeNight) {
  return new FileWorkflowRunStore(fake.night.files.runStoreFile).list();
}

function savedCheckpoint(fake: FakeNight, cycleId: string) {
  return readSavedCheckpoint(cycleFiles(fake.runsDir, NIGHT, cycleId).checkpointFile);
}

test('a cycle saves every checkpoint, logs every event and stores the run', async (t) => {
  const fake = fakeNight(t);
  const outcome = await fake.run('c1');
  assert.equal(outcome.status, 'succeeded');
  assert.equal(savedCheckpoint(fake, 'c1')?.checkpoint.phase, 'finished');
  assert.equal(fake.checkpointHistory('c1').length, 12, 'one per superstep plus the finished one');
  assert.ok(fake.logLines().some((line) => line.kind === 'workflow.finished'));
  const plan = fake.calls.find((call) => call.name === 'plan_fixes');
  assert.match(String(plan?.input.diagnosis), /flaky-random/, 'the model diagnosis reaches plan_fixes');
  assert.equal(fake.ledger().get(FLAKY_FIX_KEY)?.state, 'verified');
  const runs = await storedRuns(fake);
  assert.deepEqual(runs.map((record) => record.run.status), ['succeeded']);
  assert.equal(nextCycleId(fake.runsDir, NIGHT), 'c2');
  assert.equal((await fake.run('c1')).alreadyFinished, true, 'a finished cycle is not run again');
});

test('resume after a crash: none of the checkpoint completedNodeIds run again', async (t) => {
  const fake = fakeNight(t);
  const crash = new AbortController();
  fake.hooks.before = (name) => {
    if (name === 'apply_fix') crash.abort(new Error('plug pulled'));
  };
  const first = await fake.run('c1', { signal: crash.signal });
  assert.notEqual(first.status, 'succeeded');
  assert.equal(nextCycleId(fake.runsDir, NIGHT), 'c1', 'an unfinished cycle is resumed, not skipped');

  // A kill leaves the last checkpoint written between steps: put that one back.
  const between = fake.checkpointHistory('c1').filter((saved) => saved.checkpoint.phase === 'after_superstep').at(-1);
  assert.ok(between);
  assert.deepEqual(between.checkpoint.completedNodeIds, UP_TO_PLAN);
  atomicWriteJson(cycleFiles(fake.runsDir, NIGHT, 'c1').checkpointFile, between);

  fake.hooks.before = undefined;
  const callsBefore = fake.calls.length;
  const modelCallsBefore = fake.modelCalls;
  const resumed = await fake.run('c1');
  assert.equal(resumed.status, 'succeeded');
  assert.equal(resumed.resumed, true);
  assert.deepEqual(toolNamesSince(fake, callsBefore), ['apply_fix', 'verify_fix', 'write_report']);
  assert.equal(fake.modelCalls - modelCallsBefore, 1, 'only the brief asks the model; diagnose is not asked again');

  const line = fake.logLines().find((entry) => entry.kind === 'resumed');
  assert.equal(line?.checkpointId, between.checkpoint.id);
  assert.equal(line?.superstep, between.checkpoint.superstep);
  assert.equal(savedCheckpoint(fake, 'c1')?.checkpoint.phase, 'finished');
  const runs = await storedRuns(fake);
  assert.equal(runs.length, 2);
  assert.ok(runs.some((record) => record.run.status === 'succeeded' && record.metadata?.resumedFromRunId === between.workflowRunId));
});

test('no duplicate side effects: a kill in apply_fixes after applied leaves one applied entry per fixKey', async (t) => {
  const fake = fakeNight(t);
  const crash = new AbortController();
  fake.hooks.afterApplied = () => crash.abort(new Error('plug pulled after the commit'));
  const first = await fake.run('c1', { signal: crash.signal });
  assert.notEqual(first.status, 'succeeded');
  assert.ok(fake.ledger().has(FLAKY_FIX_KEY, 'applied'));

  fake.hooks.afterApplied = undefined;
  const resumed = await fake.run('c1');
  assert.equal(resumed.status, 'succeeded');
  assert.equal(fake.calls.filter((call) => call.name === 'apply_fix').length, 2, 'apply_fixes ran again on resume');
  const applied = fake.ledger().all().filter((entry) => entry.state === 'applied');
  const perKey = new Map<string, number>();
  for (const entry of applied) perKey.set(entry.fixKey, (perKey.get(entry.fixKey) ?? 0) + 1);
  assert.deepEqual([...perKey], [[FLAKY_FIX_KEY, 1]]);
  assert.equal(fake.applyEffects.get(FLAKY_FIX_KEY), 1, 'the fix itself was made once');
});

test('model down: the cycle succeeds and plan_fixes gets an empty diagnosis (heuristic path)', async (t) => {
  const fake = fakeNight(t, 'throwing');
  const outcome = await fake.run('c1');
  assert.equal(outcome.status, 'succeeded');
  assert.ok(fake.modelCalls >= 2, 'both crew agents tried the model');
  const plan = fake.calls.find((call) => call.name === 'plan_fixes');
  assert.equal(plan?.input.diagnosis, '');
  const planned = fake.ledger().all().find((entry) => entry.state === 'planned');
  assert.equal((planned?.data as { source?: string } | undefined)?.source, 'heuristic');
  const [record] = await storedRuns(fake);
  assert.match(String(record.run.output), /^Morning report: night fake-night, cycle c1\./, 'the brief falls back to the report summary');
});
