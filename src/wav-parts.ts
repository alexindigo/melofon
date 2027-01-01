// The chunks of a WAV file. Only its two tags, ID3 and the INFO list, are ever
// written anew. All other chunks are stretches of the file that a save copies.
import { Buffer } from 'node:buffer';
import { readRange } from './mp3-parts.ts';
import { type TagRefusal, TagWriteRefusedError } from './tag-refusal.ts';
import { openLibraryFile } from './library-files.ts';

export interface InfoEntry {
  id: string;
  /** With its size and its padding byte. */
  raw: Uint8Array;
}
export interface WavChunk {
  id: string;
  start: number;
  size: number;
  /** Behind the padding byte of an odd chunk, if it has one. */
  end: number;
}
interface Stretch {
  start: number;
  end: number;
}
export interface WavParts {
  /** What the file says and what its chunks need can differ by a missing
   * padding byte at the very end. */
  missingPadding: boolean;
  chunks: WavChunk[];
  id3: { chunk: WavChunk; tag: Uint8Array } | null;
  info: { chunk: WavChunk; entries: InfoEntry[] } | null;
  /** Zeros inside of RIFF where no further chunk starts. */
  space: Stretch;
  /** Whatever stands behind the end that RIFF names. */
  behind: Stretch;
}

const MOST_CHUNKS = 10_000;
const LARGEST_TAG = 64 * 1024 * 1024;
const LARGEST_RIFF = 0xffffffff;
const isName = (id: string) => /^(?! {4})[ -~]{4}$/.test(id);
const isId3 = (id: string) => /^id3 $/i.test(id);

const view = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
const refuse = (message: string, reason: TagRefusal): never => {
  throw new TagWriteRefusedError(message, reason);
};

/** Also the large variants that this module only knows to refuse. */
export async function isWav(path: string): Promise<boolean> {
  using file = await openLibraryFile(path);
  if ((await file.stat()).size < 12) return false;
  const head = view(await readRange(file, 0, 12)).toString('latin1');
  return /^(RIFF|RF64|BW64|RIFX)/.test(head) && head.endsWith('WAVE');
}

async function isEmpty(file: Deno.FsFile, start: number, end: number) {
  for (let at = start; at < end;) {
    const next = Math.min(end, at + 1024 * 1024);
    if ((await readRange(file, at, next)).some((byte) => byte)) return false;
    at = next;
  }
  return true;
}

export async function wavParts(path: string): Promise<WavParts> {
  using file = await openLibraryFile(path);
  const { size } = await file.stat();
  const head = view(await readRange(file, 0, 12));
  if (head.toString('latin1', 0, 4) !== 'RIFF') {
    refuse('Not an ordinary RIFF file', 'wav_size');
  }
  const riffEnd = 8 + head.readUInt32LE(4);
  // Recorders that were cut off leave zero or the largest number here.
  if (riffEnd < 12 || riffEnd > size + 1) {
    refuse('RIFF names another size', 'wav_size');
  }
  const limit = Math.min(riffEnd, size);
  const chunks: WavChunk[] = [];
  let at = 12;
  while (at < limit) {
    const header = view(
      await readRange(file, at, Math.min(limit, at + 8)),
    );
    const id = header.toString('latin1', 0, 4);
    if (header.length < 8 || !isName(id)) {
      if (await isEmpty(file, at, limit)) break;
      refuse('Unknown data between the chunks', 'unknown_data');
    }
    const length = header.readUInt32LE(4);
    let end = at + 8 + length;
    if (end > limit) refuse(`Chunk ${id} is cut off`, 'wav_size');
    if (length % 2 && end < limit) {
      if (!await isEmpty(file, end, end + 1)) {
        refuse('Unknown data in a padding byte', 'unknown_data');
      }
      end++;
    }
    chunks.push({ id, start: at, size: length, end });
    if (chunks.length > MOST_CHUNKS) refuse('Too many chunks', 'wav_size');
    at = end;
  }
  const missingPadding = riffEnd > size;
  if (missingPadding && !(at === size && chunks.at(-1)!.size % 2)) {
    refuse('RIFF names another size', 'wav_size');
  }
  return {
    missingPadding,
    chunks,
    ...await tagsOf(file, chunks),
    space: { start: at, end: limit },
    behind: { start: limit, end: size },
  };
}

async function tagsOf(file: Deno.FsFile, chunks: WavChunk[]) {
  let id3: WavParts['id3'] = null;
  let info: WavParts['info'] = null;
  for (const chunk of chunks) {
    const start = chunk.start + 8;
    const isInfo = chunk.id === 'LIST' && chunk.size >= 4 &&
      view(await readRange(file, start, start + 4)).toString() === 'INFO';
    if (!isInfo && !isId3(chunk.id)) continue;
    if (isInfo ? info : id3) refuse('Two tags of a kind', 'wav_tags');
    if (chunk.size > LARGEST_TAG) refuse('Tag of unusual size', 'wav_tags');
    const data = await readRange(file, start, start + chunk.size);
    if (isInfo) info = { chunk, entries: infoEntries(data.subarray(4)) };
    else id3 = { chunk, tag: id3Tag(data) };
  }
  return { id3, info };
}

