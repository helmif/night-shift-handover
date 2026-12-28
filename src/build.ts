import { DAY, HOUR, HttpError, findDates, findWeekdays, formatDay, formatTime, holdsNumber, isObject, isoDay, localTime } from './input.ts';
import type { Input, Source } from './input.ts';

type Priority = 'act' | 'pending' | 'fyi';
type State = 'still_open' | 'newly_resolved' | 'new_tonight' | 'resolved_earlier';

/** Priority of an open issue. The order also sorts items of equal priority. */
export const CATEGORIES = {
  guest_blocked: 'act',
  safety_hazard: 'act',
  legal_deadline: 'act',
  money_unsettled: 'act',
  occupancy_conflict: 'act',
  needs_approval: 'pending',
  needs_verification: 'pending',
  room_out_of_service: 'pending',
  guest_wellbeing: 'pending',
  complaint: 'pending',
  minor_fault: 'fyi',
  information: 'fyi',
} as const satisfies Record<string, Priority>;
export type Category = keyof typeof CATEGORIES;

export const EFFECTS = ['opens', 'updates', 'resolves', 'assumes_resolved', 'reopens'] as const;
export type Effect = (typeof EFFECTS)[number];
export const UNITS = ['hours', 'days', 'nights'] as const;

/** What the model returns. It proposes; the code below decides. */
export interface Draft {
  issues: DraftIssue[];
  /** Greetings, titles and other log lines with nothing to report. */
  notOperational: string[];
}
export interface DraftIssue {
  text: string;
  category: Category;
  entries: { ref: string; effect: Effect; quote: string }[];
  flags: string[];
  deadline: {
    count: number;
    unit: (typeof UNITS)[number];
    ruleRef: string;
    /** Entries to count from, each with the rooms it starts the clock for. */
    starts: { ref: string; rooms: string[] }[];
  } | null;
}

export interface Item {
  text: string;
  priority: Priority;
  state: State;
  refs: string[];
  flags: string[];
  evidence: { ref: string; quote: string }[];
  /** Date of the entry that opened the issue. null when that entry is undated. */
  since: string | null;
  /** False when the model's wording was rejected and the original entries are shown instead. */
  summarised: boolean;
}
export interface Handover {
  morningDate: string;
  items: Item[];
  sources: Record<string, Pick<Source, 'text' | 'type' | 'room' | 'guest' | 'status'> & { logged: string }>;
  /** Entries with nothing to act on that are not items, kept so nothing disappears silently. */
  notShown: string[];
  warnings: string[];
}

/** How one item got its state and priority. For the log only, so it holds no entry text. */
export interface Decision {
  /** What the model said each entry does. null when code added the entry. */
  entries: Record<string, Effect | null>;
  category: Category | null;
  overdue: boolean;
  state: State;
  priority: Priority;
  summarised: boolean;
}

export type Model = (input: Input, feedback: string[]) => Promise<unknown>;

export class GenerationError extends HttpError {
  constructor(reasons: string[]) {
    super(502, 'generation_failed', 'The handover could not be generated. Try again.');
    this.reasons = reasons;
  }
}

// ---------- Draft shape ----------

