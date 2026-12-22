import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { isValidNightId } from '../src/night/runner.js';
import {
  confinePath,
  countLinesContaining,
  eventKind,
  filterShiftEvents,
  formatSpan,
  isPathInside,
  isProofKind,
  ledgerFinalStates,
  renderProof,
  renderSha256Sums,
  splitLinesKeepEnds,
  summarizeEvents,
} from '../src/proof/shift-proof.js';

// Odd key order and spacing on purpose: kept lines must come out exactly like this.
const STARTED = '{"kind":"shift.started","resumed":false,"crew":[{"id":"a","kind":"tool"}],"timestamp":"2026-12-21T03:38:32.406Z"}\n';
const BEAT_1 = '{"kind":"heartbeat","nightId":"n","cycle":1,"phase":"running","timestamp":"2026-12-21T03:39:32.000Z"}\n';
const WORKFLOW = '{"kind":"workflow.started","timestamp":"2026-12-21T03:39:33.000Z","workflowId":"night-cycle"}\n';
const CYCLE_START = '{"kind":"cycle.started","cycleId":"c1","timestamp":"2026-12-21T03:39:34.000Z"}\n';
const BEAT_2 = '{ "timestamp" : "2026-12-21T03:41:32.000Z",  "kind":"heartbeat" ,"cycle":1}\n';
const ENDED_OK = '{"kind":"cycle.ended","cycleId":"c1","status":"succeeded","timestamp":"2026-12-21T03:42:00.000Z"}\n';
const REPORT = '{"kind":"report.failed","cycleId":"c2","error":"no \\"classification\\" yet","timestamp":"2026-12-21T09:53:45.547Z"}\n';
const STEP = '{"kind":"workflow.step.started","nodeId":"heartbeat","timestamp":"2026-12-21T03:43:00.000Z"}\n';
const BEAT_3 = '{"kind":"heartbeat","cycle":2,"timestamp":"2026-12-21T09:53:37.000Z"}\n';
const ENDED_WAIT = '{"kind":"cycle.ended","cycleId":"c2","status":"waiting","timestamp":"2026-12-21T09:53:45.531Z"}\n';
const RESUMED = '{"kind":"shift.started","resumed":true,"timestamp":"2026-12-22T06:17:28.255Z"}\n';
const DONE = '{"kind":"shift.done","cycles":2,"timestamp":"2026-12-22T06:17:28.384Z"}';

const LOG = [STARTED, BEAT_1, WORKFLOW, CYCLE_START, BEAT_2, ENDED_OK, 'not json\n', '\n', REPORT, STEP, BEAT_3, ENDED_WAIT, RESUMED, DONE].join('');
const KEPT = [STARTED, BEAT_1, BEAT_2, ENDED_OK, REPORT, BEAT_3, ENDED_WAIT, RESUMED, DONE];

test('isProofKind keeps heartbeat, shift.*, cycle.ended and report.* only', () => {
  for (const kind of ['heartbeat', 'shift.started', 'shift.done', 'cycle.ended', 'report.written', 'report.failed']) {
    assert.equal(isProofKind(kind), true, kind);
  }
  for (const kind of [undefined, 'cycle.started', 'workflow.started', 'workflow.step.started', 'resumed', 'heartbeats', 'shift']) {
    assert.equal(isProofKind(kind), false, String(kind));
  }
});

test('splitLinesKeepEnds keeps every byte, including CRLF and a missing final newline', () => {
  const text = 'a\r\nb\n\nc';
  const lines = splitLinesKeepEnds(text);
  assert.deepEqual(lines, ['a\r\n', 'b\n', '\n', 'c']);
  assert.equal(lines.join(''), text);
  assert.deepEqual(splitLinesKeepEnds(''), []);
});

test('eventKind reads the kind wherever the key is, and ignores nested kinds', () => {
  assert.equal(eventKind(BEAT_2), 'heartbeat');
  assert.equal(eventKind(STEP), 'workflow.step.started');
  assert.equal(eventKind('{"data":{"kind":"heartbeat"}}'), undefined);
  assert.equal(eventKind('not json'), undefined);
  assert.equal(eventKind('["heartbeat"]'), undefined);
});

test('filterShiftEvents keeps proof lines byte-identical and in order, and drops the rest', () => {
  const result = filterShiftEvents(LOG);
  assert.equal(result.text, KEPT.join(''));
  assert.equal(result.totalLines, 14);
  assert.equal(result.keptLines, KEPT.length);
  // Byte identity, not just equal JSON: spacing and key order survive.
  assert.ok(Buffer.from(result.text, 'utf8').equals(Buffer.from(KEPT.join(''), 'utf8')));
  assert.ok(result.text.includes('{ "timestamp" : "2026-12-21T03:41:32.000Z",  "kind":"heartbeat" ,"cycle":1}\n'));
  // Every kept line is an untouched line of the source.
  for (const line of splitLinesKeepEnds(result.text)) assert.ok(splitLinesKeepEnds(LOG).includes(line));
  for (const dropped of [WORKFLOW, CYCLE_START, STEP, 'not json\n']) assert.ok(!result.text.includes(dropped));
});