function id3Tag(data: Uint8Array): Uint8Array {
  if (
    data.length < 10 || view(data).toString('latin1', 0, 3) !== 'ID3' ||
    data.subarray(6, 10).some((byte) => byte > 127)
  ) refuse('Damaged ID3 chunk', 'wav_tags');
  const length = 10 + data[6] * 2097152 + data[7] * 16384 + data[8] * 128 +
    data[9];
  if (length > data.length) refuse('Damaged ID3 chunk', 'wav_tags');
  if (data.subarray(length).some((byte) => byte)) {
    refuse('Unknown data behind the ID3 tag', 'unknown_data');
  }
  return data.slice(0, length);
}

function infoEntries(bytes: Uint8Array): InfoEntry[] {
  const entries: InfoEntry[] = [];
  for (let at = 0; at < bytes.length;) {
    const id = view(bytes.subarray(at, at + 4)).toString('latin1');
    if (at + 8 > bytes.length || !isName(id)) {
      refuse('Damaged INFO list', 'wav_tags');
    }
    const size = view(bytes).readUInt32LE(at + 4);
    const end = at + 8 + size + size % 2;
    if (end > bytes.length || size % 2 && bytes[end - 1]) {
      refuse('Damaged INFO list', 'wav_tags');
    }
    entries.push({ id, raw: bytes.slice(at, end) });
    at = end;
  }
  return entries;
}

/** Null: its bytes are no UTF-8, and nobody can say which letters they are. */
export function infoText({ raw }: InfoEntry): string | null {
  const size = view(raw).readUInt32LE(4);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(raw.subarray(8, 8 + size)).replace(/^\0+|\0+$/g, '');
  } catch {
    return null;
  }
}

function chunkBytes(id: string, data: Uint8Array): Uint8Array {
  const head = Buffer.alloc(8);
  head.write(id, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return new Uint8Array(
    Buffer.concat([head, data, Buffer.alloc(data.length % 2)]),
  );
}
export const infoEntry = (id: string, text: string): InfoEntry => ({
  id,
  raw: chunkBytes(id, Buffer.from(`${text}\0`)),
});

/** The same file with only the first part of its sound, for a trial. Null when
 * there is little to leave out. A length that is made of whole samples in every
 * usual size of them. */
const TRIAL_SOUND = 107_520;
export function wavForTrial(parts: WavParts): (Uint8Array | Stretch)[] | null {
  const data = parts.chunks.filter(({ id, size }) =>
    id === 'data' && size > TRIAL_SOUND
  );
  if (!data.length) return null;
  const pieces = parts.chunks.flatMap((chunk) => {
    if (!data.includes(chunk)) return [{ start: chunk.start, end: chunk.end }];
    const head = Buffer.from('data\0\0\0\0');
    head.writeUInt32LE(TRIAL_SOUND, 4);
    const start = chunk.start + 8;
    return [new Uint8Array(head), { start, end: start + TRIAL_SOUND }];
  });
  return framed(
    [...pieces, parts.space],
    parts,
    parts.missingPadding && !data.includes(parts.chunks.at(-1)!) ? 1 : 0,
  );
}

/** The file with these tags instead of its own, as stretches of the old file
 * and new bytes. The tags stay where they are; a new one comes last, and an ID3
 * tag without any content goes. `unpadded` tells how the file ended before that
 * one came in. */
export function wavWithTags(
  parts: WavParts,
  tags: { id3: Uint8Array | null; info: InfoEntry[] | null },
  unpadded?: { counted: boolean },
): (Uint8Array | Stretch)[] {
  const pieces: (Uint8Array | Stretch)[] = [];
  for (const chunk of parts.chunks) {
    if (chunk === parts.id3?.chunk && tags.id3) {
      if (tags.id3.length) pieces.push(chunkBytes(chunk.id, tags.id3));
    } else if (chunk === parts.info?.chunk && tags.info) {
      pieces.push(chunkBytes(
        'LIST',
        Buffer.concat([
          Buffer.from('INFO'),
          ...tags.info.map(({ raw }) => raw),
        ]),
      ));
    } else pieces.push({ start: chunk.start, end: chunk.end });
  }
  // Only a copied chunk can lack its padding, and only at the end of RIFF.
  const last = pieces.at(-1);
  const copied = !!last && !(last instanceof Uint8Array);
  const odd = copied && (last.end - last.start) % 2 === 1;
  let missing = odd && parts.missingPadding ? 1 : 0;
  if (unpadded && parts.id3 && tags.id3?.length === 0 && copied && !odd) {
    // The tag goes that had needed the byte.
    const { size } = parts.chunks.filter(({ id }) => !isId3(id)).at(-1)!;
    if (size % 2) {
      last.end--;
      missing = unpadded.counted ? 1 : 0;
    }
  }
  if (tags.id3?.length && !parts.id3) {
    if (odd) pieces.push(new Uint8Array(1));
    missing = 0;
    pieces.push(chunkBytes('id3 ', tags.id3));
  }
  return framed([...pieces, parts.space], parts, missing);
}

/** With the header in front and what was behind RIFF at the end. */
function framed(
  pieces: (Uint8Array | Stretch)[],
  parts: WavParts,
  missing: number,
) {
  const length = pieces.reduce(
    (sum, piece) =>
      sum +
      (piece instanceof Uint8Array ? piece.length : piece.end - piece.start),
    4 + missing,
  );
  if (length > LARGEST_RIFF) refuse('Too large for WAV', 'wav_size');
  const head = Buffer.from('RIFF\0\0\0\0WAVE', 'latin1');
  head.writeUInt32LE(length, 4);
  return [new Uint8Array(head), ...pieces, parts.behind];
}
