import type {
  AnnotationFacts,
  HatContext,
  HatRequest,
  PersonalKind,
  PersonalTargets,
  PlayFacts,
} from './types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { RoutesSending } from '#protocol/responses.ts';
import type { Personal } from '#protocol/types.ts';
import { browseQuery } from './browse.ts';
import { fail, invalidField } from './errors.ts';
import { fields } from './input.ts';

export function personalPayload(
  annotation?: AnnotationFacts,
  play?: PlayFacts,
): Sent<Personal> {
  const starredAtMs = annotation?.starredAtMs ?? null;
  return {
    isStarred: starredAtMs !== null,
    starredAtMs,
    rating: annotation?.rating ?? null,
    playCount: play?.playCount ?? 0,
    lastPlayedAtMs: play?.lastPlayedMs ?? null,
  };
}

export async function loadPersonal(context: HatContext, ids: PersonalTargets) {
  const { annotations, plays } = await context.app.annotation.current(
    context.state.user.id,
    ids,
  );
  return (type: PersonalKind, id: string) =>
    personalPayload(annotations[id], plays[`${type}s`][id]);
}

export function ratingValue(value: unknown): number | null {
  if (value === null) return null;
  if (
    typeof value !== 'number' || !Number.isInteger(value) || value < 1 ||
    value > 5
  ) {
    invalidField('rating', 'Rating must be an integer from 1 to 5 or null');
  }
  return value;
}

type PersonalAnswer = { personal: Sent<Personal> };

/** Names its route unless it is a DELETE, which has no body. */
export async function changePersonal<
  _Route extends RoutesSending<PersonalAnswer> = never,
>(
  request: HatRequest,
  context: HatContext,
  kind: PersonalKind,
  operation: 'star' | 'rating',
) {
  browseQuery(request);
  const change = operation === 'rating'
    ? { rating: ratingValue(fields(context, ['rating']).rating) }
    : starChange(context, request.method);
  const result = await context.app.annotation.changeForUser(
    context.state.user.id,
    kind,
    request.params.id,
    change,
  );
  if (result === null) fail(404, 'not_found', 'Catalog item not found');
  return request.method === 'DELETE'
    ? new Response(null, {
      status: 204,
      headers: { 'Cache-Control': 'private, no-store' },
    })
    : {
      personal: personalPayload(result.annotation, result.play),
    } satisfies PersonalAnswer;
}

function starChange(context: HatContext, method: string) {
  if (method === 'PUT') fields(context, []);
  return { isStarred: method === 'PUT' };
}
