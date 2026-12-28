import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the page never turns a string into HTML', () => {
  assert.doesNotMatch(read('public/index.html'), /innerHTML|outerHTML|insertAdjacentHTML|setHTML|document\.write|createContextualFragment|DOMParser|srcdoc/);
});

test('the sample feed the page loads is the same as data/', () => {
  for (const file of ['events.json', 'night-logs.md']) assert.equal(read(`public/data/${file}`), read(`data/${file}`), file);
});
