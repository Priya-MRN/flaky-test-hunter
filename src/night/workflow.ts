import {
  agentStep,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  toolStep,
  type AgentSpec,
  type AgentWorkflowErrorHandler,
  type AgentWorkflowStepError,
  type JsonObject,
  type OmegaWorkflow,
  type OmegaWorkflowStep,
} from '@future-agi/omega-core';

/**
 * The night-shift cycle: one Omega workflow run per cycle, a crew of two agents and six tool workers.
 * Tools are named, never imported, so the graph can be exported and validated without the tool code.
 */

export const CYCLE_WORKFLOW_ID = 'night-cycle';
export const CREW_MODEL = 'ollama:llama3.2:3b';

const MINUTE_MS = 60_000;

export type CrewKind = 'agent' | 'tool';

export interface CrewMember {
  readonly id: string;
  readonly role: string;
  readonly kind: CrewKind;
}

const CREW = {
  workspaceKeeper: { id: 'workspace-keeper', role: 'prepares and verifies the disposable clone of the suite', kind: 'tool' },
  rerunner: { id: 'rerunner', role: 'reruns the suite (and each fix) many times and keeps the TAP files', kind: 'tool' },
  classifier: { id: 'classifier', role: 'sorts tests into stable, flaky and broken from the reruns', kind: 'tool' },
  triage: { id: 'triage-agent', role: "reads the classify excerpts and names each failure's cause", kind: 'agent' },
  fixPlanner: { id: 'fix-planner', role: 'turns the diagnosis (or heuristics) into fix plans with stable fix keys', kind: 'tool' },
  fixer: { id: 'fixer', role: 'applies each fix on its own nightshift branch, once', kind: 'tool' },
  reportWriter: { id: 'report-writer', role: 'writes the cycle report and the morning report', kind: 'tool' },
  reporter: { id: 'reporter-agent', role: 'writes the morning brief a human reads first', kind: 'agent' },
} as const satisfies Record<string, CrewMember>;

/** The crew, in the order they work. */
export function crewRoster(): CrewMember[] {
  return Object.values(CREW).map(({ id, role, kind }) => ({ id, role, kind }));
}

function said(member: CrewMember): string {
  return `${member.id}: ${member.role}`;
}

/** Per-step budgets (`config.timeoutMs`). */
export const STEP_TIMEOUT_MS = {
  prepare: 2 * MINUTE_MS,
  rerun: 15 * MINUTE_MS,
  classify: 2 * MINUTE_MS,
  // No `diagnose` budget: a map step has no `onError`, so a step timeout would fail the cycle. Each per-test call has
  // its own budget ({@link TRIAGE_CALL_TIMEOUT_MS}) and fallback instead.
  plan_fixes: 2 * MINUTE_MS,
  apply_fixes: 5 * MINUTE_MS,
  verify: 15 * MINUTE_MS,
  report: 2 * MINUTE_MS,
  brief: 5 * MINUTE_MS,
} as const;

/** One per-test triage call. */
export const TRIAGE_CALL_TIMEOUT_MS = 4 * MINUTE_MS;

/** Only the steps whose tools resume on their own are retried. */
export const STEP_RETRY = { maxAttempts: 2, backoffMs: 2000 } as const;

/** The workflow input every cycle run gets. */
export interface CycleInput extends JsonObject {
  nightId: string;
  cycleId: string;
  reruns: number;
}

const NIGHT = '{{input.nightId}}';
const CYCLE = '{{input.cycleId}}';
const RERUNS = '{{input.reruns}}';
const CYCLE_ARGS = { nightId: NIGHT, cycleId: CYCLE } as const;
const BRIEF_INPUT_PREFIX = 'Report summary:\n';

/** One deterministic tool step: which crew member runs which tool with which arguments. */
interface ToolWorker {
  readonly tool: string;
  readonly member: CrewMember;
  /** What the member does in this step, when it differs from its crew role. */
  readonly role?: string;
  readonly args: JsonObject;
  /** Only tools that resume on their own are retried ({@link STEP_RETRY}). */
  readonly retry?: boolean;
}

