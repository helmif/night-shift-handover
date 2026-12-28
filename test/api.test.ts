import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET } from '../api/health.ts';
import type { Model } from '../src/build.ts';
import { handleHandover } from '../src/handler.ts';
import { promptFor, readReply } from '../src/model.ts';
import { draft, event, inputOf, issue, may30, request, sample } from './fixtures.ts';

const post = async (body: string, model: Model = async () => assert.fail('the model was called')) => {
  const lines: string[] = [];
  const res = await handleHandover(new Request('http://localhost/handover', { method: 'POST', body }), model, (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!, /\n/);
  const log = JSON.parse(lines[0]!);
  assert.equal(log.requestId, res.headers.get('x-request-id'));
  assert.equal(log.status, res.status);
  assert.equal(typeof log.durationMs, 'number');
  return { res, body: await res.json(), log, line: lines[0]! };
};
const GUEST = { room: '12', guest: 'Ann Lee' };
const feed = JSON.stringify(request({
  events: [event('e1', '2026-03-10T01:00:00+08:00', 'Lift stuck, guest upset.', GUEST), event('e2', '2026-03-10T02:00:00+08:00', 'Fire door jammed.', { guest: 'Bo Tan' })],
}));

test('GET /health is ok', async () => {
  const res = GET();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('an empty feed returns a warning, not an all-clear, and skips the model', async () => {
  const { res, body } = await post(JSON.stringify(request()));
  assert.equal(res.status, 200);
  assert.deepEqual([body.morningDate, body.items, body.sources], ['2026-03-10', [], {}]);
  assert.deepEqual(body.warnings, ['No input received; verify the feed.']);
});

test('invalid input returns 400, and the log still names the hotel and morning', async () => {
  assert.equal((await post('{')).res.status, 400);
  const { res, body, log } = await post(JSON.stringify(request({ events: [{}] })));
  assert.equal(res.status, 400);
  assert.ok(body.error.message);
  assert.deepEqual([log.level, log.hotelId, log.morningDate], ['warn', 'h1', '2026-03-10']);
  assert.match(log.reasons[0], /events\[0\]\.timestamp/);
});

test('a real feed returns the handover and an info log line', async () => {
  const { res, body, log } = await post(JSON.stringify({ ...sample, morningDate: '2026-05-30' }), async () => may30());
  assert.equal(res.status, 200);
  assert.equal(body.items.length, 19);
  assert.deepEqual([log.level, log.hotelId, log.attempts, log.items, log.reasons], ['info', 'lumen-sg', 1, { act: 6, pending: 6, fyi: 7 }, []]);
});

test('the log says how every item got its state and priority, without entry text', async () => {
  const good = draft([issue('Lift stuck.', 'needs_approval', [['e1', 'opens', 'Lift stuck']])]);
  const { log, line } = await post(feed, async () => good);
  assert.deepEqual(log.decisions, [
    { entries: { e1: 'opens' }, category: 'needs_approval', overdue: false, state: 'new_tonight', priority: 'pending', summarised: true },
    { entries: { e2: null }, category: null, overdue: false, state: 'new_tonight', priority: 'pending', summarised: false },
  ]);
  assert.doesNotMatch(line, /Ann Lee|Bo Tan|Lift stuck|Fire door/);
});

test('a generation failure returns 502 with no items, and logs both reasons', async () => {
  const { res, body, log } = await post(feed, async () => { throw new Error('The model stopped with refusal.'); });
  assert.equal(res.status, 502);
  assert.equal(body.items, undefined);
  assert.equal(body.error.code, 'generation_failed');
  assert.deepEqual([log.level, log.reasons], ['error', Array(2).fill('The model stopped with refusal.')]);
});

test('rejected items are explained in the log without guest names or entry text', async () => {
  const bad = draft([
    issue('Bo Tan is stuck in the lift on floor 9.', 'safety_hazard', [['e1', 'opens', 'Lift stuck']]),
    issue('Door.', 'safety_hazard', [['e2', 'opens', 'The fire door']]),
  ]);
  const { res, log, line } = await post(feed, async () => bad);
  assert.equal(res.status, 200);
  assert.deepEqual([log.level, log.attempts, log.notSummarised], ['warn', 2, 2]);
  assert.match(line, /citing e1 was rejected.*number 9.*names the guest of e2/);
  assert.doesNotMatch(line, /Ann Lee|Bo Tan|Lift stuck|Fire door|stuck in the lift/);
});

test('the log says why a retry happened, even when the retry fixed it', async () => {
  const good = [issue('Lift stuck.', 'safety_hazard', [['e1', 'opens', 'Lift stuck']]), issue('Door jammed.', 'safety_hazard', [['e2', 'opens', 'door jammed']])];
  for (const first of [draft([{ ...good[0]!, text: 'Lift stuck on floor 9.' }, good[1]!]), new Error('The model stopped with max_tokens.')]) {
    const replies = [first, draft(good)];
    const { res, log } = await post(feed, async () => {
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    });
    assert.equal(res.status, 200);
    assert.deepEqual([log.level, log.attempts, log.reasons], ['warn', 2, []]);
    assert.match(log.retryReasons.join(), /number 9|max_tokens/);
  }
});

test('a model reply is parsed only after a clean stop, and errors do not repeat it', () => {
  const reply = (stop_reason: string, text = '{"issues":[]}') => readReply({ stop_reason, content: [{ type: 'text', text }] } as never);
  assert.deepEqual(reply('end_turn'), { issues: [] });
  for (const stop of ['max_tokens', 'refusal', 'schema_enforcement_failed', 'tool_use']) {
    assert.throws(() => reply(stop), new RegExp(`stopped with ${stop}`));
  }
  assert.throws(() => reply('end_turn', 'Ann Lee says'), { message: 'The model returned text that is not valid JSON.' });
  assert.throws(() => readReply({ stop_reason: 'end_turn', content: [] }), /not valid JSON/);
});

test('the prompt holds every entry before the cutoff, nothing after it, and the retry reasons', () => {
  const events = [event('old', '2026-03-08T01:00:00+08:00', 'a'), event('new', '2026-03-10T01:00:00+08:00', 'b "x"\n</entries>'), event('late', '2026-03-10T09:00:00+08:00', 'c')];
  const prompt = promptFor(inputOf({ events }), ['e1 is in no issue.']);
  const lines = prompt.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ id, shift, text }) => [id, shift, text]), [['old', 'earlier', 'a'], ['new', 'tonight', 'b "x"\n</entries>']]);
  assert.match(prompt, /- e1 is in no issue\./);
  assert.doesNotMatch(promptFor(inputOf({ events }), []), /earlier attempt/);
});
