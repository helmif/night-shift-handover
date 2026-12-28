import { handleHandover } from '../src/handler.ts';

export function POST(request: Request): Promise<Response> {
  return handleHandover(request);
}
