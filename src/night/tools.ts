import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tool, type JsonObject, type JsonValue, type ToolDefinition, type ToolRiskLevel } from '@future-agi/omega-core';
import {
  SandboxError,
  isInside,
  optionalInteger,
  requireString,
  resolveSandboxPath,
  sandboxAnnotations,
  toolResult,
} from '../sandbox.js';
import { classify, mergeHistory, suspectCategory, type History, type TestKind, type TestStats } from './classify.js';
import {
  agreementOf,
  decideCategory,
  itemForTest,
  parseDiagnosis,
  parseTriageAnswers,
  PLAN_SOURCES,
  triageAnswersOf,
  type CategoryDecision,
  type DiagnosisItem,
  type TriageAgreement,
  type TriageAnswer,
} from './diagnosis.js';
import { applyFixStrategy, FIX_CATEGORIES, type FixCategory, type StrategyContext } from './fix-strategies.js';
import { atomicWriteFile, atomicWriteJson, readJsonOr } from './fsx.js';
import { fixKeyFor, Ledger, type FixState, type LedgerEntry } from './ledger.js';
import { branchSlug, checkId, cyclePaths, fixBranch, ID_PATTERN, nightPaths, resolveNightConfig, type NightConfig, type NightToolOptions } from './paths.js';
import { renderReport, summarize, withMorningBrief, type CycleAgreement, type CycleInfraError, type ReportInput } from './report.js';
import { collectRuns, discoverTestFiles, runTestFiles, type InfraError } from './suite.js';
import { MAIN_BRANCH, baselineFileSha, branchExists, ensureCleanMain, git, prepareWorkspace, readCloneFile, readWorkspace } from './workspace.js';

export type { NightToolOptions } from './paths.js';

export const DEFAULT_RERUNS = 20;
export const MAX_RERUNS = 200;
const EXCERPT_ERROR_CHARS = 400;
// Short excerpts: the triage agent gets one test per call, and a small local model needs a small prompt.
const EXCERPT_SOURCE_LINES = 40;
const EXCERPT_SOURCE_CHARS = 1_500;
const RAW_ANSWER_CHARS = 2_000;
const FINAL_STATES: readonly FixState[] = ['verified', 'reverted', 'skipped'];
const TOOL_TIMEOUT_MS = 30 * 60_000;
const TEST_KINDS: readonly TestKind[] = ['stable', 'flaky', 'broken'];

/* ---------- input readers ---------- */

function idInput(input: JsonObject, key: 'nightId' | 'cycleId'): string {
  return checkId(key, requireString(input, key));
}

function rerunsInput(input: JsonObject): number {
  return optionalInteger(input, 'reruns', DEFAULT_RERUNS, 1, MAX_RERUNS);
}

const ID_SCHEMA = { type: 'string', pattern: ID_PATTERN } as const;
const RERUNS_SCHEMA = { type: 'integer', minimum: 1, maximum: MAX_RERUNS, description: `Runs per test file. Default ${DEFAULT_RERUNS}.` } as const;

function schema(properties: JsonObject, required: string[]): JsonObject {
  return { type: 'object', additionalProperties: false, required, properties };
}

/* ---------- shared helpers ---------- */

interface ToolSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly risk: ToolRiskLevel;
  readonly reason: string;
  readonly run: (config: NightConfig, input: JsonObject, signal?: AbortSignal) => Promise<JsonObject>;
}

/** Every night tool shares this shape: honest annotations, a fresh config per call, the evidence block. */
function nightTool(options: NightToolOptions, spec: ToolSpec): ToolDefinition {
  return tool({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    mutating: true,
    annotations: sandboxAnnotations({
      title: spec.title,
      readOnly: false,
      destructive: false,
      idempotent: true,
      risk: spec.risk,
      approval: 'never',
      reason: spec.reason,
      evidenceKinds: ['argument_keys', 'path'],
      timeoutMs: TOOL_TIMEOUT_MS,
    }),
    async execute(input, context) {
      const config = resolveNightConfig(options);
      return toolResult(spec.name, config.workRoot, await spec.run(config, input, context?.signal));
    },
  });
}

