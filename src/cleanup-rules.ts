// Evidence-gated library adaptation of iPut (GPL-3.0-or-later), commit
// 7fb2b3161fad70680b27dbc4a4c8764fe8e25c27, core/media/cleanup.cpp.
// No aliases, staging/video policy, inferred performers or semantic corrections.
import { isUtf8 } from 'node:buffer';
import { basename, extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** Exact property values: null means absent, never a display fallback. */
export interface TextTags {
  title: string[] | null;
  artists: string[] | null;
  album: string[] | null;
  albumArtists: string[] | null;
  genre: string[] | null;
  trackNumber: string[] | null;
}
export type TextField = keyof TextTags;
export interface FieldFix {
  before: string[] | null;
  after: string[] | null;
  reason:
    | 'transport_characters'
    | 'title_cleanup'
    | 'filename'
    | 'youtube_category'
    | 'encoding_roundtrip';
}
export type FieldFixes = Partial<Record<TextField, FieldFix>>;
export const cleanupRuleVersion = 1;

export function stripTransportChars(text: string): string {
  // Broken text we can't repair stays whole, so that a better tool still can.
  if (undecodedBytes(text) && repairEncoding(text) === null) return text;
  return text
    .replace(/[\p{Co}\uFEFF\u00AD\u200B]/gu, '')
    .replace(/^[ \u00A0]+|[ \u00A0]+$/g, '')
    .replace(/[ \u00A0]{2,}/g, ' ');
}

function videoId(text: string): boolean {
  return /^[A-Za-z0-9_-]{11}$/.test(text) &&
    (/[a-z][A-Z]/.test(text) || /[A-Za-z][0-9][A-Za-z]/.test(text));
}

export function downloadEvidence(file: string, ...titles: string[]): boolean {
  const fileStem = stripTransportChars(basename(file, extname(file)));
  if (videoId(fileStem)) return true;
  return [basename(file), ...titles].some((raw) => {
    const text = stripTransportChars(raw);
    const stem = basename(text, extname(text));
    const suffix = / \[([A-Za-z0-9_-]{11})\]$/.exec(text);
    const stemSuffix = / \[([A-Za-z0-9_-]{11})\]$/.exec(stem);
    return !!suffix && videoId(suffix[1]) ||
      !!stemSuffix && videoId(stemSuffix[1]) ||
      /[\[(] *(?:Official (?:Music )?Video|4K(?:-[0-9]+FPS)?|(?:HD)?(?:720|1080|2160)p) *[\])]/i
        .test(text) ||
      /(?<![\p{L}\p{N}])HD(?:720|1080|2160)p(?![\p{L}\p{N}])/iu.test(text) ||
      /^@[\p{L}\p{N}_.-]+(?: |$)/u.test(text) ||
      /(?:^| )on +(?:Deezer(?:\/iTunes)?|iTunes)(?:\.[A-Za-z0-9]+)?$/i.test(
        text,
      );
  });
}

function cleanText(text: string, download: boolean): string {
  const repaired = repairEncoding(text) ?? text;
  const cleaned = stripTransportChars(repaired);
  return download
    ? cleaned.replaceAll('\uFF02', '"').replaceAll('\uFF07', "'")
      .replaceAll('\uFF1A', ':')
    : cleaned;
}

function hasValue(values: string[] | null): boolean {
  return values?.some((value) => stripTransportChars(value) !== '') ?? false;
}

/** Placeholders and disc folders in file names are not performers. */
function namesArtist(text: string, album: string[] | null): boolean {
  return !/^(?:\p{N}+|(?:cd|dis[ck]|side|track) *\p{N}*|va|v\.a\.|various(?: artists)?|unknown(?: artist)?|unbekannter (?:k\u00FCnstler|interpret)|artiste inconnu|artista (?:desconocido|desconhecido|sconosciuto)|неизвестный исполнитель|невідомий виконавець|разные исполнители)$/iu
    .test(text) &&
    !album?.some((value) =>
      stripTransportChars(value).toLowerCase() === text.toLowerCase()
    );
}

export function filenameTags(
  file: string,
  tags?:
    & Pick<TextTags, 'title' | 'artists'>
    & Partial<Pick<TextTags, 'album'>>,
  download = downloadEvidence(file, ...(tags?.title ?? [])),
) {
  let stem = cleanText(basename(file, extname(file)), download);
  let title: string[] | null = null;
  let artists: string[] | null = null;
  let trackNumber: string[] | null = null;
  if (videoId(stem)) return { title, artists, trackNumber };
  // Three digits are a disc and track, a year or a band (311), not a track.
  const numbered = /^(0[0-9]{2}|[0-9]{1,2})( +- +|\. +| +)(.+)$/.exec(stem);
  if (numbered && (numbered[2].trim() !== '' || numbered[1].startsWith('0'))) {
    const number = String(Number(numbered[1]));
    const ownsNumber = tags?.title?.some((value) =>
      new RegExp(`^[^\\p{L}\\p{N}]*0*${number}(?:[^0-9]|$)`, 'u')
        .test(cleanText(value, download))
    );
    if (!ownsNumber && Number(number)) trackNumber = [number];
    stem = numbered[3];
  }
  const credited =
    (download ? /^([^()]+?)(?: +- +|\. +)(.+)$/ : /^([^()]+?) +- +(.+)$/).exec(
      stem,
    );
  const hasTitle = hasValue(tags?.title ?? null);
  const hasArtist = hasValue(tags?.artists ?? null);
  const left = credited && stripTransportChars(credited[1]);
  const right = credited && stripTransportChars(credited[2]);
  if (left && right && !namesOnlyVersion(right)) {
    const parts = right.split(/ +- +/);
    const album = tags?.album ?? null;
    if (hasTitle) {
      if (
        !hasArtist && tags!.title!.length === 1 &&
        cleanText(tags!.title![0], download) === right &&
        namesArtist(left, album)
      ) artists = [left];
    } else if (
      !download && parts.length > 1 &&
      (!hasArtist || parts.some((part) => /^\p{N}+$/u.test(part)))
    ) {
      // "Artist - Album - 01 - Title" and the like: any split is a guess.
      stem = '';
    } else if (hasArtist) {
      if (cleanText(tags!.artists!.join(', '), download) === left) stem = right;
    } else if (/^\p{N}+$/u.test(left)) stem = '';
    else {
      stem = right;
      if (namesArtist(left, album)) artists = [left];
    }
  }
  if (
    !hasTitle && stem && stem !== '_' && !videoId(stem) &&
    !/^track *\p{N}+$/iu.test(stem)
  ) title = [stem];
  return { title, artists, trackNumber };
}

function trimTitleEdges(text: string): string {
  for (;;) {
    const before = text;
    // Dotted initialisms are words, including the final dot.
    if (!/(?:^|[^\p{L}.])(?:\p{L}\.){2,} *$/u.test(text)) {
      text = text.replace(/(?:[.!]{3,}|\.+| +[-|]) *$/u, '');
    }
    text = stripTransportChars(text);
    if (
      text.length >= 2 &&
      ((text[0] === '"' || text[0] === "'") && text.at(-1) === text[0] ||
        text[0] === '“' && text.at(-1) === '”' ||
        text[0] === '«' && text.at(-1) === '»')
    ) text = stripTransportChars(text.slice(1, -1));
    if (text === before) return text;
  }
}

function normalizeShouting(title: string): string {
  const boundary = title.indexOf('(');
  const main = boundary < 0 ? title : title.slice(0, boundary);
  const upper = [...main.matchAll(/\p{Lu}/gu)].length;
  const cased = [...main.matchAll(/[\p{Lu}\p{Ll}]/gu)].length;
  if (main.trim().length < 6 || !cased || upper * 10 <= cased * 7) return title;
  let first = true;
  const normalized = main.replace(
    /#[\p{L}\p{N}_]+|(?:\p{L}\.){2,}|\p{L}+(?:['’]\p{L}+)*/gu,
    (word) => {
      const keep = word.startsWith('#') || /^(?:\p{L}\.){2,}$/u.test(word) ||
        /^[IVXLCDM]+$/.test(word) ||
        ['ДДТ', 'ZAZ', 'HD', 'DJ', 'MC', 'I'].includes(word);
      const result = keep
        ? word
        : first
        ? word[0].toUpperCase() + word.slice(1).toLowerCase()
        : word.toLowerCase();
      first = false;
      return result;
    },
  );
  return normalized + title.slice(main.length);
}

/** What follows the artist can be a version of a song named after its artist:
 * "Black Sabbath - Live" must not become "Live". When unsure, say version. */
export function namesOnlyVersion(text: string): boolean {
  const bare = text.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[\p{N}\p{P}\p{S}]+/gu, ' ').trim().replace(/ +/g, ' ');
  if (!bare) return /[(\[]/.test(text);
  return /(?:^| )(?:re ?master(?:ed|izado|is\u00E9e?)?|remix|mix|edit|versi(?:on|\u00F3n|one)|vers\u00E3o|fassung|mono|stereo|live|vivo|directo|acoustic|unplugged|instrumental|demo|medley|reprise|session|take|bonus track|версия|версія|запись|запис|ремикс|концерте?)$/iu
    .test(bare) ||
    /^(?:live|ao vivo|en vivo|en directo|dal vivo) (?:at|in|from|on|aus|im|au|en|em|no|na)(?: |$)/iu
      .test(bare) ||
    /^(?:part|pt|parte|partie|teil|часть|частина)(?: \p{L}{1,4})?$/iu.test(
      bare,
    );
}

function removeArtistPrefix(
  title: string,
  artist: string,
  download: boolean,
): string {
  if (!artist) return title;
  for (const separator of download ? [' - ', ' -- ', '. '] : [' - ', ' -- ']) {
    const prefix = artist + separator;
    if (
      title.toLowerCase().startsWith(prefix.toLowerCase()) &&
      stripTransportChars(title.slice(prefix.length)) &&
      !namesOnlyVersion(title.slice(prefix.length))
    ) return title.slice(prefix.length);
  }
  return title;
}

function removeClutter(text: string, protectLeadingHash: boolean): string {
  const clutter =
    /(?<![\p{L}\p{N}])#(?!\p{N})[\p{L}_][\p{L}\p{N}_]*|[\[(] *(?:4K(?:-[0-9]+FPS)?|(?:HD)?(?:720|1080|2160)p|Official (?:Music )?Video) *[\])]|(?<![\p{L}\p{N}])(?:4K(?:-[0-9]+FPS)?|HD720p|1080p|720p)(?![\p{L}\p{N}])| *- *on +(?:Deezer(?:\/iTunes)?|iTunes)\b/giu;
  return text.replace(
    clutter,
    (match, offset: number) =>
      protectLeadingHash && offset === 0 && match.startsWith('#') ? match : '',
  );
}

export function cleanTitle(
  raw: string,
  artist: string,
  download = downloadEvidence('', raw),
): string {
  let title = repairEncoding(raw) ?? raw;
  const ownArtist = cleanText(artist, download);
  // A mixed-script whole title may fail encoding admission even though its
  // exact artist prefix is independently repairable. Compare both owned forms
  // before stripping any byte-like transport character.
  title = removeArtistPrefix(title, repairEncoding(artist) ?? artist, download);
  title = removeArtistPrefix(title, artist, download);
  title = cleanText(title, download);
  if (!download) return removeArtistPrefix(title, ownArtist, false);
  title = title.replace(
    / +\[([A-Za-z0-9_-]{11})\]$/,
    (match, id: string) => videoId(id) ? '' : match,
  );
  const qualifier =
    /\((?:cover|live|french version|на +японском|feat\.|contest edit|extended)[^)]*\)/giu;
  let cleaned = '';
  let offset = 0;
  for (const match of title.matchAll(qualifier)) {
    cleaned += removeClutter(title.slice(offset, match.index), offset === 0) +
      match[0];
    offset = match.index! + match[0].length;
  }
  cleaned += removeClutter(title.slice(offset), offset === 0);
  cleaned = trimTitleEdges(stripTransportChars(cleaned));
  cleaned = removeArtistPrefix(cleaned, ownArtist, true);
  cleaned = trimTitleEdges(cleaned.replace(/^@[\p{L}\p{N}_.-]+(?: +|$)/u, ''));
  // Cleaning a present title is not permission to erase it.
  return cleaned && !videoId(cleaned)
    ? normalizeShouting(cleaned)
    : cleanText(raw, download);
}

function encodingTable(encoding: string): Map<string, number> {
  const decoder = new TextDecoder(encoding, { fatal: true });
  const map = new Map<string, number>();
  for (let byte = 0; byte < 256; byte++) {
    try {
      const value = decoder.decode(new Uint8Array([byte]));
      if (value !== '\uFFFD') map.set(value, byte);
    } catch { /* Undefined bytes cannot round trip. */ }
  }
  return map;
}

const byteEncodings = {
  'windows-1252': encodingTable('windows-1252'),
  'windows-1251': encodingTable('windows-1251'),
};

/** Text that still looks like the bytes of another encoding. NBSP and soft
 * hyphen are then halves of letters: neither spacing nor invisible. */
export function undecodedBytes(text: string): boolean {
  const latin1 = [...text].every((char) => char.codePointAt(0)! <= 255);
  const bytes = latin1
    ? new Uint8Array([...text].map((char) => char.codePointAt(0)!))
    : encodeSingleByte(text, 'windows-1252');
  if (!bytes?.some((byte) => byte >= 128)) return false;
  if (/[\u0080-\u009F]/.test(text)) return true;
  if (isUtf8(bytes)) return true;
  // Not UTF-8, perhaps another double-byte encoding.
  const visible = bytes.filter((byte) => ![0x20, 0xA0, 0xAD].includes(byte));
  const high = visible.filter((byte) => byte >= 128).length;
  return high > 0 && high * 2 >= visible.length;
}

function encodeSingleByte(
  text: string,
  encoding: keyof typeof byteEncodings,
): Uint8Array | null {
  const bytes: number[] = [];
  for (const char of text) {
    const byte = byteEncodings[encoding].get(char);
    if (byte === undefined) return null;
    bytes.push(byte);
  }
  const encoded = new Uint8Array(bytes);
  return new TextDecoder(encoding, { fatal: true }).decode(encoded) === text
    ? encoded
    : null;
}

function ordinaryScript(text: string, cyrillicOnly: boolean): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (!letters.length) return false;
  if (!/^[\p{L}\p{M}\p{N}\p{P}\p{Zs}]+$/u.test(text)) return false;
  if (letters.every((c) => /\p{Script=Cyrillic}/u.test(c))) {
    return letters.length >= 4 && /[аеёиоуыэюяіїєѐѝѣѫ]/iu.test(text);
  }
  return !cyrillicOnly && letters.length >= 3 &&
    letters.every((c) => /\p{Script=Latin}/u.test(c));
}

