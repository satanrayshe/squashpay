import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closingRefs, mentions } from '../src/keywords.js';

const R = 'acme/widgets';

test('all nine closing keywords count, in any case, with an optional colon', () => {
  const words = ['close', 'closes', 'closed', 'fix', 'fixes', 'fixed', 'resolve', 'resolves', 'resolved'];
  words.forEach((w, i) => assert.deepEqual(closingRefs(`${w} #${i + 1}`, R), [i + 1], w));
  assert.deepEqual(closingRefs('FIXES: #4\nClosed #5', R), [4, 5]);
});

test('a mention is not a closing reference', () => {
  for (const text of ['related to #7', 'see #7', '#7', 'part of #7', 'does not fix the bug in #7 yet', 'prefixes #7', 'hotfix #7']) {
    assert.deepEqual(closingRefs(text, R), [], text);
    assert.deepEqual(mentions(text, R), [7], text);
  }
});

test('qualified and URL references resolve only for the same repository', () => {
  assert.deepEqual(closingRefs('Fixes acme/widgets#3 and closes other/repo#4', R), [3]);
  assert.deepEqual(closingRefs('Resolves https://github.com/acme/widgets/issues/9', R), [9]);
  assert.deepEqual(closingRefs('Resolves https://github.com/other/repo/issues/9', R), []);
  assert.deepEqual(closingRefs('fixes ACME/Widgets#3', R), [3]);
});

test('references inside code and HTML comments are ignored', () => {
  const text = 'Adds docs.\n<!-- Closes #1 -->\n```\nfixes #2\n```\nand `closes #3` inline. Closes #4';
  assert.deepEqual(closingRefs(text, R), [4]);
  assert.deepEqual(mentions(text, R), [4]);
});

test('several references are returned once each, sorted', () => {
  assert.deepEqual(closingRefs('Fixes #12, fixes #3. Closes #12', R), [3, 12]);
  assert.deepEqual(closingRefs('', R), []);
  assert.deepEqual(closingRefs(null, R), []);
});

test('mentions cover pull request URLs and skip other repositories', () => {
  assert.deepEqual(mentions('see #3, acme/widgets#4, x/y#5, https://github.com/acme/widgets/pull/6, abc#7', R), [3, 4, 6]);
});
