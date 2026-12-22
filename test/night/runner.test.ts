import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FileWorkflowRunStore } from '@future-agi/omega-core';
import { atomicWriteJson } from '../../src/night/fsx.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestStats } from '../../src/night/classify.js';
import { SECTIONS } from '../../src/night/report.js';

const BRIEF_TITLE = SECTIONS.find((section) => section.id === 'brief')?.title ?? '';
import {
  CREW_OLLAMA,
  createCrewProvider,
  cycleFiles,
  nextCycleId,
  ollamaBaseUrl,
  publishMorningBrief,
  readSavedCheckpoint,
} from '../../src/night/runner.js';
import { CREW_MODEL, TRIAGE_CATEGORIES, TRIAGE_OUTPUT_SCHEMA } from '../../src/night/workflow.js';
import { FLAKY_FIX_KEY, NIGHT, SCRIPTED_BRIEF, SCRIPTED_TRIAGE, fakeNight, isTriageRequest, promptOf, type FakeNight } from './fake-tools.js';
import { IDS, tempDir } from './helpers.js';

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
  assert.equal(
    fake.checkpointHistory('c1').length,
    12 + Object.keys(SCRIPTED_TRIAGE).length,
    'one per superstep, one per triaged test (the map step saves its progress) and the finished one',
  );
  assert.ok(fake.logLines().some((line) => line.kind === 'workflow.finished'));
  const plan = fake.calls.find((call) => call.name === 'plan_fixes');
  assert.deepEqual(
    JSON.parse(JSON.stringify(plan?.input.diagnosis)),
    Object.entries(SCRIPTED_TRIAGE).map(([test, answer]) => ({ test, answer })),
    'one triage answer per failing test reaches plan_fixes',
  );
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
  assert.deepEqual(
    (plan?.input.diagnosis as Array<{ answer: string }>).map((item) => item.answer),
    ['', ''],
    'every triage call fell back to an empty answer',
  );
  const planned = fake.ledger().all().find((entry) => entry.state === 'planned');
  assert.equal((planned?.data as { source?: string } | undefined)?.source, 'heuristic');
  const [record] = await storedRuns(fake);
  assert.match(String(record.run.output), /^Morning report: night fake-night, cycle c1\./, 'the brief falls back to the report summary');
  const report = readFileSync(fake.night.files.morningReport, 'utf8');
  const brief = report.slice(report.indexOf(`## ${BRIEF_TITLE}`));
  assert.match(brief, /_The model did not answer: this is the computed summary/, 'the fallback is labelled');
  assert.match(brief, /\n> Morning report: night fake-night, cycle c1\./, 'the fallback brief is in "In 5 lines"');
  assert.match(report, /The reporter-agent model did not answer/, '"What went wrong" says so');
  assert.ok(existsSync(fake.night.files.morningReportHtml), 'the HTML report is written too');
});

test('the reporter-agent brief is written under "In 5 lines" of both morning report files, once', async (t) => {
  const fake = fakeNight(t);
  await fake.run('c1');
  await fake.run('c2');
  const report = readFileSync(fake.night.files.morningReport, 'utf8');
  assert.ok(report.startsWith('# \u2600\ufe0f Good morning.'), report);
  assert.ok(report.indexOf(SCRIPTED_BRIEF) > report.indexOf(`## ${BRIEF_TITLE}`), report);
  assert.equal(report.split(SCRIPTED_BRIEF).length, 2, 'one brief, not one per cycle');
  assert.ok(readFileSync(fake.night.files.morningReportHtml, 'utf8').includes(SCRIPTED_BRIEF));
  assert.equal(readFileSync(fake.night.files.briefFile, 'utf8'), `${SCRIPTED_BRIEF}\n`);
});

