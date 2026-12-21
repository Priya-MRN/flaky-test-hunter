import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { echoModel, tool, type JsonObject, type ModelProvider, type ToolDefinition } from '@future-agi/omega-core';
import { atomicWriteFile } from '../../src/night/fsx.js';
import { fixKeyFor, Ledger } from '../../src/night/ledger.js';
import { createRunner, cycleFiles, runOrResumeCycle, type CycleOutcome, type CycleRequest, type NightRunner, type SavedCheckpoint } from '../../src/night/runner.js';
import { CREW_MODEL } from '../../src/night/workflow.js';
import { IDS, tempDir } from './helpers.js';

/**
 * Fakes of the seven night tools that follow the T4 contract, with no git, node or network. Side effects
 * (planned, applied, verified fixes) go through the real Ledger, so resume tests can count them.
 */

export const NIGHT = 'fake-night';
export const FLAKY_FILE = 'test/flaky-random.test.js';
export const FLAKY_FIX_KEY = fixKeyFor(FLAKY_FILE, 'random', 'baseline-sha');

export interface ToolCall {
  readonly name: string;
  readonly input: JsonObject;
}

export interface FakeHooks {
  /** Runs when a tool is called, before it does anything. */
  before?: (name: string, input: JsonObject) => void;
  /** Runs right after apply_fix recorded `applied` for a fix key. */
  afterApplied?: (fixKey: string) => void;
}

export type FakeModel = 'scripted' | 'echo' | 'throwing';

export interface FakeNight {
  readonly runsDir: string;
  readonly night: NightRunner;
  readonly calls: ToolCall[];
  readonly hooks: FakeHooks;
  /** How many times the fixer really changed something (not counting skips of applied fixes). */
  readonly applyEffects: Map<string, number>;
  /** Model calls made so far. */
  modelCalls: number;
  ledger(): Ledger;
  run(cycleId: string, request?: Partial<CycleRequest>): Promise<CycleOutcome>;
  logLines(): JsonObject[];
  checkpointHistory(cycleId: string): SavedCheckpoint[];
}

export const SCRIPTED_DIAGNOSIS = JSON.stringify([{ test: IDS.random, category: 'random', evidence: 'randomInt', fix: 'seed it' }]);

function readJsonl<T>(file: string): T[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}

function fakeModel(kind: FakeModel, onCall: () => void): ModelProvider {
  const base = echoModel(CREW_MODEL);
  if (kind === 'echo') return base;
  return {
    ...base,
    async generate() {
      onCall();
      if (kind === 'throwing') throw new Error('model down');
      return { content: SCRIPTED_DIAGNOSIS };
    },
  };
}

function nightTools(runsDir: string, fake: Pick<FakeNight, 'calls' | 'hooks' | 'applyEffects' | 'ledger'>): ToolDefinition[] {
  const define = (name: string, run: (input: JsonObject) => JsonObject): ToolDefinition =>
    tool({
      name,
      description: `Fake ${name}`,
      inputSchema: { type: 'object' },
      async execute(input: JsonObject) {
        fake.calls.push({ name, input });
        fake.hooks.before?.(name, input);
        return run(input);
      },
    });
  const runs = (input: JsonObject) => ({ runs: Number(input.reruns), files: 4, infraErrors: 0, tapDir: join(runsDir, 'tap') });
  return [
    define('prepare_workspace', () => ({ workDir: join(runsDir, '..', 'work'), baseSha: 'baseline-sha' })),
    define('run_suite', runs),
    define('classify_results', () => ({
      tests: 5,
      stable: 3,
      flaky: [IDS.random],
      broken: [IDS.broken],
      infraErrors: 0,
      excerpts: [{ id: IDS.random, file: FLAKY_FILE, kind: 'flaky', failRate: 0.3, error: 'expected total <= 70', source: 'randomInt(1, 10)' }],
    })),
    define('plan_fixes', (input) => {
      const source = String(input.diagnosis).includes(IDS.random) ? 'model' : 'heuristic';
      fake.ledger().record(FLAKY_FIX_KEY, 'planned', { file: FLAKY_FILE, category: 'random', source });
      return { plans: [{ test: IDS.random, file: FLAKY_FILE, category: 'random', fixKey: FLAKY_FIX_KEY, source }], dropped: 0 };
    }),
    define('apply_fix', (input) => {
      const ledger = fake.ledger();
      const results = (input.plans as JsonObject[]).map((plan) => {
        const fixKey = String(plan.fixKey);
        if (ledger.has(fixKey, 'applied')) return { fixKey, status: 'already-applied' };
        fake.applyEffects.set(fixKey, (fake.applyEffects.get(fixKey) ?? 0) + 1);
        ledger.record(fixKey, 'applied', { branch: `nightshift/${NIGHT}/flaky-random-random`, commit: 'c0ffee' });
        fake.hooks.afterApplied?.(fixKey);
        return { fixKey, status: 'applied' };
      });
      return { results };
    }),
    define('verify_fix', () => {
      const ledger = fake.ledger();
      if (ledger.has(FLAKY_FIX_KEY, 'applied')) ledger.record(FLAKY_FIX_KEY, 'verified', { fails: 0 });
      return { results: [{ fixKey: FLAKY_FIX_KEY, verdict: 'verified' }] };
    }),
    define('write_report', (input) => {
      const reportPath = join(runsDir, NIGHT, 'morning-report.md');
      const summary = `Morning report: night ${NIGHT}, cycle ${String(input.cycleId)}. Flaky: ${FLAKY_FILE}.`;
      atomicWriteFile(reportPath, `# ${summary}\n`);
      return { reportPath, summary };
    }),
  ];
}

/** A night with fake tools and a fake model registered under the id the crew's `ollama:` model resolves to. */
export function fakeNight(t: TestContext, model: FakeModel = 'scripted', now?: () => Date): FakeNight {
  const runsDir = join(tempDir(t), 'runs');
  const ledgerFile = join(runsDir, NIGHT, 'ledger.jsonl');
  const fake = {
    calls: [] as ToolCall[],
    hooks: {} as FakeHooks,
    applyEffects: new Map<string, number>(),
    modelCalls: 0,
    ledger: () => new Ledger(ledgerFile),
  };
  const provider = fakeModel(model, () => {
    fake.modelCalls += 1;
  });
  const night = createRunner({ runsDir, nightId: NIGHT, tools: nightTools(runsDir, fake), providers: [provider], now });
  return Object.assign(fake, {
    runsDir,
    night,
    run: (cycleId: string, request: Partial<CycleRequest> = {}) => runOrResumeCycle(night, { cycleId, reruns: 3, ...request }),
    logLines: () => readJsonl<JsonObject>(night.files.shiftLog),
    checkpointHistory: (cycleId: string) => readJsonl<SavedCheckpoint>(cycleFiles(runsDir, NIGHT, cycleId).checkpointLog),
  });
}
