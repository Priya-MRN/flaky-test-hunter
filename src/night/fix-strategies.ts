import path from 'node:path';
import type { SuspectCategory, TestKind } from './classify.js';

/**
 * One deterministic fix per flaky-test category. Every strategy edits the TEST file text only
 * (never the code under test, so a real bug stays visible) and is a pure function of its input.
 */

export type FixCategory = SuspectCategory;
export const FIX_CATEGORIES: readonly FixCategory[] = ['random', 'timing', 'shared-state', 'real-bug', 'unknown'];

export interface FixResult {
  changed: boolean;
  newText: string;
  explanation: string;
}

export interface StrategyContext {
  /** Relative path of the test file, used to name imported modules in explanations. */
  readonly file?: string;
  /** Text of a module the test imports, by its specifier as written (`../src/cart.js`); undefined when unknown. */
  readonly readImport?: (specifier: string) => string | undefined;
  /** How the test behaved over the reruns, when known; only a `broken` test fails on every run. */
  readonly kind?: TestKind;
}

export type FixStrategy = (fileText: string, context?: StrategyContext) => FixResult;

function noChange(text: string, explanation: string): FixResult {
  return { changed: false, newText: text, explanation };
}

/* ---------- named import helpers ---------- */

interface NamedImport {
  readonly statement: string;
  readonly names: string[];
  readonly specifier: string;
  readonly quote: string;
}

const NAMED_IMPORT_RE = /^import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2;?[ \t]*$/gm;

function namedImports(text: string): NamedImport[] {
  return [...text.matchAll(NAMED_IMPORT_RE)].map((match) => ({
    statement: match[0],
    names: match[1].split(',').map((name) => name.trim()).filter((name) => name !== ''),
    quote: match[2],
    specifier: match[3],
  }));
}

function importStatement(entry: NamedImport, names: string[]): string {
  return `import { ${names.join(', ')} } from ${entry.quote}${entry.specifier}${entry.quote};`;
}

/** The local name of an import specifier: `a as b` -> `b`. Split on single whitespace runs, which is linear time. */
export function localName(specifier: string): string {
  const words = specifier.trim().split(/\s+/);
  const as = words.lastIndexOf('as');
  return as > 0 && as < words.length - 1 ? words.slice(as + 1).join(' ') : specifier;
}

