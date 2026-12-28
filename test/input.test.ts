import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError, parseInput } from '../src/input.ts';
import { event, inputOf, request, sample, sampleInput } from './fixtures.ts';

const ids = (input: ReturnType<typeof inputOf>) => input.sources.map(({ id }) => id);
const rejects = (raw: string, message: RegExp) =>
  assert.throws(() => parseInput(raw), (error) => {
    assert.ok(error instanceof HttpError, raw);
    assert.equal(error.status, 400);
    assert.match(error.message, message);
    return true;
  });

test('malformed JSON and wrong field types are rejected with 400', () => {
  rejects('{', /not valid JSON/);
  for (const raw of ['null', '[]', '"x"']) rejects(raw, /JSON object/);
  for (const field of ['hotel', 'events', 'proseText', 'morningDate']) {
    rejects(JSON.stringify(request({ [field]: 42 })), new RegExp(field));
    rejects(JSON.stringify(request({ [field]: undefined })), new RegExp(field));
  }
  const good = event('e1', '2026-03-10T01:00:00+08:00', 'x');
  rejects(JSON.stringify(request({ events: ['x'] })), /events\[0\] must be an object/);
  for (const [field, value] of [['id', ''], ['id', 7], ['description', null], ['room', 204], ['guest', {}], ['status', 1], ['type', []]] as const) {
    rejects(JSON.stringify(request({ events: [good, { ...good, [field]: value }] })), new RegExp(`events\\[1\\]\\.${field}`));
  }
});

test('impossible dates and timestamps are rejected, not rolled over', () => {
  for (const morningDate of ['2026-02-30', '2026-13-01', '2026-5-30', '30-05-2026', '2026-05-30T07:00', 'banana', '']) {
    rejects(JSON.stringify(request({ morningDate })), /morningDate/);
  }
  for (const timestamp of [
    '2026-02-30T01:00:00+08:00', '2026-03-10T24:00:00+08:00', '2026-03-10T01:60:00Z', '2026-03-10T01:00:00',
    '2026-03-10', '2026-03-10 01:00:00Z', '2026-03-10T01:00:00+0800', 1773075600000, null,
  ]) {
    rejects(JSON.stringify(request({ events: [{ ...event('e1', '', 'x'), timestamp }] })), /events\[0\]\.timestamp/);
  }
  assert.equal(inputOf({ morningDate: '2028-02-29' }).morningDate, '2028-02-29');
});

test('timezone accepts Z and ±HH:MM only', () => {
  const withZone = (timezone: unknown) => JSON.stringify(request({ hotel: { id: 'h', name: 'H', timezone } }));
  for (const zone of ['', 'UTC', 'z', '+8', '+0800', '+08:60', '+15:00', 'Asia/Singapore', 8, null]) rejects(withZone(zone), /hotel\.timezone/);
  const cutoff = (zone: string) => new Date(parseInput(withZone(zone)).cutoff).toISOString();
  assert.equal(cutoff('Z'), '2026-03-10T07:00:00.000Z');
  assert.equal(cutoff('+00:00'), cutoff('Z'));
  assert.equal(cutoff('+08:00'), '2026-03-09T23:00:00.000Z');
  assert.equal(cutoff('-03:30'), '2026-03-10T10:30:00.000Z');
});

test('the cutoff is exactly 07:00 in the hotel timezone', () => {
  const at = (timezone: string, ...times: string[]) =>
    ids(inputOf({ hotel: { id: 'h', name: 'H', timezone }, events: times.map((time) => event(time, time, 'x')) }));
  assert.deepEqual(at('+08:00', '2026-03-10T07:00:00+08:00', '2026-03-10T07:00:01+08:00'), ['2026-03-10T07:00:00+08:00']);
  assert.deepEqual(at('Z', '2026-03-10T07:00:00Z', '2026-03-10T07:01:00Z'), ['2026-03-10T07:00:00Z']);
  // The same instant written in another offset.
  assert.deepEqual(at('+08:00', '2026-03-09T23:00:00Z', '2026-03-09T23:00:01Z'), ['2026-03-09T23:00:00Z']);
});