/** Reads modules the test imports, relative to the test file, without leaving the clone. */
function importReader(workDir: string, file: string): (specifier: string) => string | undefined {
  return (specifier) => {
    if (!specifier.startsWith('.')) return undefined;
    const absolute = path.resolve(workDir, path.dirname(file), specifier);
    if (!isInside(workDir, absolute) || !existsSync(absolute)) return undefined;
    return readFileSync(absolute, 'utf8');
  };
}

/** The test file plus the relative modules it imports, for the heuristic classifier. */
async function sourceWithImports(workDir: string, file: string): Promise<string> {
  const source = await readCloneFile(workDir, file);
  const read = importReader(workDir, file);
  const imports = [...source.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)].map((match) => read(match[1]) ?? '');
  return [source, ...imports].join('\n');
}

function ledgerFor(config: NightConfig, nightId: string): Ledger {
  return new Ledger(nightPaths(config, nightId).ledgerFile);
}

function entryIn(entries: readonly LedgerEntry[], fixKey: string, state: FixState): LedgerEntry | undefined {
  return entries.find((entry) => entry.fixKey === fixKey && entry.state === state);
}

function dataOf(entry: LedgerEntry | undefined): Record<string, unknown> {
  return typeof entry?.data === 'object' && entry.data !== null ? (entry.data as Record<string, unknown>) : {};
}