/** Exact inverse encodings only. Ambiguous, mixed-script and short fragments
 * produce no suggestion. A round trip is a proposal, never proof of intent. */
export function repairEncoding(text: string): string | null {
  const results = encodingCandidates(text);
  return results.size === 1 ? [...results][0] : null;
}

function encodingCandidates(text: string): Set<string> {
  const results = new Set<string>();
  for (const source of ['iso-8859-1', 'windows-1252'] as const) {
    // WHATWG iso-8859-1 aliases 1252; literal Latin-1 needs its own inverse.
    const bytes = source === 'iso-8859-1'
      ? [...text].every((c) => c.codePointAt(0)! <= 255)
        ? new Uint8Array([...text].map((c) => c.codePointAt(0)!))
        : null
      : encodeSingleByte(text, source);
    if (!bytes || !bytes.some((b) => b >= 128)) continue;
    for (const target of ['utf-8', 'windows-1251'] as const) {
      // Bytes which are not of this encoding fail the way back below. Text with
      // accents is often such, and an exception for each costs far more.
      const decoded = new TextDecoder(target).decode(bytes);
      if (
        decoded === text ||
        !ordinaryScript(decoded, target !== 'utf-8')
      ) {
        continue;
      }
      const reverse = target === 'utf-8'
        ? new TextEncoder().encode(decoded)
        : encodeSingleByte(decoded, target);
      if (isDeepStrictEqual(reverse, bytes)) results.add(decoded);
    }
  }
  return results;
}