test('29 May excludes evt_0014 and every other later entry; 30 May includes them', () => {
  const later = ['evt_0014', 'evt_0018', 'evt_0019', 'evt_0020', 'evt_0021', 'evt_0022', 'evt_0023', 'evt_0025', 'evt_0026'];
  const friday = ids(sampleInput('2026-05-29'));
  assert.deepEqual(later.filter((id) => friday.includes(id)), []);
  assert.equal(friday.filter((id) => id.startsWith('evt_')).length, 26 - later.length);
  assert.deepEqual(later.filter((id) => !ids(sampleInput('2026-05-30')).includes(id)), []);
});

test('entries are ordered by time, not by array position or ID', () => {
  const events = [event('a', '2026-03-10T03:00:00+08:00', 'x'), event('b', '2026-03-08T03:00:00+08:00', 'x'), event('c', '2026-03-09T18:00:00Z', 'x')];
  assert.deepEqual(ids(inputOf({ events })), ['b', 'c', 'a']);
});

test('prose is split into exact excerpts with dated IDs, and no line is lost', () => {
  const logs = sampleInput('2026-05-30').sources.filter(({ kind }) => kind === 'log');
  for (const { text } of logs) assert.ok(sample.proseText.includes(text));
  const kept = logs.map(({ text }) => text).join('\n');
  for (const line of sample.proseText.split('\n').map((l) => l.replace(/^(?:#+|>|-)\s+/, '').trim())) {
    if (line && line !== '---') assert.ok(kept.includes(line), line);
  }
  const room208 = logs.find(({ text }) => text.startsWith('208'))!;
  assert.equal(room208.id, 'log_2026-05-27_11');
  assert.equal(room208.label, 'night of Wed, 27 May 2026 to Thu, 28 May 2026');
});

test('unseen log layouts are dated by their headings', () => {
  const nights = (proseText: string, morningDate = '2026-03-10') =>
    inputOf({ proseText, morningDate }).sources.map(({ text, date }) => [text, date]);
  assert.deepEqual(nights('Night of 9 March\r\n23:30 lift stuck\r\n01:10 lift moving again\r\n'), [
    ['Night of 9 March', '2026-03-09'], ['23:30 lift stuck', '2026-03-09'], ['01:10 lift moving again', '2026-03-09'],
  ]);
  assert.deepEqual(nights('# 3月9日夜班\n* 电梯坏了\n1) 客人投诉'), [
    ['3月9日夜班', '2026-03-09'], ['电梯坏了', '2026-03-09'], ['客人投诉', '2026-03-09'],
  ]);
  assert.deepEqual(nights('## Morning of 2026-03-10\nAll fine\nin 12'), [
    ['Morning of 2026-03-10', '2026-03-09'], ['All fine\nin 12', '2026-03-09'],
  ]);
  // The year comes from the closest match, also across New Year.
  assert.equal(nights('## Night of 31 December\nx', '2026-01-01')[1]![1], '2025-12-31');
  // A date inside an entry does not move the entries after it.
  assert.deepEqual(nights('## Night of 8 March\n- Guest in 204 leaves on 12 March\n- Lift broken').map(([, date]) => date), Array(3).fill('2026-03-08'));
});

test('later nights in the log are excluded and undated text is kept as undated', () => {
  const input = inputOf({ proseText: 'Boiler noise\n\n## Night of 9 March\nA\n\n## Night of 10 March\nB\n\n## Next shift\nC' });
  assert.deepEqual(input.sources.map(({ text, date }) => [text, date]), [
    ['Boiler noise', null], ['Next shift', null], ['C', null], ['Night of 9 March', '2026-03-09'], ['A', '2026-03-09'],
  ]);
});

test('duplicate IDs never hide an entry', () => {
  const first = event('e1', '2026-03-10T01:00:00+08:00', 'Lift stuck');
  const input = inputOf({ events: [first, first, { ...first, description: 'Fire door jammed' }] });
  assert.deepEqual(input.sources.map(({ id, text }) => [id, text]), [['e1', 'Lift stuck'], ['e1#2', 'Fire door jammed']]);
  assert.equal(input.warnings.length, 2);
});