test('summarizeEvents counts heartbeats, cycles, starts and the span', () => {
  const summary = summarizeEvents(filterShiftEvents(LOG).text);
  assert.equal(summary.heartbeats, 3);
  assert.equal(summary.firstHeartbeat, '2026-12-21T03:39:32.000Z');
  assert.equal(summary.lastHeartbeat, '2026-12-21T09:53:37.000Z');
  assert.equal(formatSpan(summary.heartbeatSpanMs), '6 h 14 m');
  assert.equal(summary.longestHeartbeatGapMs, Date.parse('2026-12-21T09:53:37.000Z') - Date.parse('2026-12-21T03:41:32.000Z'));
  assert.deepEqual(summary.cyclesByStatus, { succeeded: 1, waiting: 1 });
  assert.equal(summary.cyclesEnded, 2);
  assert.deepEqual(summary.lastCycle, { cycleId: 'c2', status: 'waiting' });
  assert.deepEqual(summary.starts, [
    { timestamp: '2026-12-21T03:38:32.406Z', resumed: false },
    { timestamp: '2026-12-22T06:17:28.255Z', resumed: true },
  ]);
  assert.deepEqual(summary.done, ['2026-12-22T06:17:28.384Z']);
});

test('countLinesContaining matches grep -c on the literal heartbeat text', () => {
  assert.equal(countLinesContaining(filterShiftEvents(LOG).text, '"kind":"heartbeat"'), 3);
  assert.equal(countLinesContaining(LOG, '"kind":"heartbeat"'), 3);
  assert.equal(countLinesContaining(KEPT.filter((line) => line !== BEAT_2).join(''), '"kind":"heartbeat"'), 2);
});

test('ledgerFinalStates keeps the last state per fix key', () => {
  const ledger = [
    '{"ts":"1","fixKey":"fix:a","state":"planned"}',
    '{"ts":"2","fixKey":"fix:b","state":"planned"}',
    '{"ts":"3","fixKey":"fix:a","state":"applied"}',
    '{"ts":"4","fixKey":"fix:a","state":"verified"}',
    '{"ts":"5","fixKey":"fix:c","state":"skipped"}',
    '',
  ].join('\n');
  assert.deepEqual(ledgerFinalStates(ledger), { verified: ['fix:a'], planned: ['fix:b'], skipped: ['fix:c'] });
});

test('formatSpan floors to whole minutes', () => {
  assert.equal(formatSpan(0), '0 h 0 m');
  assert.equal(formatSpan(((4 * 60) + 24) * 60_000 + 59_999), '4 h 24 m');
});

test('the export rejects night ids that are not a plain folder name', () => {
  for (const id of ['../x', 'a/b', 'a\\b', '', '..', '.', 'x..y', '/abs', 'C:\\x']) {
    assert.equal(isValidNightId(id), false, JSON.stringify(id));
  }
  for (const id of ['night-2026-12-21-0908', 'night-2026-12-21-1800']) {
    assert.equal(isValidNightId(id), true, id);
  }
});

test('isPathInside accepts normal children and rejects .. escapes, the parent itself and other roots', () => {
  const root = path.resolve('proj', 'evidence');
  assert.equal(isPathInside(root, path.join(root, 'night-1')), true);
  assert.equal(isPathInside(root, path.join(root, 'a', 'b')), true);
  assert.equal(isPathInside(root, path.join(root, '..foo')), true);
  assert.equal(isPathInside(root, root), false);
  assert.equal(isPathInside(root, path.join(root, '..')), false);
  assert.equal(isPathInside(root, path.join(root, '..', 'runs')), false);
  assert.equal(isPathInside(root, path.resolve(root, '../../x')), false);
  assert.equal(isPathInside(root, path.resolve('elsewhere')), false);
});

test('confinePath returns the resolved child or throws on an escape', () => {
  const root = path.resolve('proj', 'runs');
  assert.equal(confinePath(root, 'night-1', 'night dir'), path.join(root, 'night-1'));
  assert.throws(() => confinePath(root, '../x', 'night dir'), /night dir .* is not inside/);
  assert.throws(() => confinePath(root, '..', 'night dir'), /is not inside/);
  assert.throws(() => confinePath(root, '', 'night dir'), /is not inside/);
  assert.throws(() => confinePath(root, path.resolve('elsewhere'), 'out dir'), /out dir .* is not inside/);
});

test('renderSha256Sums writes sha256sum-compatible lines', () => {
  assert.equal(renderSha256Sums([{ name: 'a.txt', sha256: 'ab' }, { name: 'b', sha256: 'cd' }]), 'ab  a.txt\ncd  b\n');
});

test('renderProof shows the computed facts and how to verify', () => {
  const filtered = filterShiftEvents(LOG);
  const proof = renderProof({
    nightId: 'night-x',
    shiftState: { startedAt: '2026-12-21T03:38:31.686Z', deadline: '2026-12-21T09:53:31.686Z', phase: 'done' },
    events: summarizeEvents(filtered.text),
    filter: filtered,
    ledger: { verified: ['fix:a'] },
    files: [{ name: 'shift-events.jsonl', bytes: filtered.text.length, source: 'subset' }],
    originals: [{ name: 'shift.log.jsonl', bytes: LOG.length, source: 'original' }],
  });
  assert.ok(proof.startsWith('# Shift proof: night-x\n'));
  assert.ok(proof.includes('| Heartbeats | 3 |'));
  assert.ok(proof.includes('| Heartbeat span (first to last) | 6 h 14 m |'));
  assert.ok(proof.includes('| `cycle.ended` | 2 (failed 0, succeeded 1, waiting 1) |'));
  assert.ok(proof.includes('| `shift.started` with resumed: true | 1 |'));
  assert.ok(proof.includes('| `verified` | 1 | `fix:a` |'));
  assert.ok(proof.includes(`grep -c '"kind":"heartbeat"' shift-events.jsonl`));
  assert.ok(proof.includes('sha256sum -c --ignore-missing SHA256SUMS'));
});
