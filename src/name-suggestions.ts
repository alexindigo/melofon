// Suggests tidy names for whole albums: which songs, lyrics and pictures would
// go where, and what stays. It reads folders and changes nothing in them.
import { basename, dirname, extname, join, relative } from 'node:path';
import { isReadFailure } from './acquisition.ts';
import { accessOf, libraryTrials, type TrialProblem } from './file-names.ts';
import { imageHash, isAlbumPicture, isArtistFile } from './images.ts';
import { type Log, scopedLog } from './logging.ts';
import { LibraryError } from './library-errors.ts';
import {
  type LibraryFiles,
  LibraryGoneError,
  lifeOf,
  unlessEnded,
  withFiles,
} from './library-files.ts';
import { isLyricsSidecar } from './lyrics.ts';
import {
  type AlbumPlan,
  groupedReasons,
  type Neighbour,
  placeAlbum,
  type PlacedAlbum,
  planNames,
  type Unnamed,
  unnamedText,
} from './name-plans.ts';
import {
  defaultNamingTemplate,
  type NamingTemplate,
  NamingTemplateError,
  parseNamingTemplate,
  pathKey,
} from './naming.ts';
import type { Notify } from './notify.ts';
import { createOperationScope, isStop } from './operations.ts';
import { relocationText } from './relocation-text.ts';
import { scannerSupportsMedia } from './scan.ts';
import type { CandidateInput } from './store/candidates.ts';
import type { LibraryRow } from './store/catalog.ts';
import type { Store } from './store/index.ts';
import type { LibraryNaming } from './store/naming.ts';
import type { MovedFile, Relocation } from './store/relocations.ts';

export type StayReason =
  /** Nobody knows what it is. */
  | 'unknown'
  | 'folder'
  /** A cue sheet or playlist with the old names in it. */
  | 'names_old_files'
  | 'unreadable_song'
  /** Another picture with this name moves. */
  | 'same_name'
  /** Lyrics whose name fits several songs. */
  | 'several_songs';

/** What a suggestion shows, and what a yes to it means. */
export interface NameDetails {
  albumName: string | null;
  artistName: string | null;
  from: string[];
  to: string;
  songCount: number;
  files: Omit<MovedFile, 'side'>[];
  staying: { path: string; reason: StayReason }[];
  /** `staying` ends after some hundred. */
  stayingCount: number;
  /** Folders with songs of other albums. Only this album's songs leave them. */
  sharedFolders: string[];
  /** The first new folder that can't get the owner, group or permissions of the
   * old one. It takes a second yes. */
  otherAccess: string | null;
}
export interface UnnamedAlbum {
  albumId: string;
  name: string | null;
  artistName: string | null;
  code: string;
  message: string;
}
export interface NamingPreview {
  albumCount: number;
  renamedCount: number;
  tidyCount: number;
  unnamedCount: number;
  examples: { old: string; new: string }[];
  /** Why albums get no names, each reason with its count. */
  reasons: { albumCount: number; message: string }[];
  unnamed: UnnamedAlbum[];
  /** Why no album of this library can be moved. */
  problem: { code: string; message: string } | null;
}

const LONGEST_LIST = 200;
const EXAMPLES = 6;
const namesOldFiles = /\.(cue|m3u8?|pls|xspf|wpl|asx)$/i;

/** Folders that exist in another spelling are used as they are. */
async function existingSpelling(
  files: LibraryFiles,
  folder: string,
): Promise<string> {
  let at = '';
  const parts = folder.split('/');
  for (const [index, part] of parts.entries()) {
    const here = at ? `${at}/${part}` : part;
    if (!await files.look(join(files.root, here))) {
      let twin: string | undefined;
      for (const entry of await files.list(join(files.root, at))) {
        if (entry.isDirectory && pathKey(entry.name) === pathKey(part)) {
          twin = entry.name;
        }
      }
      if (twin === undefined) {
        return [at, ...parts.slice(index)]
          .filter(Boolean).join('/');
      }
      at = at ? `${at}/${twin}` : twin;
    } else at = here;
  }
  return at;
}

async function entriesOf(
  files: LibraryFiles,
  folder: string,
): Promise<Deno.DirEntry[]> {
  const path = join(files.root, folder);
  if (!await files.look(path)) return [];
  return (await files.list(path)).sort((a, b) => a.name < b.name ? -1 : 1);
}

/** Everything about the library that one album has to know of the others. */
interface Surroundings {
  disk: LibraryFiles;
  template: NamingTemplate;
  /** Songs by folder. */
  songs: Map<string, { albumId: string; place: string }[]>;
}

