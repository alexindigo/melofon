// Which albums of a library would get other names, and why some can't. Pure:
// it knows the catalog's songs and no file system.
import { dirname, extname } from 'node:path';
import {
  type AlbumFacts,
  nameAlbum,
  type NamingField,
  type NamingTemplate,
  pathKey,
  usedFields,
} from './naming.ts';

export interface PlacedSong {
  id: string;
  /** Relative to the library. */
  place: string;
  title: string | null;
  artist: string | null;
  track: number | null;
  disc: number | null;
}
export interface PlacedAlbum extends AlbumFacts {
  id: string;
  songs: PlacedSong[];
}

export type Unnamed =
  | { code: 'missing_tag'; field: NamingField; songs: number }
  | { code: 'same_name' | 'open_fix' | 'only_case' }
  /** Another album would get this folder too, or has songs in it. */
  | { code: 'shared_folder' | 'name_taken'; path: string };

export type AlbumPlan =
  | { state: 'tidy' }
  | { state: 'unnamed'; reason: Unnamed }
  | {
    state: 'renamed';
    folder: string;
    /** The folder of the album's artist, if the template has one. */
    artistFolder: string | null;
    names: { songId: string; old: string; new: string }[];
  };

/** Which names a tag fix can change, by the field that it changes. */
const fixedFields: Record<string, NamingField[]> = {
  title: ['title'],
  // The album's artist can come from its songs.
  artists: ['artist', 'albumArtist'],
  albumArtists: ['albumArtist'],
  album: ['album'],
  trackNumber: ['track'],
};

function artistFolderOf(
  template: NamingTemplate,
  album: PlacedAlbum,
  folder: string,
): string | null {
  if (album.artistName === null) return null;
  const at = template.folders.findIndex((parts) => {
    const fields = usedFields(parts);
    return fields.includes('albumArtist') && !fields.includes('album');
  });
  return at < 0 || at >= template.folders.length - 1
    ? null
    : folder.split('/').slice(0, at + 1).join('/');
}

/** New places for the songs of one album, whatever other albums do. */
export function placeAlbum(
  template: NamingTemplate,
  album: PlacedAlbum,
  suffixes: ReadonlyMap<string, readonly string[]> = new Map(),
): { folder: string; stems: Map<string, string> } | { reason: Unnamed } {
  const named = nameAlbum(
    template,
    album,
    album.songs.map((song) => ({
      ...song,
      suffixes: [extname(song.place), ...suffixes.get(song.id) ?? []],
    })),
  );
  if ('folder' in named) return named;
  return {
    reason: named.problem === 'missing_tag'
      ? {
        code: 'missing_tag',
        field: named.field,
        songs: named.songIds.length,
      }
      : { code: 'same_name' },
  };
}

/** A song of another album, of which only the place matters. */
export interface Neighbour {
  albumId: string;
  id: string;
  place: string;
}

/** Work on a large library makes room now and then, so that sound goes on. */
function createPace(longestMs = 8): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < longestMs) return;
    await new Promise((resolve) => setTimeout(resolve));
    since = performance.now();
  };
}

