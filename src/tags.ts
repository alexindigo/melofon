// The sole taglib-wasm boundary. Edit a private sibling, verify the complete
// preservation contract through both readers, then atomically publish it.
import { type PropertyMap, TagLib } from 'taglib-wasm';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type IAudioMetadata,
  type ILyricsTag,
  parseBuffer,
} from 'music-metadata';
import { createMedia, type Media } from './media.ts';
import type { TextField, TextTags } from './cleanup-rules.ts';
import {
  canonicalId3Text,
  id3CommonKeys,
  id3TagSize,
  type Id3TextFrame,
  storedId3Structure,
  storedId3Text,
} from './id3-text.ts';
import { isCancelled, isReadFailure } from './acquisition.ts';
import {
  type ApeItem,
  apePictureItem,
  type ApeTag,
  apeTagBytes,
  apeText,
  apeTextItem,
  replaceApeItems,
} from './ape-tag.ts';
import { upgradeId3v22 } from './id3v22.ts';
import {
  id3TagBytes,
  putFramesBack,
  setFramesAside,
  withoutHidden,
} from './id3-aside.ts';
import { sameContents, sameFrames, unknownBytes } from './mp3-account.ts';
import { assemble, type Mp3Parts, mp3Parts, readRange } from './mp3-parts.ts';
import {
  accountForFlac,
  onlyFlacTagsDiffer,
  UnknownFlacError,
} from './flac-account.ts';
import { type FlacParts, flacParts } from './flac-parts.ts';
import { silence } from './mpeg-silence.ts';
import { accountForWav, onlyTagsDiffer } from './wav-account.ts';
import {
  type InfoEntry,
  infoEntry,
  infoText,
  isWav,
  type WavParts,
  wavParts,
  wavWithTags,
} from './wav-parts.ts';
import { lostTagReason, TagWriteRefusedError } from './tag-refusal.ts';
import { brokenTags } from './tag-structure.ts';
import {
  chmodLibraryFile,
  libraryCall,
  lstatLibraryFile,
  mayWriteLibrary,
  openingLibraryCall,
  openLibraryFile,
  readLibraryFile,
  removeLibraryFile,
  renameLibraryFile,
} from './library-files.ts';
import { parseLibraryFile } from './lyrics-metadata.ts';

export interface TagLyrics {
  text: string;
  lang?: string;
  synced?: { timeMs: number; text: string }[];
}
export interface TagChange {
  picture?: { bytes: Uint8Array; mime: string };
  lyrics?: TagLyrics | TagLyrics[];
  text?: Partial<TextTags>;
  expectedText?: Partial<TextTags>;
  restoreText?: TextTagSnapshot;
  /** Persist this job's verified private-copy digest before the atomic swap. */
  beforePublish?: (stagedFileHash: string) => Promise<void>;
  /** The proposal: the next start finds its private copies by their name. */
  copiesOf?: string;
}

export interface TextTagSnapshot {
  values: Partial<TextTags>;
  /** Selected native frames and legacy slices only, never whole-file rollback. */
  mp3?: {
    frames: Partial<Record<TextField, { id: string; data: string }[]>>;
    legacy: { offset: number; data: string }[];
    ape?: ApeSnapshot;
  };
  /** The ID3 tag by itself, if there was one, and complete INFO entries. */
  wav?: {
    id3?: TextTagSnapshot;
    info: Partial<Record<TextField, { at: number; data: string }[]>>;
    /** The last chunk was odd and had no padding byte, which RIFF counted or
     * not. A new ID3 tag behind it needs that byte. */
    unpadded?: { counted: boolean };
  };
  /** Of the ID3 tag in front of FLAC. The other values are written anew. */
  flac?: { id3: TextTagSnapshot };
}

/** The complete items of the selected fields, and where in the tag they were. */
interface ApeSnapshot {
  /** The song had no other tag for its text, and gets none. */
  alone: boolean;
  items: Partial<Record<TextField, { at: number; data: string }[]>>;
}

/** Dependency characterization is tested per format, including mixed arrays. */
export function canRestoreEmptyTextTag(format: string): boolean {
  return ['M4A', 'MP4'].includes(format.toUpperCase());
}

export async function readTextTagFormat(path: string): Promise<string> {
  if (await isWav(path)) return 'WAV';
  using file = await openTagFile(path);
  return file.getFormat();
}

/** Every text value that TagLib finds, by property. */
export async function tagFileProperties(path: string): Promise<PropertyMap> {
  using file = await openTagFile(path);
  return file.properties();
}

export async function textTagFileHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  const file = await openLibraryFile(path);
  for await (const chunk of file.readable) hash.update(chunk);
  return hash.digest('hex');
}

let instance: Promise<TagLib> | undefined;
const taglib = () =>
  instance ??= TagLib.initialize({ forceWasmType: 'wasi' })
    .catch((error) => {
      instance = undefined;
      throw error;
    });

/** TagLib's WASI path adapter treats backslashes as Windows separators even
 * on Linux. Byte input keeps those legal filenames literal for every reader
 * and copy editor at this one boundary. */
async function openTagFile(input: string | Uint8Array) {
  const library = await taglib();
  if (input instanceof Uint8Array) return await library.open(input);
  const path = resolve(input);
  return path.includes('\\')
    ? await library.open(await readLibraryFile(path))
    : await openingLibraryCall(path, () => library.open(path));
}

export const textTagProperties = {
  title: 'title',
  artists: 'artist',
  album: 'album',
  albumArtists: 'albumArtist',
  genre: 'genre',
  trackNumber: 'trackNumber',
} as const;

const textNativeKeys = {
  title: /^(TIT2|TT2|TITLE|©nam|INAM|TITL)$/i,
  artists: /^(TPE1|TP1|ARTIST|©ART|IART)$/i,
  album: /^(TALB|TAL|ALBUM|©alb|IPRD|IRPD)$/i,
  albumArtists: /^(TPE2|TP2|ALBUMARTIST|ALBUM ARTIST|aART)$/i,
  genre: /^(TCON|TCO|GENRE|©gen|gnre|IGNR)$/i,
  trackNumber: /^(TRCK|TRK|TRACKNUMBER|TRACK|trkn|ITRK|IPRT)$/i,
} as const;

/** The same fields by their names in an APE tag. */
const textApeKeys = {
  title: /^title$/i,
  artists: /^artist$/i,
  album: /^album$/i,
  albumArtists: /^album ?artist$/i,
  genre: /^genre$/i,
  trackNumber: /^track(number)?$/i,
} as const;
const apeNames = {
  title: 'Title',
  artists: 'Artist',
  album: 'Album',
  albumArtists: 'Album Artist',
  genre: 'Genre',
  trackNumber: 'Track',
} as const;
/** Those that show as the song's pictures, and are kept before a save. */
const apePictures = /^cover art \((front|back)\)$/i;
const apeLyrics = /^lyrics$/i;
const textFields = Object.keys(textTagProperties) as TextField[];

/** Null without the field. More than one name for it: no single value. */
function apeFieldText(tag: ApeTag, field: TextField): string[][] {
  return tag.items.filter(({ key }) => textApeKeys[field].test(key))
    .map((item) => apeText(item) ?? []);
}

/** Without any ID3v2 tag, a song whose APE tag names it keeps its text there.
 * A new ID3v2 tag would hide that from players which take the first they find. */
const apeAlone = ({ id3Version, ape }: Mp3Parts) =>
  !id3Version &&
  !!ape?.items.some(({ key }) =>
    (['title', 'artists', 'album'] as const).some((field) =>
      textApeKeys[field].test(key)
    )
  );

/** TagLib gets, and every comparison starts from, ID3v2.3 or newer. */
const currentFront = ({ front }: Mp3Parts) => currentId3(front);

function currentId3(front: Uint8Array): Uint8Array {
  if (front[3] !== 2) return front;
  const renamed = upgradeId3v22(front);
  if (!sameContents(front, renamed)) {
    throw new TagWriteRefusedError('ID3v2.2 lost a frame', 'id3v22');
  }
  return renamed;
}

