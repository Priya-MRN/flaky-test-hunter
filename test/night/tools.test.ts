import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { JsonObject, ToolDefinition, ToolExecutionContext } from '@future-agi/omega-core';
import type { TestStats } from '../../src/night/classify.js';
import { runWorkCommand } from '../../src/night/exec.js';
import { Ledger } from '../../src/night/ledger.js';
import { fileSlug } from '../../src/night/paths.js';
import { createNightTools } from '../../src/night/tools.js';
import { IDS, SAMPLE_TARGET_DIR, tempDir } from './helpers.js';

// These tests run git and node through the workflow tools, so they need child processes.

const context = {} as ToolExecutionContext;
const NIGHT = 'n1';
const CYCLE = 'c1';

interface Env {
  base: string;
  workRoot: string;
  runsDir: string;
  sourceDir: string;
  call: (name: string, input: JsonObject) => Promise<JsonObject>;
  git: (...args: string[]) => Promise<string>;
  ledger: () => Ledger;
}

function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(dir, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

function setup(t: TestContext, source: string | Record<string, string> = SAMPLE_TARGET_DIR): Env {
  const base = realpathSync(tempDir(t));
  const workRoot = join(base, 'work');
  const runsDir = join(base, 'runs');
  const sourceDir = join(base, 'source');
  if (typeof source === 'string') cpSync(source, sourceDir, { recursive: true, filter: (path) => !/node_modules/.test(path) });
  else {
    for (const [file, content] of Object.entries(source)) {
      mkdirSync(join(sourceDir, file, '..'), { recursive: true });
      writeFileSync(join(sourceDir, file), content);
    }
  }
  const tools = new Map<string, ToolDefinition>(
    createNightTools({ workRoot, runsDir, sourceDir, testTimeoutMs: 20_000 }).map((definition) => [definition.name, definition]),
  );
  const workDir = join(workRoot, NIGHT, 'sample-target');
  return {
    base,
    workRoot,
    runsDir,
    sourceDir,
    call: async (name, input) => {
      const definition = tools.get(name);
      assert.ok(definition, name);
      return (await definition.execute(input, context)) as JsonObject;
    },
    git: async (...args) => {
      const result = await runWorkCommand(workRoot, { cmd: 'git', args, cwd: workDir });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout.trim();
    },
    ledger: () => new Ledger(join(runsDir, NIGHT, 'ledger.jsonl')),
  };
}

function stats(id: string, kind: TestStats['kind'], fails: number, sampleError: string): TestStats {
  const [file, ...name] = id.split(' > ');
  return { id, file, name: name.join(' > '), runs: 10, fails, failRate: fails / 10, kind, sampleError };
}

/** A classification as classify_results would write it, so fix planning does not depend on luck. */
function writeClassification(env: Env, tests: TestStats[]): void {
  const file = join(env.runsDir, NIGHT, 'cycles', CYCLE, 'classification.json');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ cycleId: CYCLE, tests, infraErrors: [] }));
}

const SAMPLE_CLASSIFICATION = [
  stats(IDS.broken, 'broken', 10, 'Expected values to be strictly equal:\n\n0 !== 0.1'),
  stats(IDS.random, 'flaky', 3, 'expected total <= 70, got 100 (quantity 10)'),
  stats(IDS.sharedSecond, 'flaky', 4, 'Expected values to be strictly equal:\n\n1 !== 2'),
  stats(IDS.timing, 'flaky', 2, "Expected values to be strictly equal:\n\n'timeout' !== 'race-condition'"),
];

/** The model names two tests (one wrongly as timing) inside prose; the rest falls back to heuristics. */
const DIAGNOSIS = `Here is my analysis:
\`\`\`json
[{"test": "${IDS.random}", "category": "random", "evidence": "randomInt", "fix": "pin it"},
 {"test": "broken-always.test.js", "category": "timing", "evidence": "?", "fix": "?"}]
\`\`\``;

type Plan = { test: string; file: string; category: string; fixKey: string; source: string };