function stringField(data: Record<string, unknown>, key: string): string {
  const value = data[key];
  return typeof value === 'string' ? value : '';
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

interface Classification {
  cycleId: string;
  tests: TestStats[];
  infraErrors: InfraError[];
}

function readClassification(config: NightConfig, nightId: string, cycleId: string): Classification {
  const file = cyclePaths(config, nightId, cycleId).classificationFile;
  const saved = readJsonOr<Classification | undefined>(file, undefined);
  if (!saved) throw new Error(`Cycle "${cycleId}" has no classification; run classify_results first.`);
  return saved;
}

/* ---------- prepare_workspace ---------- */

async function prepare(config: NightConfig, input: JsonObject): Promise<JsonObject> {
  const { workDir, baseSha, created } = await prepareWorkspace(config, idInput(input, 'nightId'));
  return { workDir, baseSha, created };
}

/* ---------- run_suite ---------- */

async function testFilesInput(workDir: string, input: JsonObject): Promise<string[]> {
  const requested = input.files;
  if (requested === undefined) return discoverTestFiles(workDir);
  if (!Array.isArray(requested) || requested.length === 0 || !requested.every((item) => typeof item === 'string')) {
    throw new SandboxError('"files" must be a non-empty array of test file paths.');
  }
  const files: string[] = [];
  for (const file of requested as string[]) files.push((await resolveSandboxPath(workDir, file, { mustExist: true })).relative);
  return [...new Set(files)];
}

async function onBranch<T>(config: NightConfig, workDir: string, branch: string | undefined, body: () => Promise<T>): Promise<T> {
  await ensureCleanMain(config, workDir);
  if (branch === undefined) return body();
  await git(config, workDir, ['checkout', '-q', branch]);
  try {
    return await body();
  } finally {
    await git(config, workDir, ['checkout', '-q', '-f', MAIN_BRANCH]);
  }
}

async function runSuite(config: NightConfig, input: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
  const nightId = idInput(input, 'nightId');
  const cycleId = idInput(input, 'cycleId');
  const reruns = rerunsInput(input);
  const { workDir } = readWorkspace(config, nightId);
  let branch: string | undefined;
  if (input.branch !== undefined) {
    branch = requireString(input, 'branch');
    if (!branch.startsWith(`nightshift/${nightId}/`) || !(await branchExists(config, workDir, branch))) {
      throw new SandboxError(`"branch" must be an existing nightshift/${nightId}/... branch.`);
    }
  }
  const files = await testFilesInput(workDir, input);
  const tapDir = cyclePaths(config, nightId, cycleId).tapDir;
  const summary = await onBranch(config, workDir, branch, () =>
    runTestFiles({ workRoot: config.workRoot, workDir, files, reruns, outDir: tapDir, timeoutMs: config.testTimeoutMs, signal }),
  );
  return { ...summary, tapDir };
}

/* ---------- classify_results ---------- */

async function excerptFor(workDir: string, test: TestStats): Promise<JsonObject> {
  let source = '';
  try {
    source = (await readCloneFile(workDir, test.file)).split(/\r?\n/).slice(0, EXCERPT_SOURCE_LINES).join('\n');
  } catch {
    source = '';
  }
  return {
    id: test.id,
    file: test.file,
    kind: test.kind,
    failRate: test.failRate,
    error: clip(test.sampleError ?? '', EXCERPT_ERROR_CHARS),
    source: clip(source, EXCERPT_SOURCE_CHARS),
  };
}

async function classifyResults(config: NightConfig, input: JsonObject): Promise<JsonObject> {
  const nightId = idInput(input, 'nightId');
  const cycleId = idInput(input, 'cycleId');
  const { workDir } = readWorkspace(config, nightId);
  const paths = cyclePaths(config, nightId, cycleId);
  const { runs, infraErrors } = collectRuns(paths.tapDir);
  const { tests } = classify(runs);
  const historyFile = nightPaths(config, nightId).historyFile;
  atomicWriteJson(historyFile, mergeHistory(readJsonOr<History | undefined>(historyFile, undefined), { tests }, cycleId));
  const classification: Classification = { cycleId, tests, infraErrors };
  atomicWriteJson(paths.classificationFile, classification);
  const ids = (kind: TestStats['kind']) => tests.filter((test) => test.kind === kind).map((test) => test.id);
  const needsLook = tests.filter((test) => test.kind !== 'stable');
  const excerpts: JsonValue[] = [];
  for (const test of needsLook) excerpts.push(await excerptFor(workDir, test));
  return {
    tests: tests.length,
    runs: runs.length,
    stable: ids('stable').length,
    flaky: ids('flaky'),
    broken: ids('broken'),
    infraErrors: infraErrors.length,
    excerpts,
    classificationFile: paths.classificationFile,
  };
}

/* ---------- plan_fixes ---------- */

interface DiagnosisInput {
  items: DiagnosisItem[];
  /** The per-test answers as the model gave them (empty for a free-text diagnosis). */
  answers: TriageAnswer[];
}

/** `diagnosis` is the per-test `{test, answer}` list of the diagnose step, or one free text (parsed leniently). */
function diagnosisInput(input: JsonObject): DiagnosisInput {
  const value = input.diagnosis;
  if (typeof value === 'string') return { items: parseDiagnosis(value), answers: [] };
  if (!Array.isArray(value)) throw new SandboxError('"diagnosis" must be a string or a list of {test, answer}.');
  const answers = triageAnswersOf(value);
  return { items: parseTriageAnswers(answers), answers };
}

function answerFor(answers: readonly TriageAnswer[], test: TestStats): string | undefined {
  return answers.find((answer) => answer.test === test.id)?.answer;
}

async function planFixes(config: NightConfig, input: JsonObject): Promise<JsonObject> {
  const nightId = idInput(input, 'nightId');
  const cycleId = idInput(input, 'cycleId');
  const { items, answers } = diagnosisInput(input);
  const { workDir } = readWorkspace(config, nightId);
  await ensureCleanMain(config, workDir);
  const ledger = ledgerFor(config, nightId);
  const plans: JsonValue[] = [];
  const planned = new Set<string>();
  const decisions: CategoryDecision[] = [];
  const diagnosed: JsonValue[] = [];
  let dropped = 0;
  for (const test of readClassification(config, nightId, cycleId).tests) {
    if (test.kind === 'stable' || test.file === '' || planned.has(test.file)) continue;
    planned.add(test.file);
    const item = itemForTest(items, test);
    // The rules: a test that fails every run points at the code, not the test (never auto-fixed); else the heuristics.
    const heuristic: FixCategory =
      test.kind === 'broken' ? 'real-bug' : suspectCategory(test.sampleError ?? '', await sourceWithImports(workDir, test.file), { kind: test.kind });
    let decision = decideCategory(item?.category, heuristic);
    if (test.kind === 'broken' && decision.category !== 'real-bug') decision = { ...decision, category: 'real-bug' };
    decisions.push(decision);
    const { category, source } = decision;
    const answer = answerFor(answers, test);
    diagnosed.push({ test: test.id, file: test.file, ...decision, ...(answer === undefined ? {} : { answer: clip(answer, RAW_ANSWER_CHARS) }) } as JsonObject);
    const fixKey = fixKeyFor(test.file, category, await baselineFileSha(workDir, test.file));
    const latest = ledger.get(fixKey);
    if (latest && FINAL_STATES.includes(latest.state)) {
      dropped += 1;
      continue;
    }
    ledger.record(fixKey, 'planned', {
      test: test.id,
      file: test.file,
      category,
      source,
      ...(decision.modelCategory ? { modelCategory: decision.modelCategory } : {}),
      heuristicCategory: decision.heuristicCategory,
      kind: test.kind,
      cycleId,
      ...(item?.evidence ? { evidence: clip(item.evidence, EXCERPT_ERROR_CHARS) } : {}),
    });
    plans.push({ test: test.id, file: test.file, category, fixKey, source });
  }
  const agreement = agreementOf(decisions);
  atomicWriteJson(cyclePaths(config, nightId, cycleId).diagnosisFile, { cycleId, agreement, tests: diagnosed });
  return { plans, dropped, modelItems: items.length, agreement: { ...agreement } };
}

function readAgreement(config: NightConfig, nightId: string, cycleId: string): CycleAgreement[] {
  const saved = readJsonOr<{ agreement?: TriageAgreement } | undefined>(cyclePaths(config, nightId, cycleId).diagnosisFile, undefined);
  return saved?.agreement ? [{ cycleId, ...saved.agreement }] : [];
}

function readTextOr(file: string, fallback: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8') : fallback;
}

/* ---------- apply_fix ---------- */

interface FixPlan {
  test: string;
  file: string;
  category: FixCategory;
  fixKey: string;
}

function plansInput(input: JsonObject): FixPlan[] {
  const value = input.plans;
  if (!Array.isArray(value)) throw new SandboxError('"plans" must be an array.');
  return value.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SandboxError(`plans[${index}] must be an object.`);
    const plan = raw as JsonObject;
    const category = requireString(plan, 'category') as FixCategory;
    if (!FIX_CATEGORIES.includes(category)) throw new SandboxError(`plans[${index}].category is not a known category.`);
    return { test: requireString(plan, 'test'), file: requireString(plan, 'file'), category, fixKey: requireString(plan, 'fixKey') };
  });
}

