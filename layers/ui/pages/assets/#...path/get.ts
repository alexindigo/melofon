import type { PathfinderRequest } from '@pathfinder/pathfinder';

export const hatRoute = 'alias';

interface AssetContext {
  app: {
    webAssets?: { asset(request: Request, path: string): Response | null };
  };
}

export default function getAsset(
  request: PathfinderRequest<{ path: string }>,
  context: AssetContext,
) {
  return context.app.webAssets?.asset(request._raw, request.params.path) ??
    Response.json({ detail: 'Not Found' }, { status: 404 });
}
