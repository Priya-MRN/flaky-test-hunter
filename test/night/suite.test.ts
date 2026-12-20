import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classify } from '../../src/night/classify.js';
import { fileSlug } from '../../src/night/paths.js';
import { collectRuns, infraReason, runTestFiles } from '../../src/night/suite.js';
import { parseTap } from '../../src/night/tap.js';
import { loadFixture, tempDir } from './helpers.js';

const OK_EXIT = { exitCode: 1, signal: null, timedOut: false };

function put(dir: string, relative: string, content: string): void {
  const file = join(dir, relative);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

test('a normal failing run is not an infrastructure error', () => {
  const failing = 'TAP version 13\nnot ok 1 - adds\n  ---\n  error: \'1 !== 2\'\n  ...\n1..1\n';
  assert.equal(infraReason(OK_EXIT, parseTap(failing, 0, { file: 'test/a.test.js' })), undefined);
});

test('spawn EPERM, no TAP, a timeout, a kill or cut output are infrastructure errors', () => {
  const eperm = parseTap(loadFixture('spawn-eperm.tap'), 0, { file: 'test/broken-always.test.js' });
  assert.match(infraReason(OK_EXIT, eperm) ?? '', /did not run: spawn EPERM/);
  const empty = parseTap('', 0, { file: 'test/a.test.js' });
  assert.equal(infraReason({ exitCode: 1, signal: null, timedOut: false }, empty), 'exit 1 with no TAP results');
  const fine = parseTap('ok 1 - a\n', 0, { file: 'test/a.test.js' });
  assert.equal(infraReason({ exitCode: null, signal: 'SIGKILL', timedOut: true }, fine), 'timed out');
  assert.equal(infraReason({ exitCode: null, signal: 'SIGTERM', timedOut: false }, fine), 'killed by SIGTERM');
  const cut = parseTap('# Subtest: s\n    ok 1 - inner\n', 0, { file: 'test/a.test.js' });
  assert.match(infraReason(OK_EXIT, cut) ?? '', /stopped before/);
});

test('collectRuns keeps infrastructure errors out of the test counts', (t) => {
  const outDir = tempDir(t);
  const file = 'test/broken-always.test.js';
  const real = 'TAP version 13\nnot ok 1 - bulkDiscount applies at exactly the bulk threshold\n  ---\n  error: \'0 !== 0.1\'\n  ...\n1..1\n';
  put(outDir, `0/${fileSlug(file)}.tap`, real);
  put(outDir, `1/${fileSlug(file)}.tap`, loadFixture('spawn-eperm.tap'));
  put(outDir, `2/${fileSlug(file)}.infra.json`, JSON.stringify({ run: 2, file, reason: 'timed out' }));
  put(outDir, `2/${fileSlug(file)}.tap.123.abc.tmp`, 'partial');
  const { runs, infraErrors } = collectRuns(outDir);
  assert.equal(runs.length, 1);
  assert.deepEqual(infraErrors.map((error) => [error.run, error.file]), [[1, file], [2, file]]);
  const [stats] = classify(runs).tests;
  assert.deepEqual([stats.id, stats.runs, stats.fails], [`${file} > bulkDiscount applies at exactly the bulk threshold`, 1, 1]);
});

test('runTestFiles runs one process per file per rerun, records crashes as infra and resumes', async (t) => {
  const root = tempDir(t);
  const workDir = join(root, 'clone');
  const outDir = join(root, 'out');
  put(workDir, 'package.json', '{"type":"module"}');
  put(workDir, 'test/pass.test.js', "import test from 'node:test';\ntest('passes', () => {});\n");
  put(workDir, 'test/exit.test.js', 'process.exit(3);\n');
  const files = ['test/exit.test.js', 'test/pass.test.js'];
  // A run killed mid-step already wrote run 0 of pass.test.js.
  const resumedTap = 'TAP version 13\nok 1 - passes\n1..1\n';
  put(outDir, `0/${fileSlug('test/pass.test.js')}.tap`, resumedTap);
  const plan = { workRoot: root, workDir, files, reruns: 2, outDir, timeoutMs: 30_000 };
  const first = await runTestFiles(plan);
  assert.deepEqual(first, { runs: 2, files: 2, executed: 3, resumed: 1, infraErrors: 2 });
  assert.equal(readFileSync(join(outDir, '0', `${fileSlug('test/pass.test.js')}.tap`), 'utf8'), resumedTap);
  const again = await runTestFiles(plan);
  assert.deepEqual([again.executed, again.resumed], [0, 4], 'never more than reruns x files runs');
  const { runs, infraErrors } = collectRuns(outDir);
  assert.equal(runs.length, 2);
  assert.ok(infraErrors.every((error) => error.file === 'test/exit.test.js' && /exit 3 with no TAP results/.test(error.reason)), JSON.stringify(infraErrors));
  assert.ok(runs.every((run) => run.results.every((result) => result.ok && result.id === 'test/pass.test.js > passes')));
});

test('runTestFiles records a timeout as infra, not as a failure', async (t) => {
  const root = tempDir(t);
  const workDir = join(root, 'clone');
  const outDir = join(root, 'out');
  put(workDir, 'package.json', '{"type":"module"}');
  put(workDir, 'test/hang.test.js', "import test from 'node:test';\ntest('hangs', () => new Promise(() => setInterval(() => {}, 1000)));\n");
  const summary = await runTestFiles({ workRoot: root, workDir, files: ['test/hang.test.js'], reruns: 1, outDir, timeoutMs: 1_500 });
  assert.equal(summary.infraErrors, 1);
  const { runs, infraErrors } = collectRuns(outDir);
  assert.deepEqual([runs.length, infraErrors[0]?.reason], [0, 'timed out']);
});
