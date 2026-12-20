import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slug.js';

test('slugify lowercases and hyphenates words', () => {
  assert.equal(slugify('Hello World Again'), 'hello-world-again');
});

test('slugify strips accents and punctuation', () => {
  assert.equal(slugify('  Crème Brûlée: 2 ways!  '), 'creme-brulee-2-ways');
});
