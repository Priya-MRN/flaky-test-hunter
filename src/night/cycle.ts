import { defaultRunsDir } from './exec.js';
import { loadNightTools } from './load-tools.js';
import { interruptControls, isMainModule, nightFlag, parseCliFlags, rerunsFlag, runCli } from './cli.js';
import { createRunner, nextCycleId, runOrResumeCycle } from './runner.js';

/** `npm run cycle -- --night <id> [--reruns 20]`: run (or resume) one cycle, outside a shift. */
async function main(): Promise<number> {
  const { strings } = parseCliFlags(process.argv.slice(2), ['night', 'reruns']);
  const nightId = nightFlag(strings.night, new Date());
  const reruns = rerunsFlag(strings.reruns ?? '20');
  const tools = await loadNightTools();
  const runsDir = defaultRunsDir();
  const night = createRunner({ runsDir, nightId, tools });
  const outcome = await runOrResumeCycle(night, { cycleId: nextCycleId(runsDir, nightId), reruns, ...interruptControls() });
  console.log(JSON.stringify(outcome));
  // A drained cycle is `waiting` and resumable: that is a clean stop, not a failure.
  return outcome.status === 'succeeded' || outcome.status === 'waiting' ? 0 : 1;
}

if (isMainModule(import.meta.url)) runCli(main);
