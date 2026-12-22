import type { TestStats } from './classify.js';
import { agreementSentence, type TriageAgreement } from './diagnosis.js';
import type { LedgerEntry } from './ledger.js';
import type { InfraError } from './suite.js';

/** What the ledger says about the fix for one test file. */
export interface FixView {
  fixKey: string;
  file: string;
  category: string;
  source: string;
  state: string;
  branch?: string;
  note?: string;
  /** The cycle that planned it. */
  cycleId?: string;
  /** The triage agent's category, when the rules overruled it. */
  modelCategory?: string;
  /** Fails and reruns of the verification (verified or reverted). */
  fails?: number;
  runs?: number;
}

export interface CycleInfraError extends InfraError {
  cycleId: string;
}

/** Shift timing from `shift.json`; every part is optional, and an unknown part is left out of the report. */
export interface ShiftTiming {
  startedAt?: string;
  deadline?: string;
  /** When the shift ended (written by the driver as it finishes). */
  endedAt?: string;
  /** The time the report is written, for a shift still running. */
  now?: string;
  /** True once the shift is over (`phase: done`, or an end time). */
  over?: boolean;
}

export type CycleState = 'succeeded' | 'failed' | 'waiting' | 'running';

/** How a cycle ended, from its saved checkpoint. `running` is the cycle writing this report. */
export interface CycleRecord {
  cycleId: string;
  state: CycleState;
}

/** The reporter-agent's brief, as checked by {@link completeBrief}. */
export interface BriefInfo {
  text: string;
  /** True when the model did not answer and the brief is the computed summary. */
  fallback?: boolean;
  /** Flaky files the model left out and the check added. */
  missed?: readonly string[];
}

export interface ReportInput {
  title: string;
  /** The report's `#` heading; default {@link MORNING_HEADING}. */
  heading?: string;
  nightId?: string;
  /** Cycles the numbers cover. */
  cycles: readonly string[];
  tests: readonly TestStats[];
  ledger: readonly LedgerEntry[];
  infraErrors: readonly CycleInfraError[];
  /** Per cycle: how often the triage agent agreed with the rules. */
  agreement?: readonly CycleAgreement[];
  shift?: ShiftTiming;
  /** Per cycle: how it ended. Absent when unknown. */
  cycleOutcomes?: readonly CycleRecord[];
  brief?: BriefInfo;
}

export interface CycleAgreement extends TriageAgreement {
  cycleId: string;
}

export const SUMMARY_MAX_CHARS = 600;
export const MORNING_BRIEF_HEADING = '## Morning brief (reporter-agent)';
const MORNING_BRIEF_END = '\n\n---\n\n';
const ASSERTION_MAX_CHARS = 300;
const LIST_MAX = 5;