function surroundingsOf(
  disk: LibraryFiles,
  template: NamingTemplate,
  albums: readonly PlacedAlbum[],
  neighbours: readonly Neighbour[] = [],
): Surroundings {
  return {
    disk,
    template,
    songs: Map.groupBy(
      [
        ...albums.flatMap(({ id, songs }) =>
          songs.map(({ place }) => ({ albumId: id, place }))
        ),
        ...neighbours,
      ],
      ({ place }) => dirname(place),
    ),
  };
}

/** Cue sheets and playlists beside files that get other names. */
function listsOfOldNames(
  folder: string,
  entries: readonly Deno.DirEntry[],
  moving: ReadonlySet<string>,
): NameDetails['staying'] {
  if (![...moving].some((path) => dirname(path) === folder)) return [];
  return entries.filter(({ name, isFile }) =>
    isFile && namesOldFiles.test(name)
  )
    .map(({ name }) => ({
      path: `${folder}/${name}`,
      reason: 'names_old_files',
    }));
}

type Renamed = Extract<AlbumPlan, { state: 'renamed' }>;

/** The files of one album with their new places, or why it can't have them. */
export async function albumFiles(
  { disk, template, songs: songsIn }: Surroundings,
  album: PlacedAlbum,
  plan: Renamed,
  /** Its folders, the one whose cover is shown first. */
  folders: readonly string[],
): Promise<Omit<NameDetails, 'otherAccess'> | { reason: Unnamed }> {
  const entries = new Map<string, Deno.DirEntry[]>();
  for (const folder of folders) {
    entries.set(folder, await entriesOf(disk, folder));
  }
  const staying: NameDetails['staying'] = [];
  const lyrics = new Map<string, string[]>();
  for (const song of album.songs) {
    const folder = dirname(song.place);
    const stem = basename(song.place, extname(song.place));
    const stay = songsIn.get(folder)!.some(({ place }) =>
      place !== song.place && basename(place, extname(place)) === stem
    );
    const suffixes: string[] = [];
    for (const { name, isFile } of entries.get(folder) ?? []) {
      if (!isFile || !isLyricsSidecar(name, song.place)) continue;
      if (stay) {
        const path = join(folder, name);
        if (!staying.some((file) => file.path === path)) {
          staying.push({ path, reason: 'several_songs' });
        }
      } else suffixes.push(name.slice(stem.length));
    }
    lyrics.set(song.id, suffixes);
  }
  // Longer endings can shorten a name.
  const placed = placeAlbum(template, album, lyrics);
  if ('reason' in placed) return placed;
  const to = await existingSpelling(disk, plan.folder);
  const files: NameDetails['files'] = [];
  for (const { id, place } of album.songs) {
    const stem = `${to}/${placed.stems.get(id)}`;
    const extension = extname(place);
    if (pathKey(place) === pathKey(stem + extension)) continue;
    const oldStem = place.slice(0, place.length - extension.length);
    files.push({ kind: 'song', songId: id, old: place, new: stem + extension });
    for (const suffix of lyrics.get(id)!) {
      files.push({
        kind: 'lyrics',
        songId: id,
        old: oldStem + suffix,
        new: stem + suffix,
      });
    }
  }
  if (!files.length) return { reason: { code: 'only_case' } };
  const there = new Set(
    (await entriesOf(disk, to)).map(({ name }) => pathKey(name)),
  );
  const isTaken = (path: string) => there.has(pathKey(basename(path)));
  const taken = files.find((file) => isTaken(file.new));
  if (taken) return { reason: { code: 'name_taken', path: taken.new } };

  const own = new Set(album.songs.map(({ place }) => place));
  const moving = new Set(files.map((file) => file.old));
  const known = new Set([
    ...own,
    ...moving,
    ...staying.map(({ path }) => path),
  ]);
  const sharedFolders: string[] = [];
  for (const folder of folders) {
    if (folder === to) {
      staying.push(...listsOfOldNames(folder, entries.get(folder)!, moving));
      continue;
    }
    if (songsIn.get(folder)?.some(({ albumId }) => albumId !== album.id)) {
      sharedFolders.push(folder);
      continue;
    }
    for (const { name, isFile, isDirectory } of entries.get(folder)!) {
      const path = folder === '.' ? name : `${folder}/${name}`;
      if (known.has(path)) continue;
      if (isDirectory) {
        const songsBelow = [...songsIn.keys()].some((other) =>
          other === path || other.startsWith(`${path}/`)
        );
        if (!songsBelow && path !== '.melofon') {
          staying.push({ path, reason: 'folder' });
        }
      } else if (isFile && (isAlbumPicture(name) || isArtistFile(name))) {
        const place = `${to}/${name}`;
        if (
          isTaken(place) ||
          files.some((file) => pathKey(file.new) === pathKey(place))
        ) staying.push({ path, reason: 'same_name' });
        else {files.push({
            kind: 'picture',
            songId: null,
            old: path,
            new: place,
          });}
      } else {
        staying.push({
          path,
          reason: namesOldFiles.test(name)
            ? 'names_old_files'
            : scannerSupportsMedia(name)
            ? 'unreadable_song'
            : 'unknown',
        });
      }
    }
  }
  // What nobody may overlook comes first, also when the list gets cut.
  staying.sort((a, b) =>
    Number(b.reason === 'names_old_files') -
    Number(a.reason === 'names_old_files')
  );
  files.push(...await artistPictures(disk, songsIn, plan, files, folders));
  return {
    albumName: album.name,
    artistName: album.artistName,
    from: [...new Set([...own].map((place) => dirname(place)))]
      .map((folder) => folder === '.' ? '' : folder),
    to,
    songCount: album.songs.length,
    files,
    staying: staying.slice(0, LONGEST_LIST),
    stayingCount: staying.length,
    sharedFolders: sharedFolders.map((folder) => folder === '.' ? '' : folder),
  };
}

