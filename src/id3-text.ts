// Preservation facts, not display tags. Slash and whitespace are text, NUL is
// a value boundary. Decode the stored tag before TagLib can upgrade its frames.
import { Buffer } from 'node:buffer';

export interface Id3TextFrame {
  id: string;
  values: string[];
  language?: string;
}

export function id3TagSize(header: Uint8Array) {
  if (
    header.length < 10 ||
    Buffer.from(header.subarray(0, 3)).toString() !== 'ID3' ||
    ![3, 4].includes(header[3])
  ) return undefined;
  if (header.subarray(6, 10).some((byte) => byte > 127)) {
    throw new Error('Invalid ID3 tag size');
  }
  return 10 + syncSize(header.subarray(6, 10));
}

function syncSize(bytes: Uint8Array) {
  if (bytes.length < 4 || bytes.subarray(0, 4).some((byte) => byte > 127)) {
    throw new Error('Invalid ID3 syncsafe size');
  }
  return bytes[0] * 2097152 + bytes[1] * 16384 + bytes[2] * 128 + bytes[3];
}

function bigSize(bytes: Uint8Array, at = 0) {
  if (bytes.length < at + 4) throw new Error('Truncated ID3 size');
  return bytes[at] * 16777216 + bytes[at + 1] * 65536 +
    bytes[at + 2] * 256 + bytes[at + 3];
}

function unsynchronize(bytes: Uint8Array) {
  return bytes.filter((byte, index) =>
    !(byte === 0 && index > 0 && bytes[index - 1] === 255)
  );
}

/** Decode at code-unit boundaries, with a BOM per string or inherited endian.
 * No trim, slash split, case fold, deduplication or value sorting. */
export function id3TextValues(bytes: Uint8Array, encoding: number): string[] {
  if (encoding === 0) return Buffer.from(bytes).toString('latin1').split('\0');
  if (encoding === 3) {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    )
      .split('\0');
  }
  if (encoding !== 1 && encoding !== 2 || bytes.length % 2) {
    throw new Error('Invalid ID3 text encoding');
  }
  let endian = encoding === 2 ? 'utf-16be' : 'utf-16le';
  const values: string[] = [];
  for (let start = 0, at = 0; at <= bytes.length; at += 2) {
    if (at < bytes.length && (bytes[at] !== 0 || bytes[at + 1] !== 0)) continue;
    let part = bytes.subarray(start, at);
    if (part[0] === 255 && part[1] === 254) {
      endian = 'utf-16le';
      part = part.subarray(2);
    } else if (part[0] === 254 && part[1] === 255) {
      endian = 'utf-16be';
      part = part.subarray(2);
    }
    values.push(
      new TextDecoder(endian, { fatal: true, ignoreBOM: true }).decode(part),
    );
    start = at + 2;
  }
  return values;
}

export function frameTextValues(
  bytes: Uint8Array,
  encoding: number,
  minimum: number,
) {
  const values = id3TextValues(bytes, encoding);
  // ID3 permits one terminal delimiter, which FFmpeg emits and TagLib omits.
  // Remove only that terminator, not empty text or internal empty values.
  if (values.length > minimum && values.at(-1) === '') values.pop();
  return values;
}

export interface StoredFrame {
  id: string;
  flags: number;
  data: Uint8Array;
}

/** Every frame as it is on disk, before any reader interprets or drops it. */
export function storedId3Frames(tag: Uint8Array): StoredFrame[] {
  const size = id3TagSize(tag);
  if (size === undefined) return [];
  if (tag.length !== size) throw new Error('Truncated ID3 tag');
  const version = tag[3];
  let body = tag.subarray(10);
  if (version === 3 && tag[5] & 128) body = unsynchronize(body);
  const at = tag[5] & 64
    ? version === 3 ? 4 + bigSize(body) : syncSize(body)
    : 0;
  if (!Number.isSafeInteger(at) || at < 0 || at > body.length) {
    throw new Error('Invalid ID3 extended header');
  }
  return splitFrames(body.subarray(at), version, !!(tag[5] & 128));
}

