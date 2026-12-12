import type { HatContext, HatRequest } from '#melofon/types.ts';
import { speakerOptions, speakerPayload } from '#melofon/speakers.ts';
import { onePage } from '#melofon/list.ts';

export default function (request: HatRequest, context: HatContext) {
  const speakers = context.app.speakers.list(speakerOptions(request)).map(
    speakerPayload,
  );
  return Response.json({ speakers, ...onePage(speakers) }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
