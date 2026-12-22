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
}

export interface CycleInfraError extends InfraError {
  cycleId: string;
}

export interface ReportInput {
  title: string;
  /** Cycles the numbers cover. */
  cycles: readonly string[];
  tests: readonly TestStats[];
  ledger: readonly LedgerEntry[];
  infraErrors: readonly CycleInfraError[];
  /** Per cycle: how often the triage agent agreed with the rules. */
  agreement?: readonly CycleAgreement[];
}

export interface CycleAgreement extends TriageAgreement {
  cycleId: string;
}

export const SUMMARY_MAX_CHARS = 600;
export const MORNING_BRIEF_HEADING = '## Morning brief (reporter-agent)';
const MORNING_BRIEF_END = '\n\n---\n\n';
const ASSERTION_MAX_CHARS = 300;

function record(data: unknown): Record<string, unknown> {
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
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
    if (entry.state === 'planned') view.source = text(data.source) ?? view.source;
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
  if (!fix) return { fix: matching[matching.length - 1], others: [] };
  return { fix, others: matching.filter((view) => view !== fix) };
}

function fixFor(views: readonly FixView[], test: TestStats): FixView | undefined {
  return fixesFor(views, test).fix;
}

function verdictOf(fix: FixView | undefined, others: readonly FixView[]): string {
  if (!fix) return '-';
  const tried = others.map((view) => `${view.category || 'not planned'} (${view.state})`);
  return tried.length > 0 ? `${fix.state}; also tried: ${tried.join(', ')}` : fix.state;
}

function countBy(tests: readonly TestStats[], kind: TestStats['kind']): number {
  return tests.filter((test) => test.kind === kind).length;
}

export function renderReport(input: ReportInput): string {
  const views = fixViews(input.ledger);
  const flaky = input.tests.filter((test) => test.kind === 'flaky');
  const broken = input.tests.filter((test) => test.kind === 'broken');
  const lines = [
    `# ${input.title}`,
    '',
    `Cycles: ${input.cycles.join(', ') || 'none'}.`,
    `Tests: ${input.tests.length} (stable ${countBy(input.tests, 'stable')}, flaky ${flaky.length}, broken ${broken.length}). ` +
      `Infrastructure errors: ${input.infraErrors.length} (not counted as test failures).`,
    ...(input.agreement ?? []).map((cycle) => `Triage, cycle ${cycle.cycleId}: ${agreementSentence(cycle)}.`),
    '',
    '## Flaky tests',
    '',
  ];
  if (flaky.length === 0) lines.push('None.');
  else {
    lines.push('| Test | Flake rate | Category | Source | Fix branch | Verdict |', '|---|---|---|---|---|---|');
    for (const test of flaky) {
      const { fix, others } = fixesFor(views, test);
      lines.push(
        `| ${cell(test.id)} | ${percent(test.failRate)} (${test.fails}/${test.runs}) | ${fix?.category || 'not planned'} | ${fix?.source ?? '-'} | ${fix?.branch ?? '-'} | ${cell(verdictOf(fix, others))} |`,
      );
    }
  }
  lines.push('', '## Needs a human: real bug', '');
  if (broken.length === 0) lines.push('None.');
  for (const test of broken) {
    const note = fixFor(views, test)?.note;
    lines.push(`- \`${test.id}\` fails ${test.fails}/${test.runs}: ${assertionOf(test.sampleError)}${note ? `. ${note}` : ''}`);
  }
  lines.push('', '## Infrastructure errors (not test failures)', '');
  if (input.infraErrors.length === 0) lines.push('None.');
  for (const error of input.infraErrors) lines.push(`- cycle ${error.cycleId}, run ${error.run}, \`${error.file}\`: ${error.reason}`);
  return `${lines.join('\n')}\n`;
}

/**
 * The report with the morning brief at the top, under {@link MORNING_BRIEF_HEADING}. A brief already at the top is
 * replaced, so this can run on every rewrite; an empty brief only removes the old one.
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

/**
 * The brief, plus one line naming the flaky files it leaves out (a small model drops items). Unchanged when it names
 * every file. Matching is by file path.
 */
export function completeBrief(brief: string, flakyFiles: readonly string[]): string {
  const missing = [...new Set(flakyFiles)].filter((file) => file !== '' && !brief.includes(file)).sort((a, b) => a.localeCompare(b));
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
    (input.agreement?.length ? ` Latest cycle: ${agreementSentence(input.agreement[input.agreement.length - 1])}.` : '');
  return summary.length > SUMMARY_MAX_CHARS ? `${summary.slice(0, SUMMARY_MAX_CHARS - 1)}…` : summary;
}
