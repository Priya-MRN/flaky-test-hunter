import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface AtomicWriteOptions {
  /** Test hook: runs after the temp file is written and fsynced, before the rename. */
  onBeforeRename?: (tmpPath: string) => void;
}

const RENAME_RETRIES = 5;
const RENAME_RETRY_MS = 20;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Windows can briefly refuse a rename while another process (e.g. an indexer) holds the target open. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (attempt >= RENAME_RETRIES || code === undefined || !RETRYABLE_RENAME_CODES.has(code)) throw error;
      sleepSync(RENAME_RETRY_MS);
    }
  }
}

export function tmpPathFor(path: string): string {
  return join(dirname(path), `${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
}

/**
 * Writes `data` to a temp file next to `path`, fsyncs it, then renames it over `path`.
 * A crash at any point leaves either the old file or the new file, never a partial one.
 */
export function atomicWriteFile(path: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tmpPathFor(path);
  try {
    const fd = openSync(tmp, 'wx');
    try {
      writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    options.onBeforeRename?.(tmp);
    renameWithRetry(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function atomicWriteJson(path: string, value: unknown, options: AtomicWriteOptions = {}): void {
  atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

/** Reads and parses a JSON file; returns `fallback` when it is missing or not valid JSON. */
export function readJsonOr<T>(path: string, fallback: T): T {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return fallback;
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
