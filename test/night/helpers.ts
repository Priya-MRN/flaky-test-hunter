import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { parseTap, type ParsedRun } from '../../src/night/tap.js';

export const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));
export const SAMPLE_TARGET_DIR = fileURLToPath(new URL('../../sample-target/', import.meta.url));

/** Real `node --test --test-isolation=none --test-reporter=tap` captures from sample-target/. */
export const RUN_FIXTURES = ['run-1.tap', 'run-2.tap', 'run-3.tap', 'run-4.tap'] as const;

export function loadFixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), 'utf8');
}

export function parseFixtures(names: readonly string[]): ParsedRun[] {
  return names.map((name, index) => parseTap(loadFixture(name), index));
}

export function readSample(relativePath: string): string {
  return readFileSync(join(SAMPLE_TARGET_DIR, relativePath), 'utf8');
}

/** A fresh temp folder removed when the test ends. */
export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'night-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const IDS = {
  broken: 'test/broken-always.test.js > bulkDiscount applies at exactly the bulk threshold',
  random: 'test/flaky-random.test.js > a small order stays under the small-order limit',
  timing: 'test/flaky-timing.test.js > slug job finishes before the timeout',
  sharedFirst: 'test/flaky-shared-state.test.js > visit counter > counts the first visit',
  sharedSecond: 'test/flaky-shared-state.test.js > visit counter > counts the second visit',
} as const;