async function commitFix(config: NightConfig, workDir: string, plan: FixPlan, branch: string, newText: string, explanation: string): Promise<string> {
  await git(config, workDir, ['switch', '-q', '-c', branch, MAIN_BRANCH]);
  try {
    const target = await resolveSandboxPath(workDir, plan.file, { mustExist: true, forWrite: true });
    atomicWriteFile(target.absolute, newText);
    await git(config, workDir, ['add', '--', target.relative]);
    await git(config, workDir, ['commit', '-q', '-m', `Fix flaky ${plan.file} (${plan.category})`, '-m', explanation, '-m', `Fix-Key: ${plan.fixKey}`]);
    return await git(config, workDir, ['rev-parse', 'HEAD']);
  } finally {
    await git(config, workDir, ['checkout', '-q', '-f', MAIN_BRANCH]);
  }
}

/** Applies one plan; every early return is what makes a second call after a crash a no-op. */
async function applyOne(config: NightConfig, nightId: string, workDir: string, ledger: Ledger, plan: FixPlan): Promise<JsonObject> {
  const base = { fixKey: plan.fixKey, file: plan.file, category: plan.category };
  if (fixKeyFor(plan.file, plan.category, await baselineFileSha(workDir, plan.file)) !== plan.fixKey) {
    return { ...base, status: 'invalid', reason: 'fixKey does not match this file and category at the baseline.' };
  }
  const entries = ledger.all();
  const applied = entryIn(entries, plan.fixKey, 'applied');
  if (applied) return { ...base, status: 'already-applied', branch: stringField(dataOf(applied), 'branch'), commit: stringField(dataOf(applied), 'commit') };
  const latest = ledger.get(plan.fixKey);
  if (latest && FINAL_STATES.includes(latest.state)) return { ...base, status: latest.state };

  const branch = fixBranch(nightId, plan.file, plan.category);
  if (await branchExists(config, workDir, branch)) {
    // A crash after the commit but before the ledger write: adopt the commit instead of redoing it.
    const commit = await git(config, workDir, ['log', `refs/heads/${branch}`, '-n', '1', '--format=%H', '--fixed-strings', `--grep=Fix-Key: ${plan.fixKey}`]);
    if (commit !== '') {
      ledger.record(plan.fixKey, 'applied', { ...base, branch, commit, recovered: true });
      return { ...base, status: 'already-applied', branch, commit };
    }
    await git(config, workDir, ['branch', '-q', '-D', branch]);
  }

  const kind = stringField(dataOf(entryIn(entries, plan.fixKey, 'planned')), 'kind');
  const context: StrategyContext = {
    file: plan.file,
    readImport: importReader(workDir, plan.file),
    ...(TEST_KINDS.includes(kind as TestKind) ? { kind: kind as TestKind } : {}),
  };
  const fix = applyFixStrategy(plan.category, await readCloneFile(workDir, plan.file), context);
  if (!fix.changed || plan.category === 'real-bug' || plan.category === 'unknown') {
    ledger.record(plan.fixKey, 'skipped', { ...base, reason: fix.explanation });
    return { ...base, status: 'skipped', reason: clip(fix.explanation, 300) };
  }
  const commit = await commitFix(config, workDir, plan, branch, fix.newText, fix.explanation);
  ledger.record(plan.fixKey, 'applied', { ...base, branch, commit, explanation: fix.explanation });
  return { ...base, status: 'applied', branch, commit };
}

