export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export class HttpError extends Error {
  status: number;
  code: string;
  /** Details for the log only. They must not contain entry text or guest names. */
  reasons: string[] = [];

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }

  toResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: this.status });
  }
}

export interface Source {
  id: string;
  kind: 'event' | 'log';
  /** The event description, or an exact slice of the prose log. */
  text: string;
  /** Log entries have no time of their own, so they carry the end of their shift. null means undated. */
  at: number | null;
  /** The date the night started for log entries, the local date for events. */
  date: string | null;
  label: string;
  type: string | null;
  room: string | null;
  guest: string | null;
  status: string | null;
}

export interface Input {
  hotel: { id: string; name: string; timezone: string };
  morningDate: string;
  offset: number;
  cutoff: number;
  /** True when the request carried any events or prose, even if none is before the cutoff. */
  received: boolean;
  /** Entries up to the cutoff, oldest first, undated ones before all others. */
  sources: Source[];
  warnings: string[];
}

const invalid = (message: string): never => {
  throw new HttpError(400, 'invalid_request', message);
};

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requiredText = (value: unknown, field: string): string =>
  typeof value === 'string' && value.trim() !== '' ? value : invalid(`${field} must be a non-empty string.`);

const optionalText = (value: unknown, field: string): string | null =>
  value === undefined || value === null
    ? null
    : typeof value === 'string'
      ? value
      : invalid(`${field} must be a string or null.`);

// Date.parse rolls 30 February over to March, so compare the result with what was sent.
const isRealDate = (date: string): boolean => {
  const time = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(date);
};

function parseOffset(timezone: string): number {
  const match = /^(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(timezone);
  if (!match) return invalid('hotel.timezone must be Z or an offset such as +08:00.');
  if (!match[1]) return 0;
  const [hours, minutes] = [Number(match[2]), Number(match[3])];
  if (minutes > 59 || hours * 60 + minutes > 14 * 60) return invalid('hotel.timezone is out of range.');
  return (match[1] === '-' ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

function parseTimestamp(value: unknown, field: string): number {
  const match =
    typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || !isRealDate(match[1]!)) {
    return invalid(`${field} must be a real ISO 8601 date and time with an offset.`);
  }
  return Date.parse(match[0]);
}

/** The hotel's wall clock, read with the getUTC* methods. */
export const localTime = (time: number, offset: number): Date => new Date(time + offset);
export const isoDay = (local: Date): string => local.toISOString().slice(0, 10);

const longDay = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
});
const shortDay = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
export const formatDay = (day: string): string => shortDay.format(Date.parse(`${day}T00:00:00Z`));
export const formatTime = (time: number, offset: number): string => {
  const local = localTime(time, offset);
  return `${longDay.format(local)} ${local.toISOString().slice(11, 16)}`;
};

// shortcut: day and month names in English, Indonesian and Malay plus 5月27日 and 星期六, add locales when hotels need them.
const MONTHS = new Map<string, number>([['sept', 9]]);
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS = new Map<string, string>([['tues', 'Tue'], ['thur', 'Thu'], ['thurs', 'Thu'], ...SHORT_DAYS.map((day) => [day.toLowerCase(), day] as const)]);
for (const locale of ['en', 'id', 'ms']) {
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
  // 1 February 2026 is a Sunday.
  SHORT_DAYS.forEach((day, index) => WEEKDAYS.set(weekday.format(Date.UTC(2026, 1, 1 + index)).toLowerCase(), day));
  for (const month of ['long', 'short'] as const) {
    const format = new Intl.DateTimeFormat(locale, { month, timeZone: 'UTC' });
    for (let index = 0; index < 12; index++) {
      MONTHS.set(format.format(Date.UTC(2026, index, 15)).toLowerCase(), index + 1);
    }
  }
}
const MONTH = [...MONTHS.keys()].sort((a, b) => b.length - a.length).join('|');
const WEEKDAY = new RegExp(`\\b(${[...WEEKDAYS.keys()].join('|')})\\b|(?:星期|周|週|礼拜|禮拜)([一二三四五六日天])`, 'gi');
const NTH = '(?:st|nd|rd|th)?';
const DATE = new RegExp(
  [
    '(?<y1>\\d{4})[-/.](?<m1>\\d{1,2})[-/.](?<d1>\\d{1,2})(?!\\d)',
    '(?<m2>\\d{1,2})\\s*月\\s*(?<d2>\\d{1,2})\\s*[日号號]',
    `(?:\\b(?<from>\\d{1,2})${NTH}\\s*(?:-|–|/|to|or|and)\\s*)?\\b(?<d3>\\d{1,2})${NTH}\\s+(?<m3>${MONTH})\\b(?:,?\\s+(?<y3>\\d{4})\\b)?`,
    `\\b(?<m4>${MONTH})\\s+(?<d4>\\d{1,2})${NTH}\\b(?!:)(?:,?\\s+(?<y4>\\d{4})\\b)?`,
  ].join('|'),
  'gi',
);

