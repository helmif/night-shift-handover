import { generate } from './build.ts';
import type { Model } from './build.ts';
import { HttpError, isObject, parseInput } from './input.ts';
import { askClaude, modelId } from './model.ts';

type Log = (line: string) => void;

/** Finds the hotel and morning of a rejected request, so the log still says which feed was bad. */
function identify(raw: string): { hotelId: string | null; morningDate: string | null } {
  let body: unknown = null;
  try {
    body = JSON.parse(raw);
  } catch {}
  const short = (value: unknown) => (typeof value === 'string' ? value.slice(0, 100) : null);
  const { hotel, morningDate } = isObject(body) ? body : {};
  return { hotelId: isObject(hotel) ? short(hotel.id) : null, morningDate: short(morningDate) };
}

/** Handles POST /handover and writes one log line per request. Reasons name entry IDs, never entry text. */
export async function handleHandover(request: Request, model: Model = askClaude, log: Log = console.log): Promise<Response> {
  const started = performance.now();
  const requestId = crypto.randomUUID();
  const raw = await request.text();
  let response: Response;
  let details: Record<string, unknown> = {};
  let reasons: string[] = [];
  try {
    const input = parseInput(raw);
    const result = await generate(input, model);
    const count = (key: string) => result.handover.items.filter((item) => item.priority === key).length;
    reasons = result.problems;
    details = {
      entries: input.sources.length,
      attempts: result.attempts,
      retryReasons: result.retryReasons,
      items: { act: count('act'), pending: count('pending'), fyi: count('fyi') },
      notSummarised: result.handover.items.filter((item) => !item.summarised).length,
      decisions: result.decisions,
    };
    response = Response.json(result.handover);
  } catch (error) {
    const known = error instanceof HttpError;
    const failure = known ? error : new HttpError(500, 'internal_error', 'Something went wrong. Try again.');
    reasons = known ? (error.reasons.length > 0 ? error.reasons : [error.message]) : [String(error)];
    details = { code: failure.code };
    response = failure.toResponse();
  }
  response.headers.set('x-request-id', requestId);
  const { status } = response;
  log(
    JSON.stringify({
      level: status >= 500 ? 'error' : status >= 400 || reasons.length > 0 || details.attempts === 2 ? 'warn' : 'info',
      event: 'handover',
      requestId,
      ...identify(raw),
      status,
      durationMs: Math.round(performance.now() - started),
      model: modelId(),
      ...details,
      reasons,
    }),
  );
  return response;
}
