import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agreementOf, agreementSentence, decideCategory, parseTriageAnswers, triageAnswersOf } from '../../src/night/diagnosis.js';
import { localName } from '../../src/night/fix-strategies.js';
import { branchSlug, trimDashes } from '../../src/night/paths.js';
import { MORNING_BRIEF_HEADING, withMorningBrief } from '../../src/night/report.js';

test('decideCategory: the model wins when it agrees or the rules say unknown; the rules win a disagreement', () => {
  assert.deepEqual(decideCategory('random', 'random'), { category: 'random', source: 'model', modelCategory: 'random', heuristicCategory: 'random', agreed: true });
  assert.deepEqual(decideCategory('timing', 'unknown'), { category: 'timing', source: 'model', modelCategory: 'timing', heuristicCategory: 'unknown', agreed: false });
  assert.deepEqual(decideCategory('random', 'timing'), {
    category: 'timing',
    source: 'model+heuristic-disagree',
    modelCategory: 'random',
    heuristicCategory: 'timing',
    agreed: false,
  });
  assert.deepEqual(decideCategory(undefined, 'shared-state'), { category: 'shared-state', source: 'heuristic', heuristicCategory: 'shared-state', agreed: false });
});

test('decideCategory: rules shared-state beat model real-bug (regression: night-2026-12-21-0908)', () => {
  const decision = decideCategory('real-bug', 'shared-state');
  assert.equal(decision.category, 'shared-state');
  assert.equal(decision.source, 'model+heuristic-disagree');
});

test('agreementOf counts agreements and missing answers; the sentence names both', () => {
  const agreement = agreementOf([decideCategory('random', 'random'), decideCategory('random', 'timing'), decideCategory(undefined, 'timing')]);
  assert.deepEqual(agreement, { agreed: 1, total: 3, unanswered: 1 });
  assert.equal(agreementSentence(agreement), 'triage-agent agreed with the rules on 1 of 3 tests (1 without a usable answer)');
  assert.equal(agreementSentence({ agreed: 2, total: 2, unanswered: 0 }), 'triage-agent agreed with the rules on 2 of 2 tests');
});

test('parseTriageAnswers: one JSON object per test, prose around it allowed, bad answers dropped', () => {
  const answers = triageAnswersOf([
    { test: 'a', answer: 'Here: {"category": "Timing", "evidence": "sleep(5)"}' },
    { test: 'b', answer: '' },
    { test: 'c', answer: '{"category": "cosmic rays"}' },
    { test: 'd', answer: '[{"category": "random"}]' },
    { nope: true },
    'text',
  ]);
  assert.deepEqual(answers.map((answer) => answer.test), ['a', 'b', 'c', 'd']);
  assert.deepEqual(parseTriageAnswers(answers), [
    { test: 'a', category: 'timing', evidence: 'sleep(5)' },
    { test: 'd', category: 'random' },
  ]);
  assert.deepEqual(triageAnswersOf(''), []);
});

test('withMorningBrief puts the brief on top and replaces an old one', () => {
  const report = '# Morning report: night n1\n\nCycles: c1.\n';
  const once = withMorningBrief(report, 'First brief.');
  assert.equal(once, `${MORNING_BRIEF_HEADING}\n\nFirst brief.\n\n---\n\n${report}`);
  assert.equal(withMorningBrief(once, 'Second brief.'), `${MORNING_BRIEF_HEADING}\n\nSecond brief.\n\n---\n\n${report}`);
  assert.equal(withMorningBrief(once, ''), report, 'an empty brief only removes the old one');
  assert.equal(withMorningBrief(withMorningBrief(report, 'a\n\n---\n\nb'), 'c'), `${MORNING_BRIEF_HEADING}\n\nc\n\n---\n\n${report}`);
});

/** Runs `work` and fails when it takes longer than `ms` (a quadratic regex takes seconds on these inputs). */
function fast(name: string, ms: number, work: () => void): void {
  const start = performance.now();
  work();
  const took = performance.now() - start;
  assert.ok(took < ms, `${name} took ${took.toFixed(0)} ms`);
}

test('the S8786 rewrites keep behaviour and stay linear on pathological input', () => {
  assert.equal(localName('a as b'), 'b');
  assert.equal(localName('cartTotal'), 'cartTotal');
  assert.equal(localName('a  as\tb'), 'b');
  assert.equal(localName('as'), 'as');
  assert.equal(trimDashes('--a-b--'), 'a-b');
  assert.equal(trimDashes('---'), '');
  assert.equal(branchSlug('test/flaky-random.test.js', 'random'), 'flaky-random-random');
  assert.equal(branchSlug('test/__weird__ name!.spec.ts', 'timing'), 'weird-name-timing');
  assert.equal(branchSlug('test/!!!.test.js', 'timing'), 'test-timing');

  const spaces = ' '.repeat(200_000);
  fast('localName', 500, () => assert.equal(localName(`a${spaces}x${spaces}b`), `a${spaces}x${spaces}b`));
  const dashes = '-'.repeat(200_000);
  fast('trimDashes', 500, () => assert.equal(trimDashes(`${dashes}a${dashes}b${dashes}`), `a${dashes}b`));
  fast('branchSlug', 500, () => assert.equal(branchSlug(`test/a${'!'.repeat(200_000)}b.test.js`, 'random'), 'a-b-random'));
});
