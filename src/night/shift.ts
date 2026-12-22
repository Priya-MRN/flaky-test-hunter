import { existsSync, renameSync, rmSync } from 'node:fs';
import type { JsonObject } from '@future-agi/omega-core';
import { defaultRunsDir } from './exec.js';
import { atomicWriteFile, atomicWriteJson, readJsonOr } from './fsx.js';
import { interruptControls, isMainModule, nightFlag, numberFlag, parseCliFlags, rerunsFlag, runCli } from './cli.js';
import { loadNightTools } from './load-tools.js';
import { createRunner, cycleClassified, cycleIdFor, logLine, nightFiles, runOrResumeCycle, type CycleOutcome, type CycleRequest, type NightFiles } from './runner.js';
import { crewRoster } from './workflow.js';

export const HEARTBEAT_MS = 60_000;
export const OLLAMA_TAGS_URL = 'http://127.0.0.1:11434/api/tags';
const OLLAMA_TIMEOUT_MS = 3_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export type ShiftPhase = 'running' | 'sleeping' | 'done';

export interface ShiftState extends JsonObject {
  nightId: string;
  startedAt: string;
  deadline: string;
  cycle: number;
  phase: ShiftPhase;
  nextCycleAt: string | null;
  pid: number;
}

/** A change to the saved state. `endedAt` (when the driver finished) is only written as the shift ends. */
type ShiftChange = Pick<Partial<ShiftState>, 'cycle' | 'phase' | 'nextCycleAt'> & { endedAt?: string };

export interface ShiftOptions {
  readonly nightId: string;
  readonly hours: number;
  readonly reruns: number;
  readonly intervalMin: number;
  /** `--new`: archive the night's records and start over. */
  readonly fresh: boolean;
  readonly runsDir: string;
}

/** Real timers in the CLI; tests pass no-ops and drive time through `sleep`. */
export interface ShiftTimers {
  every(ms: number, fn: () => void): () => void;
  after(ms: number, fn: () => void): () => void;
}

export interface ShiftDeps {
  readonly runCycle: (request: CycleRequest) => Promise<CycleOutcome>;
  /** Writes the report for a cycle that ran (the `write_report` tool). */
  readonly writeReport: (cycleId: string) => Promise<unknown>;
  /** False for a cycle drained (deadline or signal) before classify: it has nothing to report. */
  readonly classified: (cycleId: string) => boolean;
  readonly now: () => Date;
  /** Resolves after `ms`, or early when `wake` fires. */
  readonly sleep: (ms: number, wake: AbortSignal) => Promise<void>;
  /** Never throws: false when Ollama is not answering. */
  readonly checkOllama: () => Promise<boolean>;
  readonly drain: AbortSignal;
  readonly signal: AbortSignal;
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly print: (line: string) => void;
  readonly timers: ShiftTimers;
}

export type ShiftDepsInput = Pick<ShiftDeps, 'runCycle' | 'writeReport'> & Partial<ShiftDeps>;

/* ---------- defaults ---------- */

export function sleepFor(ms: number, wake: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (wake.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      wake.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wake.addEventListener('abort', done, { once: true });
  });
}

export async function checkOllamaTags(url = OLLAMA_TAGS_URL): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS) });
    return response.ok;
  } catch {
    // Down, refused or timed out: the cycle still runs, on the heuristic fallback.
    return false;
  }
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const realTimers: ShiftTimers = {
  every(ms, fn) {
    const handle = setInterval(fn, ms);
    handle.unref();
    return () => clearInterval(handle);
  },
  after(ms, fn) {
    const handle = setTimeout(fn, Math.max(0, ms));
    handle.unref();
    return () => clearTimeout(handle);
  },
};

function withDefaults(input: ShiftDepsInput, options: ShiftOptions): ShiftDeps {
  return {
    classified: (cycleId) => cycleClassified(options.runsDir, options.nightId, cycleId),
    now: () => new Date(),
    sleep: sleepFor,
    checkOllama: () => checkOllamaTags(),
    drain: new AbortController().signal,
    signal: new AbortController().signal,
    pid: process.pid,
    isAlive: processIsAlive,
    print: (line) => console.log(line),
    timers: realTimers,
    ...input,
  };
}

/* ---------- the driver ---------- */

