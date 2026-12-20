import { assert, assertEquals, assertThrows } from '@std/assert';
import { inflateSync } from 'node:zlib';
import {
  decodeThumbHash,
  thumbHashDataUrl,
} from '../web/src/client/thumbhash.ts';
import { createWindow, firstVisibleRow } from '../web/src/client/window.ts';
import reference from './fixtures/thumbhash-reference.json' with {
  type: 'json',
};

Deno.test('Web window: round a row boundary like the scrollport does', () => {
  assertEquals(firstVisibleRow(598, 299.125), 2);
  assertEquals(firstVisibleRow(597, 299.125), 1);
  assertEquals(firstVisibleRow(600, 300), 2);
  assertEquals(firstVisibleRow(0, 300), 0);
});

// [width, height, digest of every RGBA byte] from the unmodified upstream
// decoder pinned in thumbhash-reference.md, using each fixture's hash.
const pixels = {
  'one-red': [
    32,
    32,
    '8f07acb544ce0ac2eda777797c444efd13d3ab7bd759c39e208aa9b46fab23d1',
  ],
  'one-translucent': [
    32,
    32,
    '063a9f1958c920c2b25cb3abad8bff295cc2a3067f975aee8dfde4df38cb13cc',
  ],
  'one-transparent': [
    32,
    32,
    'e04c5a3b8fdb00c5d4e272e9ffdedfd3bc06f30dcf8c3f36a3917ff28b970f15',
  ],
  'one-black': [
    32,
    32,
    'af8f31ba22abd706803416381ff240f982f0428cb1a309f698b0473f2ec61340',
  ],
  'one-white': [
    32,
    32,
    '30911dacf77e06bebd9da77795aab4c4efdd591e4174813ae8e55fc45306dc01',
  ],
  'pattern-3x3-opaque': [
    32,
    32,
    'f004ec3dd6355866c7a8f65956e21aa5c2ac0169a6b4955e9fdaa57ad6181beb',
  ],
  'pattern-4x7-alpha': [
    19,
    32,
    'dce2b18a3dd5e1adae69c826a9391e5f23633b48b36bfa1fd922d862478e7cb9',
  ],
  'pattern-7x4-opaque': [
    32,
    18,
    'c29314ba2ca68b03352cae92118b0ec63015505884d5c6b851c37f1dc7a082c7',
  ],
  'pattern-1x100-opaque': [
    5,
    32,
    'ab4e5f9f9b21e37082b51d7cc58133dd544d99fb96a655f81c6403e98ed1620d',
  ],
  'pattern-100x1-alpha': [
    32,
    6,
    '75eead72018768051f3008a1ed2ea9565036bc72ed4fd9693729299c501a1088',
  ],
  'pattern-100x100-alpha': [
    32,
    32,
    '71746ac3a557d66abcaa0d7b8ddd9c617c25c8ede2b897b73fbb813d4f1adf5d',
  ],
  'official-field': [
    32,
    23,
    '50288e9debef453b56100daab88a1f351c21a47a93169f22b16c49ac0a51b69a',
  ],
};

function readPreview(url: string) {
  const prefix = 'data:image/png;base64,';
  assert(url.startsWith(prefix));
  const bytes = Uint8Array.fromBase64(url.slice(prefix.length));
  assertEquals(
    bytes.slice(0, 8),
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
  );
  const view = new DataView(bytes.buffer);
  assertEquals(new TextDecoder().decode(bytes.slice(12, 16)), 'IHDR');
  const w = view.getUint32(16);
  const h = view.getUint32(20);
  assertEquals(bytes.slice(24, 29), Uint8Array.of(8, 6, 0, 0, 0));
  assertEquals(new TextDecoder().decode(bytes.slice(37, 41)), 'IDAT');
  const rows = inflateSync(bytes.subarray(41, 41 + view.getUint32(33)));
  const stride = w * 4 + 1;
  assertEquals(rows.length, stride * h);
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    assertEquals(rows[y * stride], 0);
    rgba.set(rows.subarray(y * stride + 1, (y + 1) * stride), y * w * 4);
  }
  return { w, h, rgba };
}

for (const { name, hash } of reference.vectors) {
  Deno.test(`Web ThumbHash: ${name} matches reference pixels through PNG preview`, async () => {
    const image = decodeThumbHash(hash);
    const url = thumbHashDataUrl(hash);
    assert(image && url);
    const { w, h, rgba } = image;
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new Uint8Array(rgba)),
    ).toHex();
    assertEquals([w, h, digest], pixels[name as keyof typeof pixels]);
    assertEquals(readPreview(url), { w, h, rgba: new Uint8Array(rgba) });
  });
}

Deno.test('Web ThumbHash: missing or truncated data renders no preview', () => {
  for (const invalid of ['', 'Wrong%!', '1fsrB38I9wiI', 'A'.repeat(1000)]) {
    assertEquals(decodeThumbHash(invalid), null);
    assertEquals(thumbHashDataUrl(invalid), null);
  }
});

Deno.test('Web window: bounds and spacers stay exact across 10,000 rows', () => {
  const window = createWindow({ count: 10_000, rowHeight: 40, overscan: 2 });
  assertEquals(window.height, 400_000);
  assertEquals(window.range(-10, 120), {
    start: 0,
    end: 5,
    before: 0,
    after: 399_800,
  });
  assertEquals(window.range(200_001, 120), {
    start: 4998,
    end: 5006,
    before: 199_920,
    after: 199_760,
  });
  assertEquals(window.range(399_880, 120), {
    start: 9995,
    end: 10_000,
    before: 399_800,
    after: 0,
  });
  assertEquals(window.range(400_100, 120), {
    start: 10_000,
    end: 10_000,
    before: 400_000,
    after: 0,
  });
  assertEquals(window.range(400, 0), {
    start: 10,
    end: 10,
    before: 400,
    after: 399_600,
  });
  const empty = createWindow({ count: 0, rowHeight: 40, overscan: 2 });
  assertEquals(empty.range(0, 120), { start: 0, end: 0, before: 0, after: 0 });
  assertThrows(
    () => createWindow({ count: 1, rowHeight: 0, overscan: 2 }),
    RangeError,
  );
});
