// Runs omega.eval.json against the local Ollama model through omega-core's EvalRunner.
// `omega eval` has no Ollama provider (see `omega eval --help`), so this uses the API instead.
// Usage: npm run eval:agent   (OLLAMA_HOST overrides http://127.0.0.1:11434)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EvalRunner,
  OmegaRuntime,
  ProviderRegistry,
  SkillRegistry,
  ToolRegistry,
  createProviderFromModel,
  parseEvalSuite,
  summarizeEvalSuiteResult,
  type AgentSpec
} from "@future-agi/omega-core";
import { sandboxTools } from "../tools.js";
import { scaffoldSkills } from "../skills.js";

const OLLAMA_HOST = process.env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434";
const MODEL = "ollama:llama3.2:3b";

const spec = JSON.parse(readFileSync("omega.agent.json", "utf8")) as AgentSpec;
const agent: AgentSpec = { ...spec, model: MODEL };
const suite = parseEvalSuite(JSON.parse(readFileSync("omega.eval.json", "utf8")));
const minPassRateRaw = suite.metadata?.minPassRate;
const minPassRate = typeof minPassRateRaw === "number" ? minPassRateRaw : 1;

const providers = new ProviderRegistry().register(
  createProviderFromModel(MODEL, { env: { ...process.env, OLLAMA_HOST } })
);
// The spec declares these tools and skills, and the agent contract blocks a run when any is unregistered.
const tools = new ToolRegistry();
for (const tool of sandboxTools) tools.register(tool);
const skills = new SkillRegistry();
for (const skill of scaffoldSkills) skills.register(skill);
const runtime = new OmegaRuntime({ providers, tools, skills });

console.error(`Running ${suite.cases.length} cases of ${suite.id} on ${MODEL} at ${OLLAMA_HOST} ...`);
const result = await new EvalRunner({ runtime, agent }).runSuite(suite);

const rows = result.caseResults.map((c) => ({
  case: c.id,
  result: c.error !== undefined ? "ERROR" : c.passed ? "pass" : "FAIL",
  score: Number(c.score.toFixed(2)),
  failedJudges: c.error ?? c.judgeResults.filter((j) => !j.passed).map((j) => j.id).join(", ")
}));
console.table(rows);

const total = result.caseResults.length;
const passRate = total === 0 ? 0 : result.passedCases / total;
const errored = result.caseResults.filter((c) => c.error !== undefined).length;

const outDir = join("runs", "evals");
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(outDir, `agent-${stamp}.json`);
writeFileSync(
  outFile,
  JSON.stringify(
    {
      model: MODEL,
      ollamaHost: OLLAMA_HOST,
      minPassRate,
      passRate,
      gatePassed: passRate >= minPassRate,
      summary: summarizeEvalSuiteResult(result)
    },
    null,
    2
  ) + "\n"
);

console.log(
  `${result.passedCases}/${total} cases passed (${(passRate * 100).toFixed(0)}%, gate ${(minPassRate * 100).toFixed(0)}%)` +
    (errored > 0 ? `, ${errored} errored (is Ollama running at ${OLLAMA_HOST}?)` : "") +
    `. Result: ${outFile}`
);
if (passRate < minPassRate) process.exitCode = 1;
