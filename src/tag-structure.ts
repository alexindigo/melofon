// A quick look at how a song's tags are built. It can only save a trial: what
// it calls plain has been seen to survive a save. Anything else is asked of the
// writer itself, so a wrong "not plain" costs time and nothing more.
import { Buffer } from 'node:buffer';
import { unknownBytes } from './mp3-account.ts';
import { accountForFlac, ordinaryComments } from './flac-account.ts';
import { upgradeId3v22 } from './id3v22.ts';
import { mp3Parts } from './mp3-parts.ts';
import { type TagRefusal, TagWriteRefusedError } from './tag-refusal.ts';
import {
  frameTextValues,
  id3TagSize,
  type StoredFrame,
  storedId3Frames,
  storedId3Text,
} from './id3-text.ts';
import { openLibraryFile } from './library-files.ts';

/** Frames that may appear once, with one ordinary value. */
const singleText = new Set(
  ('TIT1 TIT2 TIT3 TPE1 TPE2 TPE3 TPE4 TALB TRCK TPOS TCON TCOM TEXT ' +
    'TCOP TENC TSSE TBPM TPUB TSRC TLAN TMED TKEY TCMP TSOA TSOP TSOT ' +
    'TSO2 TSOC')
    .split(' '),
);
const described = new Set(['TXXX', 'COMM', 'USLT']);
/** Ordinary custom fields whose names are one word. */
const customWords = new Set(
  ['ARTISTS', 'ASIN', 'BARCODE', 'CATALOGNUMBER', 'ORIGINALYEAR', 'SCRIPT'],
);
const opaque = new Set(['APIC', 'PRIV', 'UFID', 'POPM', 'PCNT', 'GEOB']);

/** TagLib joins a custom field with the frame, or the other spelling, that it
 * knows by the same name. Its names are single words, and the ones below. */
export function customName(name: string): boolean {
  return customWords.has(name) ||
    /[ _]/.test(name) &&
      !/^(MUSICBRAINZ|ACOUSTID|MUSICIP)_|^ALBUM ARTIST$|:/.test(name);
}

