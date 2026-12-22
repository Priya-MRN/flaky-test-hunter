import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildHandover, REPO_URL, SONAR_URL, type ShiftEvent } from '../../src/night/handover.js';
import { renderReportHtml } from '../../src/night/handover-html.js';
import { handoverSources, latestPlugTest, readShiftEvents } from '../../src/night/morning.js';
import { parseQualityGate, qualityGateUrl, readQualityGate } from '../../src/night/quality-gate.js';
import { escapeHtml, type ReportInput } from '../../src/night/report.js';
import { CLEAN_REPORT_INPUT, evidenceReportInput, evidenceShiftEvents, loadFixture, tempDir } from './helpers.js';

const NIGHT = 'night-2026-12-21-0908';

function evidenceHtml(): string {
  return renderReportHtml(evidenceReportInput(), { events: evidenceShiftEvents(), evidenceChecksums: true });
}

/** The `<details class="lane">` blocks of a page. */
function lanes(html: string): string[] {
  return html.split('<details class="lane">').slice(1).map((part) => part.slice(0, part.indexOf('</details>')));
}

function between(html: string, start: string, end: string): string {
  const from = html.indexOf(start);
  assert.ok(from >= 0, `no "${start}"`);
  return html.slice(from, html.indexOf(end, from));
}