/** ID3v2 with a piece of the sound, as if there were no other tag. */
async function id3View(
  path: string,
  parts: Mp3Parts,
  { legacy = false, front = currentFront(parts) } = {},
) {
  using file = await openLibraryFile(path);
  const { start, end } = parts.sound;
  return new Uint8Array(Buffer.concat([
    front,
    await readRange(file, start, Math.min(end, start + 64 * 1024)),
    ...(legacy ? [parts.legacy] : []),
  ]));
}

/** Fields that ID3 and APE tell differently. Which one is right is not known,
 * and readers disagree about which one they show. */
export async function disagreeingTextFields(
  path: string,
): Promise<TextField[]> {
  if (await isWav(path)) return await unclearWavFields(path);
  const flac = await taggedFlac(path);
  if (flac) {
    const own = await textTagsOf(await flacView(path, flac));
    const front = await textTagsOf(songFromTag(flac.front));
    return textFields.filter((field) =>
      own[field] && front[field] &&
      !isDeepStrictEqual(own[field], front[field])
    );
  }
  if (await readTextTagFormat(path) !== 'MP3') return [];
  const parts = await mp3Parts(path);
  const { ape } = parts;
  if (!ape) return [];
  // Only looking: TagLib reads the old names of these fields well.
  using file = await openTagFile(
    await id3View(path, parts, { front: parts.front }),
  );
  const id3 = parts.id3Version ? file.properties() : {};
  return textFields.filter((field) => {
    const values = apeFieldText(ape, field);
    const other = id3[textTagProperties[field]];
    if (values.length && other) values.push(other);
    return values.some((value) => !isDeepStrictEqual(value, values[0]));
  });
}

/** Read the same complete, multi-valued properties that the writer edits.
 * Missing tags stay null; no catalog label or filename fallback enters here.
 * An APE tag comes first, as it does in the scan. */
export async function readTextTags(path: string): Promise<TextTags> {
  if (await isWav(path)) return await readWavText(path);
  const flac = await taggedFlac(path);
  if (!flac) return await textTagsOf(path);
  // Like the scan: the tag in front only for what FLAC's own lacks.
  const own = await textTagsOf(await flacView(path, flac));
  const front = await textTagsOf(songFromTag(flac.front));
  return Object.fromEntries(
    textFields.map((field) => [field, own[field] ?? front[field]]),
  ) as unknown as TextTags;
}

/** Null unless it is FLAC with an ID3v2 tag in front of it. */
async function taggedFlac(path: string): Promise<FlacParts | null> {
  const parts = await flacParts(path).catch((error) => {
    if (isReadFailure(error)) throw error;
    return null; // Damaged: whoever wants to save it will say so.
  });
  return parts?.front.length ? parts : null;
}

/** FLAC with a piece of its sound, as if there were no other tag. */
async function flacView(path: string, { metadata, frames }: FlacParts) {
  using file = await openLibraryFile(path);
  return new Uint8Array(Buffer.concat([
    metadata,
    await readRange(
      file,
      frames.start,
      Math.min(frames.end, frames.start + 64 * 1024),
    ),
  ]));
}

async function textTagsOf(source: string | Uint8Array): Promise<TextTags> {
  using file = await openTagFile(source);
  const properties = file.properties();
  // Both projections can omit empty ID3 text. Raw frame presence distinguishes
  // it from absence; other formats also retain empty native values.
  const meta = source instanceof Uint8Array
    ? await parseBuffer(source)
    : await parseLibraryFile(source);
  const native = Object.values(meta.native).flat();
  const mp3 = file.getFormat() === 'MP3';
  const frames = mp3 ? file.getId3v2Frames() : [];
  const ape = mp3 && typeof source === 'string'
    ? (await mp3Parts(source)).ape
    : null;
  return Object.fromEntries(
    Object.entries(textTagProperties).map(([field, property]) => [
      field,
      (ape ? apeFieldText(ape, field as TextField)[0] : undefined) ??
        properties[property] ??
        (native.some((tag) =>
            textNativeKeys[field as keyof TextTags].test(tag.id) &&
            tag.value === ''
          ) ||
            frames.some((frame) =>
              textNativeKeys[field as keyof TextTags].test(frame.id) &&
              emptyTextFrame(frame.data)
            )
          ? ['']
          : null),
    ]),
  ) as unknown as TextTags;
}

/** The same fields in an INFO list. It has no name for the album artist. */
const textInfoKeys = {
  title: /^(INAM|TITL)$/,
  artists: /^IART$/,
  album: /^(IPRD|IRPD)$/,
  albumArtists: /^$/,
  genre: /^(IGNR|GNRE)$/,
  trackNumber: /^(ITRK|IPRT)$/,
} as const;
const infoNames: Partial<Record<TextField, string>> = {
  title: 'INAM',
  artists: 'IART',
  album: 'IPRD',
  genre: 'IGNR',
  trackNumber: 'ITRK',
};
/** An empty line is no value. Undo brings it back like any other. */
const infoField = (parts: WavParts, field: TextField) =>
  parts.info?.entries.filter((entry) =>
    textInfoKeys[field].test(entry.id) && infoText(entry) !== ''
  ) ?? [];

/** An ID3 tag from a WAV as a song of its own, which every reader and the
 * writer know how to handle. */
const songFromTag = (tag: Uint8Array) =>
  new Uint8Array(Buffer.concat([tag, silence]));

/** ID3 first and INFO for what it lacks, as in the scan. */
async function readWavText(path: string): Promise<TextTags> {
  const none = Object.fromEntries(
    textFields.map((field) => [field, null]),
  ) as unknown as TextTags;
  let parts: WavParts;
  try {
    parts = await wavParts(path);
  } catch (error) {
    // Nobody can save this one. What it seems to say makes no difference.
    if (error instanceof TagWriteRefusedError) return none;
    throw error;
  }
  const id3 = parts.id3 ? await textTagsOf(songFromTag(parts.id3.tag)) : none;
  return Object.fromEntries(textFields.map((field) => {
    const [entry] = infoField(parts, field);
    return [
      field,
      id3[field] ??
        (entry
          ? [infoText(entry) ?? Buffer.from(entry.raw.subarray(8)).toString()]
          : null),
    ];
  })) as unknown as TextTags;
}

/** How programs put several values, or a track with its total, into the one
 * line that INFO has. */
const infoSpellings: ((values: string[], field: TextField) => string)[] = [
  ([value]) => value,
  ...[' ', ', ', '; ', ' / ', '/'].map((between) => (values: string[]) =>
    values.join(between)
  ),
  ([value], field) =>
    field === 'trackNumber' ? value.replace(/\/.*$/, '') : value,
];
/** The one by which this line says the same as these values. */
const infoSpelling = (field: TextField, values: string[], text: string) =>
  infoSpellings.find((spell) => spell(values, field) === text);

/** ID3 and INFO differ, or INFO cannot be read. */
async function unclearWavFields(path: string): Promise<TextField[]> {
  let parts: WavParts;
  try {
    parts = await wavParts(path);
  } catch (error) {
    if (error instanceof TagWriteRefusedError) return [];
    throw error;
  }
  const id3 = parts.id3
    ? await textTagsOf(songFromTag(parts.id3.tag))
    : undefined;
  return textFields.filter((field) => {
    const texts = infoField(parts, field).map(infoText);
    const values = id3?.[field];
    return texts.some((text) =>
      text === null || text !== texts[0] ||
      !!values && !infoSpelling(field, values, text)
    );
  });
}

function emptyTextFrame(body: Uint8Array): boolean {
  if (!body.length || body[0] > 3) return false;
  const text = body[0] === 1 && body.length >= 3 &&
      (body[1] === 255 && body[2] === 254 || body[1] === 254 && body[2] === 255)
    ? body.subarray(3)
    : body.subarray(1);
  return text.every((byte) => byte === 0);
}

const pictureKey =
  /^(APIC|PIC|covr|METADATA_BLOCK_PICTURE|COVERART|COVERARTMIME|cover art \((front|back)\))$/i;
const lyricsKey = /^(USLT|ULT|SYLT|LYRICS|©lyr)$/i;
type ChangedFields = {
  picture?: unknown;
  lyrics?: unknown;
  text?: Partial<TextTags>;
};
const changed = (id: string, change: ChangedFields) =>
  (change.picture !== undefined && pictureKey.test(id)) ||
  (change.lyrics !== undefined && lyricsKey.test(id)) ||
  Object.keys(change.text ?? {}).some((field) =>
    textNativeKeys[field as TextField].test(id)
  );