function splitFrames(body: Uint8Array, version: number, unsync: boolean) {
  const frames: StoredFrame[] = [];
  let at = 0;
  while (at < body.length && body[at] !== 0) {
    if (at + 10 > body.length) throw new Error('Truncated ID3 frame header');
    const id = Buffer.from(body.subarray(at, at + 4)).toString('latin1');
    const length = version === 3
      ? bigSize(body, at + 4)
      : syncSize(body.subarray(at + 4, at + 8));
    if (
      !/^[A-Z0-9]{4}$/.test(id) || !length || at + 10 + length > body.length
    ) {
      throw new Error('Invalid ID3 frame');
    }
    const flags = body[at + 9];
    let data = body.subarray(at + 10, at + 10 + length);
    at += 10 + length;
    if (version === 4 && (unsync || flags & 2)) data = unsynchronize(data);
    if (version === 4 && flags & 1) data = data.subarray(4);
    // What is left says compressed, encrypted or grouped.
    frames.push({ id, flags: version === 3 ? flags : flags & ~3, data });
  }
  return frames;
}

function isTextFrame(id: string) {
  return /^T[A-Z0-9]{3}$/.test(id) || ['IPLS', 'COMM', 'USLT'].includes(id);
}

/** Facts neither reader reports: how a frame is encoded, and what is inside a
 * chapter. TagLib clears the first and can lose the links and pictures of the
 * second while it upgrades an older tag. */
export function storedId3Structure(tag: Uint8Array): string[] {
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
  return storedId3Frames(tag).flatMap(({ id, flags, data }) => {
    if (isTextFrame(id)) return [];
    if (flags) return [JSON.stringify([id, flags, text(data)])];
    if (id !== 'CHAP' && id !== 'CTOC') return [];
    let head = data.indexOf(0) + 1;
    if (!head) throw new Error('Invalid ID3 chapter');
    if (id === 'CHAP') head += 16;
    else {
      const children = data[head + 1];
      head += 2;
      for (let n = 0; n < children; n++) {
        const end = data.indexOf(0, head);
        if (end < 0) throw new Error('Invalid ID3 chapter');
        head = end + 1;
      }
    }
    if (!(head <= data.length)) throw new Error('Invalid ID3 chapter');
    return [JSON.stringify([
      id,
      text(data.subarray(0, head)),
      // Order inside a chapter has no meaning.
      splitFrames(data.subarray(head), tag[3], false).map((frame) =>
        JSON.stringify([
          frame.id,
          frame.flags,
          /^T[A-Z0-9]{3}$/.test(frame.id) && frame.data.length
            ? frameTextValues(frame.data.subarray(1), frame.data[0], 1)
            : text(frame.data),
        ])
      ).sort(),
    ])];
  });
}

export function storedId3Text(tag: Uint8Array): Id3TextFrame[] {
  const frames: Id3TextFrame[] = [];
  for (const { id, flags, data } of storedId3Frames(tag)) {
    if (!isTextFrame(id)) continue;
    // Unknown compression/encryption/grouping is not permission to ignore text.
    if (flags) throw new Error('Unsupported ID3 text frame flags');
    const described = id === 'COMM' || id === 'USLT';
    if (data.length < (described ? 4 : 1)) {
      throw new Error('Truncated ID3 text');
    }
    frames.push({
      id,
      values: frameTextValues(
        data.subarray(described ? 4 : 1),
        data[0],
        described ? 2 : 1,
      ),
      ...(described
        ? { language: Buffer.from(data.subarray(1, 4)).toString('latin1') }
        : {}),
    });
  }
  return frames;
}

// The complete v2.3 rename table in TagLib's FrameFactory::updateFrame.
// Aggregate conversions are below. Unsupported or ambiguous legacy data stays
// in the facts, so losing it still refuses publication.
const renamed: Record<string, string> = {
  TYER: 'TDRC',
  TORY: 'TDOR',
  IPLS: 'TIPL',
};
const peopleRoles = new Set([
  'ARRANGER',
  'ENGINEER',
  'PRODUCER',
  'DJ-MIX',
  'MIX',
]);

