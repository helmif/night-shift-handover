import { DAY, HOUR, HttpError, findDates, formatDay, formatTime, isObject, isoDay, localTime } from './input.ts';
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

const nameRooms = (rooms: string[]): string => `Room${rooms.length > 1 ? 's' : ''} ${rooms.join(', ')}`;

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
    const who = rooms.length > 0 ? `${nameRooms(rooms)}: the` : 'The';
    flags.push(`${who} limit of ${count} ${unit}, counted from ${from}, ${passed ? 'passed' : 'ends'} on ${formatTime(due, input.offset)}.`);
  }
  // A room with several possible starts is overdue only if all of them have passed.
  const late = [...past.keys()].filter((room) => past.get(room));
  const missed = [...factsIn(issue.text).room].filter((room) => !past.has(room));
  if (late.length > 0 && missed.length > 0) flags.push(`No deadline was worked out for ${nameRooms(missed).toLowerCase()}.`);
  if (late.length > 0) flags.unshift(`Overdue: ${nameRooms(late).toLowerCase()} ${late.length > 1 ? 'are' : 'is'} past the limit of ${count} ${unit}.`);
  return { flags, overdue };
}

// ---------- Grounding checks ----------

const HOUR_WORD = /(\d{1,2})\s*[点點时時]|\b(?:jam|pukul)\s+(\d{1,2})(?![:.\d])/gi;
const ROOMS = /\brooms?\s+(\d+(?:\s*(?:,|&|and|or)\s*(?:and\s+|or\s+)?\d+)*)/gi;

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
    const hour = Number(match[1] ?? match[2]);
    for (const h of [hour, hour + 12]) facts.time.add(`${String(h % 24).padStart(2, '0')}:00`);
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
  for (const match of plain.matchAll(ROOMS)) for (const room of match[1]!.match(/\d+/g)!) facts.room.add(room);
  for (const match of plain.matchAll(/[A-Za-z_]*\d\w*/g)) {
    facts.number.add(match[0].toLowerCase().replace(/^(\d+)(?:st|nd|rd|th)$/, '$1'));
  }
  for (const match of text.matchAll(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:s|nes|rs|ur)?(?:day)?\b/g)) facts.weekday.add(match[1]!);
  return facts;
}

function unsupported(text: string, corpus: string): string[] {
  const claimed = factsIn(text);
  const known = factsIn(corpus);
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
    if (!factsIn(byId.get(ruleRef)!.text).number.has(String(count))) problems.push(`${ruleRef} does not state a deadline of ${count}`);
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

function assemble(input: Input, ranked: { item: Item; category: Category | null }[], notShown: string[], warnings: string[]): Handover {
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

function build(input: Input, draft: Draft): { handover: Handover; problems: string[] } {
  const byId = new Map(input.sources.map((source) => [source.id, source]));
  const cited = new Set(draft.issues.flatMap(({ entries }) => entries.map(({ ref }) => ref)));

  // Titles and greetings hold no numbers. A line that does, dates aside, cannot be waved away.
  const chatter = new Set(
    draft.notOperational.filter((ref) => {
      const source = byId.get(ref);
      return source?.kind === 'log' && !/\p{N}/u.test(findDates(source.text).rest);
    }),
  );
  const omitted = input.sources.filter(({ id }) => !cited.has(id) && !chatter.has(id));
  const mustReport = input.sources.filter(
    (source) => isOpenEvent(source) || (source.kind === 'log' && /\p{N}/u.test(findDates(source.text).rest)),
  );
  const ignored = mustReport.filter(({ id }) => !cited.has(id));
  if (ignored.length * 2 > mustReport.length) {
    throw new Error(`The response ignores ${ignored.length} of ${mustReport.length} entries that need reporting.`);
  }

  const ranked: Parameters<typeof assemble>[1] = [];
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
        ranked.push({ item: originalItem(sources, issue.category, input), category: issue.category });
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
    ranked.push({ item, category: null });
    problems.push(`${source.id} is in no issue.`);
    warnings.push(`${source.id} was missing from the summary; the original text is shown.`);
  }

  const shown = new Set(ranked.flatMap(({ item }) => item.refs));
  return {
    handover: assemble(input, ranked, [...new Set(notShown)].filter((id) => !shown.has(id)), warnings),
    problems,
  };
}

/** `problems` describe the returned handover. `retryReasons` say why a second attempt was needed, even if it fixed everything. */
export interface Generated { handover: Handover; problems: string[]; retryReasons: string[]; attempts: number }

/**
 * Asks the model once, and once more with the reasons if anything was wrong. An unusable response twice is an error,
 * a usable one with rejected items is shown with the original text in their place.
 */
export async function generate(input: Input, model: Model): Promise<Generated> {
  if (input.sources.length === 0) return { handover: assemble(input, [], [], []), problems: [], retryReasons: [], attempts: 0 };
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
