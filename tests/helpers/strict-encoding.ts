// How text in a wrong encoding was recognized before the check for UTF-8 went
// without exceptions. Kept as the reference: the rules must say the same.
import { isDeepStrictEqual } from 'node:util';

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
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch { /* Not UTF-8, perhaps another double-byte encoding. */ }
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
      let decoded: string;
      try {
        decoded = new TextDecoder(target, { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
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
