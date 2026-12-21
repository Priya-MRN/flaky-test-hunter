import { fileURLToPath } from 'node:url';

/** One leaf test result from one run. Suites (nodes with subtests) are not reported themselves. */
export interface TapResult {
  /** `<relative test file> > <name path>`, or just the name path when the file is unknown. */
  id: string;
  /** Relative test file with `/` separators; '' when the run did not reveal it. */
  file: string;
  /** Full name path joined with ' > ' (describe blocks first). */
  name: string;
  ok: boolean;
  directive?: 'skip' | 'todo';
  durationMs?: number;
  error?: string;
}

export interface ParsedRun {
  runIndex: number;
  results: TapResult[];
  warnings: string[];
}

export interface ParseTapOptions {
  /** Folder the suite ran in; locations under it are made relative to it. */
  rootDir?: string;
  /**
   * The relative test file this run executed. When given it wins over anything derived from
   * the output, so a test gets the same id whether it passed (Node 25 prints no `location`
   * for passing tests) or failed.
   */
  file?: string;
}

interface TapPoint {
  line: number;
  namePath: string[];
  ok: boolean;
  directive?: 'skip' | 'todo';
  hasChildren: boolean;
  yaml: Record<string, string>;
}

const INDENT_PER_LEVEL = 4;
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
const TEST_FILE_RE = /\.(?:c|m)?[jt]sx?$/i;
// Sticky single-quantifier patterns, applied at a known index, so every scan is linear.
const SPACES_RE = /\s*/y;
const DIGITS_RE = /\d*/y;
const DIRECTIVE_WORD_RE = /(SKIP|TODO)\b/iy;
const WORD_CHAR_RE = /\w/;
/** Characters `.` does not match; a description containing one is not a test point. */
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;
const YAML_KEY_RE = /^([A-Za-z_][\w-]*):(?:\s(.*))?$/;
const IGNORED_LINE_RE = /^(?:TAP version \d+|\d+\.\.\d+|#.*)$/;
const ID_SEPARATOR = ' > ';

const TAP_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };

/** Reverses the Node TAP reporter's escaping of names (`\\`, `\#`, `\n`, ...). */
function unescapeTap(text: string): string {
  return text.replace(/\\(.)/g, (_match, ch: string) => TAP_ESCAPES[ch] ?? ch);
}

/** The index after the run of `sticky` (a sticky, possibly-empty pattern) that starts at `from`. */
function skip(text: string, from: number, sticky: RegExp): number {
  sticky.lastIndex = from;
  return sticky.exec(text) ? sticky.lastIndex : from;
}

/**
 * Parses a trimmed test point line: `ok` or `not ok`, an optional number, an optional `-`, then the
 * description. Returns undefined for any other line.
 */
function parsePoint(content: string): { ok: boolean; description: string } | undefined {
  const ok = content.startsWith('ok');
  if (!ok && !content.startsWith('not ok')) return undefined;
  let i = ok ? 'ok'.length : 'not ok'.length;
  if (WORD_CHAR_RE.test(content.charAt(i))) return undefined;
  i = skip(content, i, SPACES_RE);
  i = skip(content, i, DIGITS_RE);
  i = skip(content, i, SPACES_RE);
  if (content.charAt(i) === '-') i = skip(content, i + 1, SPACES_RE);
  const description = content.slice(i);
  return LINE_TERMINATOR_RE.test(description) ? undefined : { ok, description };
}

/** Finds the first unescaped `# SKIP` / `# TODO` directive (case-insensitive) in a description. */
function findDirective(description: string): { index: number; directive: 'skip' | 'todo' } | undefined {
  for (let hash = description.indexOf('#'); hash !== -1; hash = description.indexOf('#', hash + 1)) {
    if (description.charAt(hash - 1) === '\\') continue;
    DIRECTIVE_WORD_RE.lastIndex = skip(description, hash + 1, SPACES_RE);
    const word = DIRECTIVE_WORD_RE.exec(description);
    if (word) return { index: hash, directive: word[1].toLowerCase() === 'skip' ? 'skip' : 'todo' };
  }
  return undefined;
}