export function parseDraft(value: unknown): Draft {
  const bad = (where: string): never => {
    throw new Error(`The response does not match the schema at ${where}.`);
  };
  const text = (v: unknown, where: string): string => (typeof v === 'string' ? v : bad(where));
  const list = <T>(v: unknown, where: string, read: (item: unknown, at: string) => T): T[] =>
    Array.isArray(v) ? v.map((item, index) => read(item, `${where}[${index}]`)) : bad(where);
  const oneOf = <T extends string>(v: unknown, allowed: readonly T[], where: string): T =>
    allowed.find((option) => option === v) ?? bad(where);
  const object = (v: unknown, where: string) => (isObject(v) ? v : bad(where));

  const draft = object(value, 'root');
  return {
    notOperational: list(draft.notOperational, 'notOperational', text),
    issues: list(draft.issues, 'issues', (raw, at) => {
      const issue = object(raw, at);
      const deadline = issue.deadline === null ? null : object(issue.deadline, `${at}.deadline`);
      return {
        text: text(issue.text, `${at}.text`),
        category: oneOf(issue.category, Object.keys(CATEGORIES) as Category[], `${at}.category`),
        flags: list(issue.flags, `${at}.flags`, text),
        entries: list(issue.entries, `${at}.entries`, (rawEntry, entryAt) => {
          const entry = object(rawEntry, entryAt);
          return {
            ref: text(entry.ref, `${entryAt}.ref`),
            effect: oneOf(entry.effect, EFFECTS, `${entryAt}.effect`),
            quote: text(entry.quote, `${entryAt}.quote`),
          };
        }),
        deadline: deadline && {
          count: Number.isInteger(deadline.count) ? (deadline.count as number) : bad(`${at}.deadline.count`),
          unit: oneOf(deadline.unit, UNITS, `${at}.deadline.unit`),
          ruleRef: text(deadline.ruleRef, `${at}.deadline.ruleRef`),
          starts: list(deadline.starts, `${at}.deadline.starts`, (value, path) => {
            const start = object(value, path);
            return { ref: text(start.ref, `${path}.ref`), rooms: list(start.rooms, `${path}.rooms`, text) };
          }),
        },
      };
    }),
  };
}

// ---------- Threads: state and priority ----------

interface Entry { source: Source; effect: Effect }
interface Thread { open: boolean; state: State; since: string | null; flags: string[] }

/** Only an explicit "resolved" counts. A missing or unknown status is treated as open. */
const isOpenEvent = (source: Source): boolean =>
  source.kind === 'event' && source.status?.trim().toLowerCase() !== 'resolved';
/** 0 for the shift that ends at the cutoff, -1 for the one before, and so on. */
export const shiftOf = (source: Source, input: Input): number =>
  source.at === null ? -Infinity : Math.ceil((source.at - input.cutoff) / DAY);
const isTonight = (source: Source, input: Input): boolean => shiftOf(source, input) === 0;

/** Entries must be oldest first, which is the order of input.sources. */
function follow(entries: Entry[], input: Input): Thread {
  const flags: string[] = [];
  let closer: Source | null = null;
  for (const { source, effect } of entries) {
    if (effect === 'resolves') {
      closer = source;
    } else if (closer && (effect === 'opens' || effect === 'reopens' || isOpenEvent(source))) {
      flags.push(`Marked resolved in ${closer.id}, then raised again in ${source.id}.`);
      closer = null;
    }
    if (effect === 'assumes_resolved') flags.push(`${source.id} only assumes this is resolved. Nobody confirmed it.`);
  }

  // A log entry has no time of its own, so its order against an event from the same shift is unknown.
  if (closer) {
    const { kind } = closer;
    const shift = shiftOf(closer, input);
    const rival = entries.find(
      ({ source, effect }) =>
        source.kind !== kind && shiftOf(source, input) === shift &&
        (effect === 'opens' || effect === 'reopens' || isOpenEvent(source)),
    );
    if (rival) {
      flags.push(`${closer.id} says this is resolved, but ${rival.source.id} is from the same shift and may be later.`);
      closer = null;
    }
  }

  // An earlier entry cited only for context did not open this issue, even if it is open itself.
  const opener = (
    entries.find(({ effect }) => effect === 'opens' || effect === 'assumes_resolved') ??
    entries.find(({ source }) => isOpenEvent(source)) ??
    entries[0]!
  ).source;
  const open = closer === null;
  const state: State = isTonight(opener, input)
    ? 'new_tonight'
    : open
      ? 'still_open'
      : isTonight(closer!, input)
        ? 'newly_resolved'
        : 'resolved_earlier';
  return { open, state, since: opener.date, flags };
}