function record(data: unknown): Record<string, unknown> {
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Latest state per fix key, joined with what was planned and done for it. */
export function fixViews(entries: readonly LedgerEntry[]): FixView[] {
  const views = new Map<string, FixView>();
  for (const entry of entries) {
    const data = record(entry.data);
    const previous = views.get(entry.fixKey);
    const view: FixView = previous ?? {
      fixKey: entry.fixKey,
      file: text(data.file) ?? '',
      category: text(data.category) ?? '',
      source: text(data.source) ?? 'heuristic',
      state: entry.state,
    };
    view.state = entry.state;
    view.file ||= text(data.file) ?? '';
    view.category ||= text(data.category) ?? '';
    if (entry.state === 'planned') {
      view.source = text(data.source) ?? view.source;
      view.cycleId = text(data.cycleId) ?? view.cycleId;
      view.modelCategory = text(data.modelCategory) ?? view.modelCategory;
    }
    if (entry.state === 'verified' || entry.state === 'reverted') {
      view.fails = count(data.fails) ?? view.fails;
      view.runs = count(data.runs) ?? view.runs;
    }
    view.branch = text(data.branch) ?? view.branch;
    view.note = text(data.reason) ?? text(data.explanation) ?? view.note;
    views.set(entry.fixKey, view);
  }
  return [...views.values()];
}

function percent(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** The failing assertion's first lines, short enough for a list item. */
export function assertionOf(error: string | undefined): string {
  const lines = (error ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const joined = lines.slice(0, 3).join(' / ');
  return joined.length > ASSERTION_MAX_CHARS ? `${joined.slice(0, ASSERTION_MAX_CHARS - 1)}…` : joined || 'no error message';
}

/** The fix to show for a test: a verified one first (later attempts must not hide it), else the latest; plus the rest. */
function fixesFor(views: readonly FixView[], test: TestStats): { fix?: FixView; others: FixView[] } {
  const matching = views.filter((view) => view.file === test.file);
  const fix = matching.find((view) => view.state === 'verified');
  if (!fix) return { fix: matching.at(-1), others: matching.slice(0, -1) };
  return { fix, others: matching.filter((view) => view !== fix) };
}

/**
 * The report with the morning brief at the top, under {@link MORNING_BRIEF_HEADING}. A brief already at the top is
 * replaced, so this can run on every rewrite; an empty brief only removes the old one. The morning report itself now
 * carries the brief in its "In 5 lines" section; this stays for reports in the older layout.
 */
export function withMorningBrief(report: string, brief: string | undefined): string {
  let body = report;
  if (body.startsWith(MORNING_BRIEF_HEADING)) {
    const end = body.indexOf(MORNING_BRIEF_END);
    body = end < 0 ? '' : body.slice(end + MORNING_BRIEF_END.length);
  }
  const text = (brief ?? '').trim().replaceAll(MORNING_BRIEF_END, '\n\n');
  return text === '' ? body : `${MORNING_BRIEF_HEADING}\n\n${text}${MORNING_BRIEF_END}${body}`;
}

/** The files of the flaky tests, once each, sorted (the test id stands in when the file is unknown). */
export function flakyFilesOf(tests: readonly TestStats[]): string[] {
  const files = tests.filter((test) => test.kind === 'flaky').map((test) => test.file || test.id);
  return [...new Set(files)].sort((a, b) => a.localeCompare(b));
}

/** The flaky files a brief does not name, once each, sorted. Matching is by file path. */
export function missingFiles(brief: string, flakyFiles: readonly string[]): string[] {
  return [...new Set(flakyFiles)].filter((file) => file !== '' && !brief.includes(file)).sort((a, b) => a.localeCompare(b));
}

/**
 * The brief, plus one line naming the flaky files it leaves out (a small model drops items). Unchanged when it names
 * every file. Matching is by file path.
 */
export function completeBrief(brief: string, flakyFiles: readonly string[]): string {
  const missing = missingFiles(brief, flakyFiles);
  if (missing.length === 0) return brief;
  const line = `Also flaky (missed by the reporter-agent, added by the check): ${missing.join(', ')}.`;
  const text = brief.trimEnd();
  return text === '' ? line : `${text}\n${line}`;
}

/** A plain one-paragraph summary, at most {@link SUMMARY_MAX_CHARS} characters. */
export function summarize(input: ReportInput): string {
  const views = fixViews(input.ledger);
  const state = (name: string) => views.filter((view) => view.state === name).length;
  const flaky = input.tests.filter((test) => test.kind === 'flaky').map((test) => `${test.file} ${percent(test.failRate)}`);
  const broken = [...new Set(input.tests.filter((test) => test.kind === 'broken').map((test) => test.file))];
  const summary =
    `${input.title}: ${input.tests.length} tests over ${input.cycles.length} cycle(s). ` +
    `Flaky: ${flaky.join(', ') || 'none'}. Needs a human (real bug): ${broken.join(', ') || 'none'}. ` +
    `Fixes: ${state('verified')} verified, ${state('reverted')} reverted, ${state('applied')} awaiting verification, ${state('skipped')} skipped. ` +
    `Infrastructure errors: ${input.infraErrors.length}.` +
    (input.agreement?.length ? ` Latest cycle: ${agreementSentence(input.agreement.at(-1) as CycleAgreement)}.` : '');
  return summary.length > SUMMARY_MAX_CHARS ? `${summary.slice(0, SUMMARY_MAX_CHARS - 1)}…` : summary;
}

/* ---------- the morning report model ---------- */

/** A piece of a line: plain text, or a code value (a file, branch or command). */
export type Span = string | { readonly code: string };
export type Line = readonly Span[];

/** One item of "Needs you": what it is, then the exact next steps. */
export interface NeedItem {
  readonly title: Line;
  readonly steps: readonly Line[];
}

export interface FlakyRow {
  readonly test: string;
  readonly rate: string;
  readonly cause: string;
  readonly diagnosedBy: string;
  readonly branch?: string;
  readonly result: string;
}

/** Everything the morning report says, computed from the data; both renderers draw only from this. */
export interface MorningReportModel {
  readonly heading: string;
  /** Night, times, duration, cycles and test runs; unknown parts left out. */
  readonly facts: string;
  readonly verdict: string;
  readonly needsYou: readonly NeedItem[];
  /** Empty when nothing went wrong. */
  readonly wentWrong: readonly Line[];
  readonly flaky: readonly FlakyRow[];
  readonly numbers: ReadonlyArray<readonly [string, string]>;
  readonly brief?: { readonly label: string; readonly lines: readonly string[] };
  readonly signOff: readonly Line[];
}

export const MORNING_HEADING = '☀️ Good morning. Here is what the night crew did.';
export const NOTHING_WENT_WRONG = 'Nothing went wrong tonight.';
export const NONE = 'None.';

/** The sections, in their fixed order. */
export const SECTIONS = [
  { id: 'needsYou', title: '🧑‍🔧 Needs you (do these first)' },
  { id: 'wentWrong', title: '⚠️ What went wrong (honest)' },
  { id: 'flaky', title: '🧪 Flaky tests' },
  { id: 'numbers', title: '📊 Overnight in numbers' },
  { id: 'brief', title: '🤖 In 5 lines (reporter-agent, local model)' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];

const CREW_NAMES = 'workspace-keeper, rerunner, classifier, triage-agent, fix-planner, fixer, report-writer, reporter-agent';

function plural(n: number, word: string): string {
  return n === 1 ? `1 ${word}` : `${n} ${word}s`;
}

/** "a, b and c", with at most {@link LIST_MAX} named. */
function listed(items: readonly string[]): string {
  const shown = items.slice(0, LIST_MAX);
  const rest = items.length - shown.length;
  const names = rest > 0 ? [...shown, `${rest} more`] : shown;
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function cycleNumber(id: string): number {
  const match = /^c(\d+)$/.exec(id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function byCycle(a: string, b: string): number {
  return cycleNumber(a) - cycleNumber(b) || a.localeCompare(b);
}

/** "c1 to c30" (or the one id); never every id. */
export function cycleRange(ids: readonly string[]): string {
  const sorted = [...new Set(ids)].sort(byCycle);
  if (sorted.length <= 1) return sorted.join('');
  return `${sorted[0]} to ${sorted.at(-1)}`;
}

function timeOf(iso: string | undefined): Date | undefined {
  const date = iso === undefined ? undefined : new Date(iso);
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}

/** `HH:MM UTC`. */
export function utcTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} h ${minutes % 60} m` : `${minutes} m`;
}

function timingParts(shift: ShiftTiming | undefined): string[] {
  const start = timeOf(shift?.startedAt);
  if (!shift || !start) return [];
  const ended = timeOf(shift.endedAt);
  const now = shift.over ? undefined : timeOf(shift.now);
  const end = ended ?? now;
  const deadline = timeOf(shift.deadline);
  const parts: string[] = [];
  if (end) {
    const still = ended ? '' : ' (still running)';
    parts.push(`${utcTime(start)} to ${utcTime(end)}${still}`, duration(end.getTime() - start.getTime()));
  } else {
    parts.push(`from ${utcTime(start)}`);
  }
  if (deadline && !ended) parts.push(`deadline ${utcTime(deadline)}`);
  return parts;
}

function allCycles(input: ReportInput): string[] {
  return [...new Set([...input.cycles, ...(input.cycleOutcomes ?? []).map((cycle) => cycle.cycleId)])];
}

function totalRuns(tests: readonly TestStats[]): number {
  return tests.reduce((sum, test) => sum + test.runs, 0);
}

function factsOf(input: ReportInput): string {
  const cycles = allCycles(input);
  const range = cycleRange(cycles);
  const cyclePart = cycles.length > 1 ? `${plural(cycles.length, 'cycle')} (${range})` : plural(cycles.length, 'cycle');
  const parts = [
    ...(input.nightId ? [`Night ${input.nightId}`] : []),
    ...timingParts(input.shift),
    cyclePart,
    `${totalRuns(input.tests)} test runs`,
  ];
  return parts.join(' · ');
}

/** Per test: the fix shown, the other attempts, and whether it is fixed. */
interface TestFixes {
  readonly test: TestStats;
  readonly fix?: FixView;
  readonly others: readonly FixView[];
}

interface Facts {
  readonly input: ReportInput;
  readonly views: readonly FixView[];
  readonly flaky: readonly TestFixes[];
  readonly broken: readonly TestFixes[];
}

function factsFrom(input: ReportInput): Facts {
  const views = fixViews(input.ledger);
  const withFixes = (kind: TestStats['kind']) =>
    input.tests.filter((test) => test.kind === kind).map((test) => ({ test, ...fixesFor(views, test) }));
  return { input, views, flaky: withFixes('flaky'), broken: withFixes('broken') };
}

function isFixed(entry: TestFixes): boolean {
  return entry.fix?.state === 'verified';
}

function verdictOf(facts: Facts): string {
  if (facts.input.tests.length === 0) return 'No test results yet.';
  const fixed = facts.flaky.filter(isFixed).length;
  const open = facts.flaky.length - fixed;
  const bugs = facts.broken.length;
  const need = [...(bugs > 0 ? [plural(bugs, 'real bug')] : []), ...(open > 0 ? [plural(open, 'flaky test')] : [])];
  const verb = bugs + open === 1 ? 'needs' : 'need';
  const needText = need.length > 0 ? `${need.join(' and ')} ${verb} you` : 'nothing needs you';
  if (fixed > 0) return `${plural(fixed, 'flaky test')} fixed and verified, ${needText}.`;
  if (need.length === 0) return `All ${plural(facts.input.tests.length, 'test')} stable, nothing needs you.`;
  return `${needText[0].toUpperCase()}${needText.slice(1)}.`;
}

/* ---------- plain-word results ---------- */

function reruns(view: FixView): string {
  return view.runs === undefined ? '' : ` (${view.fails ?? 0}/${view.runs})`;
}

/** "Fixed and verified (0/20)", "Skipped: labelled real-bug", "Reverted: still flaky (3/20)". */
function stateWords(view: FixView | undefined): string {
  switch (view?.state) {
    case undefined:
      return 'No fix planned';
    case 'verified':
      return `Fixed and verified${reruns(view)}`;
    case 'reverted':
      return `Reverted: still flaky${reruns(view)}`;
    case 'skipped':
      return view.category === 'real-bug' ? 'Skipped: labelled real-bug' : 'Skipped';
    case 'applied':
      return 'Applied, not verified yet';
    default:
      return 'Planned, not applied yet';
  }
}

function resultOf(entry: TestFixes): string {
  const tried = entry.others.map((view) => `${view.category || 'not planned'} (${stateWords(view).toLowerCase()})`);
  const main = stateWords(entry.fix);
  return tried.length > 0 ? `${main}. Also tried: ${tried.join(', ')}` : main;
}

function diagnosedBy(view: FixView | undefined): string {
  if (!view) return '-';
  if (view.source === 'model') return 'model';
  if (view.source === 'model+heuristic-disagree') return view.modelCategory ? `rules (model said ${view.modelCategory})` : 'rules (model disagreed)';
  return 'rules';
}

function flakyRows(facts: Facts): FlakyRow[] {
  return facts.flaky.map((entry) => ({
    test: entry.test.id,
    rate: `${percent(entry.test.failRate)} (${entry.test.fails}/${entry.test.runs})`,
    cause: entry.fix?.category || 'not diagnosed',
    diagnosedBy: diagnosedBy(entry.fix),
    ...(entry.fix?.branch ? { branch: entry.fix.branch } : {}),
    result: resultOf(entry),
  }));
}

/* ---------- needs you ---------- */

const HINT_RE = /Look at (\S+:\d+)(?: `([^`]*)`)?(?: \(in ([^)]+)\))?/;

function hintSteps(note: string | undefined): Line[] {
  const match = HINT_RE.exec(note ?? '');
  if (!match) return [['No source hint was found; start from the failing assertion.']];
  const [, location, snippet, fn] = match;
  const where: Span[] = ['Look at ', { code: location }];
  if (fn) where.push(` in ${fn}`);
  if (snippet) where.push(': ', { code: snippet });
  return [where];
}

function bugItem(entry: TestFixes): NeedItem {
  const { test } = entry;
  const latest = entry.fix?.state === 'skipped' ? entry.fix : entry.others.find((view) => view.category === 'real-bug');
  return {
    title: ['Real bug: ', { code: test.id }],
    steps: [
      [`Fails ${test.fails}/${test.runs} runs: `, { code: assertionOf(test.sampleError) }],
      ...hintSteps(latest?.note ?? entry.fix?.note),
      ['Not auto-fixed: the crew only reports real bugs. Fix the code, not the test.'],
    ],
  };
}

function reviewItem(file: string, verified: readonly FixView[]): NeedItem {
  const steps: Line[] = verified.map((view) => [
    { code: view.branch ?? '(no branch)' },
    `: ${view.category} fix, ${view.fails ?? 0} fails in ${view.runs ?? '?'} reruns. Review with `,
    { code: `git diff main..${view.branch ?? ''}` },
  ]);
  if (verified.length > 1) steps.push([`${verified.length} branches fix this file. Merge one and delete the others.`]);
  else steps.push(['Merge it if the diff looks right.']);
  return { title: ['Review the verified fix for ', { code: file }], steps };
}

function unfixedItem(entry: TestFixes): NeedItem {
  const { test, fix } = entry;
  const why: Record<string, string> = {
    skipped: 'The fix was skipped. Look at the test by hand; it passes sometimes, so it is not a plain bug.',
    reverted: 'The fix did not hold on its branch, so it was reverted. Fix the test by hand.',
  };
  return {
    title: ['Flaky test left unfixed: ', { code: test.id }],
    steps: [
      [`Fails ${percent(test.failRate)} of runs (${test.fails}/${test.runs}). ${stateWords(fix)}.`],
      [why[fix?.state ?? ''] ?? 'No fix is verified yet. Check again after the next shift, or fix it by hand.'],
    ],
  };
}

function needsYouOf(facts: Facts): NeedItem[] {
  const flakyFiles = new Set(facts.flaky.map((entry) => entry.test.file));
  const verifiedByFile = new Map<string, FixView[]>();
  for (const view of facts.views) {
    if (view.state !== 'verified' || !flakyFiles.has(view.file)) continue;
    verifiedByFile.set(view.file, [...(verifiedByFile.get(view.file) ?? []), view]);
  }
  return [
    ...facts.broken.map(bugItem),
    ...[...verifiedByFile.entries()].map(([file, verified]) => reviewItem(file, verified)),
    ...facts.flaky.filter((entry) => !isFixed(entry)).map(unfixedItem),
  ];
}

/* ---------- what went wrong ---------- */

function misjudged(facts: Facts): Line[] {
  return facts.flaky.flatMap((entry) => {
    const skipped = facts.views.filter((view) => view.file === entry.test.file && view.state === 'skipped' && view.category === 'real-bug');
    if (skipped.length === 0) return [];
    const cycles = skipped.flatMap((view) => (view.cycleId ? [view.cycleId] : []));
    const when = cycles.length > 0 ? ` in ${listed(cycles)}` : '';
    const rate = `${percent(entry.test.failRate)}, ${entry.test.fails}/${entry.test.runs}`;
    return [
      [
        { code: entry.test.id },
        ` is flaky (${rate}), not broken, but the triage agent labelled it real-bug${when}, so that fix was skipped. The model got it wrong.`,
      ],
    ];
  });
}

function reverts(facts: Facts): Line[] {
  return facts.views
    .filter((view) => view.state === 'reverted')
    .map((view) => [`The ${view.category} fix for `, { code: view.file }, ` was reverted: verification still failed${reruns(view)}.`]);
}

function triageLines(agreement: readonly CycleAgreement[] | undefined): Line[] {
  if (!agreement || agreement.length === 0) return [];
  const sum = (key: keyof TriageAgreement) => agreement.reduce((total, cycle) => total + cycle[key], 0);
  const total = sum('total');
  const unanswered = sum('unanswered');
  const disagreed = total - sum('agreed') - unanswered;
  const over = cycleRange(agreement.map((cycle) => cycle.cycleId));
  const lines: Line[] = [];
  if (disagreed > 0) {
    lines.push([`The triage agent disagreed with the rules on ${disagreed} of ${total} diagnoses (${over}). Where the rules had an answer, the rules won.`]);
  }
  if (unanswered > 0) {
    lines.push([`The triage agent gave no usable answer on ${unanswered} of ${total} diagnoses; the rules were used instead (model fallback).`]);
  }
  return lines;
}

function cycleLines(input: ReportInput): Line[] {
  const outcomes = input.cycleOutcomes ?? [];
  const ids = (state: CycleState) => outcomes.filter((cycle) => cycle.state === state).map((cycle) => cycle.cycleId).sort(byCycle);
  const failed = ids('failed');
  const waiting = ids('waiting');
  const lines: Line[] = [];
  if (failed.length > 0) lines.push([`${plural(failed.length, 'cycle')} failed: ${listed(failed)}.`]);
  if (waiting.length > 0) {
    const verb = waiting.length === 1 ? 'was' : 'were';
    const when = input.shift?.over ? 'at the deadline' : 'when this report was written';
    lines.push([`${plural(waiting.length, 'cycle')} (${listed(waiting)}) ${verb} still waiting ${when}. It can be resumed.`]);
  }
  return lines;
}

function infraLines(errors: readonly CycleInfraError[]): Line[] {
  if (errors.length === 0) return [];
  const first = errors[0];
  return [
    [
      `${plural(errors.length, 'infrastructure error')}: runs that gave no test results (not counted as test failures). First: cycle ${first.cycleId}, run ${first.run}, `,
      { code: first.file },
      `: ${first.reason}`,
    ],
  ];
}

function briefLines(brief: BriefInfo | undefined): Line[] {
  const lines: Line[] = [];
  if (brief?.fallback) lines.push(['The reporter-agent model did not answer, so "In 5 lines" holds the computed summary instead.']);
  const missed = brief?.missed ?? [];
  if (missed.length > 0) {
    const files = missed.flatMap((file, index): Span[] => (index === 0 ? [{ code: file }] : [', ', { code: file }]));
    lines.push(['The reporter-agent brief left out ', ...files, '; the check added it.']);
  }
  return lines;
}

function wentWrongOf(facts: Facts): Line[] {
  const { input } = facts;
  return [
    ...misjudged(facts),
    ...reverts(facts),
    ...triageLines(input.agreement),
    ...cycleLines(input),
    ...infraLines(input.infraErrors),
    ...briefLines(input.brief),
  ];
}

/* ---------- numbers, brief, sign-off ---------- */

function cyclesValue(input: ReportInput): string | undefined {
  const outcomes = input.cycleOutcomes;
  if (!outcomes || outcomes.length === 0) return input.cycles.length > 0 ? `${input.cycles.length} (${cycleRange(input.cycles)})` : undefined;
  const n = (state: CycleState) => outcomes.filter((cycle) => cycle.state === state).length;
  const running = n('running') > 0 ? `, ${n('running')} running` : '';
  return `${n('succeeded')} succeeded, ${n('failed')} failed, ${n('waiting')} waiting${running}`;
}

function pendingText(pending: number): string {
  return pending > 0 ? `, ${pending} pending` : '';
}

function numbersOf(facts: Facts): Array<readonly [string, string]> {
  const { input, views } = facts;
  const tests = (kind: TestStats['kind']) => input.tests.filter((test) => test.kind === kind).length;
  const fixes = (state: string) => views.filter((view) => view.state === state).length;
  const pending = fixes('applied') + fixes('planned');
  const rows: Array<readonly [string, string]> = [];
  const cycles = cyclesValue(input);
  if (cycles) rows.push(['Cycles', cycles]);
  rows.push(
    ['Test runs', String(totalRuns(input.tests))],
    ['Tests', `${input.tests.length}: ${tests('stable')} stable, ${tests('flaky')} flaky, ${tests('broken')} broken`],
    ['Fixes', `${fixes('verified')} verified, ${fixes('reverted')} reverted, ${fixes('skipped')} skipped${pendingText(pending)}`],
  );
  const agreement = input.agreement ?? [];
  if (agreement.length > 0) {
    const sum = (key: keyof TriageAgreement) => agreement.reduce((total, cycle) => total + cycle[key], 0);
    rows.push(['Triage agreement', agreementSentence({ agreed: sum('agreed'), total: sum('total'), unanswered: sum('unanswered') })]);
  }
  rows.push(['Infrastructure errors', String(input.infraErrors.length)]);
  return rows;
}

function briefOf(brief: BriefInfo | undefined): MorningReportModel['brief'] {
  const lines = (brief?.text ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) return undefined;
  const label = brief?.fallback
    ? 'The model did not answer: this is the computed summary it fell back to, checked by completeBrief.'
    : 'Written by the reporter-agent (local model), then checked by completeBrief, which adds any flaky test it left out.';
  return { label, lines };
}

const SIGN_OFF: readonly Line[] = [
  [`Signed off: the night crew (${CREW_NAMES}).`],
  [
    'Every number above is computed from ',
    { code: 'ledger.jsonl' },
    ', ',
    { code: 'history.json' },
    ' and ',
    { code: 'shift.json' },
    '. Only the "In 5 lines" section is written by the model.',
  ],
];

/** The whole report as data: a pure function of the input. */
export function buildReportModel(input: ReportInput): MorningReportModel {
  const facts = factsFrom(input);
  const brief = briefOf(input.brief);
  return {
    heading: input.heading ?? MORNING_HEADING,
    facts: factsOf(input),
    verdict: verdictOf(facts),
    needsYou: needsYouOf(facts),
    wentWrong: wentWrongOf(facts),
    flaky: flakyRows(facts),
    numbers: numbersOf(facts),
    ...(brief ? { brief } : {}),
    signOff: SIGN_OFF,
  };
}

/* ---------- Markdown ---------- */

function mdLine(line: Line): string {
  return line
    .map((span) => {
      if (typeof span === 'string') return span;
      const fence = span.code.includes('`') ? '``' : '`';
      const pad = fence.length > 1 ? ' ' : '';
      return fence + pad + span.code + pad + fence;
    })
    .join('');
}

const MD_SECTIONS: Record<SectionId, (model: MorningReportModel) => string[]> = {
  needsYou: (model) =>
    model.needsYou.length === 0
      ? [NONE]
      : model.needsYou.flatMap((item, index) => [`${index + 1}. ${mdLine(item.title)}`, ...item.steps.map((step) => `   - ${mdLine(step)}`)]),
  wentWrong: (model) => (model.wentWrong.length === 0 ? [NOTHING_WENT_WRONG] : model.wentWrong.map((line) => `- ${mdLine(line)}`)),
  flaky: (model) =>
    model.flaky.length === 0
      ? [NONE]
      : [
          '| Test | Flake rate (fails/runs) | Cause | Diagnosed by (model / rules) | Fix branch | Result |',
          '|---|---|---|---|---|---|',
          ...model.flaky.map(
            (row) =>
              `| ${cell(row.test)} | ${row.rate} | ${cell(row.cause)} | ${cell(row.diagnosedBy)} | ${row.branch ? mdLine([{ code: cell(row.branch) }]) : '-'} | ${cell(row.result)} |`,
          ),
        ],
  numbers: (model) => ['| What | Count |', '|---|---|', ...model.numbers.map(([key, value]) => `| ${key} | ${cell(value)} |`)],
  brief: (model) => (model.brief ? [`_${model.brief.label}_`, '', ...model.brief.lines.map((line) => `> ${line}  `)] : [NONE]),
};

/** The morning report as Markdown, in the fixed section order. */
export function renderReport(model: MorningReportModel): string {
  const lines = [`# ${model.heading}`, '', model.facts, '', `> ${model.verdict}`];
  for (const section of SECTIONS) lines.push('', `## ${section.title}`, '', ...MD_SECTIONS[section.id](model));
  lines.push('', '---', '', ...model.signOff.flatMap((line) => [mdLine(line), '']));
  return `${lines.join('\n').trimEnd()}\n`;
}

/* ---------- HTML ---------- */

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replaceAll(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function htmlLine(line: Line): string {
  return line.map((span) => (typeof span === 'string' ? escapeHtml(span) : `<code>${escapeHtml(span.code)}</code>`)).join('');
}

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #ffffff; --ink: #1d2330; --muted: #5d6675; --line: #dde1e7;
  --accent: #2f6fde; --good: #1f8a4c; --warn: #b85c00; --warn-bg: #fff4e5; --code: #eef1f5; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #12151b; --card: #1b2029; --ink: #e6e9ef; --muted: #9aa3b2; --line: #2c3340;
    --accent: #6ea0ff; --good: #5fd08f; --warn: #ffb35c; --warn-bg: #2a2116; --code: #262d39; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 960px; margin: 0 auto; padding: 24px 16px 48px; }
h1 { font-size: 1.6rem; margin: 0 0 4px; }
h2 { font-size: 1.15rem; margin: 28px 0 10px; }
h3 { font-size: 1rem; margin: 0 0 6px; }
.facts, .label, footer { color: var(--muted); }
.verdict { margin: 16px 0; padding: 14px 18px; border-radius: 10px; background: var(--card); border-left: 6px solid var(--accent);
  font-size: 1.1rem; font-weight: 600; }
.cards { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; }
.card ul { margin: 0; padding-left: 20px; }
.n { color: var(--accent); margin-right: 6px; }
.wrong { background: var(--warn-bg); border: 1px solid var(--line); border-left: 6px solid var(--warn); border-radius: 10px;
  padding: 10px 16px 10px 34px; margin: 0; }
.ok { color: var(--good); font-weight: 600; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
th, td { text-align: left; vertical-align: top; padding: 7px 10px; border-bottom: 1px solid var(--line); }
th { font-size: 0.85rem; color: var(--muted); }
.kv { width: auto; min-width: 50%; }
code { background: var(--code); padding: 1px 5px; border-radius: 4px; font: 0.9em ui-monospace, Consolas, monospace;
  overflow-wrap: anywhere; }
blockquote { margin: 0; padding: 10px 16px; background: var(--card); border: 1px dashed var(--line); border-radius: 10px; }
blockquote p { margin: 2px 0; }
footer { margin-top: 32px; border-top: 1px solid var(--line); padding-top: 12px; font-size: 0.9rem; }
footer p { margin: 4px 0; }
@media print {
  :root { --bg: #ffffff; --card: #ffffff; --ink: #000000; --muted: #444444; --line: #bbbbbb; --code: #f0f0f0; --warn-bg: #ffffff; }
  body { font-size: 11pt; }
  main { max-width: none; padding: 0; }
  .card, table, .wrong, blockquote, .verdict { break-inside: avoid; }
}
`;

function htmlTable(head: readonly string[], rows: ReadonlyArray<readonly string[]>, className = ''): string {
  const th = head.map((name) => `<th>${escapeHtml(name)}</th>`).join('');
  const body = rows.map((row) => `<tr>${row.map((value) => `<td>${value}</td>`).join('')}</tr>`).join('\n');
  const cls = className === '' ? '' : ` class="${className}"`;
  return `<div class="scroll"><table${cls}><thead><tr>${th}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

const HTML_NONE = `<p>${NONE}</p>`;

const HTML_SECTIONS: Record<SectionId, (model: MorningReportModel) => string> = {
  needsYou: (model) => {
    if (model.needsYou.length === 0) return HTML_NONE;
    const cards = model.needsYou.map((item, index) => {
      const steps = item.steps.map((step) => `<li>${htmlLine(step)}</li>`).join('');
      return `<li class="card"><h3><span class="n">${index + 1}.</span>${htmlLine(item.title)}</h3><ul>${steps}</ul></li>`;
    });
    return `<ol class="cards">\n${cards.join('\n')}\n</ol>`;
  },
  wentWrong: (model) =>
    model.wentWrong.length === 0
      ? `<p class="ok">${NOTHING_WENT_WRONG}</p>`
      : `<ul class="wrong">\n${model.wentWrong.map((line) => `<li>${htmlLine(line)}</li>`).join('\n')}\n</ul>`,
  flaky: (model) =>
    model.flaky.length === 0
      ? HTML_NONE
      : htmlTable(
          ['Test', 'Flake rate (fails/runs)', 'Cause', 'Diagnosed by (model / rules)', 'Fix branch', 'Result'],
          model.flaky.map((row) => [
            htmlLine([{ code: row.test }]),
            escapeHtml(row.rate),
            escapeHtml(row.cause),
            escapeHtml(row.diagnosedBy),
            row.branch ? htmlLine([{ code: row.branch }]) : '-',
            escapeHtml(row.result),
          ]),
        ),
  numbers: (model) =>
    htmlTable(
      ['What', 'Count'],
      model.numbers.map(([key, value]) => [escapeHtml(key), escapeHtml(value)]),
      'kv',
    ),
  brief: (model) =>
    model.brief
      ? `<p class="label"><em>${escapeHtml(model.brief.label)}</em></p>\n<blockquote>${model.brief.lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}</blockquote>`
      : HTML_NONE,
};

/** The morning report as one self-contained HTML page: inline CSS, no scripts, no external URLs, every value escaped. */
export function renderReportHtml(model: MorningReportModel): string {
  const sections = SECTIONS.map(
    (section) => `<section id="${section.id}">\n<h2>${escapeHtml(section.title)}</h2>\n${HTML_SECTIONS[section.id](model)}\n</section>`,
  );
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(model.heading)}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<header>\n<h1>${escapeHtml(model.heading)}</h1>\n<p class="facts">${escapeHtml(model.facts)}</p>\n</header>`,
    `<p class="verdict">${escapeHtml(model.verdict)}</p>`,
    ...sections,
    `<footer>\n${model.signOff.map((line) => `<p>${htmlLine(line)}</p>`).join('\n')}\n</footer>`,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
