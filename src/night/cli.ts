import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isValidNightId, NIGHT_ID_RE } from './runner.js';

/* ---------- shared CLI helpers (`npm run cycle`, `npm run shift`) ---------- */

export interface CliFlags {
  readonly strings: Record<string, string | undefined>;
  readonly booleans: Record<string, boolean>;
}

/**
 * Parses `--flag value` options. PowerShell's npm.ps1 shim drops the `--` of `npm run x -- --night n`, so npm
 * takes every flag as its own config set to `"true"` (`npm_config_<flag>`) and passes only the bare values on,
 * in command-line order. Such flags take those values in the order of `stringNames`, the documented order.
 */
export function parseCliFlags(
  argv: readonly string[],
  stringNames: readonly string[],
  booleanNames: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): CliFlags {
  const options = Object.fromEntries([
    ...stringNames.map((name) => [name, { type: 'string' as const }]),
    ...booleanNames.map((name) => [name, { type: 'boolean' as const }]),
  ]);
  const { values, positionals } = parseArgs({ args: [...argv], options, allowPositionals: true });
  const own = values as Record<string, string | boolean | undefined>;
  const fromNpm = (name: string) => env[`npm_config_${name.replaceAll('-', '_')}`];
  const bare = [...positionals];
  const strings: Record<string, string | undefined> = {};
  for (const name of stringNames) {
    const npmValue = fromNpm(name);
    strings[name] = (own[name] as string | undefined) ?? (npmValue === 'true' ? bare.shift() : npmValue);
  }
  if (bare.length > 0) throw new UsageError(`Unexpected argument(s): ${bare.join(' ')}`);
  return { strings, booleans: Object.fromEntries(booleanNames.map((name) => [name, own[name] === true || fromNpm(name) === 'true'])) };
}

/** Thrown for a bad flag; the CLIs print it and exit 2. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/** `--night`, defaulting to today's local date as yyyy-mm-dd. */
export function nightFlag(value: string | undefined, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const nightId = value ?? `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  if (!isValidNightId(nightId)) throw new UsageError(`--night must match ${NIGHT_ID_RE.source} (start with a letter or digit, no ".."): "${nightId}"`);
  return nightId;
}

export function numberFlag(name: string, value: string, options: { integer?: boolean; max?: number } = {}): number {
  const parsed = Number(value);
  const ok = Number.isFinite(parsed) && parsed > 0 && (!options.integer || Number.isInteger(parsed)) && parsed <= (options.max ?? Infinity);
  if (!ok) throw new UsageError(`--${name} must be a positive ${options.integer ? 'integer' : 'number'}${options.max ? ` up to ${options.max}` : ''}: "${value}"`);
  return parsed;
}

/** The tools refuse more reruns than this (their `MAX_RERUNS`); the CLIs check it up front. */
export const RERUNS_LIMIT = 200;

export function rerunsFlag(value: string): number {
  return numberFlag('reruns', value, { integer: true, max: RERUNS_LIMIT });
}

/** First Ctrl+C fires `drain`, the second fires `signal`. */
export function interruptControls(): { drain: AbortSignal; signal: AbortSignal } {
  const drain = new AbortController();
  const abort = new AbortController();
  process.on('SIGINT', () => {
    if (drain.signal.aborted) {
      console.error('Second Ctrl+C: aborting the step in flight.');
      abort.abort(new Error('interrupted twice'));
    } else {
      console.error('Ctrl+C: finishing the current step, then stopping (press again to abort).');
      drain.abort(new Error('interrupted'));
    }
  });
  return { drain: drain.signal, signal: abort.signal };
}

export function isMainModule(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === moduleUrl;
}

/** Runs a CLI body: a {@link UsageError} exits 2, any other error exits 1. */
export function runCli(body: () => Promise<number>): void {
  body().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(error instanceof UsageError ? 2 : 1);
    },
  );
}
