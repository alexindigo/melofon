import { fail, invalidField } from './errors.ts';

const header = 'Melofon-Cleanup';
/** 16384 bytes, four characters for every three. */
const maxEncodedLength = 21846;

function invalidHeader(): never {
  invalidField(header, `Invalid ${header}`);
}

/** Canonical unpadded base64url only: one spelling for each byte sequence. */
function base64UrlBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    invalidHeader();
  }
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const text = atob(base64);
  if (btoa(text).replace(/=+$/, '') !== base64) invalidHeader();
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

/** The core validates the decoded object. The encoded length already bounds
 * its size exactly, before anything is allocated for it. */
export function decodeCleanupHeader(value: string | null): object {
  if (value === null) invalidHeader();
  if (value.length > maxEncodedLength) {
    fail(413, 'too_large', `${header} is too large`, { field: header });
  }
  const bytes = base64UrlBytes(value);
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    );
  } catch {
    invalidHeader();
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    invalidHeader();
  }
  return decoded;
}

export function contentDigest(sha256: string): string {
  const bytes = sha256.match(/../g)!.map((pair) => parseInt(pair, 16));
  return `sha-256=:${btoa(String.fromCharCode(...bytes))}:`;
}
