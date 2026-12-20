import type { PathfinderRequest } from '@pathfinder/pathfinder';

export const hatRoute = 'direct';

interface IndexContext {
  app: { webAssets?: { index(request: Request): Response | null } };
}

export default function getIndex(
  request: PathfinderRequest,
  context: IndexContext,
) {
  return context.app.webAssets?.index(request._raw) ??
    new Response(request.method === 'HEAD' ? null : 'Hello World!\n', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
}
