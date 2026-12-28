import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST } from '../api/handover.ts';
import { GET } from '../api/health.ts';

const empty = {
  hotel: { id: 'lumen-sg', name: 'Lumen Boutique Hotel', timezone: '+08:00' },
  events: [],
  proseText: '',
  morningDate: '2026-05-30',
};

const post = (body: string) => POST(new Request('http://localhost/handover', { method: 'POST', body }));

test('GET /health is ok', async () => {
  const res = GET();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('an empty feed returns a warning, not an all-clear', async () => {
  const res = await post(JSON.stringify(empty));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    morningDate: '2026-05-30',
    items: [],
    sources: {},
    warnings: ['No input received; verify the feed.'],
  });
});

test('malformed JSON and wrong field types return 400', async () => {
  const bad = ['{', 'null', '[]', ...Object.keys(empty).map((key) => JSON.stringify({ ...empty, [key]: 42 }))];
  for (const body of bad) assert.equal((await post(body)).status, 400, body);
});

test('a non-empty feed returns 501, never an empty 200', async () => {
  for (const feed of [{ events: [{ id: 'evt_0001' }] }, { proseText: 'Room 112 aircon broken' }]) {
    assert.equal((await post(JSON.stringify({ ...empty, ...feed }))).status, 501);
  }
});
