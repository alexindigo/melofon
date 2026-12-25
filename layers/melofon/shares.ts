import { fail, invalidField } from './errors.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { nullableText } from './input.ts';
import type {
  HatContext,
  HatRequest,
  ShareChanges,
  ShareKind,
  ShareRow,
} from './types.ts';

export async function requireSharing(
  _request: HatRequest,
  context: HatContext,
) {
  if (context.miss === undefined && !await context.app.shares.enabled()) {
    sharingDisabled();
  }
}

export function shareKind(value: unknown): Exclude<ShareKind, 'artist'> {
  if (value === 'song' || value === 'album' || value === 'playlist') {
    return value;
  }
  invalidField('kind', 'kind must be song, album or playlist');
}

export function shareIds(value: unknown): string[] {
  if (
    !Array.isArray(value) || !value.length ||
    value.some((id) => typeof id !== 'string' || !id.trim())
  ) {
    invalidField('ids', 'ids must be a nonempty array of resource IDs');
  }
  return value;
}

export function shareChanges(body: Record<string, unknown>): ShareChanges {
  const description = nullableText(body, 'description');
  const { expiresAtMs, isDownloadable } = body;
  if (
    expiresAtMs !== undefined && expiresAtMs !== null &&
    (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) ||
      !Number.isFinite(new Date(expiresAtMs).getTime()))
  ) {
    invalidField(
      'expiresAtMs',
      'expiresAtMs must be a Unix millisecond instant or null',
    );
  }
  if (isDownloadable !== undefined && typeof isDownloadable !== 'boolean') {
    invalidField('isDownloadable', 'isDownloadable must be a boolean');
  }
  return {
    description: description === null ? '' : description,
    expiresAtMs,
    downloadable: isDownloadable,
  };
}

export async function shareLinkBase(request: HatRequest, context: HatContext) {
  const base = await context.app.shares.publicUrl();
  return base
    ? `${base}/share/`
    : await context.app.publicAddress.full(request._raw, '/share/');
}

export function shareOf(row: ShareRow, linkBase: string): Sent<wire.Share> {
  return {
    id: row.id,
    url: `${linkBase}${encodeURIComponent(row.id)}`,
    owner: { id: row.ownerId, username: row.owner },
    kind: row.resourceType,
    ids: row.resourceIds,
    description: row.description || null,
    expiresAtMs: row.expiresAtMs,
    isDownloadable: row.downloadable,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
    lastVisitedAtMs: row.lastVisitedAtMs,
    visitCount: row.visitCount,
  };
}

export function shareNotFound(): never {
  fail(404, 'not_found', 'Share not found');
}

export function shareForbidden(): never {
  fail(403, 'forbidden', 'Only the owner or an admin can manage this share');
}

export function sharingDisabled(): never {
  fail(403, 'sharing_disabled', 'Sharing is disabled');
}
