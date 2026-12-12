import type { HatContext, HatRequest } from '#melofon/types.ts';
import { onePage } from '#melofon/list.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const libraries = await context.app.libraries.list();
  return { libraries, ...onePage(libraries) };
}
