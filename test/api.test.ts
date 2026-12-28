import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST } from '../api/handover.ts';
import { GET } from '../api/health.ts';
import { event, request } from './fixtures.ts';

const post = (body: string) => POST(new Request('http://localhost/handover', { method: 'POST', body }));

test('GET /health is ok', async () => {
  const res = GET();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('an empty feed returns a warning, not an all-clear', async () => {
  const res = await post(JSON.stringify(request()));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual([body.morningDate, body.items, body.sources], ['2026-03-10', [], {}]);
  assert.deepEqual(body.warnings, ['No input received; verify the feed.']);
});

test('invalid input returns 400 with a reason', async () => {
  for (const body of ['{', JSON.stringify(request({ morningDate: 'banana' })), JSON.stringify(request({ events: [{}] }))]) {
    const res = await post(body);
    assert.equal(res.status, 400, body);
    assert.ok((await res.json()).error.message);
  }
});

test('a real feed returns 501 until the model is connected, never an empty 200', async () => {
  for (const feed of [{ events: [event('e1', '2026-03-10T01:00:00+08:00', 'x')] }, { proseText: 'Room 112 aircon broken' }]) {
    assert.equal((await post(JSON.stringify(request(feed)))).status, 501);
  }
});
