// The APE tag of an MP3, byte by byte. TagLib would copy ID3 values into it, so
// it never sees one: only the items of a change are replaced here.
import { Buffer } from 'node:buffer';

export interface ApeItem {
  key: string;
  /** The complete item, with its length and flags. */
  raw: Uint8Array;
}
export interface ApeTag {
  version: number;
  header: Uint8Array;
  footer: Uint8Array;
  items: ApeItem[];
}

const EDGE = 32;
const LARGEST_TAG = 32 * 1024 * 1024;
const hasHeader = 0x80000000;
const isHeader = 0x20000000;

const view = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
const isEdge = (bytes: Uint8Array) =>
  bytes.length === EDGE &&
  view(bytes).subarray(0, 8).toString('latin1') === 'APETAGEX';

/** Length of the whole tag that ends with this footer. Null: there is none. */
export function apeTagLength(footer: Uint8Array): number | null {
  if (!isEdge(footer)) return null;
  const flags = view(footer).readUInt32LE(20);
  const size = view(footer).readUInt32LE(12) + (flags & hasHeader ? EDGE : 0);
  if (flags & isHeader || size < EDGE || size > LARGEST_TAG) {
    throw new Error('Damaged APE tag');
  }
  return size;
}

export function parseApeTag(bytes: Uint8Array): ApeTag {
  const footer = bytes.subarray(-EDGE);
  if (apeTagLength(footer) !== bytes.length) throw new Error('Damaged APE tag');
  const headed = !!(view(footer).readUInt32LE(20) & hasHeader);
  const header = bytes.subarray(0, headed ? EDGE : 0);
  // Both edges name the same version, size and number of items.
  if (
    headed &&
    (!isEdge(header) || !(view(header).readUInt32LE(20) & isHeader) ||
      !view(header).subarray(8, 20).equals(view(footer).subarray(8, 20)))
  ) throw new Error('Damaged APE tag');
  const body = bytes.subarray(header.length, -EDGE);
  const items: ApeItem[] = [];
  const keys = new Set<string>();
  for (let at = 0; at < body.length;) {
    const end = body.indexOf(0, at + 8);
    if (at + 9 > body.length || end < 0) throw new Error('Damaged APE item');
    const key = view(body.subarray(at + 8, end)).toString('latin1');
    const next = end + 1 + view(body).readUInt32LE(at);
    if (!/^[ -~]{2,255}$/.test(key) || next > body.length) {
      throw new Error('Damaged APE item');
    }
    if (keys.has(key.toLowerCase())) throw new Error('Doubled APE item');
    keys.add(key.toLowerCase());
    items.push({ key, raw: body.subarray(at, next) });
    at = next;
  }
  if (items.length !== view(footer).readUInt32LE(16)) {
    throw new Error('Damaged APE tag');
  }
  const tag = {
    version: view(footer).readUInt32LE(8),
    header,
    footer,
    items,
  };
  // Nothing in it was passed over.
  if (!view(apeTagBytes(tag)).equals(bytes)) throw new Error('Damaged APE tag');
  return tag;
}

export function apeTagBytes(tag: ApeTag): Uint8Array {
  const body = Buffer.concat(tag.items.map(({ raw }) => raw));
  const edge = (bytes: Uint8Array) => {
    const copy = Buffer.from(bytes);
    if (copy.length) {
      copy.writeUInt32LE(body.length + EDGE, 12);
      copy.writeUInt32LE(tag.items.length, 16);
    }
    return copy;
  };
  return new Uint8Array(
    Buffer.concat([edge(tag.header), body, edge(tag.footer)]),
  );
}

const isText = ({ raw }: ApeItem) => !(view(raw).readUInt32LE(4) >> 1 & 3);

/** Several values are separated by NUL. Null: no text. */
export function apeText(item: ApeItem): string[] | null {
  if (!isText(item)) return null;
  return view(item.raw.subarray(item.raw.indexOf(0, 8) + 1)).toString('utf8')
    .split('\0');
}

function apeItem(key: string, value: Uint8Array, binary: boolean): ApeItem {
  const head = Buffer.alloc(8);
  head.writeUInt32LE(value.length);
  head.writeUInt32LE(binary ? 2 : 0, 4);
  return {
    key,
    raw: new Uint8Array(Buffer.concat([head, Buffer.from(`${key}\0`), value])),
  };
}
export const apeTextItem = (key: string, values: readonly string[]) =>
  apeItem(key, Buffer.from(values.join('\0')), false);
export const apePictureItem = (key: string, name: string, data: Uint8Array) =>
  apeItem(key, Buffer.concat([Buffer.from(`${name}\0`), data]), true);

/** The new items take the place of those with one of these keys. */
export function replaceApeItems(
  tag: ApeTag,
  keys: RegExp,
  items: readonly ApeItem[],
): ApeTag {
  const at = tag.items.findIndex(({ key }) => keys.test(key));
  const kept = tag.items.filter(({ key }) => !keys.test(key));
  // Those in front of the first replaced one are all kept.
  return {
    ...tag,
    items: kept.toSpliced(at < 0 ? kept.length : at, 0, ...items),
  };
}