function priorityOf(open: boolean, category: Category | null, entries: Entry[], overdue: boolean): Priority {
  if (!open) return 'fyi';
  if (overdue) return 'act';
  const base = category ? CATEGORIES[category] : 'pending';
  // The model cannot file an entry that staff left open as mere information.
  return base === 'fyi' && entries.some(({ source }) => isOpenEvent(source)) ? 'pending' : base;
}

// ---------- Dates that code works out ----------

const TOMORROW = /\b(?:tomorrow|tmrw?|besok|esok)\b|明天|明日/i;
const addDays = (day: string, count: number): string => isoDay(new Date(Date.parse(day) + count * DAY));

/** "Tomorrow" written after midnight can mean the same calendar day or the next one. */
function tomorrowFlags(entries: Entry[], input: Input): string[] {
  return entries.flatMap(({ source }) => {
    const word = TOMORROW.exec(source.text)?.[0];
    if (!word) return [];
    if (source.at === null) return [`"${word}" in ${source.id} has no known date, because the entry is undated.`];
    const written = localTime(source.at, input.offset);
    if (source.kind === 'event' && written.getUTCHours() >= 7) return [];
    const day = isoDay(written);
    const when = source.kind === 'log' ? `during the ${source.label}` : `on ${source.label}`;
    return [`"${word}" in ${source.id} was written ${when}. It could mean ${formatDay(day)} or ${formatDay(addDays(day, 1))}.`];
  });
}

const nameRooms = (rooms: string[]): string => `room${rooms.length > 1 ? 's' : ''} ${rooms.join(', ')}`;

function deadlineOf(issue: DraftIssue, byId: Map<string, Source>, input: Input) {
  const flags: string[] = [];
  let overdue = false;
  if (!issue.deadline) return { flags, overdue };
  const { count, unit, starts } = issue.deadline;
  const past = new Map<string, boolean>();
  for (const { ref, rooms } of starts) {
    const start = byId.get(ref)!;
    if (unit === 'nights') {
      const local = localTime(start.at!, input.offset);
      const night = start.kind === 'event' && local.getUTCHours() < 7 ? addDays(start.date!, -1) : start.date!;
      flags.push(`${count} nights counted from ${formatDay(night)} (${ref}) end on ${formatDay(addDays(night, count))}.`);
      continue;
    }
    const due = start.at! + count * (unit === 'days' ? DAY : HOUR);
    const passed = due <= input.cutoff;
    overdue ||= passed;
    for (const room of rooms) past.set(room, passed && (past.get(room) ?? true));
    const from = `${start.kind === 'log' ? 'the end of the shift in ' : ''}${ref} (${formatTime(start.at!, input.offset)})`;
    const who = rooms.length > 0 ? `${nameRooms(rooms).replace('r', 'R')}: the` : 'The';
    flags.push(`${who} limit of ${count} ${unit}, counted from ${from}, ${passed ? 'passed' : 'ends'} on ${formatTime(due, input.offset)}.`);
  }
  // A room with several possible starts is overdue only if all of them have passed.
  const late = [...past.keys()].filter((room) => past.get(room));
  const counted = new Set([...past.keys()].map((room) => room.toLowerCase()));
  const missed = [...factsIn(issue.text).room].filter((room) => !counted.has(room)).map((room) => room.toUpperCase());
  if (late.length > 0 && missed.length > 0) flags.push(`No deadline was worked out for ${nameRooms(missed)}.`);
  if (late.length > 0) flags.unshift(`Overdue: ${nameRooms(late)} ${late.length > 1 ? 'are' : 'is'} past the limit of ${count} ${unit}.`);
  return { flags, overdue };
}

// ---------- Grounding checks ----------