export interface FoundDate { year: number | null; month: number; day: number }

/** Finds written dates. `rest` is the text without them. */
export function findDates(text: string): { dates: FoundDate[]; rest: string } {
  const dates: FoundDate[] = [];
  const rest = text.replace(DATE, (match: string, ...args: unknown[]) => {
    const g = args.at(-1) as Record<string, string | undefined>;
    const name = g.m3 ?? g.m4;
    if (name && name.length < 4 && name[0] === name[0]!.toLowerCase()) return match; // "3 may be", not a month
    const month = name ? MONTHS.get(name.toLowerCase())! : Number(g.m1 ?? g.m2);
    const day = Number(g.d1 ?? g.d2 ?? g.d3 ?? g.d4);
    const year = g.y1 ?? g.y3 ?? g.y4;
    if (month < 1 || month > 12 || day < 1 || day > 31) return match;
    if (g.from) dates.push({ year: year ? Number(year) : null, month, day: Number(g.from) });
    dates.push({ year: year ? Number(year) : null, month, day });
    return ' ';
  });
  return { dates, rest };
}

/** Finds weekdays as Sun to Sat. `rest` is the text without them. */
export function findWeekdays(text: string): { days: string[]; rest: string } {
  const days: string[] = [];
  const rest = text.replace(WEEKDAY, (match: string, name?: string, han?: string) => {
    if (name === 'sat' || name === 'sun') return match; // "guest sat down", not a day
    days.push(name ? WEEKDAYS.get(name.toLowerCase())! : SHORT_DAYS['日一二三四五六'.indexOf(han!.replace('天', '日'))]!);
    return ' ';
  });
  return { days, rest };
}

const NUMERIC_DATE = /(?<![\d/.])(?:(\d{1,2})\s*[-–]\s*)?(\d{1,2})(?:\/(\d{1,2})(?:\/(\d{4}|\d{2}))?|([.-])(\d{1,2})\5(\d{4}))(?![\d/])/g;
const AROUND_DATE = /\([^)]*\)|\b(?:night|shift|morning|date|logs?|handover|of|the|to|malam)\b|[夜晚早]班|[^\p{L}\p{N}]/giu;
/** True when only words such as "Mon" and "night shift" are left once the date is taken out. */
const isBare = (rest: string): boolean => findWeekdays(rest).rest.replace(AROUND_DATE, '') === '';

/**
 * Finds the dates in a heading, including 9/3 and 09.03.2026. Those count only when little else is on the line,
 * because "Rooms 5/6" is not a date.
 */
