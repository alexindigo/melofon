import type { HatContext, HatRequest, PlaylistRow } from './types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import type { RoutesSending } from '#protocol/responses.ts';
import type { Playlist } from '#protocol/types.ts';
import { browseArtwork } from './browse-payloads.ts';
import { fail, invalidField } from './errors.ts';
import {
  fields,
  nullableText,
  optionalBoolean,
  optionalText,
} from './input.ts';
import { songMediaUrls } from './media-urls.ts';
import { expectedVersion } from './write-version.ts';

export function playlistId(request: HatRequest): string {
  const id = request.params.id;
  if (!id || id.includes('\0')) fail(404, 'not_found', 'Playlist not found');
  return id;
}

export function playlistFields(context: HatContext, create = false) {
  const allowed = ['name', 'isPublic', 'comment'];
  const body = fields(context, [
    ...allowed,
    create ? 'songIds' : 'expectedVersion',
  ]);
  const name = optionalText(body, 'name');
  if (
    (create && name === undefined) ||
    (name !== undefined && (!name.trim() || name.includes('\0')))
  ) {
    invalidField('name', 'name must be a nonblank string');
  }
  const comment = nullableText(body, 'comment');
  if (comment?.includes('\0')) {
    invalidField('comment', 'comment must not contain a NUL character');
  }
  return {
    name,
    public: optionalBoolean(body, 'isPublic'),
    comment,
    expectedVersion: expectedVersion(body.expectedVersion),
  };
}

export function playlistSongIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.some((id) =>
      typeof id !== 'string' || !id.trim() || id.includes('\0')
    )
  ) invalidField('songIds', 'songIds must be an array of nonblank string IDs');
  return value;
}

export function playlistIndexes(params: URLSearchParams): number[] {
  const raw = params.get('indexes');
  if (raw === null || !/^\d+(?:,\d+)*$/.test(raw)) {
    invalidField(
      'indexes',
      'indexes must be comma-separated decimal positions',
    );
  }
  const indexes = raw.split(',').map(Number);
  if (indexes.some((index) => !Number.isSafeInteger(index))) {
    invalidField('indexes', 'indexes must be nonnegative safe integers');
  }
  return indexes;
}

export function requirePlaylist<T>(result: T | null | false | 'forbidden'): T {
  if (result === 'forbidden') {
    fail(403, 'forbidden', 'Only the playlist owner or an admin can edit it');
  }
  if (result === null || result === false) {
    fail(404, 'not_found', 'Playlist not found');
  }
  return result;
}

type PlaylistAnswer = { playlist: Sent<Playlist> };

export async function playlistResponse<
  _Route extends RoutesSending<PlaylistAnswer>,
>(
  context: HatContext,
  result: PlaylistRow | null | 'forbidden',
  status = 200,
) {
  const playlist = await browseArtwork(context).playlist(
    requirePlaylist(result),
  );
  return Response.json({ playlist } satisfies PlaylistAnswer, { status });
}

export function playlistM3u(trackIds: string[], base: string): string {
  const links = trackIds.map((id) => songMediaUrls(id, false, base).streamUrl);
  return ['#EXTM3U', ...links, ''].join('\n');
}
