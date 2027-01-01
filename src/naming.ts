// Tidy names from tags: a template and one album in, a folder and file names
// out. Pure rules, without a filesystem, a store or anything about moving.
import type { ArtistKind } from './albums.ts';

export const defaultNamingTemplate =
  '{albumArtist}/{album} ({year})/{track} {title}';

/** One folder holds one album, so only what a whole album shares can name it. */
const albumFields = ['albumArtist', 'album', 'year'] as const;
const songFields = ['disc', 'track', 'title', 'artist'] as const;
export type NamingField =
  | typeof albumFields[number]
  | typeof songFields[number];

type Part = { text: string } | { field: NamingField };
export interface NamingTemplate {
  folders: Part[][];
  file: Part[];
}

export type NamingTemplateProblem =
  | 'too_long'
  | 'braces'
  | 'unknown_field'
  | 'characters'
  | 'folder_name'
  | 'song_field_in_folder'
  | 'album_missing'
  | 'song_missing';

export class NamingTemplateError extends Error {
  override name = 'NamingTemplateError';
  constructor(readonly code: NamingTemplateProblem, message: string) {
    super(message);
  }
}

/** What Windows and FAT32 refuse, and what no name can hold. */
const forbidden = /[\p{Cc}\p{Zl}\p{Zp}<>:"/\\|?*]/gu;
const forbiddenInTemplate = /[\p{Cc}\p{Zl}\p{Zp}<>:"\\|?*]/u;
const reserved =
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?=\.|$)/i;

const longestSegment = 255;
/** Leaves room for the values, whatever the longest suffix of a file is. */
const longestLiteral = 60;
const deepestFolder = 8;
/** So many can lose all but one character and still fit. */
const mostFields = 16;

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

function parseSegment(text: string): Part[] {
  const parts: Part[] = [];
  for (const [piece, name] of text.matchAll(/\{([^{}]*)\}|[^{}]+|[{}]/g)) {
    if (piece === '{' || piece === '}') {
      throw new NamingTemplateError('braces', 'A brace has no partner');
    }
    if (name === undefined) {
      parts.push({ text: piece.normalize('NFC') });
      continue;
    }
    const field = [...albumFields, ...songFields].find((key) => key === name);
    if (!field) {
      throw new NamingTemplateError(
        'unknown_field',
        `There is no field {${name}}`,
      );
    }
    parts.push({ field });
  }
  const literal = parts.map((part) => 'text' in part ? part.text : '').join('');
  if (byteLength(literal) > longestLiteral) {
    throw new NamingTemplateError('too_long', 'A name has too much fixed text');
  }
  if (usedFields(parts).length > mostFields) {
    throw new NamingTemplateError('too_long', 'A name has too many fields');
  }
  return parts;
}

/** Whatever would split an album or put two albums together is refused here,
 * not found out later with somebody's files. */
export function parseNamingTemplate(template: string): NamingTemplate {
  if (!template.isWellFormed() || forbiddenInTemplate.test(template)) {
    throw new NamingTemplateError(
      'characters',
      'File names cannot contain these characters: < > : " \\ | ? *',
    );
  }
  const segments = template.split('/');
  if (
    segments.some((text) =>
      text !== text.trim() || !text || /^\.|\.$/.test(text)
    )
  ) {
    throw new NamingTemplateError(
      'folder_name',
      'A name cannot be empty, or begin or end with a dot or a space',
    );
  }
  if (segments.length > deepestFolder + 1) {
    throw new NamingTemplateError('too_long', 'Too many folders');
  }
  const parsed = segments.map(parseSegment);
  const file = parsed.pop()!;
  const has = (parts: Part[], fields: readonly NamingField[]) =>
    parts.some((part) => 'field' in part && fields.includes(part.field));
  if (parsed.some((parts) => has(parts, songFields))) {
    throw new NamingTemplateError(
      'song_field_in_folder',
      'A folder can only be named after the album, its artist and its year',
    );
  }
  if (!parsed.some((parts) => has(parts, ['album']))) {
    throw new NamingTemplateError(
      'album_missing',
      'One of the folders needs {album}',
    );
  }
  if (!has(file, ['title', 'track'])) {
    throw new NamingTemplateError(
      'song_missing',
      'The file name needs {title} or {track}',
    );
  }
  return { folders: parsed, file };
}

/** An album as Melofon shows it. */
export interface AlbumFacts {
  artistKind: ArtistKind;
  artistName: string | null;
  name: string | null;
  year: number | null;
}
export interface SongFacts {
  id: string;
  title: string | null;
  artist: string | null;
  track: number | null;
  disc: number | null;
  /** What follows the name: the extension of the song, and the endings of the
   * lyrics files beside it. All of them have to fit. */
  suffixes: readonly [extension: string, ...string[]];
}

export type AlbumNames =
  /** `stems` has the file name of each song without its suffix. */
  | { folder: string; stems: Map<string, string> }
  | { problem: 'missing_tag'; field: NamingField; songIds: string[] }
  | { problem: 'same_name'; songIds: string[] };

/** A value that holds no name is a missing one. */
function cleanValue(value: string | null): string | null {
  return value?.toWellFormed().normalize('NFC').trim()
    .replace(forbidden, '_') || null;
}

function shorten(text: string, limit: number): string {
  if (byteLength(text) <= limit) return text;
  const cut = (characters: Iterable<string>) => {
    let result = '';
    let left = limit;
    for (const character of characters) {
      left -= byteLength(character);
      if (left < 0) break;
      result += character;
    }
    return result.trimEnd();
  };
  const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    .segment(text);
  return cut(Array.from(characters, ({ segment }) => segment)) || cut(text);
}

/** The longest values give way first, so a number or a year stays readable. */
function joinWithin(
  parts: readonly Part[],
  values: Partial<Record<NamingField, string>>,
  limit: number,
): string {
  const join = (longest: number) =>
    parts.map((part) =>
      'text' in part ? part.text : shorten(values[part.field]!, longest)
    ).join('').normalize('NFC').trim();
  let text = join(Infinity);
  for (let longest = limit; byteLength(text) > limit; longest--) {
    text = join(longest);
  }
  return text;
}

/** No hidden names, and none that Windows keeps for devices. */
function safeStart(name: string): string {
  return name.replace(/^\./, '_').replace(reserved, (device) => `${device}_`);
}

const folderName = (name: string) => safeStart(name).replace(/\.$/, '_');

function albumArtist({ artistKind, artistName }: AlbumFacts): string | null {
  return artistKind === 'various' ? 'Various Artists' : artistName;
}

function numberOf(value: number | null, digits: number): string | null {
  return value !== null && Number.isSafeInteger(value) && value > 0
    ? String(value).padStart(digits, '0')
    : null;
}

const digitsOf = (numbers: (number | null)[]) =>
  String(Math.max(0, ...numbers.map((number) => number ?? 0))).length;

export function usedFields(parts: readonly Part[]): NamingField[] {
  return parts.flatMap((part) => 'field' in part ? [part.field] : []);
}

/** Names for a whole album, or why it can't have any: nothing is guessed, and
 * an album is never named in part. */
export function nameAlbum(
  template: NamingTemplate,
  album: AlbumFacts,
  songs: readonly SongFacts[],
): AlbumNames {
  const shared = {
    albumArtist: cleanValue(albumArtist(album)),
    album: cleanValue(album.name),
    year: numberOf(album.year, 4),
  };
  const fields = usedFields([...template.folders.flat(), ...template.file]);
  for (const field of albumFields) {
    if (fields.includes(field) && shared[field] === null) {
      return {
        problem: 'missing_tag',
        field,
        songIds: songs.map(({ id }) => id),
      };
    }
  }
  const severalDiscs = songs.some(({ disc }) => disc !== null && disc > 1);
  const discInTrack = severalDiscs && !fields.includes('disc');
  const trackDigits = Math.max(2, digitsOf(songs.map(({ track }) => track)));
  const discDigits = digitsOf(songs.map(({ disc }) => disc));
  const needed = songFields.filter((field) =>
    fields.includes(field) ||
    field === 'disc' && discInTrack && fields.includes('track')
  );
  const named = songs.map((song) => {
    const disc = numberOf(song.disc ?? (severalDiscs ? null : 1), discDigits);
    const track = numberOf(song.track, trackDigits);
    return {
      song,
      values: {
        ...shared,
        disc,
        track: track && discInTrack ? `${disc}-${track}` : track,
        title: cleanValue(song.title),
        artist: cleanValue(song.artist),
      },
    };
  });
  for (const field of needed) {
    const missing = named.filter(({ values }) => values[field] === null);
    if (missing.length) {
      return {
        problem: 'missing_tag',
        field,
        songIds: missing.map(({ song }) => song.id),
      };
    }
  }
  type Values = Partial<Record<NamingField, string>>;
  const stems = new Map(named.map(({ song, values }) => {
    const longestSuffix = Math.max(...song.suffixes.map(byteLength));
    return [
      song.id,
      safeStart(joinWithin(
        template.file,
        values as Values,
        // A changed device name is one longer.
        longestSegment - longestSuffix - 1,
      )),
    ];
  }));
  // Lyrics belong to a stem, so two songs can't share one even when their
  // extensions differ.
  const sharing = Map.groupBy(songs, ({ id }) => pathKey(stems.get(id)!));
  const same = [...sharing.values()].filter((group) => group.length > 1).flat();
  if (same.length) {
    return { problem: 'same_name', songIds: same.map(({ id }) => id) };
  }
  const folder = template.folders.map((parts) =>
    folderName(joinWithin(parts, shared as Values, longestSegment - 1))
  ).join('/');
  return { folder, stems };
}

/** Two paths with one key are the same file on some systems: they differ only
 * in case or in how Unicode spells a letter. */
export function pathKey(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}
