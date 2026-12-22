import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type ChecksumEntry,
  type ProofFile,
  countLinesContaining,
  filterShiftEvents,
  ledgerFinalStates,
  renderProof,
  renderSha256Sums,
  summarizeEvents,
} from '../src/proof/shift-proof.js';

/**
 * Exports the proof of one real shift: verbatim copies, a verbatim line subset of the shift log, checksums and a
 * computed `proof.md`. Never writes to the runs folder.
 *
 *   tsx scripts/export-shift-proof.ts --night <id> [--runs-dir <dir>] [--out <dir>]
 */
const { values } = parseArgs({
  options: {
    night: { type: 'string' },
    'runs-dir': { type: 'string' },
    out: { type: 'string' },
  },
});

const night = values.night;
if (!night) {
  console.error('usage: tsx scripts/export-shift-proof.ts --night <id> [--runs-dir <dir>] [--out <dir>]');
  process.exit(2);
}

const nightDir = resolve(values['runs-dir'] ?? process.env.FTH_RUNS_DIR ?? 'runs', night);
const outDir = resolve(values.out ?? join('evidence', night));
const ONE_MB = 1024 * 1024;

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

function readExact(name: string): { buffer: Buffer; text: string } {
  const buffer = readFileSync(join(nightDir, name));
  const text = buffer.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buffer)) {
    throw new Error(`${name} is not clean UTF-8; refusing to export it as text`);
  }
  return { buffer, text };
}

mkdirSync(outDir, { recursive: true });
const checksums: ChecksumEntry[] = [];
const originals: ProofFile[] = [];
const files: ProofFile[] = [];

for (const name of ['shift.log.jsonl', 'trace.json', 'workflow-runs.json']) {
  const buffer = readFileSync(join(nightDir, name));
  checksums.push({ name, sha256: sha256(buffer) });
  originals.push({ name, bytes: buffer.length, source: 'original, not committed' });
}

for (const name of ['shift.json', 'ledger.jsonl', 'history.json', 'morning-report.md', 'morning-brief.md']) {
  const source = join(nightDir, name);
  if (!existsSync(source)) {
    if (name === 'morning-brief.md') continue;
    throw new Error(`missing ${source}`);
  }
  copyFileSync(source, join(outDir, name));
  files.push({ name, bytes: statSync(source).size, source: 'byte-for-byte copy' });
}

const log = readExact('shift.log.jsonl');
const filtered = filterShiftEvents(log.text);
writeFileSync(join(outDir, 'shift-events.jsonl'), filtered.text, 'utf8');
files.push({
  name: 'shift-events.jsonl',
  bytes: Buffer.byteLength(filtered.text, 'utf8'),
  source: 'verbatim line subset of `shift.log.jsonl`',
});

const events = summarizeEvents(filtered.text);
const grepCount = countLinesContaining(filtered.text, '"kind":"heartbeat"');
if (grepCount !== events.heartbeats) {
  throw new Error(`grep-style heartbeat count ${grepCount} differs from parsed count ${events.heartbeats}`);
}

const shiftState = JSON.parse(readExact('shift.json').text) as { startedAt?: string; deadline?: string; phase?: string };
const proof = renderProof({
  nightId: night,
  shiftState,
  events,
  filter: filtered,
  ledger: ledgerFinalStates(readExact('ledger.jsonl').text),
  files,
  originals,
});
writeFileSync(join(outDir, 'proof.md'), proof, 'utf8');
files.push({ name: 'proof.md', bytes: Buffer.byteLength(proof, 'utf8'), source: 'computed by this export' });

for (const file of files) {
  checksums.push({ name: file.name, sha256: sha256(readFileSync(join(outDir, file.name))) });
}
writeFileSync(join(outDir, 'SHA256SUMS'), renderSha256Sums(checksums), 'utf8');

let oversized = false;
for (const name of [...files.map((file) => file.name), 'SHA256SUMS']) {
  const size = statSync(join(outDir, name)).size;
  const flag = size >= ONE_MB ? '  OVER 1 MB' : '';
  oversized ||= size >= ONE_MB;
  console.log(`${String(size).padStart(9)}  ${name}${flag}`);
}
console.log(`${events.heartbeats} heartbeats, ${events.cyclesEnded} cycles ended -> ${outDir}`);
if (oversized) process.exit(1);
