// ID3v2.4.0 structure sections 3, 4 and 6: sizes describe the stored
// frames. Remove unsynchronisation only after finding each frame boundary.
import { Buffer } from 'node:buffer';
import { extname } from 'node:path';
import { openLibraryFile } from './library-files.ts';
import { ownResponseBody } from './response-body.ts';

const HEADER_BYTES = 10;
const MAX_TAG_BYTES = 0x0fffffff;

export interface Id3v23Mp3 {
  header: Uint8Array<ArrayBuffer>;
  audioOffset: number;
  totalBytes: number;
}

interface OpenId3v23Mp3 extends Id3v23Mp3 {
  file: Deno.FsFile;
  info: Deno.FileInfo;
}

export function isId3v24(header: Uint8Array): boolean {
  return header.length >= HEADER_BYTES &&
    header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33 &&
    header[3] === 4 && header[4] === 0 && (header[5] & 0x0f) === 0 &&
    synchsafe(header, 6) !== null;
}

function synchsafe(bytes: Uint8Array, offset: number): number | null {
  const a = bytes[offset], b = bytes[offset + 1];
  const c = bytes[offset + 2], d = bytes[offset + 3];
  if (offset + 4 > bytes.length || ((a | b | c | d) & 0x80)) return null;
  return (a << 21) | (b << 14) | (c << 7) | d;
}

function deunsynchronise(bytes: Uint8Array): Uint8Array {
  const decoded = new Uint8Array(bytes.length);
  let end = 0;
  for (let i = 0; i < bytes.length; i++) {
    decoded[end++] = bytes[i];
    if (bytes[i] === 0xff && bytes[i + 1] === 0) i++;
  }
  return decoded.subarray(0, end);
}

function frameData(stored: Uint8Array, flags: number, tagUnsync: boolean) {
  // Compression, encryption and reserved format flags cannot safely be
  // carried over with cleared v2.3 flags. Skip only the affected frame.
  if (flags & ~0x43) return null;
  const body = tagUnsync || (flags & 0x02) ? deunsynchronise(stored) : stored;
  let start = flags & 0x40 ? 1 : 0; // Group identifier.
  if (flags & 0x01) {
    const length = synchsafe(body, start);
    start += 4;
    if (length !== body.length - start) return null;
  }
  return start < body.length ? body.subarray(start) : null;
}

function decodeText(
  bytes: Uint8Array,
  encoding: number,
  defaultBigEndian = false,
): string {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (encoding === 0) return input.toString('latin1');
  if (encoding === 3) return input.toString('utf8');
  const bigEndian = bytes[0] === 0xfe && bytes[1] === 0xff;
  const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe;
  const label = encoding === 2 || bigEndian ||
      (!littleEndian && defaultBigEndian)
    ? 'utf-16be'
    : 'utf-16le';
  return new TextDecoder(label).decode(bytes);
}

function joinValues(text: string): string {
  // UTF-16 writers can repeat the BOM at the start of each value.
  return text.replace(/\0\uFEFF/g, '\0').replace(/\0+$/, '').replaceAll(
    '\0',
    ' / ',
  );
}

function encodeText(text: string, encoding: number): Buffer {
  return encoding === 0
    ? Buffer.from(text, 'latin1')
    : Buffer.concat([Uint8Array.of(0xff, 0xfe), Buffer.from(text, 'utf16le')]);
}

function textPayload(text: string, encoding: number): Buffer {
  return Buffer.concat([Uint8Array.of(encoding), encodeText(text, encoding)]);
}

function describedText(body: Uint8Array, prefixEnd: number, join: boolean) {
  const encoding = body[0];
  if (encoding > 3) return null;
  const width = encoding === 1 || encoding === 2 ? 2 : 1;
  const end = terminator(body, prefixEnd, width);
  if (end < 0) return null;
  const description = body.subarray(prefixEnd, end);
  const value = decodeText(
    body.subarray(end + width),
    encoding,
    description[0] === 0xfe && description[1] === 0xff,
  );
  const target = encoding === 0 ? 0 : 1;
  return Buffer.concat([
    Uint8Array.of(target),
    body.subarray(1, prefixEnd),
    encodeText(decodeText(description, encoding) + '\0', target),
    encodeText(join ? joinValues(value) : value, target),
  ]);
}

function terminator(bytes: Uint8Array, start: number, width: number) {
  for (let at = start; at + width <= bytes.length; at += width) {
    if (bytes[at] === 0 && (width === 1 || bytes[at + 1] === 0)) return at;
  }
  return -1;
}

