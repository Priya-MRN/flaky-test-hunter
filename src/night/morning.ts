import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { emptyHistory, type History } from './classify.js';
import type { TriageAgreement } from './diagnosis.js';
import { atomicWriteFile, atomicWriteJson, readJsonOr } from './fsx.js';
import { PROJECT_ROOT } from '../sandbox.js';
import { renderReportHtml } from './handover-html.js';
import type { HandoverSources, PlugTest, ShiftEvent } from './handover.js';
import { Ledger } from './ledger.js';
import { runDirFiles, type RunDirFiles } from './paths.js';
import { readQualityGate } from './quality-gate.js';
import {
  buildReportModel,
  renderReport,
  type BriefInfo,
  type CycleAgreement,
  type CycleInfraError,
  type CycleRecord,
  type CycleState,
  type ReportInput,
  type ShiftTiming,
} from './report.js';
import type { InfraError } from './suite.js';

/** What `morning-brief.json` holds next to the brief. */
export interface BriefMeta {
  fallback: boolean;
  missed: string[];
}

export interface MorningOptions {
  /** The report's clock, for a shift still running. Default: now. */
  readonly now?: Date;
  /** The cycle writing this report: unfinished, but running rather than waiting (ignored once the shift is over). */
  readonly inProgressCycle?: string;
  /** Where `evidence/<night>/SHA256SUMS` is looked for. Default: `<project>/evidence`. */
  readonly evidenceDir?: string;
}

const CYCLE_DIR_RE = /^c\d+$/;

function byCycle(a: string, b: string): number {
  return Number(a.slice(1)) - Number(b.slice(1));
}

/** The cycle folders, `c1`, `c2`, ..., in number order. */
function cycleDirs(files: RunDirFiles): string[] {
  if (!existsSync(files.cyclesDir)) return [];
  return readdirSync(files.cyclesDir)
    .filter((name) => CYCLE_DIR_RE.test(name))
    .sort(byCycle);
}

export function nightInfraErrors(files: RunDirFiles): CycleInfraError[] {
  return cycleDirs(files).flatMap((cycleId) => {
    const saved = readJsonOr<{ infraErrors?: InfraError[] }>(path.join(files.cyclesDir, cycleId, 'classification.json'), {});
    return (saved.infraErrors ?? []).map((error) => ({ ...error, cycleId }));
  });
}

export function cycleAgreement(files: RunDirFiles, cycleId: string): CycleAgreement[] {
  const saved = readJsonOr<{ agreement?: TriageAgreement } | undefined>(path.join(files.cyclesDir, cycleId, 'diagnosis.json'), undefined);
  return saved?.agreement ? [{ cycleId, ...saved.agreement }] : [];
}

interface SavedShift {
  startedAt?: unknown;
  deadline?: unknown;
  endedAt?: unknown;
  phase?: unknown;
}

