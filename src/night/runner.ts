import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  AgentWorkflowRunner,
  FileTraceSink,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  OLLAMA_DEFAULT_BASE_URL,
  agentWorkflowStreamEventToJson,
  createOllamaChatProvider,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunStatus,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelStreamStallOptions,
  type OllamaChatProviderOptions,
  type ToolDefinition,
  type ToolExecutionContext,
} from '@future-agi/omega-core';
import { atomicWriteJson, readJsonOr } from './fsx.js';
import { cyclePaths, ID_PATTERN, nightPaths, resolveNightConfig, runDirFiles } from './paths.js';
import { emptyHistory, type History } from './classify.js';
import { writeBrief, writeMorningReport } from './morning.js';
import { completeBrief, flakyFilesOf, missingFiles } from './report.js';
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
  readonly morningReportHtml: string;
  readonly briefFile: string;
  readonly briefMetaFile: string;
  /** The night's classification history: which tests are flaky. */
  readonly historyFile: string;
  readonly shiftLog: string;
  readonly shiftFile: string;
  readonly pidFile: string;
  readonly traceFile: string;
  readonly runStoreFile: string;
}

export function nightFiles(runsDir: string, nightId: string): NightFiles {
  const { runDir, cyclesDir, morningReport, morningReportHtml, briefFile, briefMetaFile, historyFile, shiftFile } = nightPaths(
    resolveNightConfig({ runsDir }),
    nightId,
  );
  return {
    runDir,
    cyclesDir,
    morningReport,
    morningReportHtml,
    briefFile,
    briefMetaFile,
    historyFile,
    shiftLog: path.join(runDir, 'shift.log.jsonl'),
    shiftFile,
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

/* ---------- the crew's model ---------- */

/**
 * Ollama settings for the crew on a CPU-only PC. The defaults cut the diagnose stream: a model that is still loading
 * or reading a long prompt sends no byte within the 60 s first-byte limit, and Ollama's default context window
 * silently drops the start of a long prompt (the instructions). Each triage call is now one short test, and:
 */
export const CREW_OLLAMA = {
  /** Room for the instructions plus one excerpt and the answer. */
  numCtx: 4096,
  /** Loading the model from disk and reading the prompt on a CPU can take minutes before the first byte. */
  firstByteTimeoutMs: 240_000,
  /** Keep the model loaded between the per-test calls of a cycle. */
  keepAlive: '30m',
} as const;

/** `OLLAMA_HOST` as a base URL (`127.0.0.1:11434` -> `http://127.0.0.1:11434`), else Ollama's default. */
export function ollamaBaseUrl(host: string | undefined): string {
  const value = host?.trim() ?? '';
  if (value === '') return OLLAMA_DEFAULT_BASE_URL;
  const url = value.includes('://') ? value : `http://${value}`;
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** The crew's provider: {@link CREW_MODEL} on Ollama, with JSON output held to the agent's schema. */
export function createCrewProvider(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const options: OllamaChatProviderOptions & ModelStreamStallOptions = {
    id: CREW_MODEL,
    model: CREW_MODEL.slice('ollama:'.length),
    baseUrl: ollamaBaseUrl(env.OLLAMA_HOST),
    nativeStructuredOutput: true,
    ...CREW_OLLAMA,
  };
  return createOllamaChatProvider(options);
}

export interface PublishOptions {
  /** True when the reporter-agent's model did not answer and the brief is the plain summary it fell back to. */
  readonly fallback?: boolean;
  readonly now?: Date;
}

/**
 * Saves the reporter-agent's brief (or its fallback, the plain summary), with any flaky test of the night's history
 * that it leaves out added by {@link completeBrief}, then rebuilds both morning report files (Markdown and HTML) from
 * the run folder, with the brief in their "In 5 lines" section.
 */
export function publishMorningBrief(files: Pick<NightFiles, 'morningReport' | 'briefFile' | 'historyFile'>, modelBrief: string, options: PublishOptions = {}): void {
  if (modelBrief.trim() === '') return;
  const runDir = path.dirname(files.morningReport);
  const history = readJsonOr<History>(files.historyFile, emptyHistory());
  const flakyFiles = flakyFilesOf(Object.values(history.tests ?? {}));
  const brief = completeBrief(modelBrief.trim(), flakyFiles);
  writeBrief({ ...runDirFiles(runDir), briefFile: files.briefFile }, brief, {
    fallback: options.fallback === true,
    missed: missingFiles(modelBrief, flakyFiles),
  });
  writeMorningReport(runDir, { now: options.now });
}

/** True when the run's brief step failed and its error handler put the plain summary in its place. */
export function briefFellBack(run: { readonly steps?: readonly { readonly nodeId: string; readonly errorHandled?: unknown }[] }): boolean {
  return (run.steps ?? []).some((step) => step.nodeId === 'brief' && step.errorHandled !== undefined);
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

/** True when the cycle's checkpoint shows its classify step done, so it has a classification to report on. */
export function cycleClassified(runsDir: string, nightId: string, cycleId: string): boolean {
  const saved = readSavedCheckpoint(cycleFiles(runsDir, nightId, cycleId).checkpointFile);
  return saved?.checkpoint.completedNodeIds.includes('classify') ?? false;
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
  for (const provider of options.providers ?? [createCrewProvider()]) providers.register(provider);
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
      // omega-core 1.5.0 exports no constructor or helper for a ToolExecutionContext, so an empty one stands in.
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
  // The workflow's output is the brief node's content: the reporter-agent's brief, or the plain summary it fell back to.
  if (run.status === 'succeeded' && typeof run.output === 'string') {
    publishMorningBrief(night.files, run.output, { fallback: briefFellBack(run), now: night.now() });
  }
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