export function cleanupRules(tags: TextTags, fileName: string): FieldFixes {
  const download = downloadEvidence(fileName, ...(tags.title ?? []));
  const fallback = filenameTags(fileName, tags, download);
  const result: FieldFixes = {};
  const artists = hasValue(tags.artists)
    ? tags.artists!.map((value) => cleanText(value, download))
    : fallback.artists;
  for (const field of Object.keys(tags) as TextField[]) {
    const before = tags[field];
    let after = before;
    let reason: FieldFix['reason'] = 'transport_characters';
    if (field === 'trackNumber') {
      if (!before || before.every((v) => !v || v === '0')) {
        after = fallback.trackNumber ?? before;
        reason = 'filename';
      }
    } else {
      const repaired = before?.map((v) => repairEncoding(v) ?? v) ?? null;
      if (!isDeepStrictEqual(repaired, before)) {
        reason = 'encoding_roundtrip';
      }
      after = repaired?.map((v) => cleanText(v, download)) ?? null;
      if (field === 'artists' && (!after || after.every((v) => !v))) {
        after = fallback.artists ?? after;
        reason = 'filename';
      }
      if (field === 'title' && hasValue(before)) {
        const cleaned = before!.map((v) =>
          cleanTitle(
            v,
            tags.artists?.join(', ') ?? artists?.join(', ') ?? '',
            download,
          )
        );
        if (!isDeepStrictEqual(cleaned, after)) {
          reason = 'title_cleanup';
        }
        after = cleaned;
      } else if (field === 'title') {
        const title = fallback.title?.map((v) =>
          cleanTitle(v, artists?.join(', ') ?? '', download)
        );
        after = title?.some(Boolean) ? title : after;
        reason = 'filename';
      }
      if (
        download && field === 'genre' && after?.length && after.every((v) =>
          [
            'autos & vehicles',
            'people & blogs',
            'news & politics',
            'nonprofits & activism',
            'entertainment',
          ].includes(v.toLowerCase())
        )
      ) {
        after = null;
        reason = 'youtube_category';
      }
    }
    // Existing empty values alone are not evidence of a defect. Only a field
    // actually changed by cleaning may turn cleaned-away values into absence.
    if (!isDeepStrictEqual(before, after)) after = nonemptyTextValues(after);
    if (!isDeepStrictEqual(before, after)) {
      result[field] = { before, after, reason };
    }
  }
  return result;
}

export function nonemptyTextValues(values: string[] | null): string[] | null {
  const present = values?.filter((value) => value !== '');
  return present?.length ? present : null;
}
