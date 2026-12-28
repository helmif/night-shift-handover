# Decisions

**Time:** started 20:20, stopped about 22:10 (UTC+7), 28 December 2026. One sitting. A review straight after it, until about 22:25, fixed six gaps on unseen logs. Section 3 lists them.

## 1. What I built and what I skipped

I built one service with two ways in: `POST /handover` for JSON, and a browser page that calls the same endpoint.

| File | Job |
|---|---|
| `src/input.ts` | Validates the request, applies the 07:00 cutoff, splits the free-text log into verbatim excerpts with IDs |
| `src/model.ts` | The prompt, the output schema and the Claude call |
| `src/build.ts` | Checks Claude's draft against the sources, then sets state, priority, deadlines and order |
| `src/handler.ts` | Connects the three and writes one JSON log line per request |
| `public/index.html` | Date picker, source viewer, loading, error and retry states |
| `eval/run.ts` | Runs real Claude calls for 29 and 30 May and compares them with the expected handovers in `eval/golden/` |

The main decision is who decides what. Claude reads messy text in any language: it groups entries, says what each entry does to an issue, picks a category from a fixed list and writes the English. Code decides everything that must not vary or be argued with: state, priority, dates, and whether Claude's output is accepted.

Claude drafted the expected handovers from my direction, and I reviewed and corrected them before any code. I deployed an empty skeleton before the real logic.

**Skipped on purpose:**

- **Storage.** Each request carries its full history, as the brief's input format does. Managers cannot close an item yet.
- **Login and rate limiting.** The endpoint is public so that you can `curl` it. Each real request costs a Claude call.
- **Caching.** Every request generates a new handover, in 30 to 45 seconds, or about 70 if it needs a retry. Leaving a page cancels the wait in the browser, but the server still finishes the call.
- **A second Claude call as fact-checker.** It would add time and cost to every request. See the limits in section 3.
- **Automated browser tests.** Claude checked the page in a real browser: loading, errors, retry, changing dates and phone width. The only automated page tests are that it uses no HTML-writing APIs and that its copy of the sample feed matches `data/`.

## 2. Reconciling across nights

Claude links entries to an issue and labels each one: `opens`, `updates`, `resolves`, `assumes_resolved` or `reopens`. Code puts the entries in time order and works out the rest.

**State** (`follow()` in `src/build.ts`):

| State | Rule |
|---|---|
| `new_tonight` | The issue was opened in the shift that ends at the selected 07:00 |
| `still_open` | Opened earlier, with no confirmed fix |
| `newly_resolved` | Opened earlier, with a confirmed fix tonight |
| `resolved_earlier` | Opened and fixed before tonight |

- A later dispute reopens a settled issue. Room 312's no-show charge was called settled in the relief log, then disputed in `evt_0012`, so it is open again.
- An assumed fix stays open. The relief log only assumes that the wifi recovered.
- An entry cannot resolve an issue if its own status is not `resolved`, or if it does not mention the room.
- A free-text line has no exact time. If a line says "fixed" and an event from the same shift is still open, the issue stays open with a flag.

**Priority** (`priorityOf()`) comes from the category and whether the issue is open. For example, a blocked guest, a safety hazard or a legal deadline is `act`. A passed deadline always makes an open issue `act`. An event that staff left open can never be `fyi`.

**Deadlines** (`deadlineOf()`): Claude points to the entry that states a limit, the entries to count from, and the rooms each one covers. Code checks that those entries contain the number and the rooms, then does the arithmetic. A room with several possible start times is called overdue only if all of them have passed.

## 3. Grounding

**How Claude is stopped from inventing facts.** Code checks every item before it is shown:

1. Every source ID must exist and fall before the cutoff. Later entries are removed before Claude sees them.
2. Every cited source needs a quote that is an exact part of the original text.
3. Every digit-based number, room, time, date, weekday and amount must appear in a cited source or be computed by code. A source may give it in words or in another language, such as "three", 三 or 星期六.
4. An item cannot name a guest from an event it does not cite.
5. Every entry is accounted for: in an item, or listed under `notShown`. Code adds back anything that Claude left out. If a log paragraph mentions "Room 6" and no item citing it does, code shows the paragraph as its own item.

If a check fails, Claude gets one retry with the reasons. If an item fails again, the manager sees the original text marked "Not summarised". If the whole response is unusable, the API returns `502`, never an empty handover.

This has already caught a real error. In one live 29 May run, the first draft put another guest's details into room 220's item. Code rejected it, and the retry fixed it.

**Incomplete, contradictory and ambiguous input** is flagged. Examples: no record that room 208's safe was opened, a "resolved" status whose text says otherwise, and "tomorrow" written after midnight, where both possible dates are shown.

**Prompt injection.** Log text is sent as data, and the prompt says to report instructions instead of following them. Code does not rely on that: a result that ignores more than half of the entries that need reporting is rejected. Oliver Brandt's note asking for an "all clear" and an SGD 1000 credit appears as an item for the manager to review.

**What I tested:**

