import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AgentWorkflowRunner,
  FileTraceSink,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentWorkflowStreamEventToJson,
  createProviderFromModel,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunStatus,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ToolDefinition,
  type ToolExecutionContext,
} from '@future-agi/omega-core';
import { atomicWriteJson, readJsonOr } from './fsx.js';
import { cyclePaths, ID_PATTERN, nightPaths, resolveNightConfig } from './paths.js';
import { CREW_MODEL, cycleWorkflow, type CycleInput } from './workflow.js';

/* ---------- ids, paths and log lines ---------- */

export const NIGHT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TOOL_ID_RE = new RegExp(ID_PATTERN);

/** A night id is a folder and branch name: the CLI alphabet, and also what the tools accept. */
export function isValidNightId(nightId: string): boolean {
  return NIGHT_ID_RE.test(nightId) && TOOL_ID_RE.test(nightId) && !nightId.includes('..');
}

export function cycleIdFor(index: number): string {
  return `c${index}`;
}

export interface NightFiles {
  readonly runDir: string;
  readonly cyclesDir: string;
  readonly morningReport: string;
  readonly shiftLog: string;
  readonly shiftFile: string;
  readonly pidFile: string;
  readonly traceFile: string;
  readonly runStoreFile: string;
}

export function nightFiles(runsDir: string, nightId: string): NightFiles {
  const { runDir, cyclesDir, morningReport } = nightPaths(resolveNightConfig({ runsDir }), nightId);
  return {
    runDir,
    cyclesDir,
    morningReport,
    shiftLog: path.join(runDir, 'shift.log.jsonl'),
    shiftFile: path.join(runDir, 'shift.json'),
    pidFile: path.join(runDir, 'shift.pid'),
    traceFile: path.join(runDir, 'trace.json'),
    runStoreFile: path.join(runDir, 'workflow-runs.json'),
  };
}

export interface CycleFiles {
  readonly checkpointFile: string;
  readonly checkpointLog: string;
}

export function cycleFiles(runsDir: string, nightId: string, cycleId: string): CycleFiles {
  const { cycleDir } = cyclePaths(resolveNightConfig({ runsDir }), nightId, cycleId);
  return { checkpointFile: path.join(cycleDir, 'checkpoint.json'), checkpointLog: path.join(cycleDir, 'checkpoints.jsonl') };
}

export function appendJsonl(file: string, value: JsonValue): void {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}

/** One line of our own (not an Omega event) in the shift log, stamped with the injected clock. */
export function logLine(file: string, now: () => Date, entry: JsonObject): void {
  appendJsonl(file, { ...entry, timestamp: now().toISOString() });
}

/* ---------- the runner ---------- */