/** Full property map, not the handful of commonly projected fields. */
async function properties(
  path: string | Uint8Array,
  change: ChangedFields,
  meta: IAudioMetadata,
) {
  using file = await openTagFile(path);
  const format = file.getFormat();
  return {
    format,
    properties: unchangedTagProperties(file.properties(), format, meta, change),
  };
}

export function unchangedTagProperties(
  properties: PropertyMap,
  format: string,
  meta: Pick<IAudioMetadata, 'native'>,
  change: ChangedFields,
) {
  // TagLib projects described USLT frames to LYRICS:<descriptor>. Only
  // exempt keys backed by actual lyrics frames, not arbitrary custom tags
  // with that prefix. The native comparison still checks unrelated frames.
  const described = change.lyrics !== undefined && format === 'MP3'
    ? describedLyricsProperties(meta)
    : new Set<string>();
  return Object.fromEntries(
    Object.entries(properties).filter(([key]) =>
      !changed(key, change) && !described.has(key) &&
      !Object.keys(change.text ?? {}).some((field) =>
        textTagProperties[field as TextField].toLowerCase() ===
          key.toLowerCase()
      )
    ),
  );
}

function describedLyricsProperties(meta: Pick<IAudioMetadata, 'native'>) {
  const keys = new Set<string>();
  for (const tag of Object.values(meta.native).flat()) {
    if (tag.id !== 'USLT' && tag.id !== 'ULT') continue;
    // TagLib's String::upper only converts ASCII letters.
    const descriptor = (tag.value as ILyricsTag).descriptor?.replace(
      /[a-z]/g,
      (letter) => letter.toUpperCase(),
    );
    if (descriptor && descriptor !== 'LYRICS') keys.add(`LYRICS:${descriptor}`);
  }
  return keys;
}

/** Keep duplicate native entries too. Tag family versions may change (v2.3 to
 * v2.4), but no unrelated parsed tag may be added, removed or changed. */
export function unchangedTagFacts(
  meta: IAudioMetadata,
  change: ChangedFields,
  textFrames: Id3TextFrame[] = [],
) {
  const common = { ...meta.common };
  for (const frame of textFrames) {
    for (const key of id3CommonKeys(frame)) {
      delete (common as Record<string, unknown>)[key];
    }
  }
  if (change.picture) delete common.picture;
  if (change.lyrics) delete common.lyrics;
  for (const field of Object.keys(change.text ?? {}) as TextField[]) {
    if (field === 'title') delete common.title;
    if (field === 'artists') {
      delete common.artist;
      delete common.artists;
    }
    if (field === 'album') delete common.album;
    if (field === 'albumArtists') {
      delete common.albumartist;
      delete common.albumartists;
    }
    if (field === 'genre') delete common.genre;
    // The total is unrelated to the selected track number.
    if (field === 'trackNumber') common.track = { ...common.track, no: null };
  }
  return {
    common,
    tool: meta.format.tool,
    native: Object.entries(meta.native).flatMap(([family, tags]) =>
      /^ID3v2\.[34]$/.test(family)
        ? tags.filter((tag) =>
          !textFrames.some((frame) =>
            tag.id === frame.id || tag.id.startsWith(`${frame.id}:`)
          )
        )
        : tags
    )
      .filter((tag) => !changed(tag.id, change))
      .map((tag) => JSON.stringify(tag)).sort(),
  };
}

/** One preservation contract for the writer and the outer publication checks.
 * MP3 text is decoded from disk, before either reader can split or upgrade it. */
export async function unchangedFileTags(
  path: string,
  change: ChangedFields,
  meta: IAudioMetadata,
  knownFormat?: string,
) {
  const format = knownFormat ?? await readTextTagFormat(path);
  if (format === 'WAV') return await unchangedWavFacts(path, change, meta);
  if (format === 'FLAC') return await unchangedFlacFacts(path, change, meta);
  if (format !== 'MP3') return unchangedTagFacts(meta, change);
  const parts = await mp3Parts(path);
  if (!parts.ape && parts.id3Version !== 2) {
    return await unchangedId3Facts(path, change, meta);
  }
  if (parts.frontDamaged) throw new Error('Truncated ID3 tag');
  // Each tag on its own, and both together as the scan sees them.
  const id3 = await id3View(path, parts, { legacy: true });
  const id3Meta = await parseBuffer(id3);
  if (parts.id3Version === 2) assertReadsTheSame(meta, id3Meta);
  const facts = await unchangedId3Facts(id3, change, id3Meta);
  if (!parts.ape) return facts;
  return {
    ...facts,
    ape: {
      version: parts.ape.version,
      items: parts.ape.items.filter(({ key }) => !changedApeItem(key, change))
        .map(({ raw }) => Buffer.from(raw).toString('base64')),
    },
    both: unchangedTagFacts(meta, change, id3TextFrames(id3)).common,
  };
}

/** The tag in front is compared where it is saved, as a song of its own. */
async function unchangedFlacFacts(
  path: string,
  change: ChangedFields,
  meta: IAudioMetadata,
) {
  const parts = await flacParts(path);
  if (!parts?.front.length) return unchangedTagFacts(meta, change);
  const native = Object.fromEntries(
    Object.entries(meta.native).filter(([family]) => !/^ID3v2/.test(family)),
  );
  return unchangedTagFacts(
    { ...meta, native },
    change,
    id3TextFrames(currentId3(parts.front)),
  );
}

/** What a new ID3 tag in a WAV repeats from its INFO list. */
const infoCopies: [id: string, names: RegExp][] = [
  ['TIT2', textInfoKeys.title],
  ['TPE1', textInfoKeys.artists],
  ['TALB', textInfoKeys.album],
  ['TCON', textInfoKeys.genre],
  ['TRCK', textInfoKeys.trackNumber],
  ['TDRC', /^ICRD$/],
];

/** All but the tags, the other INFO entries, and what the scan's reader makes
 * of it all. The writer compares the ID3 tag on its own, since a new one may
 * repeat what INFO says. Dates get another name in newer tags. */
async function unchangedWavFacts(
  path: string,
  change: ChangedFields,
  meta: IAudioMetadata,
) {
  const { kept, info } = await accountForWav(path);
  const parts = await wavParts(path);
  const copies = infoCopies.map(([id]) => id);
  const others = parts.id3
    ? id3TextFrames(currentId3(parts.id3.tag)).filter(({ id }) =>
      !copies.includes(id)
    )
    : [];
  const { common } = unchangedTagFacts(meta, change, others);
  return {
    kept,
    info: info?.filter(({ id }) => !changedInfo(id, change)) ?? null,
    common: { ...common, date: undefined, year: undefined },
  };
}

const changedInfo = (id: string, change: ChangedFields) =>
  Object.keys(change.text ?? {}).some((field) =>
    textInfoKeys[field as TextField].test(id)
  );

/** The renamed tag, for the reader that knows both versions on its own. It may
 * find more under a newer name, but nothing less and nothing else. */
export function assertReadsTheSame(
  old: Pick<IAudioMetadata, 'common' | 'native'>,
  renamed: Pick<IAudioMetadata, 'common'>,
) {
  const now = renamed.common as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(old.common)) {
    // An APE tag speaks for these too, and is compared on its own.
    if (old.native.APEv2) break;
    if (!isDeepStrictEqual(now[key], value)) {
      throw new TagWriteRefusedError(
        `ID3v2.2 ${key} reads differently`,
        'id3v22',
      );
    }
  }
}

function changedApeItem(key: string, change: ChangedFields): boolean {
  return change.picture !== undefined && apePictures.test(key) ||
    change.lyrics !== undefined && apeLyrics.test(key) ||
    Object.keys(change.text ?? {}).some((field) =>
      textApeKeys[field as TextField].test(key)
    );
}

/** Several ID3 tags may precede the audio. */
function* leadingId3Tags(bytes: Uint8Array) {
  for (let at = 0;;) {
    const size = id3TagSize(bytes.subarray(at, at + 10));
    if (size === undefined) return;
    if (size > bytes.length - at) throw new Error('Truncated ID3 tag');
    yield bytes.subarray(at, at += size);
  }
}

