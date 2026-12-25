import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { scanPayload } from '#melofon/admin-payloads.ts';
export default async function (_request: HatRequest, context: HatContext) {
  return {
    scan: scanPayload(await context.app.scan.status()),
  } satisfies SentResponse<'GET /admin/scans/current'>;
}