export interface SavedCheckpoint {
  readonly workflowRunId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

export function readSavedCheckpoint(file: string): SavedCheckpoint | undefined {
  const saved = readJsonOr<Partial<SavedCheckpoint> | undefined>(file, undefined);
  return typeof saved?.workflowRunId === 'string' && typeof saved.checkpoint?.phase === 'string' ? (saved as SavedCheckpoint) : undefined;
}

export interface RunnerOptions {
  readonly runsDir: string;
  readonly nightId: string;
  readonly tools: readonly ToolDefinition[];
  /** Default: the Ollama provider for {@link CREW_MODEL}. Tests register a fake under the same id. */
  readonly providers?: readonly ModelProvider[];
  /** Clock for our own log lines. */
  readonly now?: () => Date;
}

export interface NightRunner {
  readonly nightId: string;
  readonly runsDir: string;
  readonly files: NightFiles;
  readonly workflow: AgentWorkflow;
  readonly runtime: OmegaRuntime;
  readonly runner: AgentWorkflowRunner;
  readonly now: () => Date;
  /** Points checkpoint saving at a cycle and clears the event buffer for its run. */
  begin(cycleId: string): void;
  /** The current run's events as JSON, for the run store. */
  events(): JsonObject[];
  /** Calls one of the night tools directly (the deadline report); throws when it fails. */
  callTool(name: string, input: JsonObject): Promise<JsonValue>;
}

export function createRunner(options: RunnerOptions): NightRunner {
  if (!isValidNightId(options.nightId)) throw new Error(`Invalid night id "${options.nightId}".`);
  const files = nightFiles(options.runsDir, options.nightId);
  const now = options.now ?? (() => new Date());
  const providers = new ProviderRegistry();
  for (const provider of options.providers ?? [createProviderFromModel(CREW_MODEL)]) providers.register(provider);
  const tools = new ToolRegistry({ validateInput: true });
  for (const definition of options.tools) tools.register(definition);
  const runtime = new OmegaRuntime({ providers, tools, trace: new FileTraceSink(files.traceFile) });

  let cycle: CycleFiles | undefined;
  let buffer: JsonObject[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    const json = agentWorkflowStreamEventToJson(event);
    buffer.push(json);
    appendJsonl(files.shiftLog, json);
    if (event.kind !== 'workflow.checkpointed' || !event.checkpoint || !cycle) return;
    const saved = { workflowRunId: event.workflowRunId, checkpoint: event.checkpoint } as unknown as JsonObject;
    atomicWriteJson(cycle.checkpointFile, saved);
    appendJsonl(cycle.checkpointLog, saved);
  };
  // No tool journal: resume safety comes from idempotent tools and the fix ledger (plan 1.1 "Limits").
  const runner = new AgentWorkflowRunner({ runtime, journal: false, onEvent });

  return {
    nightId: options.nightId,
    runsDir: options.runsDir,
    files,
    workflow: cycleWorkflow().workflow,
    runtime,
    runner,
    now,
    begin(cycleId) {
      cycle = cycleFiles(options.runsDir, options.nightId, cycleId);
      buffer = [];
    },
    events: () => [...buffer],
    async callTool(name, input) {
      // Outside a run there is no run context; the night tools read only `context.signal`.
      const result = await tools.execute(name, input, {} as ToolExecutionContext);
      if (!result.ok) throw new Error(`${name} failed: ${String(result.error ?? 'unknown error')}`);
      return result.content as JsonValue;
    },
  };
}

/* ---------- one cycle ---------- */

export interface CycleRequest {
  readonly cycleId: string;
  readonly reruns: number;
  /** First Ctrl+C or the deadline: finish the current step, keep the checkpoint resumable. */
  readonly drain?: AbortSignal;
  /** Second Ctrl+C: abort the step in flight. */
  readonly signal?: AbortSignal;
}

export interface CycleOutcome {
  readonly cycleId: string;
  readonly status: AgentWorkflowRunStatus;
  readonly runId: string;
  readonly resumed: boolean;
  /** True when the cycle had already finished and nothing ran. */
  readonly alreadyFinished: boolean;
}

/** Runs a cycle, or resumes it from its last checkpoint; a finished cycle is not run again. */
export async function runOrResumeCycle(night: NightRunner, request: CycleRequest): Promise<CycleOutcome> {
  const { cycleId } = request;
  const saved = readSavedCheckpoint(cycleFiles(night.runsDir, night.nightId, cycleId).checkpointFile);
  if (saved?.checkpoint.phase === 'finished') {
    return { cycleId, status: 'succeeded', runId: saved.workflowRunId, resumed: false, alreadyFinished: true };
  }
  night.begin(cycleId);
  const controls = { drain: request.drain, signal: request.signal };
  let input: AgentWorkflowRunInput;
  let run;
  if (saved) {
    const { checkpoint } = saved;
    logLine(night.files.shiftLog, night.now, {
      kind: 'resumed',
      cycleId,
      checkpointId: checkpoint.id,
      superstep: checkpoint.superstep,
      phase: checkpoint.phase,
      completedNodeIds: [...checkpoint.completedNodeIds],
      nextNodeIds: [...checkpoint.nextNodeIds],
      fromRunId: saved.workflowRunId,
    });
    input = { input: checkpoint.state.input as JsonValue };
    run = await night.runner.resume(night.workflow, { ...input, ...controls }, { checkpoint, runId: saved.workflowRunId });
  } else {
    const cycleInput: CycleInput = { nightId: night.nightId, cycleId, reruns: request.reruns };
    input = { input: cycleInput };
    run = await night.runner.run(night.workflow, { ...input, ...controls });
  }
  await new FileWorkflowRunStore(night.files.runStoreFile).save({
    workflow: night.workflow,
    input,
    run,
    streamEvents: night.events(),
    metadata: { nightId: night.nightId, cycleId, ...(saved ? { resumedFromRunId: saved.workflowRunId } : {}) },
  });
  return { cycleId, status: run.status, runId: run.id, resumed: saved !== undefined, alreadyFinished: false };
}

/** The cycle a single-cycle command works on: the last one if it never finished, else the next. */
export function nextCycleId(runsDir: string, nightId: string): string {
  const { cyclesDir } = nightFiles(runsDir, nightId);
  const numbers = existsSync(cyclesDir)
    ? readdirSync(cyclesDir).flatMap((name) => (/^c(\d+)$/.exec(name) ? [Number(name.slice(1))] : []))
    : [];
  const last = numbers.length > 0 ? Math.max(...numbers) : 0;
  if (last === 0) return cycleIdFor(1);
  const saved = readSavedCheckpoint(cycleFiles(runsDir, nightId, cycleIdFor(last)).checkpointFile);
  return saved?.checkpoint.phase === 'finished' ? cycleIdFor(last + 1) : cycleIdFor(last);
}

/* ---------- shared CLI helpers ---------- */

export interface CliFlags {
  readonly strings: Record<string, string | undefined>;
  readonly booleans: Record<string, boolean>;
}

/**
 * Parses `--flag value` options. PowerShell's npm.ps1 shim drops the `--` of `npm run x -- --night n`, so npm
 * takes every flag as its own config set to `"true"` (`npm_config_<flag>`) and passes only the bare values on,
 * in command-line order. Such flags take those values in the order of `stringNames`, the documented order.
 */
export function parseCliFlags(
  argv: readonly string[],
  stringNames: readonly string[],
  booleanNames: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): CliFlags {
  const options = Object.fromEntries([
    ...stringNames.map((name) => [name, { type: 'string' as const }]),
    ...booleanNames.map((name) => [name, { type: 'boolean' as const }]),
  ]);
  const { values, positionals } = parseArgs({ args: [...argv], options, allowPositionals: true });
  const own = values as Record<string, string | boolean | undefined>;
  const fromNpm = (name: string) => env[`npm_config_${name.replaceAll('-', '_')}`];
  const bare = [...positionals];
  const strings: Record<string, string | undefined> = {};
  for (const name of stringNames) {
    const npmValue = fromNpm(name);
    strings[name] = (own[name] as string | undefined) ?? (npmValue === 'true' ? bare.shift() : npmValue);
  }
  if (bare.length > 0) throw new UsageError(`Unexpected argument(s): ${bare.join(' ')}`);
  return { strings, booleans: Object.fromEntries(booleanNames.map((name) => [name, own[name] === true || fromNpm(name) === 'true'])) };
}

/** Thrown for a bad flag; the CLIs print it and exit 2. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/** `--night`, defaulting to today's local date as yyyy-mm-dd. */
export function nightFlag(value: string | undefined, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const nightId = value ?? `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  if (!isValidNightId(nightId)) throw new UsageError(`--night must match ${NIGHT_ID_RE.source} (start with a letter or digit, no ".."): "${nightId}"`);
  return nightId;
}

export function numberFlag(name: string, value: string, options: { integer?: boolean; max?: number } = {}): number {
  const parsed = Number(value);
  const ok = Number.isFinite(parsed) && parsed > 0 && (!options.integer || Number.isInteger(parsed)) && parsed <= (options.max ?? Infinity);
  if (!ok) throw new UsageError(`--${name} must be a positive ${options.integer ? 'integer' : 'number'}${options.max ? ` up to ${options.max}` : ''}: "${value}"`);
  return parsed;
}

/** The tools refuse more reruns than this (their `MAX_RERUNS`); the CLIs check it up front. */
export const RERUNS_LIMIT = 200;

export function rerunsFlag(value: string): number {
  return numberFlag('reruns', value, { integer: true, max: RERUNS_LIMIT });
}

/** First Ctrl+C fires `drain`, the second fires `signal`. */
export function interruptControls(): { drain: AbortSignal; signal: AbortSignal } {
  const drain = new AbortController();
  const abort = new AbortController();
  process.on('SIGINT', () => {
    if (drain.signal.aborted) {
      console.error('Second Ctrl+C: aborting the step in flight.');
      abort.abort(new Error('interrupted twice'));
    } else {
      console.error('Ctrl+C: finishing the current step, then stopping (press again to abort).');
      drain.abort(new Error('interrupted'));
    }
  });
  return { drain: drain.signal, signal: abort.signal };
}

export function isMainModule(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === moduleUrl;
}

/** Runs a CLI body: a {@link UsageError} exits 2, any other error exits 1. */
export function runCli(body: () => Promise<number>): void {
  body().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(error instanceof UsageError ? 2 : 1);
    },
  );
}
