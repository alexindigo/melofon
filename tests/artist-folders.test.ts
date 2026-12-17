import { assertEquals } from '@std/assert';
import {
  type ArtistAlbumFolder,
  rankArtistFolders,
} from '../src/store/artist-folders.ts';

function album(
  directory: string,
  albumArtistIds: string[],
  trackArtistIds: string[] = [],
  libraryPath = '/music',
): ArtistAlbumFolder {
  return {
    libraryPath,
    libraryId: libraryPath,
    directory: `${libraryPath}${directory}`,
    albumArtistIds,
    trackArtistIds,
  };
}

Deno.test('rankArtistFolders keeps shared directories separate from exclusive write targets', () => {
  const { dedicated, photoFolders } = rankArtistFolders([
    album('/Alpha/Solo', ['alpha']),
    album('/Shared/Z', ['alpha', 'bravo', 'charlie']),
    album('/Shared/A', [], ['alpha', 'bravo']),
    album('/Shared/A', [], ['alpha', 'bravo']),
    album('/Unrelated/One', ['delta']),
    album('/Unrelated/Two', ['echo']),
    album('/Span/One', ['span']),
    album('/Span/Two', ['span'], [], '/other'),
    album('/Root/One', ['root']),
    album('', ['root']),
  ]);
  assertEquals([...dedicated.keys()], ['alpha']);
  assertEquals(
    photoFolders.get('alpha')?.map(({ directory }) => directory),
    ['/music/Alpha', '/music/Shared/A', '/music/Shared/Z'],
  );
  assertEquals(
    photoFolders.get('bravo')?.map(({ directory }) => directory),
    ['/music/Shared/A', '/music/Shared/Z'],
  );
  assertEquals(
    photoFolders.get('charlie')?.map(({ directory }) => directory),
    ['/music/Shared/Z'],
  );
  assertEquals(photoFolders.has('delta'), false);
  assertEquals(photoFolders.has('span'), false);
  assertEquals(photoFolders.has('root'), false);
});

Deno.test('rankArtistFolders keeps a solo artist folder alongside an outside duet', () => {
  const { dedicated, photoFolders } = rankArtistFolders([
    album('/Collabs/Duet', ['alpha'], ['alpha', 'bravo']),
    album('/Alpha/Solo', ['alpha'], ['alpha']),
  ]);
  assertEquals(dedicated.get('alpha')?.directory, '/music/Alpha');
  assertEquals(
    photoFolders.get('alpha')?.map(({ directory }) => directory),
    ['/music/Alpha', '/music/Collabs/Duet'],
  );
  assertEquals(dedicated.has('bravo'), false);
  assertEquals(
    photoFolders.get('bravo')?.map(({ directory }) => directory),
    ['/music/Collabs/Duet'],
  );
});

Deno.test('rankArtistFolders uses an unambiguous guest-feature album when there are no solo albums', () => {
  const guestAlbum = album('/Alpha/GuestAlbum', ['alpha'], ['alpha', 'guest']);
  const { dedicated, photoFolders } = rankArtistFolders([guestAlbum]);
  assertEquals(dedicated.get('alpha')?.directory, '/music/Alpha');
  assertEquals(
    photoFolders.get('alpha')?.map(({ directory }) => directory),
    ['/music/Alpha', '/music/Alpha/GuestAlbum'],
  );
  assertEquals(dedicated.has('guest'), false);

  const occupied = rankArtistFolders([
    guestAlbum,
    album('/Alpha/Other', ['guest']),
  ]);
  assertEquals(occupied.dedicated.has('alpha'), false);
  const atRoot = rankArtistFolders([
    album('/GuestAlbum', ['alpha'], ['alpha', 'guest']),
  ]);
  assertEquals(atRoot.dedicated.has('alpha'), false);
});
