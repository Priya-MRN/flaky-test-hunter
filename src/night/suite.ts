import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { deniedSegmentReason } from '../sandbox.js';
import { runProcess } from '../tools/exec.js';
import { planWorkCommand } from './exec.js';
import { atomicWriteFile, atomicWriteJson, readJsonOr } from './fsx.js';
import { fileFromSlug, fileSlug } from './paths.js';
import { parseTap, type ParsedRun } from './tap.js';

/** A run that never produced trustworthy test results. It is never counted as a test failure. */
export interface InfraError {
  run: number;
  file: string;
  reason: string;
}

export interface ProcessOutcome {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

/** Record file extensions under `<outDir>/<run index>/`: a run's TAP output, or why it is an infra error. */
export const TAP_EXT = '.tap';
export const INFRA_EXT = '.infra.json';
const TEST_FILE_RE = /\.test\.[cm]?js$/;
const TRUNCATED_RE = /truncated output\?/;
/** One file per process, run in-process: no extra child process per file and the plain TAP shape. */
export const NODE_TEST_ARGS = ['--test', '--test-reporter=tap', '--test-isolation=none'] as const;

/**
 * Why a run is an infrastructure error, or undefined when its results can be trusted. A run is
 * infrastructure when the process timed out or was killed, printed no test results, reported a
 * file-level failure (e.g. `spawn EPERM`), or stopped mid-output.
 */
export function infraReason(outcome: ProcessOutcome | undefined, parsed: ParsedRun): string | undefined {
  if (outcome?.timedOut) return 'timed out';
  if (outcome?.signal) return `killed by ${outcome.signal}`;
  if (parsed.results.length === 0) return outcome ? `exit ${String(outcome.exitCode)} with no TAP results` : 'no TAP results';
  const fileLevel = parsed.results.find((result) => result.name === '');
  if (fileLevel) return `the test file did not run: ${fileLevel.error ?? 'no detail'}`;
  if (parsed.warnings.some((warning) => TRUNCATED_RE.test(warning))) return 'the output stopped before every result was written';
  return undefined;
}

/** Relative `*.test.js` files under `workDir`, sorted, skipping node_modules, .git and other denied names. */
export function discoverTestFiles(workDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, relative: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (deniedSegmentReason(entry.name, true)) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) found.push(rel);
    }
  };
  walk(workDir, '');
  return found.sort((a, b) => a.localeCompare(b));
}

export interface RunFilesPlan {
  readonly workRoot: string;
  readonly workDir: string;
  readonly files: readonly string[];
  readonly reruns: number;
  /** `<outDir>/<run index>/<file slug>.tap` (or `.infra.json`). */
  readonly outDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface RunFilesSummary {
  runs: number;
  files: number;
  executed: number;
  resumed: number;
  infraErrors: number;
}

function runFile(outDir: string, run: number, file: string, ext: string): string {
  return path.join(outDir, String(run), `${fileSlug(file)}${ext}`);
}

async function runOnce(plan: RunFilesPlan, file: string, run: number): Promise<void> {
  // Planning errors (a refused argument or cwd) are bugs and propagate; only the run itself is infra.
  const { invocation, cwd } = await planWorkCommand(plan.workRoot, { cmd: 'node', args: [...NODE_TEST_ARGS, file], cwd: plan.workDir });
  let reason: string | undefined;
  let stdout = '';
  try {
    const result = await runProcess(invocation, cwd, plan.timeoutMs, plan.signal);
    stdout = result.stdout;
    reason = infraReason(result, parseTap(stdout, run, { file }));
  } catch (error) {
    reason = `could not start: ${error instanceof Error ? error.message : String(error)}`;
  }
  // A shutdown is not an infra error: leave no record, so the run happens again on resume.
  if (plan.signal?.aborted) throw new Error('Aborted while running tests.');
  if (reason) atomicWriteJson(runFile(plan.outDir, run, file, INFRA_EXT), { run, file, reason });
  else atomicWriteFile(runFile(plan.outDir, run, file, TAP_EXT), stdout);
}

/**
 * Runs every file `reruns` times, one process per file per rerun. A (run, file) pair that already
 * has a record is skipped, so a run killed mid-step resumes and never exceeds `reruns` runs.
 */
export async function runTestFiles(plan: RunFilesPlan): Promise<RunFilesSummary> {
  let executed = 0;
  let resumed = 0;
  for (let run = 0; run < plan.reruns; run += 1) {
    for (const file of plan.files) {
      if (existsSync(runFile(plan.outDir, run, file, TAP_EXT)) || existsSync(runFile(plan.outDir, run, file, INFRA_EXT))) {
        resumed += 1;
        continue;
      }
      await runOnce(plan, file, run);
      executed += 1;
    }
  }
  return { runs: plan.reruns, files: plan.files.length, executed, resumed, infraErrors: collectRuns(plan.outDir).infraErrors.length };
}

export interface CollectedRuns {
  /** One parsed run per (run index, file) with trustworthy results. */
  runs: ParsedRun[];
  infraErrors: InfraError[];
}

function numberedDirs(outDir: string): number[] {
  if (!existsSync(outDir)) return [];
  return readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .sort((a, b) => a - b);
}

/** Reads the records `runTestFiles` wrote. Temp files left by a crash are ignored. */
export function collectRuns(outDir: string): CollectedRuns {
  const collected: CollectedRuns = { runs: [], infraErrors: [] };
  for (const run of numberedDirs(outDir)) {
    const dir = path.join(outDir, String(run));
    for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      if (name.endsWith(INFRA_EXT)) {
        const file = fileFromSlug(name.slice(0, -INFRA_EXT.length));
        const record = readJsonOr<{ reason?: unknown }>(path.join(dir, name), {});
        collected.infraErrors.push({ run, file, reason: typeof record.reason === 'string' ? record.reason : 'unreadable record' });
      } else if (name.endsWith(TAP_EXT)) {
        const file = fileFromSlug(name.slice(0, -TAP_EXT.length));
        const parsed = parseTap(readFileSync(path.join(dir, name), 'utf8'), run, { file });
        const reason = infraReason(undefined, parsed);
        if (reason) collected.infraErrors.push({ run, file, reason });
        else collected.runs.push(parsed);
      }
    }
  }
  return collected;
}