async function planSample(env: Env): Promise<Plan[]> {
  await env.call('prepare_workspace', { nightId: NIGHT });
  writeClassification(env, SAMPLE_CLASSIFICATION);
  return (await env.call('plan_fixes', { nightId: NIGHT, cycleId: CYCLE, diagnosis: DIAGNOSIS })).plans as Plan[];
}

function byFile(plans: Plan[], file: string): Plan {
  const plan = plans.find((item) => item.file === file);
  assert.ok(plan, file);
  return plan;
}

test('prepare_workspace creates the clone once and then only verifies it', async (t) => {
  const env = setup(t);
  const first = await env.call('prepare_workspace', { nightId: NIGHT });
  assert.equal(first.created, true);
  assert.equal(first.workDir, join(env.workRoot, NIGHT, 'sample-target'));
  const second = await env.call('prepare_workspace', { nightId: NIGHT });
  assert.deepEqual([second.created, second.baseSha], [false, first.baseSha]);
  assert.equal(await env.git('log', '--format=%s'), 'baseline');
  assert.equal(existsSync(join(first.workDir as string, 'node_modules')), false);
  await assert.rejects(env.call('prepare_workspace', { nightId: '../escape' }), /nightId/);
});

test('run_suite resumes after a kill and classify_results keeps infra errors apart', async (t) => {
  const env = setup(t, {
    'package.json': '{"type":"module"}',
    'test/ok.test.js': "import test from 'node:test';\ntest('passes', () => {});\n",
    'test/broken.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => assert.equal(1, 2));\n",
    'test/crash.test.js': 'process.exit(3);\n',
  });
  await env.call('prepare_workspace', { nightId: NIGHT });
  const tapDir = join(env.runsDir, NIGHT, 'cycles', CYCLE, 'tap');
  // A kill mid-step left run 0 of ok.test.js and run 1 of broken.test.js behind.
  const okTap = 'TAP version 13\nok 1 - passes\n1..1\n';
  mkdirSync(join(tapDir, '0'), { recursive: true });
  mkdirSync(join(tapDir, '1'), { recursive: true });
  writeFileSync(join(tapDir, '0', `${fileSlug('test/ok.test.js')}.tap`), okTap);
  writeFileSync(join(tapDir, '1', `${fileSlug('test/broken.test.js')}.tap`), 'TAP version 13\nnot ok 1 - fails\n1..1\n');
  const run = await env.call('run_suite', { nightId: NIGHT, cycleId: CYCLE, reruns: 2 });
  assert.deepEqual([run.runs, run.files, run.executed, run.resumed, run.infraErrors], [2, 3, 4, 2, 2]);
  assert.equal(readFileSync(join(tapDir, '0', `${fileSlug('test/ok.test.js')}.tap`), 'utf8'), okTap, 'not rerun');
  const again = await env.call('run_suite', { nightId: NIGHT, cycleId: CYCLE, reruns: 2 });
  assert.deepEqual([again.executed, again.resumed], [0, 6]);

  const result = await env.call('classify_results', { nightId: NIGHT, cycleId: CYCLE });
  assert.deepEqual([result.tests, result.stable, result.flaky, result.broken, result.infraErrors], [2, 1, [], ['test/broken.test.js > fails'], 2]);
  const [excerpt] = result.excerpts as JsonObject[];
  assert.equal(excerpt.id, 'test/broken.test.js > fails');
  assert.ok((excerpt.error as string).length <= 400 && (excerpt.source as string).length <= 3000);
  assert.match(excerpt.source as string, /assert\.equal\(1, 2\)/);
  const history = JSON.parse(readFileSync(join(env.runsDir, NIGHT, 'history.json'), 'utf8'));
  assert.deepEqual(Object.keys(history.tests).sort(), ['test/broken.test.js > fails', 'test/ok.test.js > passes']);
  assert.equal(JSON.stringify(history).includes('crash.test.js'), false, 'a crashed file never counts as a failing test');

  const report = await env.call('write_report', { nightId: NIGHT, cycleId: CYCLE });
  const text = readFileSync(report.reportPath as string, 'utf8');
  assert.match(text, /- 2 infrastructure errors: runs that gave no test results \(not counted as test failures\)\. First: cycle c1, run 0, `test\/crash\.test\.js`: exit 3 with no TAP results/);
  assert.match(text, /\| Infrastructure errors \| 2 \|/);
});