export async function planNames(
  template: NamingTemplate,
  albums: readonly PlacedAlbum[],
  /** Fields that an open tag fix would change, by song. */
  openFixes: ReadonlyMap<string, readonly string[]> = new Map(),
  neighbours: readonly Neighbour[] = [],
): Promise<Map<string, AlbumPlan>> {
  const pace = createPace();
  const used = new Set(
    usedFields([...template.folders.flat(), ...template.file]),
  );
  const plans = new Map<string, AlbumPlan>();
  const refuse = (id: string, reason: Unnamed) =>
    plans.set(id, { state: 'unnamed', reason });
  const wanted = new Map<
    string,
    { folder: string; stems: Map<string, string> }
  >();
  for (const album of albums) {
    await pace();
    const open = album.songs.some(({ id }) =>
      openFixes.get(id)?.some((field) =>
        fixedFields[field]?.some((name) => used.has(name))
      )
    );
    const placed = placeAlbum(template, album);
    if ('reason' in placed) refuse(album.id, placed.reason);
    else if (open) refuse(album.id, { code: 'open_fix' });
    else wanted.set(album.id, placed);
  }
  const askers = Map.groupBy(
    wanted.keys(),
    (id) => pathKey(wanted.get(id)!.folder),
  );
  /** Whose songs are in each folder, and which song has each place now. */
  const owners = new Map<string, Set<string>>();
  const taken = new Map<string, string>();
  function know({ albumId, id, place }: Neighbour) {
    const folder = pathKey(dirname(place));
    owners.set(folder, (owners.get(folder) ?? new Set()).add(albumId));
    taken.set(pathKey(place), id);
  }
  for (const { id: albumId, songs } of albums) {
    await pace();
    for (const { id, place } of songs) know({ albumId, id, place });
  }
  for (const neighbour of neighbours) know(neighbour);
  for (const album of albums) {
    await pace();
    const placed = wanted.get(album.id);
    if (!placed) continue;
    const { folder, stems } = placed;
    const key = pathKey(folder);
    const others = owners.get(key) ?? new Set();
    if (
      askers.get(key)!.length > 1 || [...others].some((id) => id !== album.id)
    ) {
      refuse(album.id, { code: 'shared_folder', path: folder });
      continue;
    }
    const names = album.songs.map(({ id, place }) => ({
      songId: id,
      old: place,
      new: `${folder}/${stems.get(id)}${extname(place)}`,
    }));
    const moving = names.filter((name) =>
      pathKey(name.old) !== pathKey(name.new)
    );
    const blocked = moving.find((name) => taken.has(pathKey(name.new)));
    if (blocked) {
      refuse(album.id, { code: 'name_taken', path: blocked.new });
    } else if (moving.length) {
      plans.set(album.id, {
        state: 'renamed',
        folder,
        artistFolder: artistFolderOf(template, album, folder),
        names: moving,
      });
    } else if (names.some((name) => name.old !== name.new)) {
      refuse(album.id, { code: 'only_case' });
    } else plans.set(album.id, { state: 'tidy' });
  }
  return plans;
}

const missing: Record<NamingField, string> = {
  albumArtist: 'It has no artist.',
  album: 'It has no album name.',
  year: 'It has no year.',
  disc: 'has no disc number',
  track: 'has no track number',
  title: 'has no title',
  artist: 'has no artist',
};

/** For people, in the list of albums that get no suggestion. */
export function unnamedText(reason: Unnamed): string {
  switch (reason.code) {
    case 'missing_tag': {
      const text = missing[reason.field];
      if (text.startsWith('It ')) return text;
      return reason.songs === 1
        ? `1 song ${text}.`
        : `${reason.songs} songs ${text.replace('has no', 'have no')}.`;
    }
    case 'same_name':
      return 'Two of its songs would get the same name.';
    case 'open_fix':
      return 'It has an open tag fix. Decide on that first.';
    case 'only_case':
      return "Only capital letters differ. Melofon can't change that yet.";
    case 'shared_folder':
      return `Another album has or would get the same folder: ${reason.path}`;
    case 'name_taken':
      return `There is another file already: ${reason.path}`;
  }
}

const missingInAlbums: Record<NamingField, string> = {
  albumArtist: 'no artist',
  album: 'no name',
  year: 'no year',
  disc: 'songs without a disc number',
  track: 'songs without a track number',
  title: 'songs without a title',
  artist: 'songs without an artist',
};

/** Why several albums get no names, each reason once with its count. */
export function groupedReasons(
  reasons: readonly Unnamed[],
): { albumCount: number; message: string }[] {
  const text = (reason: Unnamed, one: boolean): string => {
    const have = one ? 'has' : 'have';
    switch (reason.code) {
      case 'missing_tag':
        return `${have} ${missingInAlbums[reason.field]}`;
      case 'same_name':
        return `${have} songs that would get the same name`;
      case 'open_fix':
        return `${have} an open tag fix`;
      case 'only_case':
        return `${
          one ? 'differs' : 'differ'
        } only in capital letters, which Melofon can't change yet`;
      case 'shared_folder':
        return 'would share a folder with another album';
      case 'name_taken':
        return 'would get the name of another file';
    }
  };
  return [...Map.groupBy(reasons, (reason) => text(reason, false)).values()]
    .sort((a, b) => b.length - a.length)
    .map((group) => ({
      albumCount: group.length,
      message: `${group.length} ${text(group[0], group.length === 1)}`,
    }));
}
