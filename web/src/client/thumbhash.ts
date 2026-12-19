// Decoder derived from evanw/thumbhash, Copyright (c) 2023 Evan Wallace.
// MIT permission notice: src/artwork/artwork-codecs-LICENSE.md.

export interface RgbaImage {
  w: number;
  h: number;
  rgba: Uint8Array;
}

interface Term {
  x: number;
  y: number;
  value: number;
}

function sample(
  dc: number,
  ac: Term[],
  fx: number[],
  fy: number[],
  chroma = false,
): number {
  for (const term of ac) {
    const vertical = fy[term.y] * 2;
    dc += chroma
      ? term.value * (fx[term.x] * vertical)
      : term.value * fx[term.x] * vertical;
  }
  return dc;
}

function frequencies(size: number): number[][] {
  return Array.from(
    { length: size },
    (_, position) =>
      Array.from(
        { length: 7 },
        (_, n) => Math.cos(Math.PI / size * (position + 0.5) * n),
      ),
  );
}

function toByte(value: number): number {
  return Math.max(0, 255 * Math.min(1, value));
}

/** Invalid or missing hashes use the cover's next fallback, never broken pixels. */
export function decodeThumbHash(base64: string): RgbaImage | null {
  // The largest legal packed hash is 25 bytes (36 base64 characters).
  if (base64.length < 8 || base64.length > 36) return null;
  let bytes: string;
  try {
    bytes = atob(base64);
  } catch {
    return null;
  }
  const hash = Uint8Array.from(bytes, (byte) => byte.charCodeAt(0));
  if (hash.length < 5) return null;
  const lHeader = hash[0] | hash[1] << 8 | hash[2] << 16;
  const pqHeader = hash[3] | hash[4] << 8;
  const alpha = Boolean(lHeader & 0x800000);
  const landscape = Boolean(pqHeader & 0x8000);
  const long = alpha ? 5 : 7;
  const short = pqHeader & 7;
  if (short < 1 || short > long) return null;
  const lx = landscape ? long : short;
  const ly = landscape ? short : long;
  const ld = (lHeader & 63) / 63;
  const pd = ((lHeader >> 6) & 63) / 31.5 - 1;
  const qd = ((lHeader >> 12) & 63) / 31.5 - 1;
  const ad = alpha ? (hash[5] & 15) / 15 : 1;
  const headerSize = alpha ? 6 : 5;
  let nibble = 0;

  function channel(nx: number, ny: number, scale: number): Term[] {
    const ac: Term[] = [];
    for (let y = 0; y < ny; y++) {
      for (let x = y ? 0 : 1; x * ny < nx * (ny - y); x++) {
        const packed = hash[headerSize + (nibble >> 1)];
        const value = ((packed >> ((nibble++ & 1) * 4)) & 15) / 7.5 - 1;
        ac.push({ x, y, value: value * scale });
      }
    }
    return ac;
  }

  const la = channel(
    Math.max(3, lx),
    Math.max(3, ly),
    ((lHeader >> 18) & 31) / 31,
  );
  const pa = channel(3, 3, ((pqHeader >> 3) & 63) / 63 * 1.25);
  const qa = channel(3, 3, ((pqHeader >> 9) & 63) / 63 * 1.25);
  const aa = alpha ? channel(5, 5, (hash[5] >> 4) / 15) : [];
  if (hash.length !== headerSize + Math.ceil(nibble / 2)) return null;

  const w = Math.round(32 * Math.min(1, lx / ly));
  const h = Math.round(32 * Math.min(1, ly / lx));
  const rgba = new Uint8Array(w * h * 4);
  const xs = frequencies(w);
  const ys = frequencies(h);
  let i = 0;
  for (const fy of ys) {
    for (const fx of xs) {
      const l = sample(ld, la, fx, fy);
      const p = sample(pd, pa, fx, fy, true);
      const q = sample(qd, qa, fx, fy, true);
      const b = l - 2 / 3 * p;
      const r = (3 * l - b + q) / 2;
      rgba[i++] = toByte(r);
      rgba[i++] = toByte(r - q);
      rgba[i++] = toByte(b);
      rgba[i++] = toByte(sample(ad, aa, fx, fy));
    }
  }
  return { w, h, rgba };
}

function uint32(n: number): number[] {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function pngChunk(tag: number[], data: number[]): number[] {
  const payload = [...tag, ...data];
  let crc = ~0;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return [...uint32(data.length), ...payload, ...uint32(~crc)];
}

function uncompressedRows({ w, h, rgba }: RgbaImage): number[] {
  const bytes = [0x78, 1]; // zlib with uncompressed DEFLATE blocks
  const rowSize = w * 4 + 1;
  let a = 1, b = 0;
  for (let y = 0; y < h; y++) {
    bytes.push(y === h - 1 ? 1 : 0, rowSize, 0, rowSize ^ 255, 255, 0);
    b = (b + a) % 65521; // PNG filter byte 0
    for (const byte of rgba.subarray(y * w * 4, (y + 1) * w * 4)) {
      bytes.push(byte);
      a = (a + byte) % 65521;
      b = (b + a) % 65521;
    }
  }
  bytes.push(...uint32((b << 16) | a));
  return bytes;
}

export function thumbHashDataUrl(base64: string): string | null {
  const image = decodeThumbHash(base64);
  if (!image) return null;
  const png = [
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...pngChunk([73, 72, 68, 82], [
      ...uint32(image.w),
      ...uint32(image.h),
      8,
      6,
      0,
      0,
      0,
    ]),
    ...pngChunk([73, 68, 65, 84], uncompressedRows(image)),
    ...pngChunk([73, 69, 78, 68], []),
  ];
  return `data:image/png;base64,${btoa(String.fromCharCode(...png))}`;
}