const id3TextFrames = (bytes: Uint8Array) =>
  [...leadingId3Tags(bytes)].flatMap(storedId3Text);

/** The leading tags as they are on disk, however many. */
async function frontTags(path: string): Promise<Uint8Array> {
  using file = await openLibraryFile(path);
  const { size: fileSize } = await file.stat();
  let end = 0;
  while (end + 10 <= fileSize) {
    const size = id3TagSize(await readRange(file, end, end + 10));
    if (size === undefined) break;
    if (size > fileSize - end) throw new Error('Truncated ID3 tag');
    end += size;
  }
  return await readRange(file, 0, end);
}

async function unchangedId3Facts(
  source: string | Uint8Array,
  change: ChangedFields,
  meta: IAudioMetadata,
) {
  const textFrames: Id3TextFrame[] = [];
  const text: ReturnType<typeof canonicalId3Text>[] = [];
  const structure: string[] = [];
  // Cover all of the tags before replacing their parser projections; a hidden
  // second tag cannot disappear.
  for (
    const tag of leadingId3Tags(
      source instanceof Uint8Array ? source : await frontTags(source),
    )
  ) {
    const frames = storedId3Text(tag);
    textFrames.push(...frames);
    const facts = canonicalId3Text(
      frames.filter((frame) => !changed(frame.id, change)),
      tag[3],
    );
    if (Object.keys(facts).length) text.push(facts);
    structure.push(...storedId3Structure(tag));
  }
  return {
    facts: unchangedTagFacts(meta, change, textFrames),
    text,
    structure: structure.sort(),
    frames: await nativeFrames(source, change, meta, textFrames.length !== 0),
  };
}

type FileFacts = Awaited<ReturnType<typeof unchangedFileTags>>;
function changedChapters(before: FileFacts, after: FileFacts): boolean {
  const chapters = (facts: FileFacts) =>
    'structure' in facts
      ? facts.structure.filter((frame) => /^\["(?:CHAP|CTOC)"/.test(frame))
      : [];
  return !isDeepStrictEqual(chapters(before), chapters(after));
}

export function tagFileSignature(s: Deno.FileInfo) {
  return [s.dev, s.ino, s.size, s.mtime?.getTime(), s.mode];
}

/** Only inspect the trailer's fixed positions, never search audio for TAG. */
async function id3v1(path: string): Promise<Uint8Array> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  const tail = new Uint8Array(Math.min(355, size));
  await file.seek(size - tail.length, Deno.SeekMode.Start);
  let at = 0;
  while (at < tail.length) {
    const n = await file.read(tail.subarray(at));
    if (n === null) throw new Error('Truncated ID3v1 trailer');
    at += n;
  }
  const text = (at: number, length: number) =>
    new TextDecoder().decode(tail.subarray(at, at + length));
  if (tail.length < 128 || text(tail.length - 128, 3) !== 'TAG') {
    return new Uint8Array();
  }
  return tail.slice(
    tail.length === 355 && text(0, 4) === 'TAG+' ? 0 : tail.length - 128,
  );
}

/** Keep legacy bytes unchanged except selected field slots. Text edits clear
 * those slots so stale v1 fallback cannot resurrect a deleted v2 value. Undo
 * restores only those slots, leaving any later unrelated legacy edit intact. */
function legacyTextSlices(trailer: Uint8Array, fields: readonly TextField[]) {
  const base = trailer.length - 128;
  if (base < 0) return [];
  const ranges: Partial<Record<TextField, [number, number][]>> = {
    title: [[base + 3, 30]],
    artists: [[base + 33, 30]],
    album: [[base + 63, 30]],
    genre: [[base + 127, 1]],
    trackNumber: trailer[base + 125] === 0 ? [[base + 126, 1]] : [],
  };
  if (base === 227) {
    ranges.title!.push([4, 60]);
    ranges.artists!.push([64, 60]);
    ranges.album!.push([124, 60]);
  }
  return fields.flatMap((field) =>
    (ranges[field] ?? []).map(([offset, size]) => ({
      offset,
      data: Buffer.from(trailer.subarray(offset, offset + size)).toString(
        'base64',
      ),
    }))
  );
}

export async function snapshotTextTags(
  path: string,
  fields: readonly TextField[],
): Promise<TextTagSnapshot> {
  if (await isWav(path)) return await snapshotWavText(path, fields);
  const tags = await readTextTags(path);
  const flac = await taggedFlac(path);
  if (flac) {
    return {
      values: Object.fromEntries(fields.map((field) => [field, tags[field]])),
      flac: { id3: await snapshotId3(flac.front, fields) },
    };
  }
  const parts = await readTextTagFormat(path) === 'MP3'
    ? await mp3Parts(path)
    : undefined;
  // The contents of ID3v2.2 frames come out shifted, those of the same tag with
  // newer names do not. Undo writes into that one too.
  using file = await openTagFile(
    parts?.id3Version === 2 ? await id3View(path, parts) : path,
  );
  const frames = parts && file.getId3v2Frames();
  return {
    values: Object.fromEntries(fields.map((field) => [field, tags[field]])),
    ...(frames
      ? {
        mp3: {
          frames: textFrames(frames, fields),
          legacy: legacyTextSlices(await id3v1(path), fields),
          ...(parts?.ape ? { ape: apeSnapshot(parts, fields) } : {}),
        },
      }
      : {}),
  };
}

const selectFields = (tags: TextTags, fields: readonly TextField[]) =>
  Object.fromEntries(fields.map((field) => [field, tags[field]]));

/** An ID3 tag that is only a part of its file. */
async function snapshotId3(
  tag: Uint8Array,
  fields: readonly TextField[],
): Promise<TextTagSnapshot> {
  const song = songFromTag(currentId3(tag));
  using file = await openTagFile(song);
  return {
    values: selectFields(await textTagsOf(song), fields),
    mp3: { frames: textFrames(file.getId3v2Frames(), fields), legacy: [] },
  };
}

async function snapshotWavText(
  path: string,
  fields: readonly TextField[],
): Promise<TextTagSnapshot> {
  const parts = await wavParts(path);
  const id3 = parts.id3 && await snapshotId3(parts.id3.tag, fields);
  const entries = [...parts.info?.entries.entries() ?? []];
  const last = parts.chunks.at(-1);
  const unpadded = !id3 && !!last && (last.end - last.start) % 2 === 1;
  return {
    values: selectFields(await readWavText(path), fields),
    wav: {
      ...(id3 ? { id3 } : {}),
      ...(unpadded ? { unpadded: { counted: parts.missingPadding } } : {}),
      info: Object.fromEntries(fields.map((field) => [
        field,
        entries.filter(([, { id }]) => textInfoKeys[field].test(id))
          .map(([at, { raw }]) => ({
            at,
            data: Buffer.from(raw).toString('base64'),
          })),
      ])),
    },
  };
}

const textFrames = (
  frames: { id: string; data: Uint8Array }[],
  fields: readonly TextField[],
) =>
  Object.fromEntries(fields.map((field) => [
    field,
    frames.filter((frame) => textNativeKeys[field].test(frame.id))
      .map(({ id, data }) => ({
        id,
        data: Buffer.from(data).toString('base64'),
      })),
  ]));

function apeSnapshot(
  parts: Mp3Parts,
  fields: readonly TextField[],
): ApeSnapshot {
  const items = [...parts.ape!.items.entries()];
  return {
    alone: apeAlone(parts),
    items: Object.fromEntries(fields.map((field) => [
      field,
      items.filter(([, { key }]) => textApeKeys[field].test(key))
        .map(([at, { raw }]) => ({
          at,
          data: Buffer.from(raw).toString('base64'),
        })),
    ])),
  };
}

/** Every place is one in the old list, so all that is restored has to be out of
 * it before the first comes back, and the first in it comes back first. */
function restored<T>(
  items: T[],
  replaced: (item: T) => boolean,
  saved: { at: number; item: T }[],
): T[] {
  const result = items.filter((item) => !replaced(item));
  for (const { at, item } of saved.toSorted((a, b) => a.at - b.at)) {
    result.splice(at, 0, item);
  }
  return result;
}

const savedItems = (
  saved: Partial<Record<TextField, { at: number; data: string }[]>> = {},
) =>
  Object.values(saved).flat().map(({ at, data }) => ({
    at,
    raw: new Uint8Array(Buffer.from(data, 'base64')),
  }));