test('plan_fixes reads the model leniently, falls back to heuristics and never fixes a broken test', async (t) => {
  const env = setup(t);
  const plans = await planSample(env);
  assert.equal(plans.length, 4);
  assert.deepEqual([byFile(plans, 'test/flaky-random.test.js').category, byFile(plans, 'test/flaky-random.test.js').source], ['random', 'model']);
  assert.deepEqual([byFile(plans, 'test/flaky-timing.test.js').category, byFile(plans, 'test/flaky-timing.test.js').source], ['timing', 'heuristic']);
  assert.equal(byFile(plans, 'test/flaky-shared-state.test.js').category, 'shared-state');
  assert.equal(byFile(plans, 'test/broken-always.test.js').category, 'real-bug', 'the model said timing; broken wins');
  assert.match(byFile(plans, 'test/flaky-random.test.js').fixKey, /^fix:test\/flaky-random\.test\.js:random:[0-9a-f]{64}$/);

  const garbage = (await env.call('plan_fixes', { nightId: NIGHT, cycleId: CYCLE, diagnosis: 'no json here' })).plans as Plan[];
  assert.ok(garbage.every((plan) => plan.source === 'heuristic'));
});

test('plan_fixes: per-test answers, agreement with the rules, both categories kept on a disagreement, the rate in the report', async (t) => {
  const env = setup(t);
  await env.call('prepare_workspace', { nightId: NIGHT });
  writeClassification(env, SAMPLE_CLASSIFICATION);
  const diagnosis = [
    { test: IDS.broken, answer: '{"category": "real-bug", "evidence": "quantity > BULK_THRESHOLD"}' },
    { test: IDS.random, answer: '{"category": "random", "evidence": "randomInt(1, 11)"}' },
    { test: IDS.sharedSecond, answer: 'I think it is fine.' },
    { test: IDS.timing, answer: '{"category": "random", "evidence": "randomInt(3, 8)"}' },
  ];
  const result = await env.call('plan_fixes', { nightId: NIGHT, cycleId: CYCLE, diagnosis });
  const plans = result.plans as Plan[];
  const pick = (file: string) => [byFile(plans, file).category, byFile(plans, file).source];
  assert.deepEqual(pick('test/broken-always.test.js'), ['real-bug', 'model']);
  assert.deepEqual(pick('test/flaky-random.test.js'), ['random', 'model']);
  assert.deepEqual(pick('test/flaky-shared-state.test.js'), ['shared-state', 'heuristic'], 'no usable answer');
  assert.deepEqual(pick('test/flaky-timing.test.js'), ['timing', 'model+heuristic-disagree'], 'the rules win a disagreement');
  assert.deepEqual(result.agreement, { agreed: 2, total: 4, unanswered: 1 });

  const timing = env.ledger().all().find((entry) => entry.state === 'planned' && (entry.data as JsonObject).file === 'test/flaky-timing.test.js');
  assert.deepEqual([(timing?.data as JsonObject).modelCategory, (timing?.data as JsonObject).heuristicCategory], ['random', 'timing']);
  const saved = JSON.parse(readFileSync(join(env.runsDir, NIGHT, 'cycles', CYCLE, 'diagnosis.json'), 'utf8'));
  assert.equal(saved.tests.find((item: JsonObject) => item.test === IDS.sharedSecond).answer, 'I think it is fine.', 'the raw model answer is kept');

  writeFileSync(
    join(env.runsDir, NIGHT, 'history.json'),
    JSON.stringify({ cycles: [CYCLE], tests: Object.fromEntries(SAMPLE_CLASSIFICATION.map((s) => [s.id, { ...s, firstCycle: CYCLE, lastCycle: CYCLE }])) }),
  );
  const report = await env.call('write_report', { nightId: NIGHT, cycleId: CYCLE });
  const text = readFileSync(report.reportPath as string, 'utf8');
  assert.match(text, /\| Triage agreement \| triage-agent agreed with the rules on 2 of 4 tests \(1 without a usable answer\) \|/);
  assert.match(text, /The triage agent disagreed with the rules on 1 of 4 diagnoses \(c1\)\. Where the rules had an answer, the rules won\./);
  assert.match(text, /\| timing \| rules \(model said random\) \|/);
  assert.match(report.summary as string, /triage-agent agreed with the rules on 2 of 4 tests/);
});