// Some frames mix encoded strings with byte-identical fields: MIME type,
// URL, picture/object data or the four-byte timestamps in synced lyrics.
function terminatedPayload(
  body: Uint8Array,
  start: number,
  fields: number,
  synced = false,
) {
  const encoding = body[0];
  if (encoding <= 1) return body;
  if (encoding > 3 || start <= 0 || start >= body.length) return null;
  const width = encoding === 2 ? 2 : 1;
  const chunks = [Uint8Array.of(1), body.subarray(1, start)];
  let at = start;
  for (let i = 0; i < fields || (synced && at < body.length); i++) {
    const end = terminator(body, at, width);
    if (end < 0) return null;
    chunks.push(
      encodeText(decodeText(body.subarray(at, end), encoding) + '\0', 1),
    );
    at = end + width;
    if (synced && i > 0) {
      if (at + 4 > body.length) return null;
      chunks.push(body.subarray(at, at + 4));
      at += 4;
    }
  }
  chunks.push(body.subarray(at));
  return Buffer.concat(chunks);
}

function mixedPayload(id: string, body: Uint8Array): Uint8Array | null {
  if (id === 'WXXX') return terminatedPayload(body, 1, 1);
  if (id === 'SYLT') return terminatedPayload(body, 6, 1, true);
  if (id === 'APIC' || id === 'GEOB') {
    const mimeEnd = body.indexOf(0, 1);
    if (mimeEnd < 0) return null;
    return id === 'APIC'
      ? terminatedPayload(body, mimeEnd + 2, 1) // Skip picture type.
      : terminatedPayload(body, mimeEnd + 1, 2);
  }
  if (id === 'COMR' && body[0] > 1) {
    const priceEnd = body.indexOf(0, 1);
    if (priceEnd < 0) return null;
    const urlEnd = body.indexOf(0, priceEnd + 9); // Skip the eight-byte date.
    return urlEnd < 0 ? null : terminatedPayload(body, urlEnd + 2, 2);
  }
  if ((id === 'USER' || id === 'OWNE') && body[0] > 1) {
    const priceEnd = id === 'OWNE' ? body.indexOf(0, 1) : 0;
    const start = id === 'OWNE' ? priceEnd + 9 : 4;
    if (priceEnd < 0 || start > body.length || body[0] > 3) return null;
    return Buffer.concat([
      Uint8Array.of(1),
      body.subarray(1, start),
      encodeText(decodeText(body.subarray(start), body[0]), 1),
    ]);
  }
  return body;
}

function frameHeader(id: string, length: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write(id, 'ascii');
  header.writeUInt32BE(length, 4);
  return header;
}

function convertFrame(id: string, body: Uint8Array): Uint8Array[] {
  let payload: Uint8Array | null;
  if (id === 'TXXX') payload = describedText(body, 1, true);
  else if (id === 'COMM' || id === 'USLT') {
    payload = describedText(body, 4, false);
  } else if (id.startsWith('T')) {
    const encoding = body[0];
    if (encoding > 3) return [];
    const text = decodeText(body.subarray(1), encoding);
    if (id === 'TDRC') {
      const date = /^(\d{4})(?:-(\d{2})-(\d{2}))?/.exec(text);
      if (!date) return [];
      const year = textPayload(date[1], 0);
      const frames = [frameHeader('TYER', year.length), year];
      if (date[2]) {
        const day = textPayload(date[3] + date[2], 0);
        frames.push(frameHeader('TDAT', day.length), day);
      }
      return frames;
    }
    payload = textPayload(joinValues(text), encoding === 0 ? 0 : 1);
  } else payload = mixedPayload(id, body);
  return payload === null ? [] : [frameHeader(id, payload.length), payload];
}

