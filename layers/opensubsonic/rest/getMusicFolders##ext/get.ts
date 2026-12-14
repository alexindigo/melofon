// layers/opensubsonic/rest/getMusicFolders/get.ts — GET /rest/getMusicFolders.
import { ok } from '#opensubsonic/envelope.ts';
import { wireFolders } from '#opensubsonic/params.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

export default async (_request: HatRequest, context: HatContext) => {
  const folders = await wireFolders(context.app);
  return ok(context, {
    musicFolders: {
      musicFolder: folders.map((f) => ({
        id: f.wireId,
        name: f.name,
      })),
    },
  });
};