/** The tool steps, keyed by node id. The two agents sit between them (see `cycleWorkflow`). */
const WORKERS = {
  prepare: { tool: 'prepare_workspace', member: CREW.workspaceKeeper, args: { nightId: NIGHT }, retry: true },
  rerun: { tool: 'run_suite', member: CREW.rerunner, args: { ...CYCLE_ARGS, reruns: RERUNS }, retry: true },
  classify: { tool: 'classify_results', member: CREW.classifier, args: CYCLE_ARGS },
  plan_fixes: { tool: 'plan_fixes', member: CREW.fixPlanner, args: { ...CYCLE_ARGS, diagnosis: '{{nodes.diagnose}}' } },
  apply_fixes: { tool: 'apply_fix', member: CREW.fixer, args: { nightId: NIGHT, plans: '{{nodes.plan_fixes.content.plans}}' } },
  verify: {
    tool: 'verify_fix',
    member: CREW.rerunner,
    role: 'reruns each applied fix on its branch and keeps or reverts it',
    args: { ...CYCLE_ARGS, reruns: RERUNS },
  },
  report: { tool: 'write_report', member: CREW.reportWriter, args: CYCLE_ARGS },
} as const satisfies Record<string, ToolWorker>;

/** A short, text-free summary of a failed step for the step output. */
export function stepErrorSummary(error: AgentWorkflowStepError): string {
  return `${error.nodeId} failed after ${error.attempts} attempt(s): ${error.name}${error.code ? ` (${error.code})` : ''}`;
}

/** A down or garbled model must never fail the cycle: the step succeeds with `fallback(input)` as its content. */
function modelFallback(fallback: (input: unknown) => string): AgentWorkflowErrorHandler {
  return (error, input) => ({ update: { content: fallback(input), error: stepErrorSummary(error) } });
}

/** The reporter's fallback: the plain report summary it was given. */
export function summaryFromBriefInput(input: unknown): string {
  const text = typeof input === 'string' ? input : '';
  return text.startsWith(BRIEF_INPUT_PREFIX) ? text.slice(BRIEF_INPUT_PREFIX.length) : text;
}

/** Low temperature: the crew's answers feed deterministic steps. */
export const CREW_TEMPERATURE = 0;

function crewAgent(member: CrewMember, name: string, instructions: string, extra: Partial<AgentSpec> = {}): AgentSpec {
  return { id: member.id, name, description: member.role, instructions, model: CREW_MODEL, tools: [], temperature: CREW_TEMPERATURE, ...extra };
}

/** The categories the triage agent may answer with (`unknown` is the rules' own "no opinion"). */
export const TRIAGE_CATEGORIES = ['random', 'timing', 'shared-state', 'real-bug'] as const;

/** One JSON object per test; Ollama gets it as `format`, so the model is held to it. */
export const TRIAGE_OUTPUT_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  required: ['category', 'evidence'],
  properties: {
    category: { type: 'string', enum: [...TRIAGE_CATEGORIES] },
    evidence: { type: 'string', maxLength: 200 },
  },
};

const TRIAGE_INSTRUCTIONS = [
  'You name why ONE failing test fails.',
  'Categories: random (random values), timing (timeouts, sleeps, races), shared-state (state shared between tests), real-bug (the code is wrong; a test that fails every run is a real-bug).',
  'Answer with ONE JSON object only, no other text: {"category": "<category>", "evidence": "<short quote from the error or source>"}',
  'Example: {"category": "timing", "evidence": "Promise.race([job, sleep(5)])"}',
].join('\n');

/** The per-test prompt: one excerpt from classify_results. */
export const TRIAGE_INPUT = ['Test: {{input.id}}', 'Failed in {{input.failRate}} of the reruns (1 = every run).', 'Error:', '{{input.error}}', 'Source:', '{{input.source}}'].join('\n');

