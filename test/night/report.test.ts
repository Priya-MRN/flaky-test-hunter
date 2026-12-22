import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { History, TestStats } from '../../src/night/classify.js';
import type { LedgerEntry } from '../../src/night/ledger.js';
import {
  buildReportModel,
  completeBrief,
  escapeHtml,
  flakyFilesOf,
  NOTHING_WENT_WRONG,
  renderReport,
  renderReportHtml,
  SECTIONS,
  type ReportInput,
} from '../../src/night/report.js';

function render(input: ReportInput): string {
  return renderReport(buildReportModel(input));
}

/** The body of one `## ` section of a Markdown report. */
function section(report: string, title: string): string {
  const start = report.indexOf(`## ${title}\n`);
  assert.ok(start >= 0, `no section "${title}" in:\n${report}`);
  const body = report.slice(start + title.length + 4);
  const end = body.search(/\n## |\n---\n/);
  return (end < 0 ? body : body.slice(0, end)).trim();
}

const TITLE = Object.fromEntries(SECTIONS.map((s) => [s.id, s.title])) as Record<(typeof SECTIONS)[number]['id'], string>;

const FILE = 'test/flaky-shared-state.test.js';
const TEST: TestStats = { id: `${FILE} > counts visits`, file: FILE, name: 'counts visits', runs: 13, fails: 4, failRate: 4 / 13, kind: 'flaky' };

function entry(fixKey: string, state: LedgerEntry['state'], data: Record<string, unknown>): LedgerEntry {
  return { ts: '2026-12-21T00:00:00.000Z', fixKey, state, data };
}

test('renderReport: a verified fix is shown even when a later attempt for the same file was skipped', () => {
  const ledger: LedgerEntry[] = [
    entry('k-shared', 'planned', { file: FILE, category: 'shared-state', source: 'heuristic' }),
    entry('k-shared', 'applied', { file: FILE, category: 'shared-state', branch: 'nightshift/n/flaky-shared-state-shared-state' }),
    entry('k-shared', 'verified', { file: FILE, branch: 'nightshift/n/flaky-shared-state-shared-state', fails: 0 }),
    entry('k-bug', 'planned', { file: FILE, category: 'real-bug', source: 'model' }),
    entry('k-bug', 'skipped', { file: FILE, category: 'real-bug', reason: 'categorised as a real bug' }),
  ];
  const report = render({ title: 'Morning report', cycles: ['c1', 'c13'], tests: [TEST], ledger, infraErrors: [] });
  const row = report.split('\n').find((line) => line.startsWith(`| ${TEST.id}`));
  assert.equal(
    row,
    `| ${TEST.id} | 31% (4/13) | shared-state | rules | \`nightshift/n/flaky-shared-state-shared-state\` | Fixed and verified. Also tried: real-bug (skipped: labelled real-bug) |`,
  );
});

const FLAKY_FILES = ['test/flaky-random.test.js', 'test/flaky-shared-state.test.js', 'test/flaky-timing.test.js'];
const MISSES_TIMING = 'test/flaky-random.test.js is flaky at 32%. test/flaky-shared-state.test.js is flaky at 38%.';

test('completeBrief: a brief naming every flaky file is returned unchanged', () => {
  const brief = `${MISSES_TIMING} test/flaky-timing.test.js is flaky at 38%.`;
  assert.equal(completeBrief(brief, FLAKY_FILES), brief);
});

test('completeBrief: one missing file adds exactly one line naming only that file', () => {
  const completed = completeBrief(MISSES_TIMING, FLAKY_FILES);
  assert.equal(completed, `${MISSES_TIMING}\nAlso flaky (missed by the reporter-agent, added by the check): test/flaky-timing.test.js.`);
  assert.equal(completed.split('\n').length, MISSES_TIMING.split('\n').length + 1);
});

test('completeBrief: missing files are listed in a stable order', () => {
  const completed = completeBrief('Nothing named.', ['test/b.test.js', 'test/a.test.js', 'test/b.test.js']);
  assert.ok(completed.endsWith('added by the check): test/a.test.js, test/b.test.js.'), completed);
});

test('completeBrief: with no flaky tests the brief is unchanged', () => {
  assert.equal(completeBrief(MISSES_TIMING, []), MISSES_TIMING);
});

test('flakyFilesOf: flaky files once each, sorted; stable and broken tests left out', () => {
  const other: TestStats = { ...TEST, id: 'test/a.test.js > x', file: 'test/a.test.js', kind: 'flaky' };
  const stable: TestStats = { ...TEST, id: 'test/s.test.js > y', file: 'test/s.test.js', kind: 'stable' };
  assert.deepEqual(flakyFilesOf([TEST, stable, other, { ...TEST, id: `${FILE} > again` }]), ['test/a.test.js', FILE]);
});

test('renderReport: with no verified fix the latest attempt is shown', () => {
  const ledger: LedgerEntry[] = [
    entry('k-shared', 'planned', { file: FILE, category: 'shared-state', source: 'heuristic' }),
    entry('k-bug', 'skipped', { file: FILE, category: 'real-bug', source: 'model' }),
  ];
  const report = render({ title: 'Morning report', cycles: ['c1'], tests: [TEST], ledger, infraErrors: [] });
  assert.ok(report.includes('| real-bug | model | - | Skipped: labelled real-bug. Also tried: shared-state (planned, not applied yet) |'), report);
});

/* ---------- the standard layout ---------- */

const EVIDENCE = fileURLToPath(new URL('../../evidence/night-2026-12-21-0908/', import.meta.url));

function evidenceInput(): ReportInput {
  const history = JSON.parse(readFileSync(`${EVIDENCE}history.json`, 'utf8')) as History;
  const shift = JSON.parse(readFileSync(`${EVIDENCE}shift.json`, 'utf8')) as { startedAt: string; deadline: string };
  const ledger = readFileSync(`${EVIDENCE}ledger.jsonl`, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as LedgerEntry);
  // From proof.md (`cycle.ended`: succeeded 30, waiting 1; last cycle c31, waiting).
  const cycleOutcomes = [
    ...history.cycles.map((cycleId) => ({ cycleId, state: 'succeeded' as const })),
    { cycleId: 'c31', state: 'waiting' as const },
  ];
  return {
    title: 'Morning report: night night-2026-12-21-0908',
    nightId: 'night-2026-12-21-0908',
    cycles: history.cycles,
    tests: Object.values(history.tests).sort((a, b) => a.id.localeCompare(b.id)),
    ledger,
    infraErrors: [],
    shift: { startedAt: shift.startedAt, deadline: shift.deadline, over: true },
    cycleOutcomes,
  };
}

const CLEAN: ReportInput = {
  title: 'Morning report: night clean',
  nightId: 'clean',
  cycles: ['c1'],
  tests: [{ id: 'test/a.test.js > ok', file: 'test/a.test.js', name: 'ok', runs: 20, fails: 0, failRate: 0, kind: 'stable' }],
  ledger: [],
  infraErrors: [],
  cycleOutcomes: [{ cycleId: 'c1', state: 'succeeded' }],
};

test('layout: the sections come in a fixed order, and an empty section says "None."', () => {
  for (const input of [CLEAN, evidenceInput()]) {
    const report = render(input);
    const headings = report.split('\n').filter((line) => line.startsWith('## '));
    assert.deepEqual(headings, SECTIONS.map((s) => `## ${s.title}`));
    assert.ok(report.startsWith('# \u2600\ufe0f Good morning. Here is what the night crew did.\n'), report);
    assert.ok(report.trimEnd().endsWith('Only the "In 5 lines" section is written by the model.'), report);
  }
  const clean = render(CLEAN);
  assert.equal(section(clean, TITLE.needsYou), 'None.');
  assert.equal(section(clean, TITLE.flaky), 'None.');
  assert.equal(section(clean, TITLE.brief), 'None.');
});

test('0908 night: "What went wrong" names the flaky tests skipped as real-bug, with their rates, and the waiting cycle', () => {
  const report = render(evidenceInput());
  const wrong = section(report, TITLE.wentWrong);
  const timing = wrong.split('\n').find((line) => line.includes('test/flaky-timing.test.js > slug job finishes before the timeout'));
  const shared = wrong.split('\n').find((line) => line.includes('test/flaky-shared-state.test.js > visit counter > counts the second visit'));
  assert.match(timing ?? '', /is flaky \(39%, 234\/600\).*labelled it real-bug in c7, so that fix was skipped/, wrong);
  assert.match(shared ?? '', /is flaky \(31%, 185\/600\).*labelled it real-bug in c13, so that fix was skipped/, wrong);
  assert.match(wrong, /1 cycle \(c31\) was still waiting at the deadline/);
  assert.doesNotMatch(wrong, /flaky-random/, 'a test the model got right is not named');
  assert.doesNotMatch(report, /c1, c2, c3/, 'cycle ids are never listed one by one');
  assert.match(report, /31 cycles \(c1 to c31\)/);
  assert.match(report, /Night night-2026-12-21-0908 · from 03:38 UTC · deadline 09:53 UTC · 31 cycles/);
});

test('a clean night says "Nothing went wrong tonight."', () => {
  const report = render(CLEAN);
  assert.equal(section(report, TITLE.wentWrong), NOTHING_WENT_WRONG);
  assert.match(report, /^> All 1 test stable, nothing needs you\.$/m);
});

test('the verdict counts match the ledger and the history', () => {
  const input = evidenceInput();
  const verified = new Set(input.ledger.filter((e) => e.state === 'verified').map((e) => (e.data as { file: string }).file));
  const flaky = input.tests.filter((t) => t.kind === 'flaky');
  const fixed = flaky.filter((t) => verified.has(t.file)).length;
  const bugs = input.tests.filter((t) => t.kind === 'broken').length;
  assert.deepEqual([fixed, bugs, flaky.length - fixed], [3, 1, 0]);
  const model = buildReportModel(input);
  assert.equal(model.verdict, '3 flaky tests fixed and verified, 1 real bug needs you.');
  assert.ok(render(input).includes(`\n> ${model.verdict}\n`));

  const reverted: ReportInput = {
    ...CLEAN,
    tests: [TEST, { ...TEST, id: 'test/b.test.js > x', file: 'test/b.test.js', kind: 'broken', fails: 13, failRate: 1 }],
    ledger: [
      entry('k', 'planned', { file: FILE, category: 'shared-state', source: 'heuristic', cycleId: 'c1' }),
      entry('k', 'applied', { file: FILE, category: 'shared-state', branch: 'b1' }),
      entry('k', 'reverted', { file: FILE, branch: 'b1', fails: 3, runs: 20 }),
    ],
  };
  const report = render(reverted);
  assert.match(report, /^> 1 real bug and 1 flaky test need you\.$/m);
  assert.match(section(report, TITLE.wentWrong), /The shared-state fix for `test\/flaky-shared-state\.test\.js` was reverted: verification still failed \(3\/20\)\./);
  assert.match(section(report, TITLE.flaky), /\| Reverted: still flaky \(3\/20\) \|/);
});

test('Needs you: real bug first with its source hint, then verified fixes with the git diff to review', () => {
  const needs = section(render(evidenceInput()), TITLE.needsYou);
  const items = needs.split('\n').filter((line) => /^\d+\. /.test(line));
  assert.match(items[0], /^1\. Real bug: `test\/broken-always\.test\.js > bulkDiscount applies at exactly the bulk threshold`$/);
  assert.match(needs, /Look at `src\/cart\.js:19` in bulkDiscount: `return quantity > BULK_THRESHOLD \? BULK_RATE : 0;`/);
  assert.match(needs, /Not auto-fixed/);
  assert.match(needs, /`nightshift\/night-2026-12-21-0908\/flaky-timing-random`: random fix, 0 fails in 20 reruns\. Review with `git diff main\.\.nightshift\/night-2026-12-21-0908\/flaky-timing-random`/);
});

test('HTML: every value is escaped, no script and no http URL', () => {
  const evil = '<script>alert("x")</script>';
  const input: ReportInput = {
    ...CLEAN,
    tests: [{ ...TEST, id: `test/x.test.js > ${evil}`, file: 'test/x.test.js', sampleError: evil }],
    infraErrors: [{ cycleId: 'c1', run: 0, file: 'test/<b>.js', reason: 'exit 3 <i>' }],
    brief: { text: `Brief ${evil}` },
  };
  const html = renderReportHtml(buildReportModel(input));
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.ok(html.includes(escapeHtml(evil)));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.startsWith('<!doctype html>'));
  assert.match(html, /prefers-color-scheme: dark/);
  assert.match(html, /@media print/);
  const order = SECTIONS.map((s) => html.indexOf(`<section id="${s.id}">`));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'same section order as the Markdown');
  assert.ok(order.every((index) => index > html.indexOf('class="verdict"')), 'the verdict banner comes first');
  assert.equal(escapeHtml(`a&b<c>"d"'e'`), 'a&amp;b&lt;c&gt;&quot;d&quot;&#39;e&#39;');
});

