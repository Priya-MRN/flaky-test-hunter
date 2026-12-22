import path from 'node:path';
import { PROJECT_ROOT, SandboxError } from '../sandbox.js';
import { defaultRunsDir, defaultWorkRoot } from './exec.js';

export interface NightToolOptions {
  /** Root of the disposable clones. Default: env `FTH_WORK_ROOT`, else `<project>/.nightshift-work`. */
  readonly workRoot?: string;
  /** Root of the run records. Default: env `FTH_RUNS_DIR`, else `<project>/runs`. */
  readonly runsDir?: string;
  /** The suite that is copied into the clone. Default: `<project>/sample-target`. */
  readonly sourceDir?: string;
  /** Timeout of one test-file run. Default 60 s. */
  readonly testTimeoutMs?: number;
}

export interface NightConfig {
  readonly workRoot: string;
  readonly runsDir: string;
  readonly sourceDir: string;
  readonly testTimeoutMs: number;
}

export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

/** Reads the options on every call, so env changes and test overrides apply. */
export function resolveNightConfig(options: NightToolOptions = {}): NightConfig {
  return {
    workRoot: path.resolve(options.workRoot ?? defaultWorkRoot()),
    runsDir: path.resolve(options.runsDir ?? defaultRunsDir()),
    sourceDir: path.resolve(options.sourceDir ?? path.join(PROJECT_ROOT, 'sample-target')),
    testTimeoutMs: options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
  };
}

/** Night and cycle ids become folder and branch names, so they are kept to a safe alphabet. */
export const ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
const ID_RE = new RegExp(ID_PATTERN);

export function checkId(kind: string, value: string): string {
  if (!ID_RE.test(value) || value.includes('..')) throw new SandboxError(`"${kind}" must match ${ID_PATTERN} without "..".`);
  return value;
}

/** The files of one night's run folder that the reports read and write. */
export interface RunDirFiles {
  readonly runDir: string;
  readonly ledgerFile: string;
  readonly historyFile: string;
  readonly shiftFile: string;
  readonly morningReport: string;
  readonly morningReportHtml: string;
  /** The reporter-agent's latest brief, shown in the morning report's "In 5 lines" section. */
  readonly briefFile: string;
  /** Whether that brief is the model's fallback, and which flaky files the check added to it. */
  readonly briefMetaFile: string;
  readonly cyclesDir: string;
}

export function runDirFiles(runDir: string): RunDirFiles {
  return {
    runDir,
    ledgerFile: path.join(runDir, 'ledger.jsonl'),
    historyFile: path.join(runDir, 'history.json'),
    shiftFile: path.join(runDir, 'shift.json'),
    morningReport: path.join(runDir, 'morning-report.md'),
    morningReportHtml: path.join(runDir, 'morning-report.html'),
    briefFile: path.join(runDir, 'morning-brief.md'),
    briefMetaFile: path.join(runDir, 'morning-brief.json'),
    cyclesDir: path.join(runDir, 'cycles'),
  };
}

export interface NightPaths extends RunDirFiles {
  readonly workDir: string;
  readonly workspaceFile: string;
}

export function nightPaths(config: NightConfig, nightId: string): NightPaths {
  const runDir = path.join(config.runsDir, checkId('nightId', nightId));
  return {
    ...runDirFiles(runDir),
    workDir: path.join(config.workRoot, nightId, 'sample-target'),
    workspaceFile: path.join(runDir, 'workspace.json'),
  };
}

export interface CyclePaths {
  readonly cycleDir: string;
  readonly tapDir: string;
  readonly verifyDir: string;
  readonly classificationFile: string;
  readonly reportFile: string;
  /** The triage answers (raw model text included), the decisions and the agreement of the cycle. */
  readonly diagnosisFile: string;
}

export function cyclePaths(config: NightConfig, nightId: string, cycleId: string): CyclePaths {
  const cycleDir = path.join(nightPaths(config, nightId).cyclesDir, checkId('cycleId', cycleId));
  return {
    cycleDir,
    tapDir: path.join(cycleDir, 'tap'),
    verifyDir: path.join(cycleDir, 'verify'),
    classificationFile: path.join(cycleDir, 'classification.json'),
    reportFile: path.join(cycleDir, 'report.md'),
    diagnosisFile: path.join(cycleDir, 'diagnosis.json'),
  };
}

/** Reversible, filesystem-safe name for a relative test file (`test/a.test.js` -> `test%2Fa.test.js`). */
export function fileSlug(file: string): string {
  return encodeURIComponent(file);
}

export function fileFromSlug(slug: string): string {
  return decodeURIComponent(slug);
}

/** Branch-name slug: `test/flaky-random.test.js` + `random` -> `flaky-random-random`. */
export function branchSlug(file: string, category: string): string {
  const base = file
    .replace(/^(?:tests?|spec|__tests__)\//, '')
    .replace(/(?:\.(?:test|spec))?\.[cm]?[jt]sx?$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  return `${trimDashes(base) || 'test'}-${category}`;
}

/** Drops leading and trailing dashes in one pass (a `-+$` regex is quadratic on long dash runs). */
export function trimDashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '-') start += 1;
  while (end > start && text[end - 1] === '-') end -= 1;
  return text.slice(start, end);
}

export function fixBranch(nightId: string, file: string, category: string): string {
  return `nightshift/${checkId('nightId', nightId)}/${branchSlug(file, category)}`;
}
