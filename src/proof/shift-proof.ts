/**
 * Pure helpers for exporting the proof of a real shift.
 *
 * Rule: the exported event file is a verbatim line subset of `shift.log.jsonl`. Lines are only selected, never
 * re-serialised, so key order, spacing and line endings stay exactly as the shift wrote them.
 */

import path from 'node:path';

/**
 * True when `child` is strictly inside `parent`: `path.relative(parent, child)` is non-empty, not absolute (another
 * drive on Windows) and does not start with a `..` segment.
 */
export function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  if (relative === '' || path.isAbsolute(relative)) return false;
  return relative.split(/[\\/]/)[0] !== '..';
}

/** Resolves `child` and returns it if it is strictly inside `parent`; throws otherwise. */
export function confinePath(parent: string, child: string, label: string): string {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(resolvedParent, child);
  if (!isPathInside(resolvedParent, resolvedChild)) {
    throw new Error(`${label} ${resolvedChild} is not inside ${resolvedParent}`);
  }
  return resolvedChild;
}

/** Event kinds kept in `shift-events.jsonl`. */
export function isProofKind(kind: string | undefined): boolean {
  if (kind === undefined) return false;
  return kind === 'heartbeat' || kind === 'cycle.ended' || kind.startsWith('shift.') || kind.startsWith('report.');
}

/** Splits text into lines, each keeping its own `\n` terminator (the last line may have none). */
export function splitLinesKeepEnds(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline + 1;
    lines.push(text.slice(start, end));
    start = end;
  }
  return lines;
}

/** Parses one JSONL line into an object, or undefined for a blank or malformed line. */
export function parseLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (trimmed === '') return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The `kind` of one log line, if it has a string one. */
export function eventKind(line: string): string | undefined {
  const kind = parseLine(line)?.kind;
  return typeof kind === 'string' ? kind : undefined;
}

export interface FilterResult {
  /** The kept lines, joined exactly as they were in the source. */
  text: string;
  totalLines: number;
  keptLines: number;
}

/** Keeps the proof lines of a shift log, byte-for-byte and in their original order. */
export function filterShiftEvents(logText: string): FilterResult {
  const lines = splitLinesKeepEnds(logText);
  const kept = lines.filter((line) => isProofKind(eventKind(line)));
  return { text: kept.join(''), totalLines: lines.length, keptLines: kept.length };
}

export interface ShiftStart {
  timestamp: string;
  resumed: boolean;
}