function headingDates(line: string, monthFirst: boolean): { dates: FoundDate[]; rest: string } {
  const written = findDates(line);
  if (written.dates.length > 0) return written;
  const dates: FoundDate[] = [];
  let fullYears = true;
  const rest = line.replace(NUMERIC_DATE, (_, from?: string, a?: string, b1?: string, y1?: string, _dot?: string, b2?: string, y2?: string) => {
    const year = y1 ?? y2;
    fullYears &&= year?.length === 4;
    for (const first of from ? [from, a] : [a]) {
      const [day, month] = monthFirst ? [b1 ?? b2, first] : [first, b1 ?? b2];
      dates.push({ year: year ? Number(year) + (year.length === 2 ? 2000 : 0) : null, month: Number(month), day: Number(day) });
    }
    return ' ';
  });
  return isBare(rest) || (fullYears && /^\s*#/.test(line)) ? { dates, rest } : written;
}

/** True when a text holds a number that is not part of a date. */
export const holdsNumber = (text: string): boolean => /\p{N}/u.test(headingDates(text, false).rest);

/** A missing year becomes the one closest to the requested morning. undefined means the date does not exist. */
function closestDay({ year, month, day }: FoundDate, morningDate: string): number | undefined {
  const target = Date.parse(morningDate);
  const years = year ? [year] : [-1, 0, 1].map((step) => Number(morningDate.slice(0, 4)) + step);
  return years
    .map((y) => `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    .filter(isRealDate)
    .map((date) => Date.parse(date))
    .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
}

/** 9/3 can be March or September. A log is read one way throughout: the way that gives real dates close to the morning. */
function dateOrder(lines: string[], morningDate: string): { monthFirst: boolean; warnings: string[] } {
  const headings = lines.filter((line) => (/^\s*#/.test(line) || !MARKER.test(line)) && findDates(line).dates.length === 0);
  const read = (monthFirst: boolean) =>
    headings.flatMap((line) => headingDates(line, monthFirst).dates.map((date) => closestDay(date, morningDate)));
  const distance = (days: (number | undefined)[]) =>
    days.reduce<number>((sum, day) => sum + (day === undefined ? 1000 * DAY : Math.abs(day - Date.parse(morningDate))), 0);
  const [dayFirst, other] = [read(false), read(true)];
  const monthFirst = distance(other) < distance(dayFirst);
  const unsure = ![...dayFirst, ...other].includes(undefined) && dayFirst.some((day, index) => day !== other[index]);
  if (!unsure) return { monthFirst, warnings: [] };
  const example = headings.find((line) => headingDates(line, false).dates.length > 0)!.match(NUMERIC_DATE)![0];
  const [used, unused] = monthFirst ? ['month/day', 'day'] : ['day/month', 'month'];
  return { monthFirst, warnings: [`Dates such as "${example}" in the log were read as ${used}. Check them if this hotel writes the ${unused} first.`] };
}

interface Night { start: string; morning: string; at: number }

/** Reads the night a heading describes. */
function nightOf(line: string, morningDate: string, timezone: string, monthFirst: boolean): Night | null {
  const { dates, rest } = headingDates(line, monthFirst);
  const days = dates.map((date) => closestDay(date, morningDate));
  const [first, second] = days;
  if (first === undefined || days.length > 2) return null;
  let morning: number;
  if (days.length === 2) {
    if (second === undefined || second - first !== DAY) return null;
    morning = second;
  } else {
    morning = /\bmorning\b/i.test(rest) && !/\bnight\b/i.test(rest) ? first : first + DAY;
  }
  const morningDay = isoDay(new Date(morning));
  return {
    start: isoDay(new Date(morning - DAY)),
    morning: morningDay,
    at: Date.parse(`${morningDay}T07:00:00${timezone}`),
  };
}

const isDateLine = (line: string): boolean => {
  const { dates, rest } = headingDates(line, false);
  const other = rest.replace(/[\s\p{P}\p{S}]/gu, '');
  return dates.length > 0 && (isBare(rest) || /^\W*(?:night|shift|date|log|handover)\b/i.test(line) || (other.length <= 12 && !/\d/.test(other)));
};

const MARKER = /^\s*(?:#{1,6}\s+|>\s?|[-*•–]\s+|\d{1,2}[.)]\s+)/;
const TIMED_LINE = /^\s*(?:\d{1,2}[:.]\d{2}(?!\d)|\d{4}\s?h(?:rs)?\b)/i;

/**
 * Splits the log into headings, bullets, timed lines and paragraphs.
 * Every non-blank line ends up in an excerpt, headings included, so nothing is dropped unseen.
 */
function splitProse(raw: string, morningDate: string, timezone: string): { logs: Source[]; warnings: string[] } {
  const lines = raw.split('\n');
  const { monthFirst, warnings } = dateOrder(lines, morningDate);
  const blocks: { start: number; end: number; night: Night | null }[] = [];
  let night: Night | null = null;
  let nightLevel = 0;
  let current: (typeof blocks)[number] | null = null;
  let position = 0;

  for (const line of lines) {
    const start = position;
    position += line.length + 1;
    const text = line.trim();
    if (text === '' || /^([-*_=])\1{2,}$/.test(text)) {
      current = null;
      continue;
    }
    const level = /^(#{1,6})\s/.exec(text)?.[1]!.length ?? 0;
    const marker = MARKER.exec(line);
    const dateLine = (level > 0 || !marker) && isDateLine(text);
    const outer = level > 0 && level <= nightLevel;
    if (dateLine || outer || (level > 0 && night === null)) {
      night = nightOf(text, morningDate, timezone, monthFirst);
      nightLevel = night ? level : 0;
    }
    const end = start + line.trimEnd().length;
    const alone = level > 0 || dateLine;
    const quoteContinues = current !== null && text.startsWith('>');
    if (current === null || alone || TIMED_LINE.test(line) || (marker && !quoteContinues)) {
      current = { start: start + (marker?.[0].length ?? line.length - line.trimStart().length), end, night };
      blocks.push(current);
      if (alone) current = null;
    } else {
      current.end = end;
    }
  }

  const counts = new Map<string, number>();
  const logs = blocks.map((block): Source => {
    const key = block.night?.start ?? 'undated';
    const number = (counts.get(key) ?? 0) + 1;
    counts.set(key, number);
    return {
      id: `log_${key}_${String(number).padStart(2, '0')}`,
      kind: 'log',
      text: raw.slice(block.start, block.end),
      at: block.night?.at ?? null,
      date: block.night?.start ?? null,
      label: block.night
        ? `night of ${longDay.format(Date.parse(block.night.start))} to ${longDay.format(Date.parse(block.night.morning))}`
        : 'undated',
      type: null,
      room: null,
      guest: null,
      status: null,
    };
  });
  return { logs, warnings };
}

function parseEvent(value: unknown, index: number, offset: number): Source {
  const field = `events[${index}]`;
  if (!isObject(value)) return invalid(`${field} must be an object.`);
  const at = parseTimestamp(value.timestamp, `${field}.timestamp`);
  if (typeof value.description !== 'string') return invalid(`${field}.description must be a string.`);
  return {
    id: requiredText(value.id, `${field}.id`),
    kind: 'event',
    text: value.description,
    at,
    date: isoDay(localTime(at, offset)),
    label: formatTime(at, offset),
    type: optionalText(value.type, `${field}.type`),
    room: optionalText(value.room, `${field}.room`),
    guest: optionalText(value.guest, `${field}.guest`),
    status: optionalText(value.status, `${field}.status`),
  };
}

export function parseInput(raw: string): Input {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json', 'The request body is not valid JSON.');
  }
  if (!isObject(body)) return invalid('The request body must be a JSON object.');
  if (!isObject(body.hotel)) return invalid('hotel must be an object.');
  const hotel = {
    id: requiredText(body.hotel.id, 'hotel.id'),
    name: requiredText(body.hotel.name, 'hotel.name'),
    timezone: requiredText(body.hotel.timezone, 'hotel.timezone'),
  };
  const offset = parseOffset(hotel.timezone);
  const { morningDate, proseText } = body;
  if (typeof morningDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(morningDate) || !isRealDate(morningDate)) {
    return invalid('morningDate must be a real date written as YYYY-MM-DD.');
  }
  if (!Array.isArray(body.events)) return invalid('events must be an array.');
  if (typeof proseText !== 'string') return invalid('proseText must be a string.');

  const cutoff = Date.parse(`${morningDate}T07:00:00${hotel.timezone}`);
  const { logs, warnings } = splitProse(proseText, morningDate, hotel.timezone);
  const all = [
    ...body.events.map((event, index) => parseEvent(event, index, offset)),
    ...logs,
  ].filter((source) => source.at === null || source.at <= cutoff);

  // Two entries under one ID would hide one of them. Keep both and say so.
  const sources = new Map<string, Source>();
  for (const source of all) {
    const id = source.id;
    const same = sources.get(id);
    if (same && JSON.stringify(same) === JSON.stringify(source)) {
      warnings.push(`Entry ${id} was received twice with the same content; it is used once.`);
      continue;
    }
    for (let copy = 2; sources.has(source.id); copy++) source.id = `${id}#${copy}`;
    if (source.id !== id) warnings.push(`Two different entries share the ID ${id}; the later one is shown as ${source.id}.`);
    sources.set(source.id, source);
  }

  return {
    hotel,
    morningDate,
    offset,
    cutoff,
    received: body.events.length > 0 || proseText.trim() !== '',
    sources: [...sources.values()].sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity) || 0),
    warnings,
  };
}