export function canonicalId3Text(frames: Id3TextFrame[], version: number) {
  const result = frames.map((frame) => ({
    ...frame,
    values: [...frame.values],
  }));
  if (version === 3) {
    for (const frame of result) frame.id = renamed[frame.id] ?? frame.id;
    const one = (id: string) => {
      const matching = result.filter((frame) => frame.id === id);
      return matching.length === 1 && matching[0].values.length === 1
        ? matching[0]
        : undefined;
    };
    const year = one('TDRC');
    const date = one('TDAT');
    const time = one('TIME');
    if (
      year && date && /^\d{4}$/.test(year.values[0]) &&
      /^\d{4}$/.test(date.values[0])
    ) {
      const day = date.values[0];
      year.values[0] += `-${day.slice(2)}-${day.slice(0, 2)}`;
      result.splice(result.indexOf(date), 1);
      if (time && /^\d{4}$/.test(time.values[0])) {
        year.values[0] += `T${time.values[0].slice(0, 2)}:${
          time.values[0].slice(2)
        }`;
        result.splice(result.indexOf(time), 1);
      }
    }
    const involved = result.filter((frame) => frame.id === 'TIPL');
    if (involved.length === 1 && !result.some((frame) => frame.id === 'TMCL')) {
      const frame = involved[0];
      if (frame.values.length % 2 === 0) {
        const credits: string[] = [];
        const people: string[] = [];
        for (let at = 0; at < frame.values.length; at += 2) {
          (peopleRoles.has(frame.values[at].toUpperCase()) ? people : credits)
            .push(...frame.values.slice(at, at + 2));
        }
        result.splice(
          result.indexOf(frame),
          1,
          ...(people.length ? [{ id: 'TIPL', values: people }] : []),
          ...(credits.length ? [{ id: 'TMCL', values: credits }] : []),
        );
      }
    }
  }
  // Frame order across different IDs isn't semantic; order within an ID is.
  return Object.fromEntries(
    [...new Set(result.map((frame) => frame.id))].sort()
      .map((id) => [id, result.filter((frame) => frame.id === id)]),
  );
}

/** Only these derived projections are replaced by the exact stored text facts.
 * Unmapped projections continue to be checked by music-metadata too. */