/** The artist's own picture goes along with the last album that leaves their
 * folder, if the new one has none. */
async function artistPictures(
  disk: LibraryFiles,
  songsIn: Surroundings['songs'],
  { artistFolder }: Renamed,
  files: NameDetails['files'],
  folders: readonly string[],
): Promise<NameDetails['files']> {
  if (artistFolder === null) return [];
  const target = await existingSpelling(disk, artistFolder);
  if (
    (await entriesOf(disk, target)).some(({ name }) => isArtistFile(name))
  ) return [];
  const leaving = new Set(files.map((file) => file.old));
  const parents = new Set<string>();
  for (const { old } of files) {
    for (let at = dirname(dirname(old)); at !== '.'; at = dirname(at)) {
      parents.add(at);
    }
  }
  for (const parent of parents) {
    if (parent === target || folders.includes(parent)) continue;
    const others = [...songsIn].some(([folder, songs]) =>
      (folder === parent || folder.startsWith(`${parent}/`)) &&
      songs.some(({ place }) => !leaving.has(place))
    );
    if (others) continue;
    const pictures = (await entriesOf(disk, parent)).filter((entry) =>
      entry.isFile && isArtistFile(entry.name)
    );
    if (pictures.length) {
      return pictures.map(({ name }) => ({
        kind: 'picture',
        songId: null,
        old: `${parent}/${name}`,
        new: `${target}/${name}`,
      }));
    }
  }
  return [];
}

/** The same songs with the same new names are the same suggestion, whatever
 * else lies beside them. */
function suggestionHash(files: NameDetails['files']): Promise<string> {
  const songs = files.filter(({ kind }) => kind === 'song')
    .map((file) => [file.songId, file.new])
    .sort(([a], [b]) => a! < b! ? -1 : 1);
  return imageHash(new TextEncoder().encode(JSON.stringify(songs)));
}