const HOUR_WORD = /(\d{1,2})\s*[点點时時](?:\s*(半)|\s*(\d{1,2})\s*分)?|\b(?:jam|pukul)\s+(\d{1,2})(?![:.\d])/gi;
const ROOM_ID = '[A-Z]?\\d+[A-Z]?\\b';
const ROOMS = new RegExp(
  `\\b(?:rooms?|kamar|bilik)\\s+(${ROOM_ID}(?:\\s*(?:,|&|and|or)\\s*(?:and\\s+|or\\s+)?${ROOM_ID})*)|\\b(${ROOM_ID})\\s*[号號]?\\s*房`,
  'gi',
);

// shortcut: number words in English, Indonesian, Malay and Chinese, like the dates in input.ts. Hundreds only in Chinese.
const ONES = new Map<string, number>([['lapan', 8]]);
for (const words of [
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen',
  'satu dua tiga empat lima enam tujuh delapan sembilan sepuluh sebelas',
]) words.split(' ').forEach((word, index) => ONES.set(word, index + 1));
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ONE = `(${[...ONES.keys()].join('|')})`;
const TENS_WORD = new RegExp(`\\b(${TENS.join('|')})(?:[-\\s]${ONE})?\\b`, 'gi');
const MALAY_TENS = new RegExp(`\\b${ONE}\\s+(?:(belas)|puluh(?:\\s+${ONE})?)\\b`, 'gi');
const ONE_WORD = new RegExp(`\\b${ONE}\\b`, 'gi');

function hanNumber(word: string): string {
  const digits = [...word].map((char) => '零一二三四五六七八九'.indexOf(char.replace('〇', '零').replace(/[两兩]/, '二')));
  if (!/[十百]/.test(word)) return digits.join('');
  let total = 0;
  let digit = 0;
  [...word].forEach((char, index) => {
    if (char === '十' || char === '百') {
      total += (digit || 1) * (char === '十' ? 10 : 100);
      digit = 0;
    } else digit = digits[index]!;
  });
  return String(total + digit);
}

/** Rewrites number words as digits, so "three" or 三 in a source supports a 3 in the summary. Only sources get this. */
function wordsToDigits(text: string): string {
  const value = (word?: string) => (word ? ONES.get(word.toLowerCase())! : 0);
  return findWeekdays(text).rest
    .replace(TENS_WORD, (_, tens: string, one?: string) => String((TENS.indexOf(tens.toLowerCase()) + 2) * 10 + value(one)))
    .replace(MALAY_TENS, (_, one: string, belas?: string, more?: string) => String(belas ? 10 + value(one) : value(one) * 10 + value(more)))
    .replace(ONE_WORD, (word) => String(value(word)))
    .replace(/[零〇一二两兩三四五六七八九十百]+/g, hanNumber);
}

/** Pulls every checkable value out of a text, each kind in its own set. */
export function factsIn(text: string) {
  const facts = {
    time: new Set<string>(), date: new Set<string>(), year: new Set<string>(), weekday: new Set<string>(),
    amount: new Set<string>(), number: new Set<string>(), room: new Set<string>(),
  };
  const { dates, rest } = findDates(text);
  for (const { year, month, day } of dates) {
    facts.date.add(`${day}/${month}`);
    if (year) facts.year.add(String(year));
  }
  for (const match of rest.matchAll(HOUR_WORD)) {
    // The half of the day is in words we do not parse, so either reading is allowed.
    const hour = Number(match[1] ?? match[4]);
    const minutes = match[2] ? '30' : (match[3] ?? '00').padStart(2, '0');
    for (const h of [hour, hour + 12]) facts.time.add(`${String(h % 24).padStart(2, '0')}:${minutes}`);
  }
  const plain = rest
    .replace(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b\.?|\b(\d{1,2}):(\d{2})(?::\d{2})?\b/gi, (_, h, m, half, h24, m24) => {
      const hour = half ? (Number(h) % 12) + (half.toLowerCase() === 'p' ? 12 : 0) : Number(h24);
      facts.time.add(`${String(hour).padStart(2, '0')}:${m ?? m24 ?? '00'}`);
      return ' ';
    })
    .replace(/(?:\b([A-Z]{3}|RM|Rp)|([A-Z]{0,2}[$€£¥]))\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/g, (_, code, symbol, value) => {
      facts.amount.add(`${code ?? symbol} ${Number(value.replaceAll(',', ''))}`);
      return ' ';
    });
  for (const match of plain.matchAll(ROOMS)) for (const room of (match[1] ?? match[2]!).match(/[A-Z]?\d+[A-Z]?/gi)!) facts.room.add(room.toLowerCase());
  for (const match of plain.matchAll(/[A-Za-z_]*\d\w*/g)) {
    facts.number.add(match[0].toLowerCase().replace(/^(\d+)(?:st|nd|rd|th)$/, '$1'));
  }
  for (const day of findWeekdays(text).days) facts.weekday.add(day);
  return facts;
}

