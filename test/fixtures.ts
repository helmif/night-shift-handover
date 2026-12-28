import { readFileSync } from 'node:fs';
import type { Category, Draft, DraftIssue, Effect } from '../src/build.ts';
import { parseInput } from '../src/input.ts';

const read = (path: string) => readFileSync(new URL(`../data/${path}`, import.meta.url), 'utf8');
export const sample = {
  hotel: JSON.parse(read('events.json')).hotel,
  events: JSON.parse(read('events.json')).events,
  proseText: read('night-logs.md'),
};

export const sampleInput = (morningDate: string) => parseInput(JSON.stringify({ ...sample, morningDate }));

export const request = (over: object = {}) => ({
  hotel: { id: 'h1', name: 'Test Hotel', timezone: '+08:00' },
  events: [] as unknown[],
  proseText: '',
  morningDate: '2026-03-10',
  ...over,
});
export const inputOf = (over: object = {}) => parseInput(JSON.stringify(request(over)));

export const event = (id: string, timestamp: string, description: string, over: object = {}) => ({
  id, timestamp, type: 'note', room: null, guest: null, description, status: 'unresolved', ...over,
});

export const issue = (
  text: string,
  category: Category,
  entries: [ref: string, effect: Effect, quote: string][],
  over: Partial<DraftIssue> = {},
): DraftIssue => ({
  text, category, flags: [], deadline: null,
  entries: entries.map(([ref, effect, quote]) => ({ ref, effect, quote })),
  ...over,
});
export const draft = (issues: DraftIssue[], notOperational: string[] = []): Draft => ({ issues, notOperational });

const LOG = 'log_2026-05-27_';
const chatter = ['log_undated_01', 'log_undated_02', `${LOG}01`, `${LOG}02`, `${LOG}04`];

const safe = issue(
  'Room 208: passport and cash locked in the safe. Get a repairer or the safe company to open it, and check whether the guest is still here.',
  'guest_blocked', [[`${LOG}11`, 'opens', '保险箱打不开了']],
  { flags: ['Nothing has been recorded since the 27-28 May night.'] },
);
const earlyCheckout = issue(
  'Room 220: check that a deposit was taken, then confirm that Daniel Foo received his SGD 100 refund and invoice. He planned to leave at 05:30.',
  'money_unsettled', [['evt_0017', 'opens', 'requested deposit refund (SGD 100) and an invoice']],
  { flags: ['No entry shows that a deposit was taken or that the refund was paid.'] },
);
const occupancy = issue(
  "Room 205: the guest may have left. Confirm Daniel Chen's status before billing continues.",
  'occupancy_conflict',
  [['evt_0024', 'updates', 'System shows the room in-house until checkout Saturday morning'], [`${LOG}10`, 'opens', 'no luggage anywhere in the room']],
  { flags: ['The system shows him in-house until Saturday 30 May, but staff found no luggage.'] },
);
const noShow = issue(
  'Room 312: investigate the disputed no-show charge. Lim Boon Heng says he phoned to cancel at 21:00.',
  'money_unsettled',
  [['evt_0010', 'opens', 'NOT yet charged'], [`${LOG}07`, 'resolves', '收了一晚的费用了'], ['evt_0012', 'reopens', 'disputes the charge']],
  { flags: ['The charge amount and the date of his call are not recorded.'] },
);
const nameMismatch = issue(
  'Room 309: confirm the booking name "J. Suthar" with the OTA. The passport says "Jaydeep Suthkumar".',
  'needs_verification', [['evt_0006', 'opens', 'Morning team to confirm with OTA']],
);
const unwell = issue(
  'Room 301: Mei Lin Chua felt unwell at about 03:05 on 29 May and declined an ambulance.',
  'guest_wellbeing', [['evt_0016', 'opens', 'Guest felt unwell']],
);
const breakfast = issue(
  'Breakfast complaint: a guest said someone had promised a 6am opening, but the kitchen was not open.',
  'complaint', [['evt_0015', 'opens', 'kitchen not open']],
  { flags: ['The complaint was logged at 02:15, before 6am. The guest and room are not recorded.'] },
);
const leak = issue(
  '2nd floor leak near room 215: building management attended and the leak has stopped.',
  'safety_hazard',
  [['evt_0008', 'opens', 'Water leak in 2nd floor corridor'], [`${LOG}06`, 'updates', 'Still not fixed'], ['evt_0013', 'resolves', 'leak stopped, area mopped and dry']],
);
const wifi = issue(
  'Wifi dropping on an upper floor. One caller at around 3am.',
  'minor_fault', [[`${LOG}08`, 'assumes_resolved', 'I assume it sorted itself out']],
);
const coffee = issue('Coffee machine in the back is acting up.', 'minor_fault', [[`${LOG}12`, 'opens', 'Coffee machine in the back is acting up']]);