/** Removes a trailing `:line` or `:line:col` from a location. */
function stripLineCol(location: string): string {
  let end = location.length;
  for (let part = 0; part < 2; part += 1) {
    const colon = location.lastIndexOf(':', end - 1);
    if (colon < 0 || !/^\d+$/.test(location.slice(colon + 1, end))) break;
    end = colon;
  }
  return location.slice(0, end);
}

function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === '/') end -= 1;
  return text.slice(0, end);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function depthOf(line: string): number {
  return Math.floor(indentOf(line) / INDENT_PER_LEVEL);
}

function parseYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'").replaceAll('\\\\', '\\');
  }
  if (value.startsWith('"')) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value;
    }
  }
  return value;
}

/** Parses the flat `key: value` subset (plus `|`/`|-` block scalars) that Node's TAP reporter emits. */
function parseYamlBlock(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (lines.length === 0) return out;
  const base = indentOf(lines[0]);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = indentOf(line) === base ? YAML_KEY_RE.exec(line.trim()) : null;
    if (!match) continue;
    const [, key, rest = ''] = match;
    if (!/^[|>][-+]?$/.test(rest.trim())) {
      out[key] = parseYamlScalar(rest);
      continue;
    }
    const body: string[] = [];
    while (i + 1 < lines.length && (lines[i + 1].trim() === '' || indentOf(lines[i + 1]) > base)) {
      i += 1;
      body.push(lines[i]);
    }
    const strip = Math.min(...body.filter((l) => l.trim() !== '').map(indentOf), Number.MAX_SAFE_INTEGER);
    out[key] = body.map((l) => l.slice(strip)).join('\n').trimEnd();
  }
  return out;
}

function normalizeFile(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

/** Turns a reporter `location` (absolute path or file URL, with `:line:col`) into a relative test file. */
export function locationToFile(location: string, rootDir?: string): string {
  let path = stripLineCol(location.trim());
  if (path.startsWith('file://')) {
    try {
      path = fileURLToPath(path);
    } catch {
      path = path.slice('file://'.length);
    }
  }
  path = normalizeFile(path);
  if (rootDir) {
    const root = `${trimTrailingSlashes(normalizeFile(rootDir))}/`;
    if (path.toLowerCase().startsWith(root.toLowerCase())) return path.slice(root.length);
  }
  const segments = path.split('/');
  let testDir = -1;
  segments.forEach((segment, index) => {
    if (TEST_DIRS.has(segment)) testDir = index;
  });
  return testDir >= 0 ? segments.slice(testDir).join('/') : segments[segments.length - 1];
}

export function joinId(file: string, name: string): string {
  return [file, name].filter((part) => part !== '').join(ID_SEPARATOR);
}

/** Splits a test point's description into its name and its SKIP/TODO directive. */
function splitDirective(description: string): { name: string; directive?: 'skip' | 'todo' } {
  const found = findDirective(description);
  if (!found) return { name: unescapeTap(description.trim()) };
  return { name: unescapeTap(description.slice(0, found.index).trim()), directive: found.directive };
}

/** Collects the YAML block that may follow the test point at `lines[start - 1]`; returns it and the next index. */
function readYaml(lines: string[], start: number, warnings: string[], label: string): { yaml: Record<string, string>; next: number } {
  let i = start;
  while (i < lines.length && lines[i].trim() === '') i += 1;
  if (i >= lines.length || lines[i].trim() !== '---') return { yaml: {}, next: start };
  const fenceIndent = indentOf(lines[i]);
  const body: string[] = [];
  for (i += 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '...' && indentOf(lines[i]) === fenceIndent) {
      return { yaml: parseYamlBlock(body), next: i + 1 };
    }
    body.push(lines[i]);
  }
  warnings.push(`Unterminated YAML block for "${label}" (truncated output?)`);
  return { yaml: parseYamlBlock(body), next: lines.length };
}

