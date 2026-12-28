const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (status: number, code: string, message: string): Response =>
  Response.json({ error: { code, message } }, { status });

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, 'invalid_json', 'The request body is not valid JSON.');
  }

  // shortcut: checks field types only, replace with src/input.ts (dates, timestamps, timezone, event fields)
  if (
    !isObject(body) ||
    !isObject(body.hotel) ||
    !Array.isArray(body.events) ||
    typeof body.proseText !== 'string' ||
    typeof body.morningDate !== 'string'
  ) {
    return fail(400, 'invalid_request', 'Expected hotel (object), events (array), proseText (string) and morningDate (string).');
  }

  // A real feed must never get an empty 200 while the pipeline is missing.
  if (body.events.length > 0 || body.proseText.trim() !== '') {
    return fail(501, 'not_implemented', 'Handover generation is not built yet.');
  }

  return Response.json({
    morningDate: body.morningDate,
    items: [],
    sources: {},
    warnings: ['No input received; verify the feed.'],
  });
}