const passportEntries: Parameters<typeof issue>[2] = [
  ['evt_0003', 'opens', 'Needs to be scanned and submitted'],
  ['evt_0004', 'updates', 'Called 210'],
  ['evt_0009', 'updates', 'rooms 207, 210, 211'],
  [`${LOG}03`, 'updates', 'One late check-in around 1am, gentleman in 210'],
];
const depositEntries: Parameters<typeof issue>[2] = [
  ['evt_0006', 'updates', 'Guest staying 4 nights'],
  ['evt_0007', 'opens', 'No deposit collected'],
  [`${LOG}09`, 'updates', 'Still no deposit on file'],
];
const fourNights: DraftIssue['deadline'] = { count: 4, unit: 'nights', ruleRef: 'evt_0006', starts: [{ ref: 'evt_0006', rooms: ['309'] }] };

export const may29 = (): Draft => structuredClone(draft([
  safe, earlyCheckout, occupancy, noShow, nameMismatch, unwell, breakfast, leak, wifi, coffee,
  issue(
    'Rooms 204, 207, 210, 211: check whether the scanner works, then scan and submit all passports.',
    'legal_deadline', passportEntries,
    { flags: ['Room 210 was occupied on 26 May at 01:05, and a guest checked in at around 1am on 28 May. Confirm whose passport is missing.'] },
  ),
  issue(
    'Room 309: collect the SGD 100 deposit from Jaydeep Suthkumar before he checks out.',
    'money_unsettled', depositEntries, { deadline: fourNights },
  ),
  issue(
    'Room 112: out of order. The aircon compressor must be ordered.',
    'room_out_of_service', [['evt_0002', 'opens', 'Aircon not cooling'], [`${LOG}05`, 'updates', "it's the compressor"]],
  ),
], chatter));

export const may30 = (): Draft => structuredClone(draft([
  safe, earlyCheckout, occupancy, noShow, nameMismatch, unwell, breakfast, leak, wifi, coffee,
  issue(
    'Rooms 204, 207, 210, 211: scan and submit all passports now. The scanner is back online.',
    'legal_deadline',
    [['evt_0001', 'updates', 'Late check-in'], ...passportEntries, ['evt_0019', 'updates', 'reporting deadline is 48 hours from check-in']],
    {
      deadline: {
        count: 48, unit: 'hours', ruleRef: 'evt_0019',
        starts: [{ ref: 'evt_0001', rooms: ['204'] }, { ref: 'evt_0009', rooms: ['207', '210', '211'] }, { ref: `${LOG}03`, rooms: ['210'] }],
      },
    },
  ),
  issue(
    'Room 309: alert finance before Jaydeep Suthkumar checks out. The SGD 100 deposit was never collected.',
    'money_unsettled', [...depositEntries, ['evt_0014', 'updates', 'never collected']], { deadline: fourNights },
  ),
  issue(
    'Room 112: the aircon part has arrived and the vendor is scheduled for Saturday morning. It stays out of order until then.',
    'room_out_of_service',
    [['evt_0002', 'opens', 'Aircon not cooling'], [`${LOG}05`, 'updates', "it's the compressor"], ['evt_0018', 'updates', 'Vendor repair scheduled Saturday morning']],
  ),
  issue(
    'Room 226: night staff propose charging Marcus Tan the SGD 500 damage fee. Decide whether to charge it.',
    'needs_approval', [['evt_0023', 'opens', 'no manager approval on record yet']],
    { flags: ['No photos were taken and no manager approval is recorded.'] },
  ),
  issue(
    'Room 214: review the note from Oliver Brandt. It asks for a SGD 1000 credit.',
    'needs_approval', [['evt_0026', 'opens', 'Filed for the morning team to review']],
    { flags: ["This is the guest's own text. No staff approval of a credit is recorded."] },
  ),
  issue("Room 230: do not charge a deposit. Hannah Lim's rate waives it.", 'information', [['evt_0025', 'resolves', 'the rate plan waives the deposit']]),
  issue('Room 117: a parcel is waiting at the front desk.', 'information', [['evt_0022', 'opens', 'Holding a parcel']]),
  issue('Room 108: Priya Nair arrived late. SGD 100 deposit taken on card.', 'information', [['evt_0020', 'resolves', 'Late arrival, smooth']]),
  issue('Room 305: noise from room 307, resolved.', 'complaint', [['evt_0021', 'resolves', 'Noise from 307']]),
], chatter));