export interface EventSummary {
  heartbeats: number;
  firstHeartbeat?: string;
  lastHeartbeat?: string;
  /** Milliseconds from the first to the last heartbeat. */
  heartbeatSpanMs: number;
  /** Longest gap between two consecutive heartbeats, in milliseconds. */
  longestHeartbeatGapMs: number;
  starts: ShiftStart[];
  done: string[];
  cyclesByStatus: Record<string, number>;
  cyclesEnded: number;
  lastCycle?: { cycleId: string; status: string };
  kinds: Record<string, number>;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Summarises the kept event lines (heartbeats, shift starts and ends, cycle ends, report events). */
export function summarizeEvents(eventsText: string): EventSummary {
  const summary: EventSummary = {
    heartbeats: 0,
    heartbeatSpanMs: 0,
    longestHeartbeatGapMs: 0,
    starts: [],
    done: [],
    cyclesByStatus: {},
    cyclesEnded: 0,
    kinds: {},
  };
  let previousBeat: number | undefined;
  for (const line of splitLinesKeepEnds(eventsText)) {
    const event = parseLine(line);
    const kind = event?.kind;
    if (event === undefined || typeof kind !== 'string') continue;
    summary.kinds[kind] = (summary.kinds[kind] ?? 0) + 1;
    const timestamp = text(event.timestamp);
    if (kind === 'heartbeat') {
      summary.heartbeats += 1;
      summary.firstHeartbeat ??= timestamp;
      summary.lastHeartbeat = timestamp;
      const beat = Date.parse(timestamp);
      if (previousBeat !== undefined) {
        summary.longestHeartbeatGapMs = Math.max(summary.longestHeartbeatGapMs, beat - previousBeat);
      }
      previousBeat = beat;
    } else if (kind === 'shift.started') {
      summary.starts.push({ timestamp, resumed: event.resumed === true });
    } else if (kind === 'shift.done') {
      summary.done.push(timestamp);
    } else if (kind === 'cycle.ended') {
      const status = text(event.status) || 'unknown';
      summary.cyclesEnded += 1;
      summary.cyclesByStatus[status] = (summary.cyclesByStatus[status] ?? 0) + 1;
      summary.lastCycle = { cycleId: text(event.cycleId), status };
    }
  }
  if (summary.firstHeartbeat !== undefined && summary.lastHeartbeat !== undefined) {
    summary.heartbeatSpanMs = Date.parse(summary.lastHeartbeat) - Date.parse(summary.firstHeartbeat);
  }
  return summary;
}

/** Final ledger state per fix key (the last line for a key wins), grouped by state in first-seen order. */
export function ledgerFinalStates(ledgerText: string): Record<string, string[]> {
  const latest = new Map<string, string>();
  for (const line of splitLinesKeepEnds(ledgerText)) {
    const entry = parseLine(line);
    const fixKey = text(entry?.fixKey);
    const state = text(entry?.state);
    if (fixKey !== '' && state !== '') latest.set(fixKey, state);
  }
  const byState: Record<string, string[]> = {};
  for (const [fixKey, state] of latest) {
    (byState[state] ??= []).push(fixKey);
  }
  return byState;
}

/** Whole hours and minutes, for example `6 h 14 m`. */
export function formatSpan(ms: number): string {
  const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
  return `${Math.floor(totalMinutes / 60)} h ${totalMinutes % 60} m`;
}

/** Counts lines containing the literal text, like `grep -c`. */
export function countLinesContaining(content: string, needle: string): number {
  return splitLinesKeepEnds(content).filter((line) => line.includes(needle)).length;
}

export interface ChecksumEntry {
  name: string;
  sha256: string;
}

/** `sha256sum`-compatible lines (`<hash>  <name>`). */
export function renderSha256Sums(entries: ChecksumEntry[]): string {
  return entries.map((entry) => `${entry.sha256}  ${entry.name}\n`).join('');
}

export interface ProofFile {
  name: string;
  bytes: number;
  source: string;
}

export interface ProofInput {
  nightId: string;
  shiftState: { startedAt?: string; deadline?: string; phase?: string };
  events: EventSummary;
  filter: { totalLines: number; keptLines: number };
  ledger: Record<string, string[]>;
  files: ProofFile[];
  originals: ProofFile[];
}

function cell(value: string | undefined): string {
  return value === undefined || value === '' ? 'n/a' : value;
}

/** Renders `proof.md` from computed data only. */
export function renderProof(input: ProofInput): string {
  const { events } = input;
  const statuses = { failed: 0, ...events.cyclesByStatus };
  const statusText = Object.entries(statuses)
    .map(([status, count]) => `${status} ${count}`)
    .join(', ');
  const starts = events.starts.map((start) => `${start.timestamp} (resumed: ${start.resumed})`).join('<br>');
  const resumedStarts = events.starts.filter((start) => start.resumed).length;
  const kinds = Object.entries(events.kinds)
    .map(([kind, count]) => `\`${kind}\` ${count}`)
    .join(', ');
  const ledgerRows = Object.entries(input.ledger).map(
    ([state, keys]) => `| \`${state}\` | ${keys.length} | ${keys.map((key) => `\`${key}\``).join('<br>')} |`,
  );
  const fileRows = input.files.map((file) => `| \`${file.name}\` | ${file.source} | ${file.bytes} |`);
  const originalRows = input.originals.map((file) => `| \`${file.name}\` | ${file.source} | ${file.bytes} |`);

  return [
    `# Shift proof: ${input.nightId}`,
    '',
    `Exported by \`npm run proof:export -- --night ${input.nightId}\` from \`runs/${input.nightId}/\`. Every file here is a`,
    'byte-for-byte copy, or (`shift-events.jsonl`) a verbatim subset of the lines of `shift.log.jsonl` in their original',
    'order. Nothing was re-serialised or edited. All numbers below are computed from these files.',
    '',
    '## Timeline',
    '',
    '| Fact | Value |',
    '|---|---|',
    `| \`shift.json\` startedAt | ${cell(input.shiftState.startedAt)} |`,
    `| \`shift.json\` deadline | ${cell(input.shiftState.deadline)} |`,
    `| \`shift.json\` phase | ${cell(input.shiftState.phase)} |`,
    `| \`shift.started\` | ${cell(starts)} |`,
    `| \`shift.started\` with resumed: true | ${resumedStarts} |`,
    `| \`shift.done\` | ${cell(events.done.join('<br>'))} |`,
    `| First heartbeat | ${cell(events.firstHeartbeat)} |`,
    `| Last heartbeat | ${cell(events.lastHeartbeat)} |`,
    `| Heartbeats | ${events.heartbeats} |`,
    `| Heartbeat span (first to last) | ${formatSpan(events.heartbeatSpanMs)} |`,
    `| Longest gap between heartbeats | ${Math.round(events.longestHeartbeatGapMs / 1000)} s |`,
    `| \`cycle.ended\` | ${events.cyclesEnded} (${statusText}) |`,
    `| Last cycle | ${events.lastCycle ? `${events.lastCycle.cycleId} (${events.lastCycle.status})` : 'n/a'} |`,
    '',
    `\`shift-events.jsonl\` keeps ${input.filter.keptLines} of ${input.filter.totalLines} lines of \`shift.log.jsonl\`: ${kinds}.`,
    '',
    '## Fixes (ledger, final state per fix key)',
    '',
    '| State | Count | Fix keys |',
    '|---|---|---|',
    ...ledgerRows,
    '',
    '## Files',
    '',
    '| File | Source | Bytes |',
    '|---|---|---|',
    ...fileRows,
    '',
    'Kept locally (too big to commit), checksums in `SHA256SUMS`:',
    '',
    '| File | Source | Bytes |',
    '|---|---|---|',
    ...originalRows,
    '',
    '## Verify',
    '',
    '```sh',
    'sha256sum -c --ignore-missing SHA256SUMS          # files in this folder',
    `grep -c '"kind":"heartbeat"' shift-events.jsonl  # ${events.heartbeats}`,
    `(cd runs/${input.nightId} && sha256sum shift.log.jsonl trace.json workflow-runs.json)  # originals, on the machine that ran it`,
    '```',
    '',
  ].join('\n');
}