async function applyFix(config: NightConfig, input: JsonObject): Promise<JsonObject> {
  const nightId = idInput(input, 'nightId');
  const plans = plansInput(input);
  const { workDir } = readWorkspace(config, nightId);
  const ledger = ledgerFor(config, nightId);
  await ensureCleanMain(config, workDir);
  const results: JsonValue[] = [];
  try {
    for (const plan of plans) results.push(await applyOne(config, nightId, workDir, ledger, plan));
  } finally {
    await git(config, workDir, ['checkout', '-q', '-f', MAIN_BRANCH]);
  }
  return { results };
}

/* ---------- verify_fix ---------- */

async function verifyOne(config: NightConfig, workDir: string, ledger: Ledger, applied: LedgerEntry, verifyDir: string, reruns: number, signal?: AbortSignal): Promise<JsonObject> {
  const data = dataOf(applied);
  const file = stringField(data, 'file');
  const branch = stringField(data, 'branch');
  const base = { fixKey: applied.fixKey, file, branch };
  if (!(await branchExists(config, workDir, branch))) {
    // Deleted by a verify that crashed before writing its verdict, or by hand.
    ledger.record(applied.fixKey, 'reverted', { ...base, reason: 'fix branch is missing' });
    return { ...base, verdict: 'reverted', fails: 0, runs: 0, infraErrors: 0 };
  }
  const outDir = path.join(verifyDir, branchSlug(file, stringField(data, 'category')));
  await onBranch(config, workDir, branch, () =>
    runTestFiles({ workRoot: config.workRoot, workDir, files: [file], reruns, outDir, timeoutMs: config.testTimeoutMs, signal }),
  );
  const { runs, infraErrors } = collectRuns(outDir);
  const fails = runs.filter((run) => run.results.some((result) => !result.ok && !result.directive)).length;
  const counts = { fails, runs: runs.length, infraErrors: infraErrors.length };
  if (fails > 0) {
    await git(config, workDir, ['branch', '-q', '-D', branch]);
    ledger.record(applied.fixKey, 'reverted', { ...base, ...counts });
    return { ...base, ...counts, verdict: 'reverted' };
  }
  if (runs.length < reruns) return { ...base, ...counts, verdict: 'inconclusive' };
  ledger.record(applied.fixKey, 'verified', { ...base, ...counts });
  return { ...base, ...counts, verdict: 'verified' };
}