/**
 * The triage agent asked about one test. `metadata.omega.framework.output` is where omega-core's `agent({ output })`
 * records an output schema; the runtime sends it as the request's `responseFormat`, which the Ollama provider
 * (built with `nativeStructuredOutput`) passes on as `format`.
 */
function triageAgent(): AgentSpec {
  return crewAgent(CREW.triage, 'Triage agent', TRIAGE_INSTRUCTIONS, {
    metadata: { omega: { framework: { output: { schema: TRIAGE_OUTPUT_SCHEMA, description: 'The cause of one failing test.' } } } },
  });
}

/** The per-test workflow the diagnose map step runs: excerpt in, `{test, answer}` out ('' when the model failed). */
export function triageOneWorkflow(): OmegaWorkflow {
  return defineWorkflow({
    id: 'triage-one',
    name: 'Triage one test',
    description: 'The triage agent names the cause of one failing test.',
    version: '1',
    steps: [
      inputStep('input', { description: 'One excerpt: {id, file, kind, failRate, error, source}.' }),
      agentStep('ask', triageAgent(), {
        inline: true,
        description: said(CREW.triage),
        input: TRIAGE_INPUT,
        config: { timeoutMs: TRIAGE_CALL_TIMEOUT_MS },
        onError: modelFallback(() => ''),
      }),
      outputStep('answer', { description: 'The test and the raw model answer.', input: { test: '{{input.id}}', answer: '{{nodes.ask.content}}' } }),
    ],
  });
}

const REPORTER_INSTRUCTIONS = [
  'You write the morning brief for the team that owns this test suite.',
  'Turn the report summary you get into exactly 5 short lines: what ran, which tests are flaky, which need a human, which fixes are waiting on branches, and what to do first.',
  'On the flaky line, name every flaky test by its file name; never write "and others".',
  'Use only facts from the summary. Plain text, no markdown headings.',
].join('\n');

function toolTimeout(step: keyof typeof STEP_TIMEOUT_MS): JsonObject {
  return { timeoutMs: STEP_TIMEOUT_MS[step] };
}

function workerStep(node: keyof typeof WORKERS): OmegaWorkflowStep {
  const worker: ToolWorker = WORKERS[node];
  return toolStep(node, worker.tool, {
    description: said({ ...worker.member, role: worker.role ?? worker.member.role }),
    arguments: worker.args,
    ...(worker.retry ? { retry: STEP_RETRY } : {}),
    config: toolTimeout(node),
  });
}

/** The cycle graph: linear, no edges, one superstep per step. */
export function cycleWorkflow(): OmegaWorkflow {
  return defineWorkflow({
    id: CYCLE_WORKFLOW_ID,
    name: 'Night shift cycle',
    description: 'One night-shift cycle: rerun the suite, classify, diagnose, plan, fix on branches, verify, report and brief.',
    version: '1',
    steps: [
      inputStep('input', { description: 'Cycle input: {nightId, cycleId, reruns}.' }),
      workerStep('prepare'),
      workerStep('rerun'),
      workerStep('classify'),
      // One short model call per failing test (a small local model loses the thread on one long prompt).
      mapStep('diagnose', triageOneWorkflow(), {
        description: said(CREW.triage),
        inputFrom: 'nodes.classify.content.excerpts',
        maxConcurrency: 1,
        persistence: 'stateless',
      }),
      workerStep('plan_fixes'),
      workerStep('apply_fixes'),
      workerStep('verify'),
      workerStep('report'),
      agentStep('brief', crewAgent(CREW.reporter, 'Reporter agent', REPORTER_INSTRUCTIONS), {
        inline: true,
        description: said(CREW.reporter),
        input: `${BRIEF_INPUT_PREFIX}{{nodes.report.content.summary}}`,
        config: toolTimeout('brief'),
        onError: modelFallback(summaryFromBriefInput),
      }),
      outputStep('final', { description: 'The morning brief of this cycle.', inputFrom: 'nodes.brief.content' }),
    ],
  });
}
