import { assertEquals } from '@std/assert';
import {
  type ArtistAlbumFolder,
  rankArtistFolders,
} from '../src/store/artist-folders.ts';

Deno.test('rankArtistFolders keeps shared directories separate from exclusive write targets', () => {
  const album = (
    directory: string,
    albumArtistIds: string[],
    trackArtistIds: string[] = [],
    libraryPath = '/music',
  ): ArtistAlbumFolder => ({
    libraryPath,
    libraryId: libraryPath,
    directory: `${libraryPath}${directory}`,
    albumArtistIds,
    trackArtistIds,
  });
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