async function verifyFix(config: NightConfig, input: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
  const nightId = idInput(input, 'nightId');
  const cycleId = idInput(input, 'cycleId');
  const reruns = rerunsInput(input);
  const { workDir } = readWorkspace(config, nightId);
  const ledger = ledgerFor(config, nightId);
  const entries = ledger.all();
  const pending = [...new Set(entries.map((entry) => entry.fixKey))].filter((fixKey) => ledger.get(fixKey)?.state === 'applied');
  const verifyDir = cyclePaths(config, nightId, cycleId).verifyDir;
  const results: JsonValue[] = [];
  try {
    for (const fixKey of pending) {
      const applied = entryIn(entries, fixKey, 'applied');
      if (applied) results.push(await verifyOne(config, workDir, ledger, applied, verifyDir, reruns, signal));
    }
  } finally {
    await git(config, workDir, ['checkout', '-q', '-f', MAIN_BRANCH]);
  }
  return { results };
}

/* ---------- write_report ---------- */

function nightInfraErrors(cyclesDir: string): CycleInfraError[] {
  if (!existsSync(cyclesDir)) return [];
  return readdirSync(cyclesDir)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((cycleId) => {
      const saved = readJsonOr<Partial<Classification>>(path.join(cyclesDir, cycleId, 'classification.json'), {});
      return (saved.infraErrors ?? []).map((error) => ({ ...error, cycleId }));
    });
}

async function writeReport(config: NightConfig, input: JsonObject): Promise<JsonObject> {
  const nightId = idInput(input, 'nightId');
  const cycleId = idInput(input, 'cycleId');
  const night = nightPaths(config, nightId);
  const cycle = cyclePaths(config, nightId, cycleId);
  const ledger = ledgerFor(config, nightId).all();
  const classification = readClassification(config, nightId, cycleId);
  const history = readJsonOr<History>(night.historyFile, { cycles: [], tests: {} });

  const cycleInput: ReportInput = {
    title: `Cycle ${cycleId} report: night ${nightId}`,
    cycles: [cycleId],
    tests: classification.tests,
    ledger,
    infraErrors: classification.infraErrors.map((error) => ({ ...error, cycleId })),
    agreement: readAgreement(config, nightId, cycleId),
  };
  const nightInput: ReportInput = {
    title: `Morning report: night ${nightId}`,
    cycles: history.cycles,
    tests: Object.values(history.tests).sort((a, b) => a.id.localeCompare(b.id)),
    ledger,
    infraErrors: nightInfraErrors(night.cyclesDir),
    agreement: history.cycles.flatMap((id) => readAgreement(config, nightId, id)),
  };
  atomicWriteFile(cycle.reportFile, renderReport(cycleInput));
  // The last brief stays on top until the reporter-agent writes the next one (see runner.ts).
  atomicWriteFile(night.morningReport, withMorningBrief(renderReport(nightInput), readTextOr(night.briefFile, '')));
  return { reportPath: night.morningReport, cycleReportPath: cycle.reportFile, summary: summarize(nightInput) };
}

/* ---------- tool definitions ---------- */

const RUN_REASON = 'Works only in the disposable clone under the work root and the night run folder; fixes go on nightshift/* branches, never main.';