function scan(lines: string[], warnings: string[]): TapPoint[] {
  const points: TapPoint[] = [];
  const subtestNames: string[] = [];
  const childSeen: boolean[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const content = line.trim();
    const depth = depthOf(line);
    i += 1;
    if (content.startsWith('# Subtest:')) {
      subtestNames.length = depth;
      childSeen.length = depth;
      subtestNames[depth] = unescapeTap(content.slice('# Subtest:'.length).trim());
      childSeen[depth] = false;
      continue;
    }
    const point = parsePoint(content);
    if (!point) {
      if (content.startsWith('Bail out!')) warnings.push(`Line ${i}: ${content}`);
      else if (content !== '' && !IGNORED_LINE_RE.test(content)) warnings.push(`Line ${i}: unrecognised TAP line`);
      continue;
    }
    const { name, directive } = splitDirective(point.description);
    const namePath = [...subtestNames.slice(0, depth), name];
    if (namePath.length !== depth + 1) warnings.push(`Line ${i}: test point "${name}" is nested deeper than its parents`);
    const hasChildren = childSeen[depth] === true;
    if (depth > 0) childSeen[depth - 1] = true;
    subtestNames.length = depth;
    childSeen.length = depth;
    const { yaml, next } = readYaml(lines, i, warnings, name);
    points.push({ line: i, namePath, ok: point.ok, directive, hasChildren, yaml });
    i = next;
  }
  for (const pending of subtestNames) {
    if (pending !== undefined) warnings.push(`Subtest "${pending}" has no result (truncated output?)`);
  }
  return points;
}

function toResult(point: TapPoint, file: string): TapResult {
  const namePath = TEST_FILE_RE.test(point.namePath[0] ?? '') ? point.namePath.slice(1) : point.namePath;
  const name = namePath.join(ID_SEPARATOR);
  const result: TapResult = { id: joinId(file, name), file, name, ok: point.ok };
  if (point.directive) result.directive = point.directive;
  const duration = Number(point.yaml.duration_ms);
  if (point.yaml.duration_ms !== undefined && Number.isFinite(duration)) result.durationMs = duration;
  if (point.yaml.error !== undefined) result.error = point.yaml.error;
  return result;
}

/**
 * Parses the TAP output of one `node --test --test-reporter=tap` run. Never throws: whatever
 * could not be understood is reported in `warnings`.
 */
export function parseTap(text: string, runIndex: number, options: ParseTapOptions = {}): ParsedRun {
  const warnings: string[] = [];
  let points: TapPoint[];
  try {
    points = scan(String(text ?? '').split(/\r?\n/), warnings);
  } catch (error) {
    warnings.push(`Parser error: ${error instanceof Error ? error.message : String(error)}`);
    points = [];
  }

  const leaves = points.filter((point) => !point.hasChildren);
  if (options.file !== undefined) {
    const file = normalizeFile(options.file);
    return { runIndex, results: leaves.map((point) => toResult(point, file)), warnings };
  }

  // Every node under one top-level test lives in the same file; learn it from any node that says.
  const fileByTop = new Map<string, string>();
  for (const point of points) {
    const top = point.namePath[0] ?? '';
    if (TEST_FILE_RE.test(top)) fileByTop.set(top, normalizeFile(top));
    else if (point.yaml.location && !fileByTop.has(top)) fileByTop.set(top, locationToFile(point.yaml.location, options.rootDir));
  }

  const results = leaves.map((point) => {
    const own = point.yaml.location ? locationToFile(point.yaml.location, options.rootDir) : undefined;
    return toResult(point, own ?? fileByTop.get(point.namePath[0] ?? '') ?? '');
  });
  return { runIndex, results, warnings };
}
