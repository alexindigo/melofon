import { collectionDownload } from '#melofon/downloads.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default function (request: HatRequest, context: HatContext) {
  return collectionDownload(request, context, 'playlist');
}