/** The seven workflow tools. `options` makes the work root, runs dir and source suite injectable (tests). */
export function createNightTools(options: NightToolOptions = {}): ToolDefinition[] {
  const nightOnly = schema({ nightId: ID_SCHEMA }, ['nightId']);
  const cycle = { nightId: ID_SCHEMA, cycleId: ID_SCHEMA };
  return [
    nightTool(options, {
      name: 'prepare_workspace',
      title: 'Prepare Workspace',
      description: 'Create (first call) or verify the disposable git clone of the sample suite for a night. Returns {workDir, baseSha}.',
      inputSchema: nightOnly,
      risk: 'low',
      reason: RUN_REASON,
      run: prepare,
    }),
    nightTool(options, {
      name: 'run_suite',
      title: 'Run Suite',
      description: 'Run each test file `reruns` times, one process per file per run, saving TAP files. Resumes: files already recorded are skipped.',
      inputSchema: schema(
        {
          ...cycle,
          reruns: RERUNS_SCHEMA,
          branch: { type: 'string', pattern: '^nightshift/[A-Za-z0-9._/-]+$' },
          files: { type: 'array', minItems: 1, items: { type: 'string', pattern: '^[^\\0]+$' } },
        },
        ['nightId', 'cycleId'],
      ),
      risk: 'low',
      reason: RUN_REASON,
      run: runSuite,
    }),
    nightTool(options, {
      name: 'classify_results',
      title: 'Classify Results',
      description: 'Classify the cycle\'s runs into stable, flaky and broken tests, merge the night history, and return short excerpts for diagnosis.',
      inputSchema: schema(cycle, ['nightId', 'cycleId']),
      risk: 'low',
      reason: RUN_REASON,
      run: classifyResults,
    }),
    nightTool(options, {
      name: 'plan_fixes',
      title: 'Plan Fixes',
      description:
        'Turn the diagnosis (the per-test [{test, answer}] list of the triage agent, or free text with [{test, category, evidence, fix}]) into fix plans with stable fix keys. ' +
        'The model category is used when it agrees with the rules (or the rules say unknown); otherwise the rules win and both are recorded.',
      inputSchema: schema(
        {
          ...cycle,
          diagnosis: {
            anyOf: [
              { type: 'string', maxLength: 200_000 },
              { type: 'array', maxItems: 500, items: { type: 'object', properties: { test: { type: 'string' }, answer: { type: 'string', maxLength: 20_000 } } } },
            ],
          },
        },
        ['nightId', 'cycleId', 'diagnosis'],
      ),
      risk: 'low',
      reason: RUN_REASON,
      run: planFixes,
    }),
    nightTool(options, {
      name: 'apply_fix',
      title: 'Apply Fix',
      description: 'Apply each plan\'s deterministic test-file fix on its own nightshift/<night>/<slug> branch, one commit with a Fix-Key trailer. Safe to repeat.',
      inputSchema: schema(
        {
          nightId: ID_SCHEMA,
          plans: {
            type: 'array',
            items: schema(
              {
                test: { type: 'string' },
                file: { type: 'string' },
                category: { type: 'string', enum: [...FIX_CATEGORIES] },
                fixKey: { type: 'string' },
                source: { type: 'string', enum: [...PLAN_SOURCES] },
              },
              ['test', 'file', 'category', 'fixKey'],
            ),
          },
        },
        ['nightId', 'plans'],
      ),
      risk: 'medium',
      reason: RUN_REASON,
      run: applyFix,
    }),
    nightTool(options, {
      name: 'verify_fix',
      title: 'Verify Fix',
      description: 'Rerun each applied fix\'s test file on its branch; 0 fails marks it verified, otherwise the branch is deleted and the fix reverted.',
      inputSchema: schema({ ...cycle, reruns: RERUNS_SCHEMA }, ['nightId', 'cycleId']),
      risk: 'medium',
      reason: RUN_REASON,
      run: verifyFix,
    }),
    nightTool(options, {
      name: 'write_report',
      title: 'Write Report',
      description: 'Write the cycle report and rebuild the morning report from the history and the ledger. Returns paths and a short summary.',
      inputSchema: schema(cycle, ['nightId', 'cycleId']),
      risk: 'low',
      reason: RUN_REASON,
      run: writeReport,
    }),
  ];
}