/** Only the items that the change is about. A field that this tag does not have
 * stays out of it, unless it is the song's only tag for text. */
function editedApeTag(tag: ApeTag, change: TagChange, alone: boolean): ApeTag {
  let result = tag;
  const set = (
    keys: RegExp,
    name: string,
    make: (key: string) => ApeItem[],
  ) => {
    const held = result.items.filter(({ key }) => keys.test(key));
    if (!held.length && !alone) return;
    result = replaceApeItems(result, keys, make(held[0]?.key ?? name));
  };
  const saved = change.restoreText?.mp3?.ape?.items;
  if (saved) {
    const items = restored(
      tag.items,
      ({ key }) =>
        Object.keys(saved).some((field) =>
          textApeKeys[field as TextField].test(key)
        ),
      savedItems(saved).map(({ at, raw }) => ({
        at,
        item: {
          key: Buffer.from(raw.subarray(8, raw.indexOf(0, 8))).toString(),
          raw,
        },
      })),
    );
    result = { ...tag, items };
  }
  for (const field of Object.keys(change.text ?? {}) as TextField[]) {
    const values = change.text![field];
    if (saved?.[field]) continue;
    set(
      textApeKeys[field],
      apeNames[field],
      (key) => values ? [apeTextItem(key, values)] : [],
    );
  }
  if (change.picture) {
    const { bytes, mime } = change.picture;
    set(apePictures, 'Cover Art (Front)', () => [
      apePictureItem(
        'Cover Art (Front)',
        `cover.${mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1]}`,
        bytes,
      ),
    ]);
  }
  if (change.lyrics) {
    const texts = tagLyricsVariants(change.lyrics).map(({ text }) => text);
    set(apeLyrics, 'Lyrics', (key) => [apeTextItem(key, texts)]);
  }
  if (result !== tag && tag.version !== 2000) {
    throw new TagWriteRefusedError('Old APE tag', 'ape_tag');
  }
  return result;
}

/** Only the entries that the change is about. Every one of a field gets the new
 * value; a field that the list lacks is added only where no ID3 tag holds it. */
function editedInfo(
  entries: InfoEntry[],
  change: TagChange,
  alone: boolean,
  id3?: TextTags,
): InfoEntry[] {
  const saved = change.restoreText?.wav?.info;
  let result = saved
    ? restored(
      entries,
      ({ id }) =>
        Object.keys(saved).some((field) =>
          textInfoKeys[field as TextField].test(id)
        ),
      savedItems(saved).map(({ at, raw }) => ({
        at,
        item: { id: Buffer.from(raw.subarray(0, 4)).toString('latin1'), raw },
      })),
    )
    : entries;
  for (const field of Object.keys(change.text ?? {}) as TextField[]) {
    if (saved?.[field]) continue;
    const keys = textInfoKeys[field];
    const values = change.text![field];
    const held = result.some(({ id }) => keys.test(id));
    if (!held && !(alone && values && infoNames[field])) continue;
    if (!values) {
      result = result.filter(({ id }) => !keys.test(id));
      continue;
    }
    // Without ID3 this line is all there is, and must be the whole value.
    if (values.length > 1 && !id3) {
      throw new TagWriteRefusedError('INFO holds one value', 'wav_text');
    }
    const line = (entry?: InfoEntry) => {
      const old = id3?.[field];
      const spell = old && entry &&
        infoSpelling(field, old, infoText(entry) ?? '');
      return spell ? spell(values, field) : values[0];
    };
    result = held
      ? result.map((entry) =>
        keys.test(entry.id) ? infoEntry(entry.id, line(entry)) : entry
      )
      : [...result, infoEntry(infoNames[field]!, line())];
  }
  return result;
}

/** Players that take the first tag they find would miss the old text beside a
 * new ID3 tag, so that repeats it. */