/** Takes the leading tag, optionally followed by more bytes. */
export function convertId3v24TagToV23(
  tag: Uint8Array,
): Uint8Array<ArrayBuffer> | null {
  if (!isId3v24(tag)) return null;
  const flags = tag[5];
  const end = HEADER_BYTES + synchsafe(tag, 6)!;
  if (end > tag.length) return null;
  let at = HEADER_BYTES;
  if (flags & 0x40) {
    const extended = synchsafe(tag.subarray(0, end), at);
    if (extended === null || extended < 6 || at + extended > end) return null;
    at += extended;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (at < end && tag[at] !== 0) {
    if (at + HEADER_BYTES > end) return null;
    const id = Buffer.from(tag.subarray(at, at + 4)).toString('latin1');
    const length = synchsafe(tag, at + 4);
    const format = tag[at + 9];
    const start = at + HEADER_BYTES;
    if (!/^[A-Z0-9]{4}$/.test(id) || !length || start + length > end) {
      return null;
    }
    at = start + length;
    const body = frameData(tag.subarray(start, at), format, !!(flags & 0x80));
    if (!body) continue;
    for (const chunk of convertFrame(id, body)) {
      size += chunk.length;
      if (size > MAX_TAG_BYTES) return null;
      chunks.push(chunk);
    }
  }
  if (!size) return null;
  const header = Uint8Array.of(
    0x49,
    0x44,
    0x33,
    3,
    0,
    0,
    size >>> 21,
    (size >>> 14) & 0x7f,
    (size >>> 7) & 0x7f,
    size & 0x7f,
  );
  return Buffer.concat([header, ...chunks], HEADER_BYTES + size);
}

async function readFull(
  file: Deno.FsFile,
  bytes: Uint8Array,
): Promise<boolean> {
  let at = 0;
  while (at < bytes.length) {
    const count = await file.read(bytes.subarray(at));
    if (count === null) return false;
    at += count;
  }
  return true;
}

async function readId3v23Mp3(
  file: Deno.FsFile,
  size: number,
): Promise<Id3v23Mp3 | null> {
  const leading = new Uint8Array(HEADER_BYTES);
  if (!await readFull(file, leading) || !isId3v24(leading)) return null;
  const end = HEADER_BYTES + synchsafe(leading, 6)!;
  const footer = (leading[5] & 0x10) !== 0;
  const audioOffset = end + (footer ? HEADER_BYTES : 0);
  if (audioOffset > size) return null;
  const tag = new Uint8Array(audioOffset);
  tag.set(leading);
  if (!await readFull(file, tag.subarray(HEADER_BYTES))) return null;
  if (
    footer &&
    (tag[end] !== 0x33 || tag[end + 1] !== 0x44 || tag[end + 2] !== 0x49 ||
      !leading.subarray(3).every((byte, i) => byte === tag[end + 3 + i]))
  ) return null;
  const header = convertId3v24TagToV23(tag);
  return header &&
    { header, audioOffset, totalBytes: header.length + size - audioOffset };
}

/** Inspect only the leading tag, leaving the original audio on disk. */
export async function downgradeMp3Id3v23(
  path: string,
): Promise<Id3v23Mp3 | null> {
  const mp3 = await openId3v23Mp3(path);
  if (!mp3) return null;
  mp3.file.close();
  return {
    header: mp3.header,
    audioOffset: mp3.audioOffset,
    totalBytes: mp3.totalBytes,
  };
}

/** Keep the tag and audio on the same open file even if its path is replaced. */
export async function openId3v23Mp3(
  path: string,
): Promise<OpenId3v23Mp3 | null> {
  if (extname(path).toLowerCase() !== '.mp3') return null;
  const file = await openLibraryFile(path, { sound: true });
  let keepOpen = false;
  try {
    const info = await file.stat();
    if (!info.isFile) return null;
    const mp3 = await readId3v23Mp3(file, info.size);
    if (!mp3) return null;
    keepOpen = true;
    return { ...mp3, file, info };
  } finally {
    if (!keepOpen) file.close();
  }
}

/** Read a half-open byte interval in the converted representation. */
async function* readConvertedMp3(
  { file, header, audioOffset }: OpenId3v23Mp3,
  start: number,
  end: number,
) {
  if (start < header.length) yield header.subarray(start, end);
  const audioStart = Math.max(start, header.length);
  if (audioStart >= end) return;
  await file.seek(
    audioOffset + audioStart - header.length,
    Deno.SeekMode.Start,
  );
  let remaining = end - audioStart;
  while (remaining > 0) {
    const bytes = new Uint8Array(Math.min(remaining, 64 * 1024));
    const count = await file.read(bytes);
    if (count === null) {
      throw new Error('MP3 ended before the expected byte range');
    }
    remaining -= count;
    yield bytes.subarray(0, count);
  }
}

/** Transfer the open file to the body owner, including on cancellation. */
export function convertedMp3Body(
  mp3: OpenId3v23Mp3,
  start = 0,
  end = mp3.totalBytes,
) {
  return ownResponseBody(
    ReadableStream.from(readConvertedMp3(mp3, start, end)),
    () => mp3.file.close(),
  );
}
