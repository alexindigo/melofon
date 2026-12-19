import type { HatContext, HatRequest } from '#melofon/types.ts';
import { fail } from '#melofon/errors.ts';
import { isEffectiveAdmin } from '#melofon/auth.ts';
export default function (_request: HatRequest, context: HatContext) {
  if (!isEffectiveAdmin(context)) fail(403, 'forbidden', 'Forbidden');
}
