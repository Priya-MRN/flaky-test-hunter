import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cycleWorkflow } from '../src/night/workflow.js';

/** Writes the real cycle graph to omega.workflow.json, so Studio and `omega workflow validate` see it. */
const target = fileURLToPath(new URL('../omega.workflow.json', import.meta.url));
writeFileSync(target, `${JSON.stringify(cycleWorkflow().workflow, null, 2)}\n`, 'utf8');
console.log(`wrote ${target}`);