function id3FromInfo(entries: InfoEntry[], change: TagChange): Uint8Array {
  const frames = infoCopies.flatMap(([id, names]) => {
    const held = entries.filter((entry) => names.test(entry.id));
    const [text, ...others] = held.map(infoText);
    if (
      !text || others.some((other) => other !== text) ||
      changedInfo(held[0].id, change) ||
      // Numbers stand for other names there, and dates have one form.
      id === 'TCON' && /^\d+$|\(/.test(text) ||
      id === 'TDRC' && !/^\d{4}(-\d\d(-\d\d)?)?$/.test(text)
    ) return [];
    return [{ id, flags: 0, data: Buffer.from(`\x03${text}`) }];
  });
  return frames.length ? id3TagBytes(4, frames) : new Uint8Array();
}

function editedLegacyTrailer(trailer: Uint8Array, change: TagChange) {
  const result = trailer.slice();
  const slices = change.restoreText?.mp3?.legacy ??
    legacyTextSlices(trailer, Object.keys(change.text ?? {}) as TextField[]);
  for (const slice of slices) {
    const bytes = Buffer.from(slice.data, 'base64');
    if (slice.offset + bytes.length > result.length) {
      throw new Error('Legacy tag changed before restoration');
    }
    if (change.restoreText) result.set(bytes, slice.offset);
    else {result.fill(
        slice.offset === result.length - 1 ? 255 : 0,
        slice.offset,
        slice.offset + bytes.length,
      );}
  }
  return result;
}

async function assertTextValues(path: string, expected?: Partial<TextTags>) {
  if (!expected) return;
  const actual = await readTextTags(path);
  for (const [field, values] of Object.entries(expected)) {
    if (!isDeepStrictEqual(actual[field as TextField], values)) {
      throw new Error(`Text tag changed: ${field}`);
    }
  }
}

async function nativeFrames(
  path: string | Uint8Array,
  change: ChangedFields,
  meta: IAudioMetadata,
  textCovered = false,
) {
  using file = await openTagFile(path);
  const parsed = new Set(
    Object.values(meta.native).flat().map((tag) => tag.id),
  );
  return file.getFormat() === 'MP3'
    ? file.getId3v2Frames().filter((frame) =>
      !changed(frame.id, change) &&
      !(textCovered &&
        (/^T[A-Z0-9]{3}$/.test(frame.id) ||
          ['COMM', 'USLT', 'IPLS'].includes(frame.id))) &&
      ![...parsed].some((id) =>
        id === frame.id || id.startsWith(`${frame.id}:`)
      )
    )
      .map((frame) =>
        `${frame.id}:${Buffer.from(frame.data).toString('base64')}`
      ).sort()
    : [];
}

function language(lyrics: TagLyrics) {
  const lang = lyrics.lang ?? 'xxx';
  return /^[A-Za-z]{3}$/.test(lang) ? lang : 'xxx';
}

export function tagLyricsVariants(lyrics: NonNullable<TagChange['lyrics']>) {
  const entries = Array.isArray(lyrics) ? lyrics : [lyrics];
  if (!entries.length) throw new Error('Missing tag lyrics variants');
  return entries.map((entry, index) => ({
    ...entry,
    description: entries.length === 1 ? '' : `melofon-v1:${index}`,
  }));
}

function syncBody(lyrics: TagLyrics & { description: string }) {
  return Buffer.concat([
    Buffer.from([3]), // ID3v2.4 UTF-8
    Buffer.from(language(lyrics)),
    Buffer.from([2, 1]), // milliseconds, lyrics
    Buffer.from(lyrics.description),
    Buffer.from([0]),
    ...lyrics.synced!.map(({ timeMs, text }) => {
      if (!Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > 0xffffffff) {
        throw new Error('Invalid SYLT millisecond timestamp');
      }
      if (text.includes('\0')) throw new Error('NUL in SYLT text');
      const time = Buffer.alloc(4);
      time.writeUInt32BE(timeMs);
      return Buffer.concat([Buffer.from(text), Buffer.from([0]), time]);
    }),
  ]);
}

/** Checked before anything is written, into whichever tag. */
function assertTextChange(text: Partial<TextTags>, format: string) {
  for (const [field, value] of Object.entries(text)) {
    if (
      !(field in textTagProperties) || value !== null &&
        (!Array.isArray(value) || !value.length ||
          value.some((entry) =>
            typeof entry !== 'string' || entry.includes('\0')
          ))
    ) {
      throw new Error('Invalid text tag value');
    }
    if (
      value?.some((entry) => entry === '') && !canRestoreEmptyTextTag(format)
    ) {
      throw new Error('This format cannot restore empty text tags');
    }
  }
}

async function editCopy(
  path: string,
  change: TagChange,
  before: IAudioMetadata,
) {
  using file = await openTagFile(path);
  if (change.text) {
    const properties = file.properties();
    for (const [field, value] of Object.entries(change.text)) {
      properties[textTagProperties[field as TextField]] = value ?? [];
    }
    file.setProperties(properties);
    if (change.restoreText?.mp3) {
      for (
        const [field, frames] of Object.entries(change.restoreText.mp3.frames)
      ) {
        file.removeProperty(textTagProperties[field as TextField]);
        const ids = new Set([
          ...file.getId3v2Frames().filter((frame) =>
            textNativeKeys[field as TextField].test(frame.id)
          ).map((frame) => frame.id),
          ...frames!.map((frame) => frame.id),
        ]);
        for (const id of ids) {
          file.setId3v2Frames(
            id,
            frames!.filter((frame) => frame.id === id).map((frame) =>
              new Uint8Array(Buffer.from(frame.data, 'base64'))
            ),
          );
        }
      }
    }
  }
  if (change.picture) {
    // Legacy Vorbis art is a text property; replace it alongside PICTURE.
    for (const key of ['COVERART', 'COVERARTMIME']) file.removeProperty(key);
    file.setPictures([{
      data: change.picture.bytes,
      mimeType: change.picture.mime,
      type: 'FrontCover',
      description: '',
    }]);
  }
  if (change.lyrics) {
    const lyrics = tagLyricsVariants(change.lyrics);
    if (file.getFormat() === 'MP3') {
      // The WASI snapshot otherwise replays old lyrics as text properties
      // alongside the raw frame replacements, leaving stray TXXX frames.
      file.setLyrics([]);
      for (const key of describedLyricsProperties(before)) {
        file.removeProperty(key);
      }
      // setLyrics() is text-only in 2.4.0: raw USLT retains the language.
      file.setId3v2Frames(
        'USLT',
        lyrics.map((entry) =>
          Buffer.concat([
            Buffer.from([3]),
            Buffer.from(language(entry)),
            Buffer.from(entry.description),
            Buffer.from([0]),
            Buffer.from(entry.text),
          ])
        ),
      );
      file.setId3v2Frames(
        'SYLT',
        lyrics.filter((entry) => entry.synced).map(syncBody),
      );
    } else file.setLyrics(lyrics.map((entry) => ({ text: entry.text })));
  }
  await libraryCall(path, () => file.saveToFile(path));
}

function verifyRequested(
  meta: IAudioMetadata,
  change: TagChange,
  mp3: boolean,
) {
  if (change.picture) {
    const pictures = meta.common.picture;
    if (
      pictures?.length !== 1 ||
      !isDeepStrictEqual(pictures[0].data, change.picture.bytes) ||
      pictures[0].format !== change.picture.mime
    ) throw new Error('Tag write did not embed the exact chosen picture');
  }
  if (!change.lyrics) return;
  const lyrics = tagLyricsVariants(change.lyrics);
  const tags = Object.values(meta.native).flat().filter((tag) =>
    lyricsKey.test(tag.id)
  );
  const textTags = tags.filter((tag) => tag.id !== 'SYLT');
  if (
    !isDeepStrictEqual(
      textTags.map((tag) => {
        const value = tag.value as string | ILyricsTag;
        return JSON.stringify({
          text: typeof value === 'string' ? value : value.text,
          ...(mp3
            ? {
              language: (value as ILyricsTag).language,
              description: (value as ILyricsTag).descriptor ?? '',
            }
            : {}),
        });
      }).sort(),
      lyrics.map((entry) =>
        JSON.stringify({
          text: entry.text,
          ...(mp3
            ? {
              language: language(entry),
              description: entry.description,
            }
            : {}),
        })
      ).sort(),
    )
  ) throw new Error('Tag write did not embed the exact chosen lyrics');
  if (mp3) {
    const synced = tags.filter((tag) => tag.id === 'SYLT');
    const expected = lyrics.filter((entry) => entry.synced);
    if (synced.length !== expected.length) {
      throw new Error('Tag write did not embed the exact chosen SYLT');
    }
    for (const entry of expected) {
      const value = synced.find((tag) =>
        (tag.value as ILyricsTag).descriptor === entry.description
      )?.value as ILyricsTag | undefined;
      if (
        value?.language !== language(entry) || value?.timeStampFormat !== 2 ||
        value?.contentType !== 1 || !isDeepStrictEqual(
          value?.syncText,
          entry.synced!.map((part) => ({
            text: part.text,
            timestamp: part.timeMs,
          })),
        )
      ) throw new Error('Tag write did not embed the exact chosen SYLT');
    }
  }
}

/** Pictures are kept before a save replaces them, as far as the reader shows
 * them. It leaves out those whose type it cannot tell. */
function hasUnknownPicture(tag: ApeTag, meta: IAudioMetadata): boolean {
  return tag.items.some(({ key, raw }) => {
    if (!apePictures.test(key)) return false;
    const value = raw.subarray(raw.indexOf(0, 8) + 1);
    const data = value.subarray(value.indexOf(0) + 1);
    return data.length > 0 &&
      !meta.common.picture?.some((picture) =>
        Buffer.from(picture.data).equals(data)
      );
  });
}

/** The sound itself, whatever a decoder makes of its end. */
async function sameSound(a: string, b: string): Promise<boolean> {
  const hash = async (path: string) => {
    const { sound } = await mp3Parts(path);
    using file = await openLibraryFile(path);
    const hash = createHash('sha256');
    for (let at = sound.start; at < sound.end;) {
      const next = Math.min(sound.end, at + 1024 * 1024);
      hash.update(await readRange(file, at, next));
      at = next;
    }
    return hash.digest('hex');
  };
  return await hash(a) === await hash(b);
}

/** Our own reader found the new value; listeners see what this one finds. */
export function assertScanReads(
  { common }: Pick<IAudioMetadata, 'common'>,
  text: Partial<TextTags>,
) {
  for (const field of ['title', 'album'] as const) {
    const values = text[field];
    if (values === undefined || values && values.length > 1) continue;
    // It takes spaces off the ends of some fields.
    if ((common[field] ?? '').trim() !== (values?.[0] ?? '').trim()) {
      throw new Error(`The scan would read another ${field}`);
    }
  }
}

async function assertFlacKnown(path: string) {
  await accountForFlac(path, { sound: false }).catch((error) => {
    if (!(error instanceof UnknownFlacError)) throw error;
    throw new TagWriteRefusedError(error.message, 'unknown_data', error);
  });
}

/** Clearing a field there would change what the song is recognized by. */
function heldBehindFlac({ legacy }: FlacParts, fields: TextField[]): boolean {
  return fields.some((field) =>
    legacyTextSlices(legacy, [field]).some(({ data }) => {
      const bytes = Buffer.from(data, 'base64');
      if (field === 'trackNumber') return bytes[0] !== 0;
      // The names of genres are numbers here, and this one is none.
      if (field === 'genre') return bytes[0] !== 255;
      return bytes.some((byte) => byte !== 0 && byte !== 32);
    })
  );
}

async function hasUnreadableInfo(path: string, fields: TextField[]) {
  const parts = await wavParts(path);
  return fields.some((field) =>
    infoField(parts, field).some((entry) => infoText(entry) === null)
  );
}

/** What the comparison before and after a save never sees could be lost. */
async function assertAllKnown(path: string) {
  const unknown = await unknownBytes(path);
  if (unknown) {
    throw new TagWriteRefusedError(`The song has ${unknown}`, 'unknown_data');
  }
}

/** The change is in ID3, and wherever the APE tag tells the same. */
async function verifyBothTags(
  path: string,
  meta: IAudioMetadata,
  change: TagChange,
  alone: boolean,
) {
  const parts = await mp3Parts(path);
  if (!alone) {
    verifyRequested(
      await parseBuffer(await id3View(path, parts)),
      change,
      true,
    );
  }
  const pictures = meta.common.picture;
  if (
    change.picture &&
    (pictures?.length !== 1 ||
      !isDeepStrictEqual(pictures[0].data, change.picture.bytes))
  ) throw new Error('Tag write did not embed the exact chosen picture');
  if (change.lyrics) {
    const texts = tagLyricsVariants(change.lyrics).map(({ text }) => text);
    const held = parts.ape!.items.find(({ key }) => apeLyrics.test(key));
    if (
      held ? !isDeepStrictEqual(apeText(held), texts) : alone
    ) throw new Error('Tag write did not embed the exact chosen lyrics');
  }
  const asked = Object.keys(change.text ?? {}) as TextField[];
  if (asked.length) {
    const unclear = await disagreeingTextFields(path);
    if (asked.some((field) => unclear.includes(field))) {
      throw new Error('Tag write left two different values');
    }
  }
}

/** A failed read is final only when the file's own bytes show why. Anything
 * else, whoever reports it and however it is worded, may pass. */
export async function readOrRefuse<T>(
  path: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (
      error instanceof TagWriteRefusedError || isCancelled(error) ||
      isReadFailure(error)
    ) throw error;
    const reason = await brokenTags(path);
    if (!reason) throw error;
    throw new TagWriteRefusedError(
      `Tags cannot be read: ${error}`,
      reason,
      error,
    );
  }
}