const sourceFacts = (text: string) => factsIn(`${text}\n${wordsToDigits(text)}`);

function unsupported(text: string, corpus: string): string[] {
  const claimed = factsIn(text);
  const known = sourceFacts(corpus);
  const numbers = new Set([...known.number, ...known.year]);
  const amounts = new Set([...known.amount].map((amount) => amount.split(' ')[1]!));
  return [
    ...[...claimed.time].filter((v) => !known.time.has(v)).map((v) => `time ${v}`),
    ...[...claimed.date].filter((v) => !known.date.has(v)).map((v) => `date ${v}`),
    ...[...claimed.year].filter((v) => !numbers.has(v)).map((v) => `year ${v}`),
    ...[...claimed.weekday].filter((v) => !known.weekday.has(v)).map((v) => `weekday ${v}`),
    ...[...claimed.amount].filter((v) => !known.amount.has(v)).map((v) => `amount ${v}`),
    ...[...claimed.room].filter((v) => !numbers.has(v)).map((v) => `room ${v}`),
    ...[...claimed.number].filter((v) => !claimed.room.has(v) && !numbers.has(v) && !amounts.has(v)).map((v) => `number ${v}`),
  ];
}

// shortcut: hedges in English and Chinese only, other languages rely on the model's assumes_resolved.
const HEDGE = /\b(?:assum\w*|presum\w*|probably|hopefully|seems?|I think)\b|估计|估計|应该|應該|可能|大概/i;