const STRING_LITERAL_RE = /(['"`])(?:\\.|(?!\1)[^\\\n])*\1/g;

/** Whether code (outside string literals) uses `word` as an identifier. */
function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${escapeRe(word)}\\b`).test(text.replace(STRING_LITERAL_RE, '""'));
}

/** Adds `name` to the named import of `specifier` (no-op if it is already imported). */
function addNamedImport(text: string, specifier: string, name: string): string {
  const entry = namedImports(text).find((item) => item.specifier === specifier);
  if (!entry || entry.names.map(localName).includes(name)) return text;
  return text.replace(entry.statement, importStatement(entry, [...entry.names, name]));
}

/** Drops `name` from its named import when nothing else in the file uses it. */
function dropUnusedImport(text: string, name: string): string {
  const entry = namedImports(text).find((item) => item.names.map(localName).includes(name));
  if (!entry || hasWord(text.replace(entry.statement, ''), name)) return text;
  const rest = entry.names.filter((item) => localName(item) !== name);
  if (rest.length > 0) return text.replace(entry.statement, importStatement(entry, rest));
  return text.replace(new RegExp(`${escapeRe(entry.statement)}\\n?`), '');
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function importedModulePath(file: string | undefined, specifier: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(file ?? 'test/x.js'), specifier));
}

/* ---------- random ---------- */

const RANDOM_INT_RE = /\b(?:crypto\.)?randomInt\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/g;

export const fixRandom: FixStrategy = (text) => {
  const pinned: string[] = [];
  const newText = text.replace(RANDOM_INT_RE, (call: string, first: string, second: string | undefined) => {
    const [min, max] = second === undefined ? [0, Number(first)] : [Number(first), Number(second)];
    if (!(max > min)) return call;
    // The middle of [min, max): always in range, and a typical rather than an edge input.
    const value = Math.floor((min + max - 1) / 2);
    pinned.push(`${call} -> ${value}`);
    return `${value} /* pinned: was a random int in [${min}, ${max}) */`;
  });
  if (pinned.length === 0) return noChange(text, 'No randomInt(min, max) call with literal bounds was found, so there is nothing to pin.');
  return {
    changed: true,
    newText: dropUnusedImport(newText, 'randomInt'),
    explanation:
      `Pinned ${pinned.length} random input(s) to a fixed value in the middle of their range (${pinned.join('; ')}), ` +
      'so every run checks the same input and the assertion keeps its meaning. ' +
      'If the edge values matter, add them as separate, explicit test cases.',
  };
};

/* ---------- timing ---------- */

const RACE_RE = /await\s+Promise\.race\(\s*\[([^\]]*)\]\s*\)/;
const TIMER_CALL_RE = /^(?:sleep|delay|wait|setTimeout|timeout)\w*\s*\(/i;
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;

function declarationLine(text: string, name: string): { line: string; value: string } | undefined {
  if (!IDENTIFIER_RE.test(name)) return undefined;
  const match = new RegExp(`^[ \\t]*(?:const|let|var)\\s+${escapeRe(name)}\\s*=\\s*(.+?);?[ \\t]*$`, 'm').exec(text);
  return match ? { line: match[0], value: match[1] } : undefined;
}

function isTimer(text: string, entry: string): boolean {
  return TIMER_CALL_RE.test(entry) || TIMER_CALL_RE.test(declarationLine(text, entry)?.value ?? '');
}

export const fixTiming: FixStrategy = (text) => {
  const race = RACE_RE.exec(text);
  if (!race) return noChange(text, 'No awaited Promise.race against a timer was found.');
  const entries = race[1].split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  const timers = entries.filter((entry) => isTimer(text, entry));
  if (entries.length !== 2 || timers.length !== 1) return noChange(text, 'Could not tell the job from the timer in the Promise.race.');
  const [timer] = timers;
  const job = entries.find((entry) => entry !== timer) ?? '';
  let newText = text.replace(race[0], `await ${job}`);
  const declaration = declarationLine(newText, timer);
  if (declaration && !hasWord(newText.replace(declaration.line, ''), timer)) {
    newText = newText.replace(new RegExp(`${escapeRe(declaration.line)}\\r?\\n?`), '');
  }
  return {
    changed: true,
    newText,
    explanation:
      `Stopped racing \`${job}\` against the fixed timer \`${timer}\`: the test now awaits the job directly, ` +
      "so scheduling delays can no longer make it lose. The assertion on the result is unchanged, and node:test's own timeout still catches a real hang.",
  };
};

/* ---------- shared-state ---------- */

