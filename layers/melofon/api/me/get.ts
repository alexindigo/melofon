import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { current } from '#melofon/payloads.ts';
export default function (_request: HatRequest, context: HatContext) {
  return current(context) satisfies Promise<SentResponse<'GET /me'>>;
}