test('publishMorningBrief: a brief that misses a flaky test of the history gets it added, in both files', (t) => {
  const dir = tempDir(t);
  const files = { morningReport: join(dir, 'morning-report.md'), briefFile: join(dir, 'morning-brief.md'), historyFile: join(dir, 'history.json') };
  const flaky = (file: string, fails: number): TestStats => ({ id: `${file} > t`, file, name: 't', runs: 50, fails, failRate: fails / 50, kind: 'flaky' });
  const tests = [flaky('test/flaky-random.test.js', 16), flaky('test/flaky-shared-state.test.js', 19), flaky('test/flaky-timing.test.js', 19)];
  atomicWriteJson(files.historyFile, { cycles: ['c1'], tests: Object.fromEntries(tests.map((test) => [test.id, test])) });
  // The real reporter-agent brief of night-2026-12-21-1800, which leaves out the timing test.
  const modelBrief = 'test/flaky-random.test.js is flaky at 32%. test/flaky-shared-state.test.js is flaky at 38%.';
  publishMorningBrief(files, modelBrief);
  const expected = `${modelBrief}\nAlso flaky (missed by the reporter-agent, added by the check): test/flaky-timing.test.js.`;
  assert.equal(readFileSync(files.briefFile, 'utf8'), `${expected}\n`);
  const report = readFileSync(files.morningReport, 'utf8');
  assert.ok(report.includes(`> ${modelBrief}  \n> Also flaky (missed by the reporter-agent, added by the check): test/flaky-timing.test.js.`), report);
  assert.match(report, /The reporter-agent brief left out `test\/flaky-timing\.test\.js`; the check added it\./);
  assert.ok(readFileSync(join(dir, 'morning-report.html'), 'utf8').includes('added by the check'));
});

test('publishMorningBrief: a fallback summary that names every flaky file gets nothing added', (t) => {
  const dir = tempDir(t);
  const files = { morningReport: join(dir, 'morning-report.md'), briefFile: join(dir, 'morning-brief.md'), historyFile: join(dir, 'history.json') };
  const test: TestStats = { id: 'test/flaky-timing.test.js > t', file: 'test/flaky-timing.test.js', name: 't', runs: 10, fails: 4, failRate: 0.4, kind: 'flaky' };
  atomicWriteJson(files.historyFile, { cycles: ['c1'], tests: { [test.id]: test } });
  const summary = 'Morning report: night n: 1 tests over 1 cycle(s). Flaky: test/flaky-timing.test.js 40%.';
  publishMorningBrief(files, summary);
  assert.equal(readFileSync(files.briefFile, 'utf8'), `${summary}\n`);
});

test('triage prompt shape: one short test per call, a JSON schema, temperature 0 and one example', async (t) => {
  const fake = fakeNight(t);
  await fake.run('c1');
  const triage = fake.requests.filter(isTriageRequest);
  assert.equal(triage.length, 2, 'one call per failing test');
  for (const [index, id] of [IDS.random, IDS.timing].entries()) {
    const request = triage[index];
    const prompt = promptOf(request);
    assert.ok(prompt.startsWith(`Test: ${id}\n`), prompt);
    assert.equal([IDS.random, IDS.timing].filter((other) => prompt.includes(other)).length, 1, 'only its own test');
    assert.ok(prompt.length < 2_000, `short prompt (${prompt.length} chars)`);
    assert.equal(request.temperature, 0);
    assert.deepEqual(request.responseFormat?.schema, TRIAGE_OUTPUT_SCHEMA);
    const system = request.messages.filter((message) => message.role === 'system').map((message) => String(message.content)).join('\n');
    assert.equal(system.match(/Example: \{/g)?.length, 1, 'exactly one short example');
    for (const category of TRIAGE_CATEGORIES) assert.match(system, new RegExp(category));
  }
});

test('createCrewProvider: Ollama with structured output at OLLAMA_HOST, and a longer first-byte limit', () => {
  assert.equal(ollamaBaseUrl(undefined), 'http://localhost:11434');
  assert.equal(ollamaBaseUrl(' 127.0.0.1:11434 '), 'http://127.0.0.1:11434');
  assert.equal(ollamaBaseUrl('https://ollama.example/'), 'https://ollama.example');
  assert.equal(createCrewProvider({ OLLAMA_HOST: '127.0.0.1:11434' }).id, CREW_MODEL);
  assert.ok(CREW_OLLAMA.firstByteTimeoutMs > 60_000, 'above the 60 s default that cut the diagnose stream');
});
