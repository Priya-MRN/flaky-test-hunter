import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentSpec, AgentWorkflowNode, ToolDefinition } from '@future-agi/omega-core';
import { NIGHT_TOOL_NAMES, pickNightTools } from '../../src/night/load-tools.js';
import { CREW_MODEL, CYCLE_WORKFLOW_ID, STEP_RETRY, STEP_TIMEOUT_MS, crewRoster, cycleWorkflow, summaryFromBriefInput, TRIAGE_CALL_TIMEOUT_MS, triageOneWorkflow } from '../../src/night/workflow.js';

const NODE_IDS = ['input', 'prepare', 'rerun', 'classify', 'diagnose', 'plan_fixes', 'apply_fixes', 'verify', 'report', 'brief', 'final'];
const TOOL_OF: Record<string, string> = {
  prepare: 'prepare_workspace',
  rerun: 'run_suite',
  classify: 'classify_results',
  plan_fixes: 'plan_fixes',
  apply_fixes: 'apply_fix',
  verify: 'verify_fix',
  report: 'write_report',
};

function nodeById(id: string): AgentWorkflowNode {
  const node = cycleWorkflow().workflow.nodes.find((candidate) => candidate.id === id);
  assert.ok(node, id);
  return node;
}

test('graph: node ids and order, crew agents without tools, step timeouts and retries', () => {
  const { workflow } = cycleWorkflow();
  assert.equal(workflow.id, CYCLE_WORKFLOW_ID);
  assert.deepEqual(workflow.nodes.map((node) => node.id), NODE_IDS);
  // Linear: every edge joins a node to the next one.
  for (const edge of workflow.edges) assert.equal(NODE_IDS.indexOf(edge.target), NODE_IDS.indexOf(edge.source) + 1, edge.id);

  for (const [id, toolName] of Object.entries(TOOL_OF)) {
    const node = nodeById(id);
    assert.equal(node.kind, 'tool', id);
    assert.equal(node.config?.tool, toolName, id);
  }
  // diagnose is a map step: the triage agent is asked once per failing test, in the per-test child workflow.
  const diagnose = nodeById('diagnose');
  assert.equal(diagnose.kind, 'map');
  assert.equal(diagnose.config?.maxConcurrency, 1, 'one model call at a time on the local model');
  const ask = triageOneWorkflow().workflow.nodes.find((node) => node.id === 'ask');
  assert.ok(ask);
  for (const [id, node] of [['diagnose/ask', ask], ['brief', nodeById('brief')]] as const) {
    const agent = node.config?.agent as unknown as AgentSpec;
    assert.equal(node.kind, 'agent', id);
    assert.deepEqual(agent.tools, [], id);
    assert.equal(agent.model, CREW_MODEL, id);
    assert.equal(agent.temperature, 0, id);
    assert.equal(typeof node.onError, 'function', `${id} falls back instead of failing`);
  }
  assert.equal(ask.config?.timeoutMs, TRIAGE_CALL_TIMEOUT_MS, 'each triage call has its own budget and fallback');
  assert.equal((ask.config?.agent as unknown as AgentSpec).id, 'triage-agent');
  assert.equal((nodeById('brief').config?.agent as unknown as AgentSpec).id, 'reporter-agent');

  for (const [id, timeoutMs] of Object.entries(STEP_TIMEOUT_MS)) assert.equal(nodeById(id).config?.timeoutMs, timeoutMs, id);
  for (const id of NODE_IDS.filter((nodeId) => nodeId in TOOL_OF || nodeId === 'diagnose' || nodeId === 'brief')) {
    const expected = id === 'prepare' || id === 'rerun' ? STEP_RETRY : undefined;
    assert.deepEqual(nodeById(id).config?.retry, expected, id);
  }

  const roster = crewRoster();
  assert.deepEqual(
    roster.map((member) => `${member.kind}:${member.id}`).sort(),
    ['agent:reporter-agent', 'agent:triage-agent', 'tool:classifier', 'tool:fix-planner', 'tool:fixer', 'tool:report-writer', 'tool:rerunner', 'tool:workspace-keeper'],
  );
  // Every crew member is named in the step that it works.
  const descriptions = workflow.nodes.map((node) => node.description ?? '').join('\n');
  for (const member of roster) assert.match(descriptions, new RegExp(`^${member.id}:`, 'm'), member.id);
});

test('the reporter fallback is the plain report summary', () => {
  assert.equal(summaryFromBriefInput('Report summary:\n3 flaky tests.'), '3 flaky tests.');
  assert.equal(summaryFromBriefInput({ not: 'text' }), '');
});

test('pickNightTools accepts a tool factory or an array and names what is missing', () => {
  const fake = (name: string) => ({ name, description: name, inputSchema: { type: 'object' }, execute: async () => ({}) }) as unknown as ToolDefinition;
  const all = NIGHT_TOOL_NAMES.map(fake);
  assert.deepEqual(pickNightTools({ createNightTools: () => all, DEFAULT_RERUNS: 20 }).missing, []);
  assert.deepEqual(pickNightTools({ nightTools: all.slice(1) }).missing, ['prepare_workspace']);
  assert.deepEqual(pickNightTools({}).missing, [...NIGHT_TOOL_NAMES]);
});