/** Moves a finished or abandoned night aside (never deletes it): `<night>.prev-<n>`. */
function archiveNight(runDir: string): void {
  if (!existsSync(runDir)) return;
  let index = 1;
  while (existsSync(`${runDir}.prev-${index}`)) index += 1;
  renameSync(runDir, `${runDir}.prev-${index}`);
}

function livePid(files: NightFiles, deps: ShiftDeps): number | undefined {
  const pid = readJsonOr<unknown>(files.pidFile, undefined);
  return typeof pid === 'number' && pid !== deps.pid && deps.isAlive(pid) ? pid : undefined;
}

class ShiftDriver {
  private readonly deadlineMs: number;
  private readonly deadlineReached = new AbortController();
  private lastBeatMs: number;

  constructor(
    private readonly options: ShiftOptions,
    private readonly deps: ShiftDeps,
    private readonly files: NightFiles,
    private state: ShiftState,
  ) {
    this.deadlineMs = Date.parse(state.deadline);
    this.lastBeatMs = deps.now().getTime();
  }

  private nowMs(): number {
    return this.deps.now().getTime();
  }

  private interrupted(): boolean {
    return this.deps.drain.aborted || this.deps.signal.aborted;
  }

  private log(entry: JsonObject): void {
    logLine(this.files.shiftLog, this.deps.now, entry);
  }

  private save(change: ShiftChange): void {
    this.state = { ...this.state, ...change } as ShiftState;
    atomicWriteJson(this.files.shiftFile, this.state);
  }

  beat(): void {
    this.lastBeatMs = this.nowMs();
    this.log({ kind: 'heartbeat', nightId: this.state.nightId, cycle: this.state.cycle, phase: this.state.phase, pid: this.deps.pid });
  }

  /** Sleeps in steps of at most a heartbeat, so a long sleep still proves the driver is alive. */
  private async sleepUntil(targetMs: number): Promise<void> {
    for (let left = targetMs - this.nowMs(); left > 0 && !this.interrupted(); left = targetMs - this.nowMs()) {
      await this.deps.sleep(Math.min(left, HEARTBEAT_MS), this.deps.drain);
      if (this.nowMs() - this.lastBeatMs >= HEARTBEAT_MS) this.beat();
    }
  }