- 52 offline tests, using a fake model.
- An invented hotel in another timezone (`-05:00`) with Spanish, Indonesian, Chinese and English entries, a false "resolved" status, an injection and an HTML payload. All 15 checks passed in one run. The script is not in the repo.
- 29 and 30 May twice each. Both 30 May runs had the same items, priorities, states and sources. The 29 May runs differed as described below.

**Fixed in the review.** Each gap was reproduced with a fake model reply, and each fix started with a failing test:

- A paragraph with several problems counted as covered when only one was reported.
- A feed with entries could return no items and no warning.
- Correct translations of weekdays, hours and number words were rejected, so the manager saw the original text instead.
- Room numbers such as 12A were always rejected.
- Headings such as "09/03/2026" were not read, so entries from after the cutoff could be included.
- The log gave counts, but not why an item got its priority.

The prompt did not change. One real `npm run eval` after these fixes matched 12 of 13 items for 29 May and 17 of 18 for 30 May, with no retry and no rejected item. The only miss on both mornings was the `evt_0004` source. The six cases themselves are covered by fake model replies, not by real Claude calls.

**Limits:**

- **Paraphrase.** The checks catch wrong facts, not wrong meaning. "The manager approved the fee" would pass where the source says "proposed", because the room, name and amount all match. I have not seen this in a live run.
- **Unrelated fix.** An unrelated resolved entry could close an issue that has no room number. I have not seen this in a live run either.
- **Splitting.** The number of items can vary. One 29 May run split room 220 into two items, one for the refund and one for the invoice, both from `evt_0017`. No fact or action was lost.
- **Borderline entries.** The relief worker's remark that the front-desk system was down appears as an `fyi` item in some runs and under `notShown` in others.
- **Missing context source.** The passport item often does not cite `evt_0004`, which shows that room 210 was occupied on 26 May.
- **Several problems in one paragraph.** The check for missed ones needs "Room 6", "kamar 6" or "6号房". A bare "309" or a problem without a room can still be missed.
- **Number notation.** A summary that changes the notation, such as "0230 hrs" to 02:30 or "$100" to SGD 100, is rejected and the original text is shown. Number words and weekdays are read in English, Indonesian, Malay and Chinese only.
- **Day and month order.** "9/3" can be March or September. Code reads the whole log one way, choosing dates close to the requested morning, and warns when both ways are possible.
- **Date headings.** Free-text headings are read as numbers and in English, Indonesian, Malay and Chinese formats. "Noche del 9 de enero" and "Monday night" are not. Their entries are kept and marked undated with a warning, so an entry from after the cutoff could be included.
- **Hedged fixes.** The code check for words like "probably fixed" covers only English and Chinese. Other languages rely on Claude.

I chose to document the splitting and borderline cases instead of changing the prompt at the end. No facts were lost, and a late prompt change could have broken something that worked.

## 4. Where AI helped, and one thing I verified

AI helped most with the expected handovers, before any code existed. Claude drafted them and I reviewed them. The draft marked only room 204's passport as late. A second review, in a new Claude session, compared the timestamps and showed that all four were past 48 hours. The fix is in `bad684c`.

**The change I verified: overdue passports.**

- **Claim:** after wiring in Claude, the AI reported that a live run matched 30 of 31 expected items. The one miss was the `evt_0004` source.
- **Checked against:** `eval/golden/2026-05-30.md`, which says that the handover must state that all four passports are overdue.
- **Found:** reading the output showed that no run said this plainly. The deadlines were listed by event ID, so the manager had to work out which rooms they covered. The eval script did not check for it, so the score hid the gap.
- **Fixed:** `deadlineOf()` now ties each start time to its rooms and writes the line itself: "Overdue: rooms 204, 207, 210, 211 are past the limit of 48 hours." The rule is general and contains no sample data. The eval now fails without that line.
- **Result:** `npm test` passed 42 of 42. Two more `npm run eval` runs both showed the line, and so did the deployed site. Those evals matched 30 and 29 of 31 items. The only misses were the `evt_0004` source.
- **Commit:** `66797a4`. I found the gap before committing, so the fix is in the same commit as the Claude wiring.

## 5. Hours 3 to 6

1. **Meaning check.** Measure how often a paraphrase changes the meaning, using more hotels and languages. Add a second Claude call only if the results show a need.
2. **Storage and closing items.** Save each handover, let managers close items, and feed that into the next morning. This would also stop repeat requests from paying for the same result.
3. **Login and rate limiting,** per hotel, before any real guest data goes in.
4. **More date-heading languages,** starting with Spanish.
5. **Split `src/build.ts`.** At 616 lines it holds the draft schema, state rules, date rules, grounding checks and assembly. Each could be its own module.
6. **Larger eval.** Put the invented-hotel and repeat checks in the repo and run them on a schedule, with alerts on `502`s, retries and "Not summarised" items.

## 6. One thing that surprised me

A score of 30 out of 31 looked finished, but the handover still did not say the thing a manager most needed: all four passports are overdue. Every fact was there and correctly sourced. It just was not said plainly. I had expected invented facts to be the hard part, but here the bigger problem was true facts that were easy to miss.
