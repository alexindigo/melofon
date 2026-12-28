import { invalidField } from './errors.ts';
import type * as wire from '#protocol/admin.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { HatContext, Proposal, ProposalFilters } from './types.ts';

function filterValue<T extends string>(
  query: URLSearchParams,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = query.get(key);
  if (value === null) return;
  const match = allowed.find((option) => option === value);
  if (match === undefined) invalidField(key, `Invalid ${key}`);
  return match;
}

export function proposalFilters(query: URLSearchParams): ProposalFilters {
  const entityId = query.get('entityId') ?? undefined;
  if (entityId === '') invalidField('entityId', 'Invalid entityId');
  return {
    state: filterValue(query, 'state', [
      'open',
      'accepted',
      'rejected',
      'edited',
    ]),
    kind: filterValue(query, 'kind', ['cover', 'fields', 'lyrics']),
    entityType: filterValue(query, 'entityType', ['album', 'song', 'artist']),
    entityId,
    ...(filterValue(query, 'refused', ['true']) ? { refused: true } : {}),
  };
}

export function lyricsSelection(body: Record<string, unknown>) {
  const { lyricsEntries } = body;
  if (lyricsEntries === undefined) return {};
  if (
    !Array.isArray(lyricsEntries) || !lyricsEntries.length ||
    lyricsEntries.some((index) => !Number.isSafeInteger(index) || index < 0) ||
    new Set(lyricsEntries).size !== lyricsEntries.length
  ) {
    invalidField('lyricsEntries', 'Expected distinct nonnegative indexes');
  }
  // The decision service checks indexes against the stored proposal.
  return { lyricsEntries };
}

export function fieldSelection(
  body: Record<string, unknown>,
): { fields?: wire.TagField[] } {
  const { fields } = body;
  if (fields === undefined) return {};
  const allowed = [
    'title',
    'artists',
    'album',
    'albumArtists',
    'genre',
    'trackNumber',
  ];
  if (
    !Array.isArray(fields) || !fields.length ||
    fields.some((field) =>
      typeof field !== 'string' || !allowed.includes(field)
    ) ||
    new Set(fields).size !== fields.length
  ) {
    invalidField('fields', 'Expected distinct field names');
  }
  return { fields: fields as wire.TagField[] };
}

export function proposalIds(body: Record<string, unknown>): string[] {
  const { ids } = body;
  if (
    !Array.isArray(ids) || !ids.length || ids.length > 200 ||
    ids.some((id) => typeof id !== 'string' || !id.length)
  ) {
    invalidField('ids', 'Expected 1 to 200 proposal IDs');
  }
  return ids;
}

export async function proposalPayload(
  proposal: Proposal,
  context: HatContext,
  imageLinkPrefix: 'proposals/' | '' | '../',
): Promise<Sent<wire.Proposal>> {
  const imageUrl = await context.app.decisions.hasImage(proposal)
    ? `${imageLinkPrefix}${encodeURIComponent(proposal.id)}/image`
    : null;
  return {
    id: proposal.id,
    entityType: proposal.entityType,
    entityId: proposal.entityId,
    kind: proposal.kind,
    state: proposal.state,
    source: proposal.source,
    confidence: proposal.confidence,
    libraryId: proposal.libraryId,
    origin: proposal.origin,
    imageHash: proposal.imageHash,
    imageExt: proposal.imageExt,
    imageUrl,
    details: proposal.details,
    foundAtMs: proposal.foundAtMs,
    decidedAtMs: proposal.decidedAtMs,
    publication: proposal.publication,
    files: proposal.files,
    refusal: proposal.refusal,
    forecast: proposal.forecast ?? null,
  };
}