export function createNameSuggestions(options: {
  store: Pick<Store, 'catalog' | 'candidates' | 'naming'>;
  notify?: Notify;
  log?: Log;
  trials?: Partial<typeof libraryTrials>;
}) {
  const { store } = options;
  const log = options.log ?? scopedLog('relocate');
  const trials = { ...libraryTrials, ...options.trials };
  const operations = createOperationScope('Name suggestions');
  let pending: Promise<void> | undefined;
  let again = false;

  async function planLibrary(library: LibraryRow, template: string) {
    const parsed = parseNamingTemplate(template);
    const albums = await store.catalog.placedAlbums(library.id);
    const plans = await planNames(
      parsed,
      albums,
      await store.candidates.openFieldChanges(),
    );
    return { parsed, albums, plans };
  }

  /** What keeps every album of a library where it is. */
  async function libraryProblem(
    files: LibraryFiles,
    albums: readonly PlacedAlbum[],
  ) {
    const problem = (code: Parameters<typeof relocationText>[1]['code']) => ({
      code,
      message: relocationText({ state: 'done', wanted: 'new' }, {
        code,
        path: null,
      }).replace(/^Nothing was moved\. /, ''),
    });
    const { root } = files;
    if (!(await files.look(root).catch(unlessEnded))?.isDirectory) {
      return problem('library_unavailable');
    }
    if (!await trials.writable(files, root)) {
      return problem('library_read_only');
    }
    for (const { songs } of albums) {
      for (const { place } of songs) {
        const path = join(root, place);
        if (!(await files.look(path).catch(unlessEnded))?.isFile) continue;
        const code = await trials.linkProblem(files, path);
        return code && problem(code);
      }
    }
    return null;
  }

  async function albumFolders(root: string, id: string): Promise<string[]> {
    return (await store.catalog.forWriting.albumCoverDirectories(id)).map((
      folder,
    ) => relative(root, folder) || '.');
  }

  /** The first new folder that would be more or less open than its model. */
  async function accessOfFolders(
    files: LibraryFiles,
    details: Omit<NameDetails, 'otherAccess'>,
    tried: Map<string, TrialProblem | null>,
  ): Promise<{ code: TrialProblem; path: string } | null> {
    let at = '';
    for (const part of details.to.split('/')) {
      at = at ? `${at}/${part}` : part;
      if (await files.look(join(files.root, at))) continue;
      const model = join(files.root, dirname(details.files[0].old));
      const wanted = accessOf(await files.facts(model));
      const key = JSON.stringify(wanted);
      if (!tried.has(key)) {
        tried.set(key, await trials.accessProblem(files, wanted));
      }
      const code = tried.get(key);
      return code ? { code, path: at } : null;
    }
    return null;
  }

  async function suggest(
    disk: LibraryFiles,
    library: LibraryRow,
    naming: LibraryNaming,
    signal: AbortSignal,
  ) {
    const { parsed, albums, plans } = await planLibrary(
      library,
      naming.template,
    );
    const around = surroundingsOf(disk, parsed, albums);
    if (await libraryProblem(disk, albums)) return { suggestions: [] };
    const suggestions: CandidateInput[] = [];
    const unknown = new Set<string>();
    const tried = new Map<string, TrialProblem | null>();
    for (const album of albums) {
      const plan = plans.get(album.id)!;
      if (plan.state !== 'renamed') continue;
      signal.throwIfAborted();
      try {
        const files = await albumFiles(
          around,
          album,
          plan,
          await albumFolders(library.path, album.id),
        );
        if ('reason' in files) continue;
        const other = await accessOfFolders(disk, files, tried);
        // It has become read-only since this look began, for every album.
        if (other && other.code !== 'folder_access') return { suggestions: [] };
        const details: NameDetails = {
          ...files,
          otherAccess: other?.path ?? null,
        };
        suggestions.push({
          entityType: 'album',
          entityId: album.id,
          kind: 'path',
          source: 'naming',
          confidence: 'medium',
          imageHash: await suggestionHash(files.files),
          imageExt: 'path',
          libraryId: library.id,
          origin: files.from[0],
          details: { names: details },
        });
      } catch (error) {
        // Not readable just now. What was suggested before stays.
        if (!isReadFailure(error)) throw error;
        unknown.add(album.id);
      }
    }
    return { suggestions, unknown };
  }

  async function refreshAll(signal: AbortSignal) {
    const namings = await store.naming.all();
    const libraries = await store.catalog.forWriting.listLibraries();
    const changed: string[] = [];
    for (const [id, naming] of namings) {
      try {
        const library = libraries.find((row) => row.id === id);
        const { suggestions, unknown } = library && naming.enabled
          ? await withFiles(
            lifeOf(library),
            (files) => suggest(files, library, naming, signal),
          )
          : { suggestions: [], unknown: undefined };
        changed.push(
          ...await store.candidates.reconcileNames(id, suggestions, unknown),
        );
      } catch (error) {
        if (isStop(error, signal)) throw error;
        // The scan of its other folder asks again. Until then they stay.
        if (error instanceof LibraryGoneError) continue;
        // The others still get theirs.
        log.event('naming_failed', { library: id, error });
      }
    }
    if (changed.length) {
      options.notify?.emit(['proposals'], { proposals: changed }, 'admins');
    }
  }

  async function requireLibrary(id: string): Promise<LibraryRow> {
    const library = (await store.catalog.forWriting.listLibraries()).find((
      row,
    ) => row.id === id);
    if (!library) throw new LibraryError('not_found', 'Library not found');
    return library;
  }

  function checkTemplate(template: string): string {
    try {
      parseNamingTemplate(template);
      return template;
    } catch (error) {
      if (!(error instanceof NamingTemplateError)) throw error;
      throw new LibraryError('invalid_field', error.message, 'template');
    }
  }

  async function settings(libraryId: string): Promise<LibraryNaming> {
    return (await store.naming.all()).get(libraryId) ??
      { enabled: false, template: defaultNamingTemplate };
  }

  async function change(
    libraryId: string,
    changes: Partial<LibraryNaming>,
  ): Promise<LibraryNaming> {
    await requireLibrary(libraryId);
    const now = { ...await settings(libraryId), ...changes };
    checkTemplate(now.template);
    await store.naming.set(libraryId, now);
    options.notify?.emit(
      ['libraries'],
      { libraries: [libraryId] },
      'admins',
    );
    void refresh();
    return now;
  }

  /** Looks at every library that wants suggestions. Whoever asks meanwhile
   * gets one more look, which begins after this one. */
  function refresh(): Promise<void> {
    if (operations.closed) return Promise.resolve();
    if (pending) {
      again = true;
      return pending;
    }
    pending = operations.run(async ({ signal }) => {
      try {
        do {
          again = false;
          await refreshAll(signal);
        } while (again && !operations.closed);
      } catch (error) {
        if (!isStop(error, signal)) log.event('naming_failed', { error });
      } finally {
        pending = undefined;
      }
    });
    return pending;
  }

  return {
    settings,
    change,
    refresh,
    /** What this template would do. Music files are not touched. */
    async preview(libraryId: string, template: string): Promise<NamingPreview> {
      const library = await requireLibrary(libraryId);
      const { albums, plans } = await planLibrary(
        library,
        checkTemplate(template),
      );
      const of = <S extends AlbumPlan['state']>(state: S) =>
        albums.flatMap((album) => {
          const plan = plans.get(album.id)!;
          return plan.state === state
            ? [{ album, plan: plan as Extract<AlbumPlan, { state: S }> }]
            : [];
        });
      const renamed = of('renamed');
      const unnamed = of('unnamed');
      // From all over the library, not six albums of its first artist.
      const every = Math.max(1, Math.floor(renamed.length / EXAMPLES));
      return {
        albumCount: albums.length,
        renamedCount: renamed.length,
        tidyCount: of('tidy').length,
        unnamedCount: unnamed.length,
        examples: renamed.filter((_, index) => index % every === 0)
          .slice(0, EXAMPLES).map(({ plan }) => ({
            old: plan.names[0].old,
            new: plan.names[0].new,
          })),
        reasons: groupedReasons(unnamed.map(({ plan }) => plan.reason)),
        unnamed: unnamed.slice(0, LONGEST_LIST).map(({ album, plan }) => ({
          albumId: album.id,
          name: album.name,
          artistName: album.artistName,
          code: plan.reason.code,
          message: unnamedText(plan.reason),
        })),
        problem: await withFiles(
          lifeOf(library),
          (files) => libraryProblem(files, albums),
        ),
      };
    },
    /** Just before an album moves: is it still what somebody said yes to? The
     * artist's picture may go along by now, since others have left. */
    async current(
      relocation: Relocation,
      files: LibraryFiles,
    ): Promise<'changed' | Omit<MovedFile, 'side'>[]> {
      const naming = (await store.naming.all()).get(relocation.libraryId);
      const library = (await store.catalog.forWriting.listLibraries()).find((
        row,
      ) => row.id === relocation.libraryId);
      if (!naming || !library) return 'changed';
      // Many albums move one after the other, so this looks at one of them and
      // at the folders that it touches.
      const template = parseNamingTemplate(naming.template);
      const [album] = await store.catalog.placedAlbums(
        library.id,
        relocation.albumId,
      );
      if (!album) return 'changed';
      const placed = placeAlbum(template, album);
      if ('reason' in placed) return 'changed';
      const neighbours = await store.catalog.neighbours(library.id, album.id, [
        `${placed.folder}/`,
        ...album.songs.map(({ place }) => place),
      ]);
      const plan = (await planNames(
        template,
        [album],
        await store.candidates.openFieldChanges(),
        neighbours,
      )).get(album.id);
      if (plan?.state !== 'renamed') return 'changed';
      const around = surroundingsOf(
        files,
        template,
        [album],
        neighbours,
      );
      const now = await albumFiles(
        around,
        album,
        plan,
        await albumFolders(library.path, album.id),
      );
      if ('reason' in now) return 'changed';
      const key = (file: Pick<MovedFile, 'old' | 'new'>) =>
        JSON.stringify([file.old, file.new]);
      const agreed = new Set(relocation.files.map(key));
      const more = now.files.filter((file) => !agreed.has(key(file)));
      const same = now.files.length - more.length === agreed.size &&
        more.every((file) =>
          file.kind === 'picture' && isArtistFile(basename(file.old))
        );
      return same ? more : 'changed';
    },
    close: () => operations.close(),
  };
}
export type NameSuggestions = ReturnType<typeof createNameSuggestions>;