  private async cycle(index: number): Promise<void> {
    const cycleId = cycleIdFor(index);
    if (!(await this.deps.checkOllama())) this.log({ kind: 'ollama.down', cycleId, url: OLLAMA_TAGS_URL });
    this.save({ cycle: index, phase: 'running', nextCycleAt: null });
    this.log({ kind: 'cycle.started', cycleId });
    try {
      const outcome = await this.deps.runCycle({
        cycleId,
        reruns: this.options.reruns,
        drain: AbortSignal.any([this.deps.drain, this.deadlineReached.signal]),
        signal: this.deps.signal,
      });
      this.log({ kind: 'cycle.ended', cycleId, status: outcome.status, runId: outcome.runId, resumed: outcome.resumed });
    } catch (error) {
      // One broken cycle must not end a six-hour shift: log it and go on to the next.
      this.log({ kind: 'cycle.error', cycleId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The morning report from the newest cycle that can report; a 3-line note when none can. */
  private async finish(): Promise<void> {
    // Recorded first, so the morning report shows the shift as over: a drained cycle is waiting, not running.
    this.save({ endedAt: this.deps.now().toISOString() });
    let reported = false;
    for (let index = this.state.cycle; index >= 1 && !reported; index -= 1) {
      const cycleId = cycleIdFor(index);
      if (!this.deps.classified(cycleId)) {
        // An expected drain, not an error: the cycle stopped before it had results to report.
        this.log({ kind: 'report.skipped', cycleId, reason: 'cycle drained before classify' });
        continue;
      }
      try {
        await this.deps.writeReport(cycleId);
        reported = true;
      } catch (error) {
        this.log({ kind: 'report.failed', cycleId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (!reported) {
      const lines = [`# Morning report: night ${this.state.nightId}`, 'No cycle finished a report this shift.', `Shift window: ${this.state.startedAt} to ${this.state.deadline}.`];
      atomicWriteFile(this.files.morningReport, `${lines.join('\n')}\n`);
    }
    this.save({ phase: 'done', nextCycleAt: null });
    this.log({ kind: 'shift.done', cycles: this.state.cycle, morningReport: this.files.morningReport });
  }

  async run(resuming: boolean): Promise<number> {
    this.log({ kind: 'shift.started', resumed: resuming, deadline: this.state.deadline, pid: this.deps.pid, crew: crewRoster() as unknown as JsonObject[] });
    const stopBeat = this.deps.timers.every(HEARTBEAT_MS, () => this.beat());
    const stopDeadline = this.deps.timers.after(this.deadlineMs - this.nowMs(), () => this.deadlineReached.abort(new Error('deadline')));
    try {
      let resumeIndex = resuming && this.state.phase === 'running' && this.state.cycle > 0 ? this.state.cycle : undefined;
      if (resuming && this.state.phase === 'sleeping' && this.state.nextCycleAt) await this.sleepUntil(Date.parse(this.state.nextCycleAt));
      while (!this.interrupted() && this.nowMs() < this.deadlineMs) {
        await this.cycle(resumeIndex ?? this.state.cycle + 1);
        resumeIndex = undefined;
        const nextMs = this.nowMs() + this.options.intervalMin * MINUTE_MS;
        if (this.interrupted() || nextMs >= this.deadlineMs) break;
        this.save({ phase: 'sleeping', nextCycleAt: new Date(nextMs).toISOString() });
        await this.sleepUntil(nextMs);
      }
      if (this.interrupted()) {
        this.log({ kind: 'shift.interrupted', cycle: this.state.cycle, phase: this.state.phase });
        return 0;
      }
      await this.finish();
      return 0;
    } finally {
      stopBeat();
      stopDeadline();
    }
  }
}

/** The shift driver. Returns the process exit code. */
export async function runShift(options: ShiftOptions, input: ShiftDepsInput): Promise<number> {
  const deps = withDefaults(input, options);
  const files = nightFiles(options.runsDir, options.nightId);
  const other = livePid(files, deps);
  if (other !== undefined) {
    deps.print(`night ${options.nightId} already has a live shift driver (pid ${other})`);
    return 3;
  }
  const saved = readJsonOr<ShiftState | undefined>(files.shiftFile, undefined);
  if (saved?.phase === 'done' && !options.fresh) {
    deps.print(`night ${options.nightId} already done`);
    return 0;
  }
  if (options.fresh) archiveNight(files.runDir);
  const resuming = !options.fresh && saved !== undefined;
  const started = deps.now();
  const state: ShiftState = resuming
    ? { ...saved, pid: deps.pid }
    : {
        nightId: options.nightId,
        startedAt: started.toISOString(),
        deadline: new Date(started.getTime() + options.hours * HOUR_MS).toISOString(),
        cycle: 0,
        phase: 'running',
        nextCycleAt: null,
        pid: deps.pid,
      };
  atomicWriteFile(files.pidFile, `${deps.pid}\n`);
  atomicWriteJson(files.shiftFile, state);
  deps.print(`night ${options.nightId}: ${resuming ? 'resuming' : 'starting'} shift until ${state.deadline}. Crew:`);
  for (const member of crewRoster()) deps.print(`  ${member.id} (${member.kind}): ${member.role}`);
  try {
    return await new ShiftDriver(options, deps, files, state).run(resuming);
  } finally {
    rmSync(files.pidFile, { force: true });
  }
}

/* ---------- CLI ---------- */

export function parseShiftFlags(argv: readonly string[], now: Date, runsDir: string, env: NodeJS.ProcessEnv = process.env): ShiftOptions {
  const { strings, booleans } = parseCliFlags(argv, ['night', 'hours', 'interval-min', 'reruns'], ['new'], env);
  return {
    nightId: nightFlag(strings.night, now),
    hours: numberFlag('hours', strings.hours ?? '6.25'),
    reruns: rerunsFlag(strings.reruns ?? '20'),
    intervalMin: numberFlag('interval-min', strings['interval-min'] ?? '10'),
    fresh: booleans.new,
    runsDir,
  };
}

async function main(): Promise<number> {
  const options = parseShiftFlags(process.argv.slice(2), new Date(), defaultRunsDir());
  const tools = await loadNightTools();
  const night = createRunner({ runsDir: options.runsDir, nightId: options.nightId, tools });
  return runShift(options, {
    ...interruptControls(),
    runCycle: (request) => runOrResumeCycle(night, request),
    writeReport: (cycleId) => night.callTool('write_report', { nightId: options.nightId, cycleId }),
  });
}

if (isMainModule(import.meta.url)) runCli(main);
