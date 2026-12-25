// The sole taglib-wasm boundary. Edit a private sibling, verify the complete
// preservation contract through both readers, then atomically publish it.
import { type PropertyMap, TagLib } from 'taglib-wasm';
import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type IAudioMetadata,
  type ILyricsTag,
  parseFile,
} from 'music-metadata';
import { createMedia } from './media.ts';
import type { TextTags } from './cleanup-rules.ts';

export interface TagLyrics {
  text: string;
  lang?: string;
  synced?: { timeMs: number; text: string }[];
}
export interface TagChange {
  picture?: { bytes: Uint8Array; mime: string };
  lyrics?: TagLyrics | TagLyrics[];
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
async function openTagFile(input: string) {
  const path = resolve(input);
  return await (await taglib()).open(
    path.includes('\\') ? await Deno.readFile(path) : path,
  );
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
  title: /^(TIT2|TT2|TITLE|©nam)$/i,
  artists: /^(TPE1|TP1|ARTIST|©ART)$/i,
  album: /^(TALB|TAL|ALBUM|©alb)$/i,
  albumArtists: /^(TPE2|TP2|ALBUMARTIST|ALBUM ARTIST|aART)$/i,
  genre: /^(TCON|TCO|GENRE|©gen|gnre)$/i,
  trackNumber: /^(TRCK|TRK|TRACKNUMBER|TRACK|trkn)$/i,
} as const;

/** Read the same complete, multi-valued properties that the writer edits.
 * Missing tags stay null; no catalog label or filename fallback enters here. */
export async function readTextTags(path: string): Promise<TextTags> {
  using file = await openTagFile(path);
  const properties = file.properties();
  // Both projections can omit empty ID3 text. Raw frame presence distinguishes
  // it from absence; other formats also retain empty native values.
  const native = Object.values((await parseFile(path)).native).flat();
  const frames = file.getFormat() === 'MP3' ? file.getId3v2Frames() : [];
  return Object.fromEntries(
    Object.entries(textTagProperties).map(([field, property]) => [
      field,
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

function emptyTextFrame(body: Uint8Array): boolean {
  if (!body.length || body[0] > 3) return false;
  const text = body[0] === 1 && body.length >= 3 &&
      (body[1] === 255 && body[2] === 254 || body[1] === 254 && body[2] === 255)
    ? body.subarray(3)
    : body.subarray(1);
  return text.every((byte) => byte === 0);
}

const pictureKey =
  /^(APIC|PIC|covr|METADATA_BLOCK_PICTURE|COVERART|COVERARTMIME)$/i;
const lyricsKey = /^(USLT|ULT|SYLT|LYRICS|©lyr)$/i;
type ChangedFields = { picture?: unknown; lyrics?: unknown };
const changed = (id: string, change: ChangedFields) =>
  (change.picture !== undefined && pictureKey.test(id)) ||
  (change.lyrics !== undefined && lyricsKey.test(id));

/** Full property map, not the handful of commonly projected fields. */
async function properties(
  path: string,
  change: TagChange,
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
      !changed(key, change) && !described.has(key)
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
export function unchangedTagFacts(meta: IAudioMetadata, change: ChangedFields) {
  const common = { ...meta.common };
  if (change.picture) delete common.picture;
  if (change.lyrics) delete common.lyrics;
  return {
    common,
    tool: meta.format.tool,
    native: Object.values(meta.native).flat()
      .filter((tag) => !changed(tag.id, change))
      .map((tag) => JSON.stringify(tag)).sort(),
  };
}

const signature = (
  s: Deno.FileInfo,
) => [s.dev, s.ino, s.size, s.mtime?.getTime(), s.mode];

/** Only inspect the trailer's fixed positions, never search audio for TAG. */
async function id3v1(path: string): Promise<Uint8Array> {
  using file = await Deno.open(path, { read: true });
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

async function restoreId3v1(path: string, original: Uint8Array) {
  const saved = await id3v1(path);
  using file = await Deno.open(path, { read: true, write: true });
  await file.truncate((await file.stat()).size - saved.length);
  await file.seek(0, Deno.SeekMode.End);
  let at = 0;
  while (at < original.length) at += await file.write(original.subarray(at));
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

async function editCopy(
  path: string,
  change: TagChange,
  before: IAudioMetadata,
) {
  using file = await openTagFile(path);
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
  await file.saveToFile(path);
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

/** A replaceable copy editor permits failure injection without bypassing the
 * writer's verification/publication owner. Production always uses TagLib. */
export function createTagWriter(options: { editCopy?: typeof editCopy } = {}) {
  const edit = options.editCopy ?? editCopy;
  return async (
    input: string,
    change: TagChange,
    signal?: AbortSignal,
  ): Promise<void> => {
    const path = resolve(input);
    signal?.throwIfAborted();
    const stat = await Deno.lstat(path);
    if (!stat.isFile || stat.isSymlink) {
      throw new Error('Tag target is not a regular file');
    }
    await access(path, constants.W_OK);
    const beforeMeta = await parseFile(path);
    const beforeProperties = await properties(path, change, beforeMeta);
    const media = createMedia();
    const beforeFingerprint = await media.fingerprint(path);
    if (!beforeFingerprint.fingerprint) throw new Error('No afp/1 fingerprint');
    const mp3 = beforeProperties.format === 'MP3';
    const trailer = mp3 ? await id3v1(path) : undefined;
    const temporary = await Deno.makeTempFile({
      dir: dirname(path),
      prefix: '.tags-',
    });
    try {
      await Deno.copyFile(path, temporary);
      await Deno.chmod(temporary, 0o600);
      // The WASI snapshot merges v1 fallback fields into its property map and
      // writes them into v2 even for a picture-only edit. Hide the archived v1
      // trailer from that snapshot; restore its exact bytes after the save.
      if (trailer) await restoreId3v1(temporary, new Uint8Array());
      signal?.throwIfAborted();
      await edit(temporary, change, beforeMeta);
      if (trailer) await restoreId3v1(temporary, trailer);
      signal?.throwIfAborted();
      if (
        !isDeepStrictEqual(
          await media.fingerprint(temporary),
          beforeFingerprint,
        )
      ) {
        throw new Error('Tag write changed afp/1 fingerprint');
      }
      const afterMeta = await parseFile(temporary);
      if (
        !isDeepStrictEqual(
          await properties(temporary, change, afterMeta),
          beforeProperties,
        ) ||
        !isDeepStrictEqual(
          unchangedTagFacts(afterMeta, change),
          unchangedTagFacts(beforeMeta, change),
        )
      ) throw new Error('Tag write changed an unrelated tag');
      verifyRequested(afterMeta, change, mp3);
      signal?.throwIfAborted();
      if (
        !isDeepStrictEqual(signature(await Deno.lstat(path)), signature(stat))
      ) {
        throw new Error('Track changed during tag write');
      }
      await access(path, constants.W_OK);
      await Deno.chmod(temporary, stat.mode! & 0o777);
      {
        using file = await Deno.open(temporary, { read: true });
        await file.sync();
      }
      await Deno.rename(temporary, path);
    } finally {
      await Deno.remove(temporary).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      });
    }
  };
}

export const writeTags = createTagWriter();