const CONCURRENCY_OPTION_RE = /,\s*\{\s*concurrency\s*:\s*(?:true|\d+)\s*\}/g;
const DESCRIBE_OPEN_RE = /^([ \t]*)(?:describe|suite)\(.*=>\s*\{[ \t]*$/m;

function exportsName(moduleText: string, name: string): boolean {
  return new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?\\s*|(?:const|let|var)\\s+)${name}\\b|export\\s*\\{[^}]*\\b${name}\\b`).test(moduleText);
}

/** The relative import whose module exports `reset()`, if any. */
function resettableImport(text: string, context: StrategyContext | undefined): NamedImport | undefined {
  return namedImports(text).find((entry) => {
    if (!entry.specifier.startsWith('.')) return false;
    const moduleText = context?.readImport?.(entry.specifier);
    return moduleText !== undefined && exportsName(moduleText, 'reset');
  });
}

function addResetHook(text: string, specifier: string): string {
  let newText = addNamedImport(text, specifier, 'reset');
  newText = addNamedImport(newText, 'node:test', 'before');
  const open = DESCRIBE_OPEN_RE.exec(newText);
  if (open) return newText.replace(open[0], `${open[0]}\n${open[1]}  before(() => reset());\n`);
  // No describe block: a top-level hook runs once before the file's tests.
  const imports = namedImports(newText);
  const last = imports[imports.length - 1];
  return last ? newText.replace(last.statement, `${last.statement}\n\nbefore(() => reset());`) : newText;
}

export const fixSharedState: FixStrategy = (text, context) => {
  const serialText = text.replace(CONCURRENCY_OPTION_RE, '');
  const madeSerial = serialText !== text;
  const source = resettableImport(serialText, context);
  const canReset = source !== undefined && !/\breset\s*\(/.test(serialText);
  const newText = canReset ? addResetHook(serialText, source.specifier) : serialText;
  if (!madeSerial && !canReset) return noChange(text, 'No concurrency option to drop and no exported reset() to call, so there is nothing safe to change.');
  const steps: string[] = [];
  if (madeSerial) steps.push('runs its tests one at a time (dropped `concurrency: true`)');
  if (canReset) steps.push(`resets the shared state from ${importedModulePath(context?.file, source.specifier)} with its exported reset() in a before() hook, so state left by earlier tests or files cannot leak in`);
  return {
    changed: true,
    newText,
    explanation:
      `The suite now ${steps.join(' and ')}. ` +
      'The reset runs once per suite, not in beforeEach, because the later test still expects the earlier test\'s increment; ' +
      'with a serial run that order is now fixed. A human may still want each test to set up and assert only its own state.',
  };
};

/* ---------- real-bug and unknown ---------- */

const COMPARISON_RE = /\s(?:<=|>=|===|!==|==|!=|<|>)\s/;
const SEARCH_LINES = 30;

/** "src/cart.js:19 `return ...`": the first comparison inside the imported function the test calls. */
function suspectLine(text: string, context: StrategyContext | undefined): string | undefined {
  for (const entry of namedImports(text)) {
    if (!entry.specifier.startsWith('.')) continue;
    const lines = context?.readImport?.(entry.specifier)?.split(/\r?\n/);
    if (!lines) continue;
    for (const name of entry.names.map(localName)) {
      if (!new RegExp(`\\b${escapeRe(name)}\\s*\\(`).test(text)) continue;
      const start = lines.findIndex((line) => new RegExp(`function\\s+${escapeRe(name)}\\b|(?:const|let)\\s+${escapeRe(name)}\\s*=`).test(line));
      if (start < 0) continue;
      const offset = lines.slice(start, start + SEARCH_LINES).findIndex((line) => COMPARISON_RE.test(line));
      const index = offset < 0 ? start : start + offset;
      return `${importedModulePath(context?.file, entry.specifier)}:${index + 1} \`${lines[index].trim()}\` (in ${name})`;
    }
  }
  return undefined;
}

export const fixRealBug: FixStrategy = (text, context) => {
  const look = `Look at ${suspectLine(text, context) ?? 'the code this test imports'}.`;
  const why =
    context?.kind === 'broken'
      ? 'Real bug: the test fails on every run, so the code under test is wrong, not the test. Not auto-fixed (report only). '
      : 'Real bug: categorised as a real bug; not auto-fixed (report only). ';
  return noChange(text, why + look);
};

export const fixUnknown: FixStrategy = (text) => noChange(text, 'No fix strategy for an unknown cause; left for a human.');

export const FIX_STRATEGIES: Readonly<Record<FixCategory, FixStrategy>> = {
  random: fixRandom,
  timing: fixTiming,
  'shared-state': fixSharedState,
  'real-bug': fixRealBug,
  unknown: fixUnknown,
};

/** Applies the category's strategy, keeping the file's line endings (CRLF in, CRLF out). */
export function applyFixStrategy(category: FixCategory, fileText: string, context?: StrategyContext): FixResult {
  const crlf = fileText.includes('\r\n');
  const text = crlf ? fileText.replace(/\r\n/g, '\n') : fileText;
  const result = FIX_STRATEGIES[category](text, context);
  if (!crlf) return result;
  return { ...result, newText: result.changed ? result.newText.replace(/\n/g, '\r\n') : fileText };
}
