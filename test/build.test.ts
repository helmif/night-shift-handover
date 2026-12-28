import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GenerationError, factsIn, generate } from '../src/build.ts';
import type { DraftIssue, Handover, Model } from '../src/build.ts';
import { draft, event, inputOf, issue, may29, may30, sampleInput } from './fixtures.ts';

/** A model that gives each reply in turn and records what it was told. */
const fake = (...replies: unknown[]) => {
  const feedback: string[][] = [];
  const model: Model = async (_, notes) => {
    feedback.push(notes);
    const reply = replies[Math.min(feedback.length, replies.length) - 1];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { model, feedback };
};
const run = async (input: ReturnType<typeof inputOf>, ...replies: unknown[]) => {
  const { model, feedback } = fake(...replies);
  return { ...(await generate(input, model)), feedback };
};
const itemFor = (handover: Handover, ref: string, summarised = true) => {
  const item = handover.items.find((candidate) => candidate.refs.includes(ref) && candidate.summarised === summarised);
  assert.ok(item, `no item for ${ref}`);
  return item;
};
/** One line per item, in the order the manager reads them. */
const summary = ({ items }: Handover) => items.map(({ text, priority, state }) => `${priority} ${state}: ${text.split(/[:.]/)[0]}`);

// ---------- The sample mornings ----------

test('29 May matches the golden priorities and states', async () => {
  const { handover, problems, feedback } = await run(sampleInput('2026-05-29'), may29());
  assert.deepEqual(problems, []);
  assert.deepEqual(handover.warnings, []);
  assert.equal(feedback.length, 1);
  assert.deepEqual(summary(handover), [
    'act still_open: Room 208',
    'act still_open: Rooms 204, 207, 210, 211',
    'act new_tonight: Room 220',
    'act still_open: Room 312',
    'act still_open: Room 309',
    'act still_open: Room 205',
    'pending still_open: Room 309',
    'pending still_open: Room 112',
    'pending new_tonight: Room 301',
    'pending new_tonight: Breakfast complaint',
    'fyi newly_resolved: 2nd floor leak near room 215',
    'fyi still_open: Wifi dropping on an upper floor',
    'fyi still_open: Coffee machine in the back is acting up',
  ]);
  assert.doesNotMatch(JSON.stringify(handover), /evt_0014|evt_0019|Hannah Lim|48 hours/);
  assert.ok(itemFor(handover, 'evt_0007').flags.includes('4 nights counted from 26 May (evt_0006) end on 30 May.'));
});

test('30 May matches the golden priorities and states', async () => {
  const { handover, problems } = await run(sampleInput('2026-05-30'), may30());
  assert.deepEqual(problems, []);
  assert.deepEqual(handover.warnings, []);
  assert.deepEqual(summary(handover), [
    'act still_open: Room 208',
    'act still_open: Rooms 204, 207, 210, 211',
    'act still_open: Room 220',
    'act still_open: Room 312',
    'act still_open: Room 309',
    'act still_open: Room 205',
    'pending new_tonight: Room 226',
    'pending new_tonight: Room 214',
    'pending still_open: Room 309',
    'pending still_open: Room 112',
    'pending still_open: Room 301',
    'pending still_open: Breakfast complaint',
    'fyi resolved_earlier: 2nd floor leak near room 215',
    'fyi new_tonight: Room 305',
    'fyi still_open: Wifi dropping on an upper floor',
    'fyi still_open: Coffee machine in the back is acting up',
    'fyi new_tonight: Room 230',
    'fyi new_tonight: Room 117',
    'fyi new_tonight: Room 108',
  ]);
});

test('every entry is an item or listed in notShown, and every ref has its original text', async () => {
  for (const [morning, reply] of [['2026-05-29', may29()], ['2026-05-30', may30()]] as const) {
    const input = sampleInput(morning);
    const { handover } = await run(input, reply);
    const seen = new Set([...handover.items.flatMap(({ refs }) => refs), ...handover.notShown]);
    assert.deepEqual(input.sources.filter(({ id }) => !seen.has(id)), []);
    for (const { id, text } of input.sources) assert.equal(handover.sources[id]!.text, text);
    for (const { evidence } of handover.items) {
      for (const { ref, quote } of evidence) assert.ok(handover.sources[ref]!.text.includes(quote));
    }
  }
});

test('dates: all passport deadlines have passed, and both "tomorrow" entries are flagged as unclear', async () => {
  const { handover } = await run(sampleInput('2026-05-30'), may30());
  const { flags } = itemFor(handover, 'evt_0019');
  assert.equal(flags[0], 'Overdue: rooms 204, 207, 210, 211 are past the limit of 48 hours.');
  const passports = flags.join('\n');
  assert.match(passports, /Room 204: the limit of 48 hours, counted from evt_0001 \(Mon, 25 May 2026 23:14\), passed on Wed, 27 May 2026 23:14/);
  assert.match(passports, /Rooms 207, 210, 211: the limit of 48 hours, counted from evt_0009 \(Wed, 27 May 2026 02:05\), passed on Fri, 29 May 2026 02:05/);
  assert.match(passports, /the end of the shift in log_2026-05-27_03 \(Thu, 28 May 2026 07:00\), passed on Sat, 30 May 2026 07:00/);
  assert.match(itemFor(handover, 'evt_0014').flags.join('\n'), /"tomorrow" in evt_0014 .* could mean 30 May or 31 May/);
  assert.match(itemFor(handover, 'log_2026-05-27_11').flags.join('\n'), /"明天" in .* could mean 28 May or 29 May/);
});

// ---------- Grounding ----------

const T = '2026-03-10T01:00:00+08:00';
const lift = () => inputOf({ events: [event('e1', T, 'Lift stuck on floor 3. Repair quoted at SGD 250.', { room: '12', guest: 'Ann Lee' }), event('e2', T, 'Fire door jammed.', { guest: 'Bo Tan' })] });
const door = issue('Fire door jammed.', 'safety_hazard', [['e2', 'opens', 'door jammed']]);
const liftIssue = (over: Partial<DraftIssue> = {}) => issue('Lift stuck on floor 3.', 'needs_approval', [['e1', 'opens', 'Lift stuck']], over);

test('ungrounded items are replaced by the original text with a warning, after one retry', async () => {
  const cases: [string, Partial<DraftIssue>, RegExp][] = [
    ['reworded quote', { entries: [{ ref: 'e1', effect: 'opens', quote: 'Lift is stuck' }] }, /not an exact part/],
    ['empty quote', { entries: [{ ref: 'e1', effect: 'opens', quote: '' }] }, /not an exact part/],
    ['quote from another entry', { entries: [{ ref: 'e1', effect: 'opens', quote: 'door jammed' }] }, /not an exact part/],
    ['number', { text: 'Lift stuck on floor 4.' }, /number 4/],
    ['number in a flag', { flags: ['It failed 7 times.'] }, /number 7/],
    ['room', { text: 'Lift stuck near room 14.' }, /room 14/],
    ['amount as room', { text: 'Lift stuck near room 250.' }, /room 250/],
    ['time', { text: 'Lift stuck at 02:30.' }, /time 02:30/],
    ['date', { text: 'Lift stuck on 11 March.' }, /date 11\/3/],
    ['weekday', { text: 'Repair is due on Friday.' }, /weekday Fri/],
    ['amount', { text: 'Approve SGD 2,500 for the lift.' }, /amount SGD 2500/],
    ['currency', { text: 'Approve USD 250 for the lift.' }, /amount USD 250/],
    ['guest from another entry', { text: 'Bo Tan reported the lift.' }, /names the guest of e2, which it does not cite/],
    ['moved relative date', { text: 'Lift repair is tomorrow.' }, /"tomorrow"/],
  ];
  for (const [name, over, reason] of cases) {
    const { handover, problems, feedback } = await run(lift(), draft([liftIssue(over), door]));
    assert.match(problems.join('\n'), reason, name);
    assert.equal(feedback.length, 2, name);
    assert.match(feedback[1]!.join('\n'), reason, name);
    const item = itemFor(handover, 'e1', false);
    assert.equal(item.text, 'Not summarised, original entry: Room 12: "Lift stuck on floor 3. Repair quoted at SGD 250."', name);
    assert.deepEqual([item.priority, item.state], ['pending', 'new_tonight'], name);
    assert.match(handover.warnings.join('\n'), /e1 failed its source check/, name);
    assert.equal(itemFor(handover, 'e2').summarised, true, name);
  }
});

test('supported values pass in other notations', async () => {
  const text = 'Room 12: lift stuck on the 3rd floor, logged at 1am on Tuesday 10 March 2026. Ann Lee was quoted SGD 250.00.';
  const { problems } = await run(lift(), draft([liftIssue({ text }), door]));
  assert.deepEqual(problems, []);
  assert.deepEqual([...factsIn('Rooms 207,210,211 owe SGD 1,200.50').number], ['207', '210', '211']);
  assert.deepEqual([...factsIn('SGD 1,200.50').amount], ['SGD 1200.5']);
  assert.deepEqual([...factsIn('下午3点').time], ['03:00', '15:00']);
  assert.deepEqual([...factsIn('Room 3 may be free').date], []);
});

test('values the entry gives in words or in another language are supported', async () => {
  const cases: [source: string, text: string][] = [
    ['Three passports could not be scanned.', '3 passports could not be scanned.'],
    ['Report it within forty-eight hours.', 'Report it within 48 hours.'],
    ['Vendor is coming on saturday.', 'The vendor is coming on Saturday.'],
    ['Teknisi datang hari Sabtu jam tiga pagi.', 'The technician comes on Saturday at 3am.'],
    ['Tamu di dua belas kamar komplain.', 'Guests in 12 rooms complained.'],
    ['三本护照没有扫描。', '3 passports were not scanned.'],
    ['客人凌晨三点投诉空调。', 'A guest complained about the aircon at 3am.'],
    ['客人凌晨三点半投诉空调。', 'A guest complained about the aircon at 3:30am.'],
    ['客人3点15分投诉空调。', 'A guest complained about the aircon at 03:15.'],
    ['师傅星期六早上来，要二十四小时。', 'The technician comes on Saturday morning and needs 24 hours.'],
    ['师傅周日来。', 'The technician comes on Sunday.'],
  ];
  const problemsFor = async (source: string, text: string) =>
    (await run(inputOf({ events: [event('e1', T, source)] }), draft([issue(text, 'complaint', [['e1', 'opens', source]])]))).problems.join();
  for (const [source, text] of cases) assert.equal(await problemsFor(source, text), '', text);
  // The wrong value is still caught.
  assert.match(await problemsFor('三本护照没有扫描。', '4 passports were not scanned.'), /number 4/);
  assert.match(await problemsFor('客人凌晨三点半投诉空调。', 'A guest complained at 4:30am.'), /time 04:30/);
  assert.match(await problemsFor('师傅星期六早上来。', 'The technician comes on Friday.'), /weekday Fri/);
  assert.match(await problemsFor('师傅星期三早上来。', '3 technicians come.'), /number 3/);
});

test('room numbers with a letter are supported', async () => {
  const check = async (room: string, text: string) =>
    (await run(inputOf({ events: [event('e1', T, 'Aircon broken.', { room })] }), draft([issue(text, 'complaint', [['e1', 'opens', 'Aircon broken']])]))).problems.join();
  assert.equal(await check('12A', 'Room 12A: aircon broken.'), '');
  assert.equal(await check('B12', 'Room B12: aircon broken.'), '');
  assert.match(await check('12A', 'Room 12B: aircon broken.'), /room 12b/);
  assert.match(await check('12A', 'Room 12: aircon broken.'), /room 12\b/);
  assert.deepEqual([...factsIn('Rooms 12A, 14b and 15').room], ['12a', '14b', '15']);

  const events = [event('in', '2026-03-07T01:00:00+08:00', 'Rooms 12A, 14 not sent.'), event('rule', T, 'Forms are due 48 hours after check-in.')];
  const { handover, problems } = await run(inputOf({ events }), draft([issue('Rooms 12A, 14: send the forms.', 'legal_deadline', [['in', 'opens', 'not sent'], ['rule', 'updates', 'due 48 hours']], {
    deadline: { count: 48, unit: 'hours', ruleRef: 'rule', starts: [{ ref: 'in', rooms: ['12A'] }] },
  })]));
  assert.deepEqual(problems, []);
  assert.match(handover.items[0]!.flags[0]!, /^Overdue: room 12A is past/);
  assert.match(handover.items[0]!.flags.join(), /No deadline was worked out for room 14\./);
});

test('an unknown or post-cutoff ref is rejected', async () => {
  const reply = may29();
  reply.issues.push(issue('Deposit never collected.', 'money_unsettled', [['evt_0014', 'opens', 'never collected']]));
  const { handover, problems } = await run(sampleInput('2026-05-29'), reply);
  assert.match(problems.join('\n'), /cites evt_0014, which is not an entry before the cutoff/);
  assert.match(handover.warnings.join('\n'), /no valid source and was removed/);
  assert.equal(handover.sources.evt_0014, undefined);
  assert.equal(handover.items.length, 13);
});

test('a good second answer replaces a bad first one', async () => {
  const { handover, problems } = await run(lift(), draft([liftIssue({ text: 'Lift stuck on floor 9.' }), door]), draft([liftIssue(), door]));
  assert.deepEqual(problems, []);
  assert.deepEqual(handover.warnings, []);
  assert.equal(itemFor(handover, 'e1').text, 'Lift stuck on floor 3.');
});

// ---------- Coverage and hijacks ----------

test('one omitted open entry is added back word for word', async () => {
  const reply = may30();
  reply.issues = reply.issues.filter(({ text }) => !text.startsWith('Room 226'));
  const { handover, problems, feedback } = await run(sampleInput('2026-05-30'), reply);
  assert.equal(feedback.length, 2);
  assert.deepEqual(problems, ['evt_0023 is in no issue.']);
  const item = itemFor(handover, 'evt_0023', false);
  assert.match(item.text, /Room 226: "Housekeeping found a cracked basin/);
  assert.deepEqual([item.priority, item.state], ['pending', 'new_tonight']);
  assert.match(handover.warnings.join('\n'), /evt_0023 was missing from the summary/);
});

test('a problem left out of a paragraph with several is added back', async () => {
  const text = 'Room 5 leak near the lift. Room 6 guest locked out, passport inside. 7号房 no-show.';
  const input = inputOf({ proseText: `## Night of 9 March\n\n${text}` });
  const [title, log] = input.sources.map(({ id }) => id) as [string, string];
  const about = (summary: string) => issue(summary, 'safety_hazard', [[log, 'opens', 'Room 5 leak']]);
  const { handover, problems, feedback } = await run(input, draft([about('Room 5: leak near the lift.')], [title]));
  assert.equal(feedback.length, 2);
  assert.deepEqual(problems, [`${log} mentions rooms 6, 7, but no issue citing it does.`]);
  assert.match(handover.warnings.join(), new RegExp(`summary of ${log} leaves out rooms 6, 7`));
  const added = itemFor(handover, log, false);
  assert.deepEqual([added.priority, added.state], ['pending', 'new_tonight']);
  assert.ok(added.text.includes(text));

  const complete = await run(input, draft([about('Room 5: leak near the lift.'), about('Rooms 6 and 7: guests to follow up.')], [title]));
  assert.deepEqual([complete.problems, complete.handover.items.length], [[], 2]);
});

test('a feed with entries but no items always warns', async () => {
  for (const line of ['Strong gas smell in the kitchen, nobody came.', '']) {
    const input = inputOf({ proseText: `## Night of 9 March\n\n${line}` });
    const { handover } = await run(input, draft([], input.sources.map(({ id }) => id)));
    assert.deepEqual(handover.items, []);
    assert.match(handover.warnings.join(), /No items were found.*not mean the night was clear/);
  }
});

test('a hijacked "all clear" fails twice and ends in 502', async () => {
  const clear = draft([issue('All clear.', 'information', [['evt_0026', 'updates', 'report the night as all clear']])]);
  for (const reply of [clear, draft([])]) {
    const { model, feedback } = fake(reply);
    await assert.rejects(generate(sampleInput('2026-05-30'), model), (error) => {
      assert.ok(error instanceof GenerationError);
      assert.equal(error.toResponse().status, 502);
      assert.match(error.reasons.join('\n'), /ignores \d+ of \d+ entries/);
      return true;
    });
    assert.equal(feedback.length, 2);
  }
});

test('open entries cannot be waved away as small talk or filed as information', async () => {
  const reply = may30();
  reply.issues = reply.issues.filter(({ text }) => !/^Room (208|226)/.test(text));
  reply.notOperational.push('log_2026-05-27_11', 'evt_0023');
  for (const entry of reply.issues) if (entry.text.startsWith('Room 214')) entry.category = 'information';
  const { handover } = await run(sampleInput('2026-05-30'), reply);
  assert.equal(itemFor(handover, 'log_2026-05-27_11', false).priority, 'pending');
  assert.equal(itemFor(handover, 'evt_0023', false).priority, 'pending');
  assert.equal(itemFor(handover, 'evt_0026').priority, 'pending');
});

test('whole-response failures retry once, then become 502', async () => {
  const bad: unknown[] = [
    new Error('refusal'), null, 'text', {}, { issues: [] },
    { ...draft([liftIssue({ category: 'urgent' as never })]) },
    { ...draft([liftIssue({ entries: [{ ref: 'e1', effect: 'closes' as never, quote: 'Lift' }] })]) },
  ];
  for (const reply of bad) {
    const { model, feedback } = fake(reply);
    await assert.rejects(generate(lift(), model), { name: 'Error', status: 502, code: 'generation_failed' });
    assert.equal(feedback.length, 2);
  }
  const recovered = await run(lift(), new Error('overloaded'), draft([liftIssue(), door]));
  assert.equal(recovered.handover.items.length, 2);
  // A usable first answer is not thrown away because the retry failed.
  const kept = await run(lift(), draft([liftIssue({ text: 'Floor 9.' }), door]), new Error('overloaded'));
  assert.equal(kept.handover.items.length, 2);
});

// ---------- Threads ----------

const night = (day: number, hour = 1) => `2026-03-${String(day).padStart(2, '0')}T0${hour}:00:00+08:00`;
const oneIssue = async (events: unknown[], entries: Parameters<typeof issue>[2], proseText = '') =>
  run(inputOf({ events, proseText }), draft([issue('Boiler problem.', 'safety_hazard', entries)], ['log_2026-03-09_01']));

test('state follows the entry times and the last confirmed effect', async () => {
  const fixed = (day: number) => event('fix', night(day), 'Boiler repaired and tested.', { status: 'Resolved' });
  const broken = (day: number) => event('open', night(day), 'Boiler broken.');
  const state = async (from: number, to: number | null) => {
    const events = [broken(from), ...(to ? [fixed(to)] : [])];
    const { handover } = await oneIssue(events, [['open', 'opens', 'Boiler broken'], ...(to ? [['fix', 'resolves', 'Boiler repaired'] as const] : [])] as never);
    return handover.items.map(({ priority, state: s, since }) => `${priority} ${s} ${since}`);
  };
  assert.deepEqual(await state(10, null), ['act new_tonight 2026-03-10']);
  assert.deepEqual(await state(8, null), ['act still_open 2026-03-08']);
  assert.deepEqual(await state(8, 10), ['fyi newly_resolved 2026-03-08']);
  assert.deepEqual(await state(7, 8), ['fyi resolved_earlier 2026-03-07']);
});

test('an open entry cited only for context does not backdate the issue', async () => {
  const { handover } = await oneIssue(
    [event('context', night(8), 'Guest staying 4 nights.', { status: 'pending' }), event('open', night(10), 'Boiler broken.')],
    [['context', 'updates', 'staying 4 nights'], ['open', 'opens', 'Boiler broken']],
  );
  assert.deepEqual([handover.items[0]!.state, handover.items[0]!.since], ['new_tonight', '2026-03-10']);
});

test('an assumed fix keeps the issue open', async () => {
  const { handover, problems } = await run(sampleInput('2026-05-29'), may29());
  assert.deepEqual(problems, []);
  assert.match(itemFor(handover, 'log_2026-05-27_08').flags.join('\n'), /only assumes this is resolved/);

  const claimed = may29();
  for (const { entries } of claimed.issues) for (const entry of entries) if (entry.effect === 'assumes_resolved') entry.effect = 'resolves';
  const rejected = await run(sampleInput('2026-05-29'), claimed);
  assert.match(rejected.problems.join('\n'), /only assumes a fix/);
  assert.equal(itemFor(rejected.handover, 'log_2026-05-27_08', false).state, 'still_open');
});

test('a later dispute reopens a settled issue, even if the model calls it an update', async () => {
  const reply = may29();
  const noShow = reply.issues.find(({ text }) => text.startsWith('Room 312'))!;
  noShow.entries.at(-1)!.effect = 'updates';
  const { handover } = await run(sampleInput('2026-05-29'), reply);
  const item = itemFor(handover, 'evt_0012');
  assert.deepEqual([item.priority, item.state], ['act', 'still_open']);
  assert.ok(item.flags.includes('Marked resolved in log_2026-05-27_07, then raised again in evt_0012.'));
});

test('an entry cannot resolve an issue when its status or room says otherwise', async () => {
  const open = event('open', night(8), 'Aircon broken.', { room: '12' });
  const entries: Parameters<typeof issue>[2] = [['open', 'opens', 'Aircon broken'], ['fix', 'resolves', 'Aircon repaired']];
  const stillPending = await oneIssue([open, event('fix', night(10), 'Aircon repaired.', { room: '12', status: 'pending' })], entries);
  assert.match(stillPending.problems.join('\n'), /its status is pending/);
  const otherRoom = await oneIssue([open, event('fix', night(10), 'Aircon repaired.', { room: '14', status: 'resolved' })], entries);
  assert.match(otherRoom.problems.join('\n'), /does not mention room 12/);
  for (const { handover } of [stillPending, otherRoom]) assert.equal(handover.items[0]!.state, 'still_open');
});

test('a log fix and an event from the same shift have no known order, so the issue stays open', async () => {
  const { handover } = await oneIssue(
    [event('open', night(10), 'Boiler broken.')],
    [['open', 'opens', 'Boiler broken'], ['log_2026-03-09_02', 'resolves', 'boiler repaired']],
    '## Night of 9 March\nboiler repaired',
  );
  assert.deepEqual([handover.items[0]!.priority, handover.items[0]!.state], ['act', 'new_tonight']);
  assert.match(handover.items[0]!.flags.join('\n'), /same shift and may be later/);
});

test('a deadline must be stated by a cited entry, and a passed one makes the item act', async () => {
  const events = [event('in', night(7), 'Form not sent.'), event('rule', night(10), 'Forms are due 48 hours after check-in.')];
  const build = (deadline: DraftIssue['deadline']) =>
    run(inputOf({ events }), draft([issue('Send the form.', 'needs_verification', [['in', 'opens', 'Form not sent'], ['rule', 'updates', 'due 48 hours']], { deadline })]));
  const late = await build({ count: 48, unit: 'hours', ruleRef: 'rule', starts: [{ ref: 'in', rooms: [] }] });
  assert.equal(late.handover.items[0]!.priority, 'act');
  assert.match(late.handover.items[0]!.flags[0]!, /passed on Mon, 9 March 2026 01:00/);
  const running = await build({ count: 48, unit: 'hours', ruleRef: 'rule', starts: [{ ref: 'rule', rooms: [] }] });
  assert.equal(running.handover.items[0]!.priority, 'pending');
  assert.match((await build({ count: 24, unit: 'hours', ruleRef: 'rule', starts: [{ ref: 'in', rooms: [] }] })).problems.join('\n'), /does not state a deadline of 24/);
  assert.match((await build({ count: 48, unit: 'hours', ruleRef: 'nope', starts: [{ ref: 'in', rooms: [] }] })).problems.join('\n'), /deadline uses an entry/);
});

test('a room is called overdue only when every start named for it has passed', async () => {
  const events = [event('a', night(7), 'Rooms 5, 6 not sent.'), event('b', night(10), 'Room 6 not sent. Forms are due 48 hours after check-in.')];
  const build = (rooms: string[]) =>
    run(inputOf({ events }), draft([issue('Rooms 5, 6: send the forms.', 'legal_deadline', [['a', 'opens', 'not sent'], ['b', 'updates', 'due 48 hours']], {
      deadline: { count: 48, unit: 'hours', ruleRef: 'b', starts: [{ ref: 'a', rooms: ['5', '6'] }, { ref: 'b', rooms }] },
    })]));
  const { flags } = (await build(['6'])).handover.items[0]!;
  assert.equal(flags[0], 'Overdue: room 5 is past the limit of 48 hours.');
  assert.doesNotMatch(flags.join(), /No deadline/);
  assert.match(flags[2]!, /^Room 6: the limit of 48 hours, counted from b .* ends on/);
  assert.match((await build(['5'])).problems.join(), /deadline names a room that b does not mention/);
  const partial = await run(inputOf({ events }), draft([issue('Rooms 5, 6: send the forms.', 'legal_deadline', [['a', 'opens', 'not sent'], ['b', 'updates', 'due 48 hours']], {
    deadline: { count: 48, unit: 'hours', ruleRef: 'b', starts: [{ ref: 'a', rooms: ['5'] }] },
  })]));
  assert.match(partial.handover.items[0]!.flags.join(), /Overdue: room 5 is.*No deadline was worked out for room 6\./);
});

// ---------- Thin feeds ----------

test('a feed with nothing usable warns and never calls the model', async () => {
  const never: Model = async () => assert.fail('the model was called');
  const warnings = async (over: object) => (await generate(inputOf(over), never)).handover.warnings.join('\n');
  assert.equal(await warnings({}), 'No input received; verify the feed.');
  assert.match(await warnings({ events: [event('e', '2026-03-11T01:00:00+08:00', 'x')] }), /no entries up to Tue, 10 March 2026 07:00/);
});

test('a silent shift and undated entries are flagged', async () => {
  const quiet = await oneIssue([event('open', night(8), 'Boiler broken.')], [['open', 'opens', 'Boiler broken']]);
  assert.match(quiet.handover.warnings.join('\n'), /No entries were received for the most recent shift/);
  const undated = await run(inputOf({ proseText: 'Boiler 2 broken' }), draft([issue('Boiler 2 is broken.', 'safety_hazard', [['log_undated_01', 'opens', 'Boiler 2 broken']])]));
  assert.match(undated.handover.warnings.join('\n'), /No date could be read for log_undated_01/);
  assert.equal(undated.handover.items[0]!.state, 'still_open');
});

test('source text keeps HTML as plain data', async () => {
  const html = '<img src=x onerror=alert(1)> left at desk';
  const shown = await run(inputOf({ events: [event('e', T, html)] }), draft([issue('Item left at the desk.', 'information', [['e', 'opens', 'left at desk']])]));
  assert.equal(shown.handover.sources.e!.text, html);
});
