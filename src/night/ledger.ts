import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const FIX_STATES = ['planned', 'applied', 'verified', 'reverted', 'skipped'] as const;
export type FixState = (typeof FIX_STATES)[number];

export interface LedgerEntry {
  ts: string;
  fixKey: string;
  state: FixState;
  data?: unknown;
}

export interface LedgerOptions {
  /** Clock used for `ts`; injectable for tests. */
  now?: () => Date;
}

function isEntry(value: unknown): value is LedgerEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.ts === 'string' &&
    typeof entry.fixKey === 'string' &&
    (FIX_STATES as readonly unknown[]).includes(entry.state)
  );
}

function parseLine(line: string): LedgerEntry | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isEntry(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Append-only JSONL log of fix side effects. The file is re-read on every call so that a
 * restarted process (or a second one) sees what earlier runs already did.
 */
export class Ledger {
  readonly file: string;
  private readonly now: () => Date;

  constructor(file: string, options: LedgerOptions = {}) {
    this.file = file;
    this.now = options.now ?? (() => new Date());
  }

  private readText(): string {
    try {
      return readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  /** All valid entries in file order. Unparseable lines, such as a line cut short by a crash, are skipped. */
  all(): LedgerEntry[] {
    const entries: LedgerEntry[] = [];
    for (const line of this.readText().split('\n')) {
      const entry = line.trim() === '' ? undefined : parseLine(line);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  /** Latest entry for `fixKey`, or undefined. */
  get(fixKey: string): LedgerEntry | undefined {
    let latest: LedgerEntry | undefined;
    for (const entry of this.all()) if (entry.fixKey === fixKey) latest = entry;
    return latest;
  }

  has(fixKey: string, state: FixState): boolean {
    return this.find(fixKey, state) !== undefined;
  }

  private find(fixKey: string, state: FixState): LedgerEntry | undefined {
    return this.all().find((entry) => entry.fixKey === fixKey && entry.state === state);
  }

  /** Idempotent: if `(fixKey, state)` is already recorded, returns that entry and writes nothing. */
  record(fixKey: string, state: FixState, data?: unknown): LedgerEntry {
    if (!FIX_STATES.includes(state)) throw new Error(`Unknown ledger state: ${String(state)}`);
    const existing = this.find(fixKey, state);
    if (existing) return existing;

    const entry: LedgerEntry = { ts: this.now().toISOString(), fixKey, state, data };
    const text = this.readText();
    // A crash mid-append can leave a partial last line; start on a fresh line so ours stays parseable.
    const prefix = text.length > 0 && !text.endsWith('\n') ? '\n' : '';
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }
}

/** Stable key for one fix: the same test, category and source content always give the same key. */
export function fixKeyFor(testFile: string, category: string, sourceSha256: string): string {
  return `fix:${testFile.replaceAll('\\', '/')}:${category}:${sourceSha256}`;
}