function plainText({ id, data }: StoredFrame): boolean {
  if (!data.length) return false;
  const pair = described.has(id);
  const values = frameTextValues(
    data.subarray(id === 'COMM' || id === 'USLT' ? 4 : 1),
    data[0],
    pair ? 2 : 1,
  );
  if (values.length !== (pair ? 2 : 1) || values.at(-1) === '') return false;
  // Numbers stand for names here, and TagLib rewrites them.
  if (id === 'TCON') return !/^\d+$|\(/.test(values[0]);
  return id !== 'TCMP' || /^[01]$/.test(values[0]);
}

export function plainId3Frames(
  frames: StoredFrame[],
  version: number,
): boolean {
  // The year has a name of its own in each version.
  const year = version === 3 ? 'TYER' : 'TDRC';
  const seen = new Set<string>();
  return frames.every((frame) => {
    const { id, flags, data } = frame;
    if (flags || !data.length) return false;
    // Pictures may repeat. Two of the others need a closer look.
    if (id !== 'APIC' && id !== 'TXXX' && seen.has(id)) return false;
    seen.add(id);
    if (opaque.has(id)) return true;
    if (id === 'TXXX') {
      const name = frameTextValues(data.subarray(1), data[0], 2)[0]
        .toUpperCase();
      if (!customName(name) || seen.has(`TXXX:${name}`)) return false;
      seen.add(`TXXX:${name}`);
    }
    return (id === year || singleText.has(id) || described.has(id)) &&
      plainText(frame);
  });
}

async function readAt(file: Deno.FsFile, at: number, length: number) {
  const bytes = new Uint8Array(length);
  await file.seek(at, Deno.SeekMode.Start);
  let filled = 0;
  while (filled < length) {
    const count = await file.read(bytes.subarray(filled));
    if (count === null) return bytes.subarray(0, filled);
    filled += count;
  }
  return bytes;
}

const isFrameSync = (bytes: Uint8Array) =>
  bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
const trailers = /APETAGEX|LYRICS200|LYRICSEND|ID3|3DI/;

/** Nothing but the audio and at most an ordinary ID3v1 tag at the end. */
function plainEnd(tail: Uint8Array, legacy: boolean): boolean {
  let end = Buffer.from(tail);
  if (end.subarray(-128, -125).toString('latin1') === 'TAG') {
    if (!legacy) return false;
    end = end.subarray(0, -128);
  }
  return !trailers.test(end.subarray(-64).toString('latin1')) &&
    end.subarray(-227, -223).toString('latin1') !== 'TAG+';
}

/** What the file's own bytes say when a reader failed. Undefined: nothing, so
 * the failure may just as well be the disk's. */
export async function brokenTags(
  path: string,
): Promise<TagRefusal | undefined> {
  const front = await brokenFront(path);
  if (front) return front;
  if (await isMp3(path) && (await mp3Parts(path)).apeDamaged) return 'ape_tag';
}

/** ID3v2.2 has a reader of its own. */
async function brokenOldFront(path: string): Promise<TagRefusal | undefined> {
  const { front, id3Version, frontDamaged } = await mp3Parts(path);
  if (frontDamaged) return 'damaged_tags';
  if (id3Version !== 2) return;
  try {
    upgradeId3v22(front);
  } catch (error) {
    if (error instanceof TagWriteRefusedError) return error.reason;
    throw error;
  }
}

async function isMp3(path: string): Promise<boolean> {
  using file = await openLibraryFile(path);
  const head = await readAt(file, 0, 3);
  return isFrameSync(head) || Buffer.from(head).toString() === 'ID3';
}

async function brokenFront(
  path: string,
): Promise<TagRefusal | undefined> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  const head = await readAt(file, 0, Math.min(size, 12));
  if (head.length < Math.min(size, 12)) return;
  const text = Buffer.from(head).toString('latin1');
  if (!text.startsWith('ID3')) {
    return isFrameSync(head) || /^(fLaC|OggS|RIFF|FORM)/.test(text) ||
        text.slice(4, 8) === 'ftyp'
      ? undefined
      : 'unsupported';
  }
  let length;
  try {
    length = id3TagSize(head);
  } catch {
    return 'damaged_tags';
  }
  if (length === undefined) return await brokenOldFront(path);
  if (length > size) return 'damaged_tags';
  const tag = await readAt(file, 0, length);
  if (tag.length < length) return;
  try {
    storedId3Frames(tag);
  } catch {
    return 'damaged_tags';
  }
  try {
    storedId3Text(tag);
  } catch {
    return 'unrelated_tag'; // Packed text, whose meaning nobody could compare.
  }
}

/** `values` are all text values that TagLib found. Formats with one kind of tag
 * need no more than that none of them is empty. */
export async function hasPlainTags(
  path: string,
  values: readonly string[],
): Promise<boolean> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  const head = await readAt(file, 0, Math.min(size, 12));
  const text = Buffer.from(head).toString('latin1');
  const tail = await readAt(file, Math.max(0, size - 512), Math.min(size, 512));
  if (text.startsWith('fLaC')) {
    const account = await accountForFlac(path, { sound: false });
    if (!ordinaryComments(account)) return false;
  }
  if (text.startsWith('fLaC') || text.startsWith('OggS')) {
    return plainEnd(tail, false) && values.every((value) => value !== '');
  }
  if (text.slice(4, 8) === 'ftyp') return true;
  if (await unknownBytes(path)) return false;
  if (isFrameSync(head)) return plainEnd(tail, true);
  try {
    const length = id3TagSize(head);
    if (length === undefined || head[5] || length + 2 > size) return false;
    const bytes = await readAt(file, 0, length + 2);
    return isFrameSync(bytes.subarray(length)) && plainEnd(tail, true) &&
      plainId3Frames(storedId3Frames(bytes.subarray(0, length)), head[3]);
  } catch {
    return false; // Damaged: the writer says what it makes of it.
  }
}
