// Runs the real pipeline on both golden mornings and compares the result with eval/golden/.
// It checks facts code can check. Wording still needs a person: read the printed handovers.
import { readFileSync } from 'node:fs';
import type { Handover, Item } from '../src/build.ts';
import { handleHandover } from '../src/handler.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const { hotel, events } = JSON.parse(read('../data/events.json'));
const proseText = read('../data/night-logs.md');

interface Expected { title: string; priority: string; state: string; refs: string[]; overdue: string[] }

/** Golden sources name log lines by topic ("night log, room 208"), so find the log entry that mentions it. */
function goldenItems(markdown: string, sources: Handover['sources']): Expected[] {
  const logs = Object.entries(sources).filter(([id]) => id.startsWith('log_2'));
  const sections = { 'Act first': 'act', Pending: 'pending', 'For information': 'fyi' };
  return Object.entries(sections).flatMap(([heading, priority]) => {
    const section = markdown.split(`## ${heading}\n`)[1]!.split(/\n(?:## |---)/)[0]!;
    return section.split(/\n(?=\d+\. |- )/).filter((part) => part.includes('**')).map((part) => {
      const status = part.match(/\*((?:Still open|New tonight|Newly resolved)[^*]*)\*/)![1]!;
      const topics = [...status.matchAll(/night log, (?:room )?([^;,*]+)/g)].map((match) => match[1]!.trim().toLowerCase());
      const title = part.match(/\*\*(.+?)\*\*/)![1]!;
      return {
        title,
        overdue: /are past it/.test(part) ? title.match(/\d+/g)! : [],
        priority,
        state: status.startsWith('New tonight') ? 'new_tonight' : status.startsWith('Newly') ? 'newly_resolved' : 'still_open',
        refs: [
          ...(status.match(/evt_\d+/g) ?? []),
          ...topics.map((topic) => logs.find(([, { text }]) => text.toLowerCase().includes(topic))?.[0] ?? `log entry about ${topic}`),
        ],
      };
    });
  });
}

const overlap = (a: string[], b: string[]) => a.filter((ref) => b.includes(ref)).length / new Set([...a, ...b]).size;

async function evaluate(morningDate: string): Promise<{ report: string; differences: number }> {
  const out: string[] = [];
  const logs: string[] = [];
  const started = performance.now();
  const body = JSON.stringify({ hotel, events, proseText, morningDate });
  const response = await handleHandover(new Request('http://localhost/handover', { method: 'POST', body }), undefined, (line) => logs.push(line));
  out.push(`${'='.repeat(100)}\n${morningDate}: HTTP ${response.status} in ${((performance.now() - started) / 1000).toFixed(1)} s`, ...logs);
  if (response.status !== 200) return { report: out.join('\n'), differences: 1 };
  const handover = (await response.json()) as Handover;

  for (const priority of ['act', 'pending', 'fyi'] as const) {
    const items = handover.items.filter((item) => item.priority === priority);
    out.push(`\n--- ${priority.toUpperCase()} (${items.length})`);
    for (const { text, state, since, refs, flags } of items) {
      out.push(`* ${text}`, ...flags.map((flag) => `    ! ${flag}`), `    [${state}, since ${since}] ${refs.join(', ')}`);
    }
  }
  out.push(`\nWarnings: ${handover.warnings.join(' | ') || 'none'}`, `Not shown: ${handover.notShown.join(', ') || 'none'}`);

  const golden = read(`golden/${morningDate}.md`);
  const expected = goldenItems(golden, handover.sources);
  const pairs = expected
    .flatMap((want) => handover.items.map((got) => ({ want, got, score: overlap(want.refs, got.refs) })))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  const matched = new Map<Expected, Item>();
  for (const { want, got } of pairs) if (!matched.has(want) && ![...matched.values()].includes(got)) matched.set(want, got);

  let differences = 0;
  out.push('\n--- COMPARED WITH GOLDEN');
  for (const want of expected) {
    const got = matched.get(want);
    const notes = got
      ? [
          got.priority !== want.priority && `priority is ${got.priority}, expected ${want.priority}`,
          got.state !== want.state && `state is ${got.state}, expected ${want.state}`,
          !got.summarised && 'shown as original text',
          want.overdue.some((room) => !got.flags.some((flag) => flag.startsWith('Overdue:') && flag.includes(room))) &&
            `does not say that rooms ${want.overdue.join(', ')} are all overdue`,
          want.refs.some((ref) => !got.refs.includes(ref)) && `does not cite ${want.refs.filter((ref) => !got.refs.includes(ref)).join(', ')}`,
        ].filter(Boolean)
      : ['missing'];
    if (notes.length > 0) differences++;
    out.push(`${notes.length > 0 ? 'DIFF' : 'ok  '} ${want.title}${notes.map((note) => `\n       ${note}`).join('')}`);
  }
  for (const item of handover.items) {
    if (![...matched.values()].includes(item)) out.push(`extra ${item.priority}, ${item.state}: ${item.text}`);
  }
  out.push(`${expected.length - differences} of ${expected.length} golden items match.`);
  out.push(`\n--- CHECK BY READING (from the golden file)\n${golden.split('## Eval notes: not part of the manager report\n')[1]!.trim()}`);
  return { report: out.join('\n'), differences };
}

const results = await Promise.all(['2026-05-29', '2026-05-30'].map(evaluate));
for (const { report } of results) console.log(report);
process.exitCode = results.some(({ differences }) => differences > 0) ? 1 : 0;