test('handover: one self-contained page, no script, only the allowed links, every value escaped', () => {
  const evil = '<script>alert("x")</script>';
  const input: ReportInput = {
    ...CLEAN_REPORT_INPUT,
    tests: [
      { id: `test/x.test.js > ${evil}`, file: 'test/x.test.js', name: evil, runs: 20, fails: 20, failRate: 1, kind: 'broken', sampleError: evil },
    ],
    infraErrors: [{ cycleId: 'c1', run: 0, file: 'test/<b>.js', reason: 'exit 3 <i>' }],
    brief: { text: `Brief ${evil}` },
  };
  for (const html of [renderReportHtml(input), evidenceHtml()]) {
    assert.ok(html.startsWith('<!doctype html>'));
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<link|@import|url\(/i, 'no external stylesheet, font or image');
    const allowed = [REPO_URL, `${REPO_URL}/tree/main/evidence/${NIGHT}`, SONAR_URL];
    for (const url of html.match(/https?:\/\/[^"<\s]*/g) ?? []) assert.ok(allowed.includes(url.replaceAll('&amp;', '&')), url);
  }
  const html = renderReportHtml(input);
  assert.ok(html.includes(escapeHtml(evil)));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('test/&lt;b&gt;.js'));
});

test('handover 0908: the numbers, the cell bar, 31 cells per lane, no interruptions', () => {
  const model = buildHandover(evidenceReportInput(), { events: evidenceShiftEvents() });
  assert.deepEqual([model.fixed, model.stops, model.waiting], [3, 0, 3]);
  assert.equal(model.summary, 'All 3 flaky tests are fixed. No stops all night. 1 real bug waits for you.');
  assert.equal(model.when, 'Mon 21 Dec · 03:38 – 09:53 UTC · 6 h 15 m');
  assert.deepEqual(model.status, { tone: 'need', text: 'Needs your attention' });

  const html = evidenceHtml();
  assert.match(html, /<div class="num big tone-ok"><b>3<\/b><span>flaky tests fixed/);
  assert.match(html, /<div class="num tone-ok"><b>0<\/b><span>stops/);
  assert.match(html, /<div class="num tone-need"><b>3<\/b><span>waiting for you/);
  assert.match(html, /<div class="cellbar" role="img" aria-label="10 tests · 6 stable · 3 flaky, fixed · 1 real bug">/);
  assert.ok(html.includes('10 tests · 6 stable · 3 flaky, fixed · 1 real bug</p>'));

  const rows = lanes(html);
  assert.equal(rows.length, 6);
  for (const row of rows) {
    const cells = row.match(/<i class="s-[a-z]+"/g) ?? [];
    assert.equal(cells.length, 31);
    assert.deepEqual([...new Set(cells.slice(0, 30))], ['<i class="s-succeeded"']);
    assert.equal(cells[30], '<i class="s-waiting"');
  }
  assert.match(html, /<span class="chip tone-ok">No interruptions · max gap 61 s<\/span>/);
  assert.doesNotMatch(html, /class="marks"/, 'no restart, no dashed line');
  assert.match(html, /31 cycles, 6 steps each/);
  assert.match(html, /6,000 runs/);
  assert.match(html, /5 × 0\/20/);
  assert.match(html, /<span style="left:0%">03:38<\/span>[\s\S]*<span style="left:100%">09:53 UTC<\/span>/);
});

test('handover 0908: Needs you names the bug, the branches to merge and the spare ones; Not proven names the misjudged tests', () => {
  const html = evidenceHtml();
  const needs = between(html, '<aside class="needs">', '</aside>');
  assert.match(needs, /<h2>3 things for you<\/h2>/);
  assert.match(needs, /Fix the real bug at <code>src\/cart\.js:19<\/code>/);
  assert.match(needs, /Review and merge 3 fix branches/);
  assert.match(needs, /Delete 2 spare branches/);
  assert.match(needs, /<summary>See the details<\/summary>/);
  for (const spare of ['flaky-timing-random', 'flaky-shared-state-random']) assert.ok(needs.includes(`git branch -D nightshift/${NIGHT}/${spare}`), spare);
  assert.doesNotMatch(html, /class="clear"/);

  const notProven = between(html, '<div class="notproven">', '</div>');
  assert.match(notProven, /20 clean reruns make a fix likely, not certain\./);
  assert.match(notProven, /flaky-timing\.test\.js &gt; slug job finishes before the timeout<\/code> is flaky .*labelled it real-bug in c7/);
  assert.match(notProven, /flaky-shared-state\.test\.js &gt; visit counter &gt; counts the second visit<\/code> is flaky .*labelled it real-bug in c13/);
  assert.match(notProven, /1 cycle \(c31\) was still waiting at the deadline/);
  assert.match(notProven, /Review every branch before merging\./);

  const trust = between(html, '<section class="trust">', '</section>');
  assert.match(trust, /Cycles<\/span><b class="tone-ok">30\/31 done, 0 failed<\/b>/);
  assert.match(trust, /SHA256SUMS in evidence\/night-2026-12-21-0908/);
  assert.doesNotMatch(trust, /Pull-the-plug/, 'no plug test result, no row');
});

test('handover: a resumed shift shows the coral chip, the dashed line and 1 stop', () => {
  const events: ShiftEvent[] = [
    { kind: 'shift.started', resumed: false, timestamp: '2026-12-21T01:00:00.000Z' },
    { kind: 'cycle.started', cycleId: 'c1', timestamp: '2026-12-21T01:00:01.000Z' },
    { kind: 'cycle.ended', cycleId: 'c1', status: 'succeeded', timestamp: '2026-12-21T01:02:00.000Z' },
    { kind: 'cycle.started', cycleId: 'c2', timestamp: '2026-12-21T01:12:00.000Z' },
    { kind: 'heartbeat', timestamp: '2026-12-21T01:13:00.000Z' },
    { kind: 'shift.started', resumed: true, timestamp: '2026-12-21T01:40:00.000Z' },
    { kind: 'cycle.started', cycleId: 'c2', timestamp: '2026-12-21T01:40:01.000Z' },
    { kind: 'resumed', cycleId: 'c2', nextNodeIds: ['verify'], timestamp: '2026-12-21T01:40:02.000Z' },
    { kind: 'cycle.ended', cycleId: 'c2', status: 'succeeded', timestamp: '2026-12-21T01:42:00.000Z' },
    { kind: 'shift.done', timestamp: '2026-12-21T02:00:00.000Z' },
  ];
  const input: ReportInput = {
    ...CLEAN_REPORT_INPUT,
    cycles: ['c1', 'c2'],
    cycleOutcomes: [
      { cycleId: 'c1', state: 'succeeded' },
      { cycleId: 'c2', state: 'succeeded' },
    ],
    shift: { startedAt: '2026-12-21T01:00:00.000Z', deadline: '2026-12-21T02:00:00.000Z', over: true },
  };
  const model = buildHandover(input, { events });
  assert.equal(model.stops, 1);
  assert.deepEqual(model.status, { tone: 'stop', text: 'Finished, with 1 stop' });
  const html = renderReportHtml(input, { events });
  assert.match(html, /<span class="chip tone-stop">Stopped 01:13 → resumed 01:40 at step 5<\/span>/);
  assert.match(html, /<div class="marks" aria-hidden="true"><span><\/span><span class="track"><i style="left:66\.67%"><\/i>/);
  assert.match(html, /<div class="num tone-stop"><b>1<\/b><span>stops/);
  assert.doesNotMatch(html, /No interruptions/);
});

test('handover: the quality gate shows "not checked" without a file and "Passed" with status OK', () => {
  const without = renderReportHtml(CLEAN_REPORT_INPUT);
  assert.match(between(without, '<section class="trust">', '</section>'), /SonarQube gate<\/span><b class="tone-need">not checked<\/b>/);
  assert.match(without, /SonarQube quality gate<\/span><b class="cval tone-need">not checked<\/b>/);
  assert.doesNotMatch(without, /Passed/);

  const passed = renderReportHtml(CLEAN_REPORT_INPUT, { qualityGate: { status: 'OK', checkedAt: '2026-12-21T10:00:00.000Z' } });
  assert.match(passed, /SonarQube gate<\/span><b class="tone-ok">Passed<\/b>/);
  assert.match(passed, /Checked 2026-12-21T10:00:00\.000Z\./);
});

test('quality gate: the SonarQube answer is parsed from a fixture, saved and read back', (t) => {
  const checkedAt = new Date('2026-12-21T10:00:00.000Z');
  const gate = parseQualityGate(JSON.parse(loadFixture('sonar-project-status.json')), checkedAt);
  assert.deepEqual(gate, { status: 'OK', checkedAt: '2026-12-21T10:00:00.000Z', projectKey: 'Priya-MRN_flaky-test-hunter' });
  assert.throws(() => parseQualityGate({ errors: [{ msg: 'Project not found' }] }, checkedAt), /no projectStatus\.status/);
  assert.equal(qualityGateUrl(), 'https://sonarcloud.io/api/qualitygates/project_status?projectKey=Priya-MRN_flaky-test-hunter&branch=main');

  const dir = tempDir(t);
  assert.equal(readQualityGate(dir), undefined);
  writeFileSync(join(dir, 'quality-gate.json'), JSON.stringify(gate));
  assert.deepEqual(readQualityGate(dir), gate);
});

test('handover: nothing to do shows the "All clear" block and no amber block', () => {
  const html = renderReportHtml(CLEAN_REPORT_INPUT);
  assert.match(html, /<aside class="clear"><h2>All clear\.<\/h2><p>Nothing waits for you\.<\/p><\/aside>/);
  assert.doesNotMatch(html, /class="needs"/);
  assert.match(html, /<div class="num tone-need"><b>0<\/b>/);
  // No shift log: the stops are unknown, so they are not shown (never a default 0).
  assert.doesNotMatch(html, /<span>stops<\/span>|No stops/);
  assert.match(html, /<p class="status tone-ok"><span class="dot"><\/span>Finished\.<\/p>/);
});

test('handover: phone and print CSS, and every card and lane is a <details>', () => {
  const html = evidenceHtml();
  assert.match(html, /@media \(max-width: 759px\)/);
  assert.match(html, /@media print \{[\s\S]*print-color-adjust: exact[\s\S]*details > \*:not\(summary\) \{ display: block; \}/);
  assert.match(html, /summary:focus-visible[^{]*\{ outline: 3px solid #5B9BFF/);
  assert.equal(lanes(html).length, 6);
  assert.equal(html.match(/<details class="card"/g)?.length, 4);
  for (const id of ['flaky', 'bugs', 'runs', 'sonar']) assert.ok(html.includes(`<details class="card" id="card-${id}">`), id);
  assert.match(html, /Every number comes from <code>ledger\.jsonl<\/code>, <code>history\.json<\/code> and <code>shift\.json<\/code>\. Built with Tirion, runs on Omega\. — the night crew/);
});

test('handoverSources: reads the driver lines of the shift log, the latest plug test, the gate and the checksums', (t) => {
  const runs = tempDir(t);
  const runDir = join(runs, 'n1');
  mkdirSync(runDir, { recursive: true });
  const lines = [
    '{"kind":"shift.started","resumed":false,"timestamp":"2026-12-21T01:00:00.000Z"}',
    '{"kind":"workflow.started","workflowRunId":"w","timestamp":"2026-12-21T01:00:01.000Z"}',
    'not json',
    '{"kind":"heartbeat","cycle":1,"timestamp":"2026-12-21T01:01:00.000Z"}',
  ];
  writeFileSync(join(runDir, 'shift.log.jsonl'), `${lines.join('\n')}\n`);
  assert.deepEqual(
    readShiftEvents(join(runDir, 'shift.log.jsonl')).map((event) => event.kind),
    ['shift.started', 'heartbeat'],
  );
  assert.deepEqual(readShiftEvents(join(runDir, 'missing.jsonl')), []);

  assert.equal(latestPlugTest(runs), undefined);
  for (const [name, overall] of [['plug-20261220-010000', 'PASS'], ['plug-20261221-010000', 'FAIL']] as const) {
    mkdirSync(join(runs, name));
    writeFileSync(join(runs, name, 'plug-test-result.md'), `| d. resume | PASS | resumed at superstep 4 from checkpoint x |\n\nOverall: ${overall}\n`);
  }
  assert.deepEqual(latestPlugTest(runs), { nightId: 'plug-20261221-010000', passed: false, superstep: 4 });

  const evidenceDir = join(runs, 'evidence');
  mkdirSync(join(evidenceDir, 'n1'), { recursive: true });
  writeFileSync(join(evidenceDir, 'n1', 'SHA256SUMS'), '');
  const sources = handoverSources(runDir, { evidenceDir });
  assert.equal(sources.events?.length, 2);
  assert.equal(sources.evidenceChecksums, true);
  assert.equal(sources.qualityGate, undefined);
  const html = renderReportHtml({ ...CLEAN_REPORT_INPUT, nightId: 'n1' }, sources);
  assert.doesNotMatch(html, /Pull-the-plug/, 'the latest plug test failed, so no row');
  assert.match(html, /<a href="https:\/\/github\.com\/Priya-MRN\/flaky-test-hunter\/tree\/main\/evidence\/n1">/);
});