function iso(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Timing from `shift.json`; undefined for a night with no shift (a single `npm run cycle`). */
export function shiftTiming(files: RunDirFiles, now: Date): ShiftTiming | undefined {
  const saved = readJsonOr<SavedShift | undefined>(files.shiftFile, undefined);
  if (!saved || typeof saved !== 'object') return undefined;
  const endedAt = iso(saved.endedAt);
  const timing: ShiftTiming = { over: saved.phase === 'done' || endedAt !== undefined, now: now.toISOString() };
  const startedAt = iso(saved.startedAt);
  const deadline = iso(saved.deadline);
  if (startedAt) timing.startedAt = startedAt;
  if (deadline) timing.deadline = deadline;
  if (endedAt) timing.endedAt = endedAt;
  return timing;
}

function stateOf(phase: unknown, running: boolean): CycleState {
  if (phase === 'finished') return 'succeeded';
  if (phase === 'failed') return 'failed';
  return running ? 'running' : 'waiting';
}

/** How each cycle ended, from its saved checkpoint; cycles with no checkpoint are left out. */
export function cycleOutcomes(files: RunDirFiles, inProgressCycle?: string): CycleRecord[] {
  return cycleDirs(files).flatMap((cycleId) => {
    const saved = readJsonOr<{ checkpoint?: { phase?: unknown } } | undefined>(path.join(files.cyclesDir, cycleId, 'checkpoint.json'), undefined);
    if (!saved?.checkpoint) return [];
    return [{ cycleId, state: stateOf(saved.checkpoint.phase, cycleId === inProgressCycle) }];
  });
}

export function readBrief(files: RunDirFiles): BriefInfo | undefined {
  const text = existsSync(files.briefFile) ? readFileSync(files.briefFile, 'utf8').trim() : '';
  if (text === '') return undefined;
  const meta = readJsonOr<Partial<BriefMeta>>(files.briefMetaFile, {});
  return {
    text,
    fallback: meta.fallback === true,
    missed: Array.isArray(meta.missed) ? meta.missed.filter((file): file is string => typeof file === 'string') : [],
  };
}

export function writeBrief(files: RunDirFiles, brief: string, meta: BriefMeta): void {
  atomicWriteFile(files.briefFile, `${brief}\n`);
  atomicWriteJson(files.briefMetaFile, meta);
}

/** Everything the morning report needs, read from a night's run folder. Reads only; writes nothing. */
export function nightReportInput(runDir: string, options: MorningOptions = {}): ReportInput {
  const files = runDirFiles(runDir);
  const nightId = path.basename(runDir);
  const history = readJsonOr<History>(files.historyFile, emptyHistory());
  const shift = shiftTiming(files, options.now ?? new Date());
  const inProgress = shift?.over ? undefined : options.inProgressCycle;
  const outcomes = cycleOutcomes(files, inProgress);
  const brief = readBrief(files);
  const cycles = history.cycles ?? [];
  return {
    title: `Morning report: night ${nightId}`,
    nightId,
    cycles,
    tests: Object.values(history.tests ?? {}).sort((a, b) => a.id.localeCompare(b.id)),
    ledger: new Ledger(files.ledgerFile).all(),
    infraErrors: nightInfraErrors(files),
    agreement: cycles.flatMap((cycleId) => cycleAgreement(files, cycleId)),
    ...(shift ? { shift } : {}),
    ...(outcomes.length > 0 ? { cycleOutcomes: outcomes } : {}),
    ...(brief ? { brief } : {}),
  };
}

/** The driver's own lines of `shift.log.jsonl` (Omega's events are skipped unparsed); [] without a log. */
export function readShiftEvents(file: string): ShiftEvent[] {
  if (!existsSync(file)) return [];
  const wanted = /"kind":"(?:shift\.|cycle\.|heartbeat"|resumed")/;
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => wanted.test(line))
    .flatMap((line) => {
      try {
        const event = JSON.parse(line) as Partial<ShiftEvent>;
        return typeof event.kind === 'string' && typeof event.timestamp === 'string' ? [event as ShiftEvent] : [];
      } catch {
        return [];
      }
    });
}

const PLUG_DIR_RE = /^plug-[A-Za-z0-9-]+$/;

/** The newest `<runs>/plug-*\/plug-test-result.md`: whether it says "Overall: PASS", and its resume superstep. */
export function latestPlugTest(runsDir: string): PlugTest | undefined {
  if (!existsSync(runsDir)) return undefined;
  const dirs = readdirSync(runsDir).filter((name) => PLUG_DIR_RE.test(name)).sort().reverse();
  for (const nightId of dirs) {
    const file = path.join(runsDir, nightId, 'plug-test-result.md');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const superstep = /resumed at superstep (\d+)/.exec(text);
    return { nightId, passed: /^Overall: PASS$/m.test(text), ...(superstep ? { superstep: Number(superstep[1]) } : {}) };
  }
  return undefined;
}

/** What the HTML handover reads beyond the report input. Reads only. */
export function handoverSources(runDir: string, options: MorningOptions = {}): HandoverSources {
  const nightId = path.basename(runDir);
  const evidenceDir = options.evidenceDir ?? path.join(PROJECT_ROOT, 'evidence');
  const qualityGate = readQualityGate(runDir);
  const plugTest = latestPlugTest(path.dirname(runDir));
  return {
    events: readShiftEvents(path.join(runDir, 'shift.log.jsonl')),
    ...(qualityGate ? { qualityGate } : {}),
    ...(plugTest ? { plugTest } : {}),
    evidenceChecksums: existsSync(path.join(evidenceDir, nightId, 'SHA256SUMS')),
  };
}

/** Rebuilds `morning-report.md` and `morning-report.html` from the run folder. Returns the input it used. */
export function writeMorningReport(runDir: string, options: MorningOptions = {}): ReportInput {
  const files = runDirFiles(runDir);
  const input = nightReportInput(runDir, options);
  atomicWriteFile(files.morningReport, renderReport(buildReportModel(input)));
  atomicWriteFile(files.morningReportHtml, renderReportHtml(input, handoverSources(runDir, options)));
  return input;
}
