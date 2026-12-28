import { emptyHandover } from '../src/build.ts';
import { HttpError, parseInput } from '../src/input.ts';

export async function POST(request: Request): Promise<Response> {
  try {
    const input = parseInput(await request.text());
    // A real feed must never get an empty 200 while the model is not connected.
    if (input.sources.length > 0) throw new HttpError(501, 'not_implemented', 'Handover generation is not built yet.');
    return Response.json(emptyHandover(input));
  } catch (error) {
    if (error instanceof HttpError) return error.toResponse();
    throw error;
  }
}
