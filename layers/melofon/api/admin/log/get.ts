import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest, LogQuery } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { queryFields } from '#melofon/input.ts';
import { logPayload } from '#melofon/admin-payloads.ts';
export default async function (request: HatRequest, context: HatContext) {
  const params = queryFields(new URL(request._raw.url).searchParams, [
    'after',
    'level',
    'component',
    'limit',
  ]);
  const integer = (key: string, fallback: number, max: number) => {
    const raw = params.get(key);
    if (raw === null) return fallback;
    const n = Number(raw);
    if (
      !/^\d+$/.test(raw) || !Number.isSafeInteger(n) ||
      n < (key === 'after' ? 0 : 1) || n > max
    ) {
      invalidField(key, `Invalid ${key}`);
    }
    return n;
  };
  const level = params.get('level');
  if (
    level !== null &&
    !['debug', 'info', 'notice', 'warn', 'error', 'fatal'].includes(level)
  ) {
    invalidField('level', 'Invalid level');
  }
  const component = params.get('component');
  if (component !== null && !/^[a-zA-Z0-9_.:-]+$/.test(component)) {
    invalidField('component', 'Invalid component');
  }
  const query: LogQuery = {
    after: integer('after', 0, 9007199254740991),
    limit: integer(
      'limit',
      Number(await context.app.state.getTyped('melofon.logPageRecords')),
      1000,
    ),
    ...(level === null ? {} : { level: level as LogQuery['level'] }),
    ...(component === null ? {} : { component }),
  };
  return core(async () =>
    logPayload(
      await context.app.server.log(context.state.user.id, query),
    ) satisfies SentResponse<'GET /admin/log'>
  );
}