const id3TextCommon: Record<string, string[]> = {
  TIT2: ['title'],
  TPE1: ['artist', 'artists'],
  TPE2: ['albumartist', 'albumartists'],
  TALB: ['album'],
  TCON: ['genre'],
  TCOM: ['composer'],
  TEXT: ['lyricist'],
  TOPE: ['originalartist'],
  TSRC: ['isrc'],
  TPUB: ['label'],
  TLAN: ['language'],
  TYER: ['year', 'date'],
  TDAT: ['year', 'date'],
  TIME: ['year', 'date'],
  TDRC: ['year', 'date'],
  TORY: ['originalyear', 'originaldate'],
  TDOR: ['originalyear', 'originaldate'],
  IPLS: ['arranger', 'engineer', 'producer', 'djmixer', 'mixer'],
  TIPL: ['arranger', 'engineer', 'producer', 'djmixer', 'mixer'],
  COMM: ['comment'],
  USLT: ['lyrics'],
  TDRV: ['date', 'year'],
  TSOA: ['albumsort'],
  TSOT: ['titlesort'],
  TOAL: ['originalalbum'],
  TSOP: ['artistsort'],
  TSO2: ['albumartistsort'],
  TSOC: ['composersort'],
  TPE3: ['conductor'],
  TPE4: ['remixer'],
  TIT1: ['grouping'],
  TIT3: ['subtitle'],
  TCMP: ['compilation'],
  TBPM: ['bpm'],
  TMED: ['media'],
  TCOP: ['copyright'],
  TENC: ['encodedby'],
  TSSE: ['encodersettings'],
  TMOO: ['mood'],
  TSST: ['discsubtitle'],
  TKEY: ['key'],
  TCAT: ['category'],
  TDES: ['description'],
  TDRL: ['releasedate'],
  TGID: ['podcastId'],
  TKWD: ['keywords'],
  'TXXX:ARTISTS': ['artist', 'artists'],
  'TXXX:WRITER': ['writer'],
  'TXXX:CATALOGNUMBER': ['catalognumber'],
  'TXXX:CATALOGID': ['catalognumber'],
  'TXXX:MUSICBRAINZ ALBUM STATUS': ['releasestatus'],
  'TXXX:MUSICBRAINZ ALBUM TYPE': ['releasetype'],
  'TXXX:MUSICBRAINZ ALBUM RELEASE COUNTRY': ['releasecountry'],
  'TXXX:RELEASECOUNTRY': ['releasecountry'],
  'TXXX:SCRIPT': ['script'],
  'TXXX:BARCODE': ['barcode'],
  'TXXX:ISRC': ['isrc'],
  'TXXX:ASIN': ['asin'],
  'TXXX:ORIGINALYEAR': ['originalyear'],
  'TXXX:MUSICBRAINZ RELEASE TRACK ID': ['musicbrainz_trackid'],
  'TXXX:MUSICBRAINZ ALBUM ID': ['musicbrainz_albumid'],
  'TXXX:MUSICBRAINZ ARTIST ID': ['musicbrainz_artistid'],
  'TXXX:MUSICBRAINZ ALBUM ARTIST ID': ['musicbrainz_albumartistid'],
  'TXXX:MUSICBRAINZ RELEASE GROUP ID': ['musicbrainz_releasegroupid'],
  'TXXX:MUSICBRAINZ WORK ID': ['musicbrainz_workid'],
  'TXXX:MUSICBRAINZ TRM ID': ['musicbrainz_trmid'],
  'TXXX:MUSICBRAINZ DISC ID': ['musicbrainz_discid'],
  'TXXX:ACOUSTID_ID': ['acoustid_id'],
  'TXXX:ACOUSTID ID': ['acoustid_id'],
  'TXXX:ACOUSTID FINGERPRINT': ['acoustid_fingerprint'],
  'TXXX:MUSICIP PUID': ['musicip_puid'],
  'TXXX:MUSICMAGIC FINGERPRINT': ['musicip_fingerprint'],
  'TXXX:DISCOGS_ARTIST_ID': ['discogs_artist_id'],
  'TXXX:DISCOGS_ARTISTS': ['artist', 'artists'],
  'TXXX:DISCOGS_ARTIST_NAME': ['artist', 'artists'],
  'TXXX:DISCOGS_ALBUM_ARTISTS': ['albumartist', 'albumartists'],
  'TXXX:DISCOGS_CATALOG': ['catalognumber'],
  'TXXX:DISCOGS_COUNTRY': ['releasecountry'],
  'TXXX:DISCOGS_DATE': ['originaldate'],
  'TXXX:DISCOGS_LABEL': ['label'],
  'TXXX:DISCOGS_LABEL_ID': ['discogs_label_id'],
  'TXXX:DISCOGS_MASTER_RELEASE_ID': ['discogs_master_release_id'],
  'TXXX:DISCOGS_RATING': ['discogs_rating'],
  'TXXX:DISCOGS_RELEASED': ['date', 'year'],
  'TXXX:DISCOGS_RELEASE_ID': ['discogs_release_id'],
  'TXXX:DISCOGS_VOTES': ['discogs_votes'],
  'TXXX:STYLE': ['genre'],
  'TXXX:REPLAYGAIN_TRACK_PEAK': ['replaygain_track_peak'],
  'TXXX:REPLAYGAIN_TRACK_GAIN': ['replaygain_track_gain'],
  'TXXX:REPLAYGAIN_ALBUM_PEAK': ['replaygain_album_peak'],
  'TXXX:REPLAYGAIN_ALBUM_GAIN': ['replaygain_album_gain'],
  'TXXX:MP3GAIN_MINMAX': ['replaygain_track_minmax'],
  'TXXX:MP3GAIN_ALBUM_MINMAX': ['replaygain_album_minmax'],
  'TXXX:MP3GAIN_UNDO': ['replaygain_undo'],
};

export function id3CommonKeys(frame: Id3TextFrame) {
  const id = frame.id === 'TXXX'
    ? `TXXX:${frame.values[0].toUpperCase()}`
    : frame.id;
  return id3TextCommon[id] ?? [];
}