/** A copy of a private copy keeps its name in front, so whoever made the first
 * one finds both after a kill. */
export function privateCopyPrefix(path: string, copiesOf?: string): string {
  const name = basename(path);
  if (name.startsWith('.unify-')) return `${name}.`;
  return copiesOf ? `.tags-${copiesOf}.` : '.tags-';
}
const privateCopy = (path: string, { copiesOf }: TagChange) =>
  libraryCall(
    path,
    () =>
      Deno.makeTempFile({
        dir: dirname(path),
        prefix: privateCopyPrefix(path, copiesOf),
      }),
  );

/** A replaceable copy editor permits failure injection without bypassing the
 * writer's verification/publication owner. Production always uses TagLib. */
export function createTagWriter(options: {
  editCopy?: typeof editCopy;
  fingerprint?: Media['fingerprint'];
  assemble?: typeof assemble;
} = {}) {
  const edit = options.editCopy ?? editCopy;
  return write;

  /** The ID3 tag of a WAV is saved like that of any MP3, with all of the checks
   * for one, as a small song of its own. Its copies belong to whoever asked for
   * those of the whole song. */
  async function savedId3(
    path: string,
    tag: Uint8Array,
    tagChange: TagChange,
    { copiesOf }: TagChange,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const change = { ...tagChange, copiesOf };
    const song = await privateCopy(path, change);
    try {
      const made = songFromTag(tag);
      await openingLibraryCall(song, () => Deno.writeFile(song, made));
      await write(song, change, signal);
      return (await mp3Parts(song)).front;
    } finally {
      await removeLibraryFile(song);
    }
  }

  /** The change for the tag in front: only what it has already. Undefined when
   * that is nothing, and it stays as it is. */
  async function changeInFront(
    front: Uint8Array,
    { text, picture, lyrics, restoreText }: TagChange,
  ): Promise<TagChange | undefined> {
    const song = songFromTag(currentId3(front));
    const held = await textTagsOf(song);
    const ids = Object.values((await parseBuffer(song)).native).flat()
      .map(({ id }) => id);
    const before = restoreText?.flac?.id3;
    const values = before?.values ??
      Object.fromEntries(
        Object.entries(text ?? {}).filter(([field]) =>
          held[field as TextField]
        ),
      );
    const change: TagChange = {
      ...(Object.keys(values).length ? { text: values } : {}),
      ...(before ? { restoreText: before } : {}),
      ...(picture && ids.some((id) => pictureKey.test(id)) ? { picture } : {}),
      ...(lyrics && ids.some((id) => lyricsKey.test(id)) ? { lyrics } : {}),
    };
    return Object.keys(change).length ? change : undefined;
  }

  /** TagLib gets FLAC's own metadata with a piece of the sound. */
  async function saveFlac(
    target: string,
    path: string,
    change: TagChange,
    meta: IAudioMetadata,
    signal?: AbortSignal,
  ) {
    const parts = (await flacParts(path))!;
    const inFront = parts.front.length
      ? await changeInFront(parts.front, change)
      : undefined;
    const front = inFront
      ? await savedId3(path, parts.front, inFront, change, signal)
      : parts.front;
    const view = await flacView(path, parts);
    await openingLibraryCall(target, () => Deno.writeFile(target, view));
    await chmodLibraryFile(target, 0o600);
    signal?.throwIfAborted();
    await edit(target, change, meta);
    const { metadata } = (await flacParts(target))!;
    await (options.assemble ?? assemble)(target, path, [
      front,
      metadata,
      parts.frames,
    ]);
    if (
      !onlyFlacTagsDiffer(
        await accountForFlac(path),
        await accountForFlac(target),
        {
          comment: (name) => changed(name, change),
          pictures: change.picture !== undefined,
        },
      )
    ) {
      throw new TagWriteRefusedError(
        'Tag write changed another part of FLAC',
        'unrelated_tag',
      );
    }
  }

  async function saveWav(
    target: string,
    path: string,
    change: TagChange,
    signal?: AbortSignal,
  ) {
    const parts = await wavParts(path);
    const { picture, lyrics, text, restoreText } = change;
    const alone = !parts.id3 && !!parts.info && !picture && !lyrics &&
      !text?.albumArtists;
    const info = parts.info && text
      ? editedInfo(
        parts.info.entries,
        change,
        alone,
        parts.id3 ? await textTagsOf(songFromTag(parts.id3.tag)) : undefined,
      )
      : null;
    let id3: Uint8Array | null = null;
    if (!alone) {
      const before = restoreText?.wav?.id3;
      const values = before && parts.id3 ? before.values : text;
      id3 = await savedId3(
        path,
        parts.id3?.tag ?? id3FromInfo(parts.info?.entries ?? [], change),
        {
          ...(picture ? { picture } : {}),
          ...(lyrics ? { lyrics } : {}),
          ...(values ? { text: values } : {}),
          ...(before && parts.id3 ? { restoreText: before } : {}),
        },
        change,
        signal,
      );
    }
    signal?.throwIfAborted();
    await (options.assemble ?? assemble)(
      target,
      path,
      wavWithTags(parts, { id3, info }, restoreText?.wav?.unpadded),
    );
    if (
      !onlyTagsDiffer(
        await accountForWav(path),
        await accountForWav(target),
        (id) => changedInfo(id, change),
        id3 ? id3.length > 0 : !!parts.id3,
        restoreText?.wav?.unpadded?.counted ? 1 : 0,
      )
    ) throw new Error('Tag write changed more than the tags of this WAV');
  }

  async function write(
    input: string,
    change: TagChange,
    signal?: AbortSignal,
  ): Promise<void> {
    const path = resolve(input);
    signal?.throwIfAborted();
    const stat = await lstatLibraryFile(path);
    if (!stat.isFile || stat.isSymlink) {
      throw new TagWriteRefusedError(
        'Tag target is not a regular file',
        'not_a_file',
      );
    }
    await mayWriteLibrary(path);
    const media = createMedia();
    /** All that a save must keep, as read from one file. */
    async function observe(file: string, knownFormat?: string) {
      const meta = await parseLibraryFile(file);
      const format = knownFormat ?? await readTextTagFormat(file);
      const parts = format === 'MP3' ? await mp3Parts(file) : undefined;
      const flac = format === 'FLAC' ? await flacParts(file) : undefined;
      const found = format === 'WAV'
        ? { format, properties: {} }
        : await properties(
          flac ? await flacView(file, flac) : parts &&
              (parts.ape || parts.id3Version === 2 || parts.front.length)
            ? await id3View(file, parts, {
              legacy: true,
              front: withoutHidden(currentFront(parts)),
            })
            : file,
          change,
          meta,
        );
      return {
        meta,
        properties: found,
        facts: await unchangedFileTags(
          file,
          change,
          meta,
          format,
        ),
        fingerprint: await (options.fingerprint ?? media.fingerprint)(file),
      };
    }
    type Observed = Awaited<ReturnType<typeof observe>>;
    const same = (a: Observed, b: Observed) =>
      isDeepStrictEqual(a.fingerprint, b.fingerprint) &&
      isDeepStrictEqual(a.properties, b.properties) &&
      isDeepStrictEqual(a.facts, b.facts);
    const before = await readOrRefuse(path, async () => {
      const format = await readTextTagFormat(path);
      if (format === 'MP3') await assertAllKnown(path);
      if (format === 'WAV') await wavParts(path);
      if (format === 'FLAC') await assertFlacKnown(path);
      return await observe(path);
    });
    if (!before.fingerprint.fingerprint) {
      throw new Error('No afp/1 fingerprint');
    }
    const { meta: beforeMeta, properties: beforeProperties } = before;
    if (change.text) assertTextChange(change.text, beforeProperties.format);
    await assertTextValues(path, change.expectedText);
    if (change.text && !canRestoreEmptyTextTag(beforeProperties.format)) {
      const text = await readTextTags(path);
      if (
        (Object.keys(change.text) as TextField[]).some((field) =>
          text[field]?.includes('')
        )
      ) {
        throw new TagWriteRefusedError(
          'This format cannot restore an empty before value',
          'empty_tag',
        );
      }
    }
    const mp3 = beforeProperties.format === 'MP3';
    const wav = beforeProperties.format === 'WAV';
    const flac = beforeProperties.format === 'FLAC'
      ? await flacParts(path)
      : null;
    if (flac && beforeMeta.native.APEv2) {
      throw new TagWriteRefusedError('APE tag behind FLAC', 'ape_tag');
    }
    const parts = mp3 ? await mp3Parts(path) : undefined;
    if (parts?.apeDamaged || mp3 && beforeMeta.native.APEv2 && !parts?.ape) {
      throw new TagWriteRefusedError('Unusable APE tag', 'ape_tag');
    }
    if (
      change.picture && parts?.ape && hasUnknownPicture(parts.ape, beforeMeta)
    ) throw new TagWriteRefusedError('Unknown APE picture', 'ape_tag');
    const asked = Object.keys(change.text ?? {}) as TextField[];
    if (flac && heldBehindFlac(flac, asked)) {
      throw new TagWriteRefusedError('ID3v1 behind FLAC', 'old_end');
    }
    if ((parts?.ape || wav || flac?.front.length) && asked.length) {
      const unclear = await disagreeingTextFields(path);
      if (asked.some((field) => unclear.includes(field))) {
        throw new TagWriteRefusedError(
          'Tags disagree',
          wav && await hasUnreadableInfo(path, asked)
            ? 'wav_text'
            : 'tags_disagree',
        );
      }
    }
    const alone = !!parts &&
      (apeAlone(parts) ||
        // Also when undo takes the last text out of it, but not when another
        // program has added an ID3 tag since.
        !parts.id3Version && !!change.restoreText?.mp3?.ape?.alone);
    const ape = parts?.ape ? editedApeTag(parts.ape, change, alone) : undefined;
    const legacy = editedLegacyTrailer(
      parts?.legacy ?? new Uint8Array(),
      change,
    );
    const beforeHash = await textTagFileHash(path);
    if (
      change.restoreText &&
      !isDeepStrictEqual(change.restoreText.values, change.text)
    ) {
      throw new Error('Text restoration differs from original values');
    }
    const temporary = await privateCopy(path, change);
    /** TagLib edits a small copy: ID3v2 and a piece of the sound. It would copy
     * ID3 into an APE tag, take ID3v1 for missing values and merge or drop some
     * frames, so it sees none of these. The rest is copied byte by byte. */
    async function saveMp3(target: string, parts: Mp3Parts) {
      let { front } = parts;
      if (!alone) {
        const whole = currentFront(parts);
        const { rest, aside } = setFramesAside(
          whole,
          (id) => changed(id, change),
        );
        if (aside.length && !sameFrames(whole, rest, aside)) {
          throw new TagWriteRefusedError('A frame was lost', 'unrelated_tag');
        }
        const view = await id3View(path, parts, { front: rest });
        await openingLibraryCall(target, () => Deno.writeFile(target, view));
        await chmodLibraryFile(target, 0o600);
        signal?.throwIfAborted();
        await edit(target, change, beforeMeta);
        const edited = (await mp3Parts(target)).front;
        front = putFramesBack(edited, aside);
        if (aside.length && !sameFrames(front, edited, aside)) {
          throw new Error('Tag write lost a frame');
        }
      }
      await assemble(target, path, [
        front,
        parts.sound,
        ape ? apeTagBytes(ape) : new Uint8Array(),
        legacy,
      ]);
    }
    try {
      if (parts) await saveMp3(temporary, parts);
      else if (wav) await saveWav(temporary, path, change, signal);
      else if (flac) {
        await saveFlac(temporary, path, change, beforeMeta, signal);
      } else {
        await openingLibraryCall(path, () => Deno.copyFile(path, temporary));
        await chmodLibraryFile(temporary, 0o600);
        signal?.throwIfAborted();
        await edit(temporary, change, beforeMeta);
      }
      signal?.throwIfAborted();
      if (parts) {
        if (!await sameSound(path, temporary)) {
          throw new TagWriteRefusedError(
            'Tag write changed the sound',
            'audio',
          );
        }
        await assertAllKnown(temporary);
        const saved = await mp3Parts(temporary);
        const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(b);
        if (
          !same(saved.legacy, legacy) || !!saved.ape !== !!ape ||
          ape && !same(apeTagBytes(saved.ape!), apeTagBytes(ape))
        ) throw new Error('Tag write lost a tag behind the sound');
      }
      const after = await observe(temporary, beforeProperties.format);
      if (!same(before, after)) {
        // A share that stumbles can make one file read in two ways. Only what
        // shows again is a fact about this file.
        if (
          !same(before, await observe(path)) ||
          !same(after, await observe(temporary, beforeProperties.format))
        ) throw new Error('The song could not be read the same way twice');
        const audio = !isDeepStrictEqual(before.fingerprint, after.fingerprint);
        throw new TagWriteRefusedError(
          audio
            ? 'Tag write changed afp/1 fingerprint'
            : 'Tag write changed an unrelated tag',
          // A song that ends inside a frame is read on into the tag behind it,
          // and moved songs are recognized by the result.
          audio
            ? mp3 && await sameSound(path, temporary) ? 'cut_end' : 'audio'
            : lostTagReason({
              format: beforeProperties.format,
              tags: Object.keys(beforeMeta.native),
              lostChapters: changedChapters(before.facts, after.facts),
            }),
        );
      }
      const { meta: afterMeta } = after;
      if (ape) await verifyBothTags(temporary, afterMeta, change, alone);
      else if (flac) {
        const view = await flacView(temporary, (await flacParts(temporary))!);
        verifyRequested(await parseBuffer(view), change, false);
      } else verifyRequested(afterMeta, change, mp3 || wav);
      if ((wav || flac) && asked.length) {
        assertScanReads(afterMeta, change.text!);
        const unclear = await disagreeingTextFields(temporary);
        if (asked.some((field) => unclear.includes(field))) {
          throw new Error('Tag write left two different values');
        }
      }
      await assertTextValues(temporary, change.text);
      signal?.throwIfAborted();
      if (
        !isDeepStrictEqual(
          tagFileSignature(await lstatLibraryFile(path)),
          tagFileSignature(stat),
        ) ||
        await textTagFileHash(path) !== beforeHash
      ) {
        throw new Error('Track changed during tag write');
      }
      await mayWriteLibrary(path);
      await chmodLibraryFile(temporary, stat.mode! & 0o777);
      {
        using file = await openLibraryFile(temporary);
        await file.sync();
      }
      await assertTextValues(path, change.expectedText);
      await change.beforePublish?.(await textTagFileHash(temporary));
      if (
        await textTagFileHash(path) !== beforeHash ||
        !isDeepStrictEqual(
          tagFileSignature(await lstatLibraryFile(path)),
          tagFileSignature(stat),
        )
      ) throw new Error('Track changed before tag publication');
      signal?.throwIfAborted();
      await renameLibraryFile(temporary, path);
    } finally {
      await removeLibraryFile(temporary).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
  }
}

export const writeTags = createTagWriter();