test('apply_fix twice gives one commit and one applied entry per Fix-Key; broken stays unfixed', async (t) => {
  const env = setup(t);
  const plans = await planSample(env);
  const first = (await env.call('apply_fix', { nightId: NIGHT, plans })).results as JsonObject[];
  const second = (await env.call('apply_fix', { nightId: NIGHT, plans })).results as JsonObject[];
  const status = (results: JsonObject[], file: string) => results.find((result) => result.file === file)?.status;
  assert.equal(status(first, 'test/flaky-random.test.js'), 'applied');
  assert.equal(status(second, 'test/flaky-random.test.js'), 'already-applied');
  assert.equal(status(first, 'test/broken-always.test.js'), 'skipped');
  assert.equal(status(second, 'test/broken-always.test.js'), 'skipped');

  const entries = env.ledger().all();
  for (const plan of plans.filter((item) => item.category !== 'real-bug')) {
    const commits = await env.git('log', '--all', '--format=%H', '--fixed-strings', `--grep=Fix-Key: ${plan.fixKey}`);
    assert.equal(commits.split('\n').filter(Boolean).length, 1, plan.file);
    assert.equal(entries.filter((entry) => entry.fixKey === plan.fixKey && entry.state === 'applied').length, 1, plan.file);
  }
  const broken = byFile(plans, 'test/broken-always.test.js');
  assert.equal(entries.some((entry) => entry.fixKey === broken.fixKey && entry.state === 'applied'), false);
  assert.match(String((env.ledger().get(broken.fixKey)?.data as JsonObject).reason), /src\/cart\.js:19/);
  assert.equal(await env.git('log', '--format=%s', 'main'), 'baseline', 'main is never touched');
  assert.equal(await env.git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(await env.git('branch', '--list', 'nightshift/n1/broken-always*'), '');
  const randomBranch = String(first.find((result) => result.file === 'test/flaky-random.test.js')?.branch);
  assert.equal(randomBranch, 'nightshift/n1/flaky-random-random');
  assert.equal(await env.git('diff', '--name-only', 'main', randomBranch), 'test/flaky-random.test.js', 'only the test file changes');
});

test('apply_fix adopts a commit made before a crash instead of committing again', async (t) => {
  const env = setup(t);
  const plans = await planSample(env);
  const random = [byFile(plans, 'test/flaky-random.test.js')];
  await env.call('apply_fix', { nightId: NIGHT, plans: random });
  // Simulate a crash between the commit and the ledger write: drop the applied entry.
  const ledgerFile = env.ledger().file;
  const kept = readFileSync(ledgerFile, 'utf8').split('\n').filter((line) => !line.includes('"state":"applied"'));
  writeFileSync(ledgerFile, kept.join('\n'));
  const [result] = (await env.call('apply_fix', { nightId: NIGHT, plans: random })).results as JsonObject[];
  assert.equal(result.status, 'already-applied');
  const commits = await env.git('log', '--all', '--format=%H', '--fixed-strings', `--grep=Fix-Key: ${random[0].fixKey}`);
  assert.equal(commits, result.commit);
  assert.equal(env.ledger().all().filter((entry) => entry.state === 'applied').length, 1);
  const [invalid] = (await env.call('apply_fix', { nightId: NIGHT, plans: [{ ...random[0], category: 'timing' }] })).results as JsonObject[];
  assert.equal(invalid.status, 'invalid', 'a fixKey that does not match the file and category is refused');
});

test('verify_fix verifies good fixes, then the full night writes a report; nothing lands outside the two roots', async (t) => {
  const projectSample = JSON.stringify(hashTree(SAMPLE_TARGET_DIR));
  const env = setup(t);
  const sourceBefore = JSON.stringify(hashTree(env.sourceDir));
  const plans = await planSample(env);
  await env.call('apply_fix', { nightId: NIGHT, plans });
  const verify = (await env.call('verify_fix', { nightId: NIGHT, cycleId: CYCLE, reruns: 5 })).results as JsonObject[];
  assert.deepEqual(verify.map((result) => [result.file, result.verdict, result.fails, result.runs]).sort(), [
    ['test/flaky-random.test.js', 'verified', 0, 5],
    ['test/flaky-shared-state.test.js', 'verified', 0, 5],
    ['test/flaky-timing.test.js', 'verified', 0, 5],
  ]);
  assert.equal(await env.git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  const again = (await env.call('verify_fix', { nightId: NIGHT, cycleId: CYCLE, reruns: 5 })).results as JsonObject[];
  assert.deepEqual(again, [], 'final verdicts are not re-verified');
  const replanned = await env.call('plan_fixes', { nightId: NIGHT, cycleId: CYCLE, diagnosis: DIAGNOSIS });
  assert.deepEqual([replanned.plans, replanned.dropped], [[], 4], 'verified and skipped fixes are not planned again');

  // History for the morning report comes from classify_results; give it this cycle's numbers.
  writeFileSync(
    join(env.runsDir, NIGHT, 'history.json'),
    JSON.stringify({ cycles: [CYCLE], tests: Object.fromEntries(SAMPLE_CLASSIFICATION.map((s) => [s.id, { ...s, firstCycle: CYCLE, lastCycle: CYCLE }])) }),
  );
  const report = await env.call('write_report', { nightId: NIGHT, cycleId: CYCLE });
  assert.ok((report.summary as string).length <= 600);
  assert.match(report.summary as string, /3 verified, 0 reverted/);
  const text = readFileSync(report.reportPath as string, 'utf8');
  assert.match(text, /\| test\/flaky-random\.test\.js > a small order stays under the small-order limit \| 30% \(3\/10\) \| random \| model \| `nightshift\/n1\/flaky-random-random` \| Fixed and verified \(0\/\d+\) \|/);
  assert.match(text, /\| timing \| rules \|/);
  assert.match(text, /1\. Real bug: `test\/broken-always\.test\.js > bulkDiscount applies at exactly the bulk threshold`\n   - Fails 10\/10 runs: `Expected values to be strictly equal: \/ 0 !== 0\.1`/);
  assert.ok(existsSync(join(env.runsDir, NIGHT, 'morning-report.html')));
  assert.ok(existsSync(join(env.runsDir, NIGHT, 'cycles', CYCLE, 'report.md')));

  assert.deepEqual(readdirSync(env.base).sort(), ['runs', 'source', 'work'], 'nothing written beside the two roots');
  assert.equal(JSON.stringify(hashTree(env.sourceDir)), sourceBefore, 'the source suite is only read');
  assert.equal(JSON.stringify(hashTree(SAMPLE_TARGET_DIR)), projectSample, 'sample-target/ is untouched');
});

test('verify_fix reverts a fix that still fails and deletes its branch', async (t) => {
  const env = setup(t, {
    'package.json': '{"type":"module"}',
    'test/coin.test.js':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { randomInt } from 'node:crypto';\n\ntest('coin lands heads', () => {\n  assert.equal(randomInt(0, 2), 1);\n});\n",
  });
  await env.call('prepare_workspace', { nightId: NIGHT });
  writeClassification(env, [stats('test/coin.test.js > coin lands heads', 'flaky', 5, 'Expected values to be strictly equal:\n\n0 !== 1')]);
  const { plans } = await env.call('plan_fixes', { nightId: NIGHT, cycleId: CYCLE, diagnosis: '[{"test":"coin lands heads","category":"random"}]' });
  const [applied] = (await env.call('apply_fix', { nightId: NIGHT, plans })).results as JsonObject[];
  assert.equal(applied.status, 'applied');
  const [verdict] = (await env.call('verify_fix', { nightId: NIGHT, cycleId: CYCLE, reruns: 2 })).results as JsonObject[];
  assert.deepEqual([verdict.verdict, verdict.fails], ['reverted', 2]);
  assert.equal(await env.git('branch', '--list', String(applied.branch)), '');
  assert.equal(env.ledger().get(String(applied.fixKey))?.state, 'reverted');
});
