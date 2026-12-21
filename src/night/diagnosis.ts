import type { FixCategory } from './fix-strategies.js';

/** One test the diagnose model talked about, after lenient parsing. */
export interface DiagnosisItem {
  test: string;
  category: FixCategory;
  evidence?: string;
  fix?: string;
}

const MAX_SCAN_CHARS = 200_000;

/** Index of the bracket that closes the one at `start`, skipping string contents; -1 when unbalanced. */
function closingIndex(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') stack.push(ch === '[' ? ']' : '}');
    else if (ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** The first JSON array or object embedded in free text (model prose, code fences); undefined if none parses. */
export function extractJson(text: string): unknown {
  const source = String(text ?? '').slice(0, MAX_SCAN_CHARS);
  for (let start = 0; start < source.length; start += 1) {
    if (source[start] !== '[' && source[start] !== '{') continue;
    const end = closingIndex(source, start);
    if (end < 0) continue;
    try {
      return JSON.parse(source.slice(start, end + 1));
    } catch {
      // Not JSON (e.g. "[see below]"); keep looking.
    }
  }
  return undefined;
}

/** Maps the model's wording onto a known category; undefined when it is not recognisable. */
export function normalizeCategory(value: unknown): FixCategory | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.toLowerCase().replace(/[_\s]+/g, '-');
  if (/real|bug|off-by-one/.test(text)) return 'real-bug';
  if (/shared|state|order|leak/.test(text)) return 'shared-state';
  if (/timing|race|timeout|time|async/.test(text)) return 'timing';
  if (/random|nondetermin/.test(text)) return 'random';
  if (/unknown/.test(text)) return 'unknown';
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function itemsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];
  const nested = Object.values(value).find((entry) => Array.isArray(entry) && entry.some(isRecord));
  return Array.isArray(nested) ? nested : [value];
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** Parses the diagnose agent's raw answer. Items without a test name or a known category are dropped. */
export function parseDiagnosis(text: string): DiagnosisItem[] {
  return itemsOf(extractJson(text)).flatMap((raw) => itemOf(raw) ?? []);
}

/** One item, with the test named by the item itself or by `test` (a per-test answer); undefined when unusable. */
function itemOf(raw: unknown, test?: string): DiagnosisItem | undefined {
  if (!isRecord(raw)) return undefined;
  const name = test ?? optionalText(raw.test) ?? optionalText(raw.id) ?? optionalText(raw.file);
  const category = normalizeCategory(raw.category);
  if (!name || !category) return undefined;
  const item: DiagnosisItem = { test: name, category };
  const evidence = optionalText(raw.evidence);
  const fix = optionalText(raw.fix);
  if (evidence) item.evidence = evidence;
  if (fix) item.fix = fix;
  return item;
}

/** One answer of the per-test triage call: the test it was asked about and the model's raw text ('' when the call failed). */
export interface TriageAnswer {
  test: string;
  answer: string;
}

/** The `{test, answer}` list the diagnose map step produces; anything else gives an empty list. */
export function triageAnswersOf(value: unknown): TriageAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    if (!isRecord(raw)) return [];
    const test = optionalText(raw.test);
    return test ? [{ test, answer: typeof raw.answer === 'string' ? raw.answer : '' }] : [];
  });
}

/** Items from per-test answers: each answer is one JSON object `{category, evidence}` about its own test. */
export function parseTriageAnswers(answers: readonly TriageAnswer[]): DiagnosisItem[] {
  return answers.flatMap(({ test, answer }) => {
    const value = extractJson(answer);
    return itemOf(Array.isArray(value) ? value[0] : value, test) ?? [];
  });
}

/** Where a plan's category came from. */
export const PLAN_SOURCES = ['model', 'heuristic', 'model+heuristic-disagree'] as const;
export type PlanSource = (typeof PLAN_SOURCES)[number];

export interface CategoryDecision {
  category: FixCategory;
  source: PlanSource;
  /** The triage agent's category, when it gave a usable one. */
  modelCategory?: FixCategory;
  /** What the rules (heuristics) say. */
  heuristicCategory: FixCategory;
  /** True when the model's category equals the rules' category. */
  agreed: boolean;
}

/**
 * Agreement, not blind trust: the model's category is used when it matches the rules or the rules have no opinion
 * (`unknown`); when they disagree the rules win and both are kept.
 */
export function decideCategory(modelCategory: FixCategory | undefined, heuristicCategory: FixCategory): CategoryDecision {
  if (modelCategory === undefined) return { category: heuristicCategory, source: 'heuristic', heuristicCategory, agreed: false };
  const agreed = modelCategory === heuristicCategory;
  if (agreed || heuristicCategory === 'unknown') return { category: modelCategory, source: 'model', modelCategory, heuristicCategory, agreed };
  return { category: heuristicCategory, source: 'model+heuristic-disagree', modelCategory, heuristicCategory, agreed };
}

/** How often the triage agent agreed with the rules in one cycle. */
export interface TriageAgreement {
  /** Tests whose model category equals the rules' category. */
  agreed: number;
  /** Tests diagnosed (one per test file that needed a look). */
  total: number;
  /** Tests the model gave no usable category for. */
  unanswered: number;
}

export function agreementOf(decisions: readonly CategoryDecision[]): TriageAgreement {
  return {
    agreed: decisions.filter((decision) => decision.agreed).length,
    total: decisions.length,
    unanswered: decisions.filter((decision) => decision.modelCategory === undefined).length,
  };
}

/** "triage-agent agreed with the rules on N of M tests", for the reports. */
export function agreementSentence(agreement: TriageAgreement): string {
  const unanswered = agreement.unanswered > 0 ? ` (${agreement.unanswered} without a usable answer)` : '';
  return `triage-agent agreed with the rules on ${agreement.agreed} of ${agreement.total} tests${unanswered}`;
}

/** Finds the model's item for a test: exact id, then exact name, then any item naming the test's file. */
export function itemForTest(items: readonly DiagnosisItem[], test: { id: string; name: string; file: string }): DiagnosisItem | undefined {
  const lower = (value: string) => value.toLowerCase().replaceAll('\\', '/');
  const basename = lower(test.file).split('/').pop() ?? '';
  return (
    items.find((item) => lower(item.test) === lower(test.id)) ??
    items.find((item) => lower(item.test) === lower(test.name)) ??
    items.find((item) => basename !== '' && lower(item.test).includes(basename))
  );
}
