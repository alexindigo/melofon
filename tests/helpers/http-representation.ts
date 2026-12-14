import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import type { RadioReply } from './http-radio.ts';

export type ContentCoding = 'identity' | 'gzip' | 'deflate' | 'br';
export type LengthFraming = 'length' | 'missing' | 'chunked';

export function encodeRepresentation(bytes: Uint8Array, coding: ContentCoding) {
  switch (coding) {
    case 'identity':
      return bytes;
    case 'gzip':
      return new Uint8Array(gzipSync(bytes));
    case 'deflate':
      return new Uint8Array(deflateSync(bytes));
    case 'br':
      return new Uint8Array(brotliCompressSync(bytes));
  }
}

export function* chunkRepresentation(bytes: Uint8Array) {
  const text = new TextEncoder();
  for (let offset = 0; offset < bytes.length; offset += 4093) {
    const part = bytes.subarray(offset, offset + 4093);
    yield text.encode(`${part.length.toString(16)}\r\n`);
    yield part;
    yield text.encode('\r\n');
  }
  yield text.encode('0\r\n\r\n');
}

export function representationReply(
  wire: Uint8Array,
  coding: ContentCoding,
  framing: LengthFraming,
): RadioReply {
  return {
    headers: {
      ...(coding === 'identity' ? {} : { 'content-encoding': coding }),
      ...(framing === 'length'
        ? { 'content-length': String(wire.length) }
        : {}),
      ...(framing === 'chunked' ? { 'transfer-encoding': 'chunked' } : {}),
    },
    body: framing === 'chunked' ? chunkRepresentation(wire) : [wire],
  };
}