test('the brief is labelled as model-written and sits under "In 5 lines", below the computed facts', () => {
  const brief = 'Ran 30 cycles.\nFlaky: test/flaky-timing.test.js.';
  const report = render({ ...evidenceInput(), brief: { text: brief, missed: ['test/flaky-random.test.js'] } });
  const body = section(report, TITLE.brief);
  assert.match(body, /^_Written by the reporter-agent \(local model\), then checked by completeBrief/);
  assert.match(body, /^> Ran 30 cycles\. {2}\n> Flaky: test\/flaky-timing\.test\.js\./m);
  assert.ok(report.indexOf('Ran 30 cycles.') > report.indexOf(`## ${TITLE.numbers}`), 'the brief is not at the top');
  assert.match(section(report, TITLE.wentWrong), /The reporter-agent brief left out `test\/flaky-random\.test\.js`; the check added it\./);

  const fallback = render({ ...CLEAN, brief: { text: 'Morning report: night clean: 1 tests.', fallback: true } });
  assert.match(section(fallback, TITLE.brief), /^_The model did not answer: this is the computed summary/);
  assert.match(section(fallback, TITLE.wentWrong), /model did not answer/);
  const html = renderReportHtml(buildReportModel({ ...CLEAN, brief: { text: brief } }));
  assert.match(html, /<section id="brief">[\s\S]*Written by the reporter-agent[\s\S]*Ran 30 cycles\./);
});

test('shift timing: start to end with duration, a running shift says so, an unknown shift is left out', () => {
  const timing = { startedAt: '2026-12-21T03:38:31.686Z', deadline: '2026-12-21T09:53:31.686Z' };
  const ended = render({ ...CLEAN, shift: { ...timing, endedAt: '2026-12-21T09:53:45.687Z', over: true } });
  assert.match(ended, /^Night clean · 03:38 UTC to 09:53 UTC · 6 h 15 m · 1 cycle · 20 test runs$/m);
  const running = render({ ...CLEAN, shift: { ...timing, now: '2026-12-21T05:00:00.000Z' } });
  assert.match(running, /^Night clean · 03:38 UTC to 05:00 UTC \(still running\) · 1 h 21 m · deadline 09:53 UTC · 1 cycle/m);
  assert.match(render(CLEAN), /^Night clean · 1 cycle · 20 test runs$/m);
});