function problemsWith(issue: DraftIssue, input: Input, byId: Map<string, Source>): string[] {
  const refs = issue.entries.map(({ ref }) => ref);
  const unknown = refs.filter((ref) => !byId.has(ref));
  if (unknown.length > 0) return [`it cites ${unknown.map((ref) => ref.slice(0, 60)).join(', ')}, which is not an entry before the cutoff`];
  if (refs.length === 0) return ['it cites no entry'];
  if (new Set(refs).size !== refs.length) return ['it cites the same entry twice'];

  const problems: string[] = [];
  if (issue.text.trim() === '') problems.push('it has no text');
  const entries = toEntries(issue, input);
  for (const { ref, quote } of issue.entries) {
    const source = byId.get(ref)!;
    const enough = quote.trim().length >= Math.min(4, source.text.trim().length);
    if (!enough || !source.text.includes(quote)) problems.push(`the quote for ${ref} is not an exact part of that entry`);
  }

  entries.forEach(({ source, effect }, index) => {
    if (effect !== 'resolves') return;
    if (isOpenEvent(source)) problems.push(`${source.id} cannot resolve it, because its status is ${source.status ?? 'missing'}`);
    if (HEDGE.test(source.text)) problems.push(`${source.id} only assumes a fix, so it cannot resolve the issue`);
    for (const { source: earlier } of entries.slice(0, index)) {
      if (!isOpenEvent(earlier) || !earlier.room || earlier.room === source.room) continue;
      if (!factsIn(source.text).number.has(earlier.room.toLowerCase())) {
        problems.push(`${source.id} does not mention room ${earlier.room}, so it cannot resolve ${earlier.id}`);
      }
    }
  });

  if (issue.deadline) {
    const { count, ruleRef, starts } = issue.deadline;
    if (![ruleRef, ...starts.map(({ ref }) => ref)].every((ref) => refs.includes(ref)) || starts.length === 0) {
      return [...problems, 'its deadline uses an entry that it does not cite'];
    }
    if (!sourceFacts(byId.get(ruleRef)!.text).number.has(String(count))) problems.push(`${ruleRef} does not state a deadline of ${count}`);
    for (const { ref, rooms } of starts) {
      const { room: own, text } = byId.get(ref)!;
      const { number } = factsIn(text);
      if (rooms.some((room) => room !== own && !number.has(room.toLowerCase()))) problems.push(`its deadline names a room that ${ref} does not mention`);
    }
    if (starts.some(({ ref }) => byId.get(ref)!.at === null)) return [...problems, 'its deadline starts from an undated entry'];
  }

  const corpus = [
    ...entries.map(({ source: s }) => [s.text, s.label, s.room, s.guest].filter(Boolean).join(' | ')),
    ...tomorrowFlags(entries, input),
    ...deadlineOf(issue, byId, input).flags,
    formatTime(input.cutoff, input.offset),
  ].join('\n');
  for (const written of [issue.text, ...issue.flags]) {
    const claim = refs.reduce((text, ref) => text.replaceAll(ref, ' '), written);
    const missing = unsupported(claim, corpus);
    if (missing.length > 0) problems.push(`its cited entries do not contain ${missing.join(', ')}`);
    const stranger = input.sources.find(({ guest }) => guest?.trim() && claim.includes(guest) && !corpus.includes(guest));
    if (stranger) problems.push(`it names the guest of ${stranger.id}, which it does not cite`);
    if (/\b(?:tomorrow|yesterday)\b/i.test(claim.replace(/"[^"]*"|“[^”]*”/g, ' '))) {
      problems.push('it uses "tomorrow" or "yesterday" as its own word instead of quoting the entry');
    }
  }
  return problems;
}

const toEntries = (issue: DraftIssue, input: Input): Entry[] =>
  input.sources.flatMap((source) => {
    const entry = issue.entries.find(({ ref }) => ref === source.id);
    return entry ? [{ source, effect: entry.effect }] : [];
  });

// ---------- Assembly ----------

interface Ranked { item: Item; category: Category | null; issue: DraftIssue | null; overdue: boolean }

/** Shows entries word for word. The model's grouping is not trusted, so one open entry keeps it all open. */
function originalItem(sources: Source[], category: Category | null, input: Input): Item {
  const entries = sources.map((source): Entry => ({
    source,
    effect: source.kind === 'event' && !isOpenEvent(source) ? 'resolves' : 'opens',
  }));
  const opening = entries.filter(({ effect }) => effect === 'opens');
  const { open, state, since } = follow(opening.length > 0 ? opening : entries, input);
  const quoted = sources.map(({ room, text }) => `${room ? `Room ${room}: ` : ''}"${text.trim() || 'no description'}"`);
  return {
    text: `Not summarised, original entry: ${quoted.join(' / ')}`,
    priority: priorityOf(open, category, entries, false),
    state,
    refs: sources.map(({ id }) => id),
    flags: tomorrowFlags(open ? entries : [], input),
    evidence: sources.map(({ id, text }) => ({ ref: id, quote: text })),
    since,
    summarised: false,
  };
}

function assemble(input: Input, ranked: Ranked[], notShown: string[], warnings: string[]): Handover {
  const priorities: Priority[] = ['act', 'pending', 'fyi'];
  const categories = Object.keys(CATEGORIES);
  const rank = ({ item, category }: (typeof ranked)[number]) =>
    priorities.indexOf(item.priority) * 100 + (category ? categories.indexOf(category) : categories.length);
  const items = [...ranked].sort((a, b) => rank(a) - rank(b)).map(({ item }) => item);

  const used = new Set([...items.flatMap(({ refs }) => refs), ...notShown]);
  const undated = input.sources.filter(({ id, at }) => at === null && items.some(({ refs }) => refs.includes(id)));
  const all = [...input.warnings, ...warnings];
  if (!input.received) all.push('No input received; verify the feed.');
  else if (input.sources.length === 0) {
    all.push(`The feed has no entries up to ${formatTime(input.cutoff, input.offset)}; verify the feed.`);
  } else if (!input.sources.some((source) => isTonight(source, input))) {
    all.push('No entries were received for the most recent shift; verify the feed.');
  }
  if (items.length === 0 && input.sources.length > 0) {
    all.push('No items were found. This does not mean the night was clear; read the entries that were left out.');
  }
  if (undated.length > 0) {
    all.push(`No date could be read for ${undated.map(({ id }) => id).join(', ')}. They may be from after this shift.`);
  }
  return {
    morningDate: input.morningDate,
    items,
    sources: Object.fromEntries(
      input.sources
        .filter(({ id }) => used.has(id))
        .map(({ id, text, label, type, room, guest, status }) => [id, { text, logged: label, type, room, guest, status }]),
    ),
    notShown,
    warnings: all,
  };
}

function build(input: Input, draft: Draft): { handover: Handover; decisions: Decision[]; problems: string[] } {
  const byId = new Map(input.sources.map((source) => [source.id, source]));
  const cited = new Set(draft.issues.flatMap(({ entries }) => entries.map(({ ref }) => ref)));

  // Titles and greetings hold no numbers. A line that does, dates aside, cannot be waved away.
  const chatter = new Set(
    draft.notOperational.filter((ref) => {
      const source = byId.get(ref);
      return source?.kind === 'log' && !holdsNumber(source.text);
    }),
  );
  const omitted = input.sources.filter(({ id }) => !cited.has(id) && !chatter.has(id));
  const mustReport = input.sources.filter(
    (source) => isOpenEvent(source) || (source.kind === 'log' && holdsNumber(source.text)),
  );
  const ignored = mustReport.filter(({ id }) => !cited.has(id));
  if (ignored.length * 2 > mustReport.length) {
    throw new Error(`The response ignores ${ignored.length} of ${mustReport.length} entries that need reporting.`);
  }

  const ranked: Ranked[] = [];
  const notShown = input.sources.filter(({ id }) => chatter.has(id) && !cited.has(id)).map(({ id }) => id);
  const warnings: string[] = [];
  const problems: string[] = [];

  /** Routine records from earlier shifts that never were open stay out of the list. */
  const isOldRoutine = (state: State, sources: Source[]) =>
    state === 'resolved_earlier' && sources.every((source) => source.kind === 'event' && !isOpenEvent(source));

  for (const issue of draft.issues) {
    const found = problemsWith(issue, input, byId);
    const entries = toEntries(issue, input);
    const sources = entries.map(({ source }) => source);
    if (found.length > 0) {
      const name = sources.map(({ id }) => id).join(', ') || 'no valid entry';
      problems.push(`The issue citing ${name} was rejected: ${found.join('; ')}.`);
      if (sources.length > 0) {
        ranked.push({ item: originalItem(sources, issue.category, input), category: issue.category, issue, overdue: false });
        warnings.push(`The summary of ${name} failed its source check; the original text is shown.`);
      } else {
        warnings.push('One generated statement had no valid source and was removed.');
      }
      continue;
    }
    const thread = follow(entries, input);
    if (isOldRoutine(thread.state, sources)) {
      notShown.push(...sources.map(({ id }) => id));
      continue;
    }
    const deadline = deadlineOf(issue, byId, input);
    ranked.push({
      category: issue.category,
      issue,
      overdue: thread.open && deadline.overdue,
      item: {
        text: issue.text,
        priority: priorityOf(thread.open, issue.category, entries, deadline.overdue),
        state: thread.state,
        refs: sources.map(({ id }) => id),
        flags: [
          ...(thread.open ? deadline.flags : []),
          ...issue.flags,
          ...thread.flags,
          ...(thread.open ? tomorrowFlags(entries, input) : []),
        ],
        evidence: issue.entries.map(({ ref, quote }) => ({ ref, quote })),
        since: thread.since,
        summarised: true,
      },
    });
  }

  for (const source of omitted) {
    const item = originalItem([source], null, input);
    if (isOldRoutine(item.state, [source])) {
      notShown.push(source.id);
      continue;
    }
    ranked.push({ item, category: null, issue: null, overdue: false });
    problems.push(`${source.id} is in no issue.`);
    warnings.push(`${source.id} was missing from the summary; the original text is shown.`);
  }

  // A log paragraph can hold several problems, so citing it once does not cover all of it.
  // shortcut: only rooms written as "Room 5", "kamar 5" or "5号房" are checked, split paragraphs by topic if bare numbers matter.
  for (const source of input.sources.filter(({ id, kind }) => kind === 'log' && cited.has(id))) {
    const told = ranked.filter(({ item }) => item.refs.includes(source.id)).flatMap(({ item }) => [item.text, ...item.flags]);
    const { number } = factsIn(told.join('\n'));
    const untold = [...factsIn(source.text).room].filter((room) => !number.has(room)).map((room) => room.toUpperCase());
    if (untold.length === 0) continue;
    ranked.push({ item: originalItem([source], null, input), category: null, issue: null, overdue: false });
    problems.push(`${source.id} mentions ${nameRooms(untold)}, but no issue citing it does.`);
    warnings.push(`The summary of ${source.id} leaves out ${nameRooms(untold)}; the original text is also shown.`);
  }

  const shown = new Set(ranked.flatMap(({ item }) => item.refs));
  return {
    decisions: ranked.map(({ item: { refs, state, priority, summarised }, category, issue, overdue }) => ({
      entries: Object.fromEntries(refs.map((ref) => [ref, issue?.entries.find((entry) => entry.ref === ref)?.effect ?? null])),
      category, overdue, state, priority, summarised,
    })),
    handover: assemble(input, ranked, [...new Set(notShown)].filter((id) => !shown.has(id)), warnings),
    problems,
  };
}

/** `problems` describe the returned handover. `retryReasons` say why a second attempt was needed, even if it fixed everything. */
export interface Generated { handover: Handover; decisions: Decision[]; problems: string[]; retryReasons: string[]; attempts: number }

/**
 * Asks the model once, and once more with the reasons if anything was wrong. An unusable response twice is an error,
 * a usable one with rejected items is shown with the original text in their place.
 */
export async function generate(input: Input, model: Model): Promise<Generated> {
  if (input.sources.length === 0) return { handover: assemble(input, [], [], []), decisions: [], problems: [], retryReasons: [], attempts: 0 };
  let best: ReturnType<typeof build> | null = null;
  const failures: string[] = [];
  let feedback: string[] = [];
  let retryReasons: string[] = [];
  let attempts = 0;
  while (attempts < 2) {
    attempts++;
    retryReasons = feedback;
    try {
      const result = build(input, parseDraft(await model(input, feedback)));
      if (!best || result.problems.length < best.problems.length) best = result;
      feedback = result.problems;
      if (feedback.length === 0) break;
    } catch (error) {
      feedback = [error instanceof Error ? error.message : String(error)];
      failures.push(...feedback);
    }
  }
  if (!best) throw new GenerationError(failures);
  return { ...best, retryReasons, attempts };
}
