import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { facade } from '../src/facade.ts';
import { findHats, loadHat } from '../src/layers.ts';
import { createWebAssets } from '../src/web-assets.ts';

const html = '<!doctype html><title>Melofon fixture</title>';
const js = 'export const mounted = true;';
const assetRoot = '_ui/assets';

function request(path = '/', headers?: HeadersInit) {
  return new Request(`http://melofon.home${path}`, { headers });
}

async function bundle(run: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-web-assets-' });
  try {
    await Deno.mkdir(`${dir}/${assetRoot}/nested`, { recursive: true });
    await Deno.writeTextFile(`${dir}/index.html`, html);
    for (
      const [path, body] of [
        ['index-123.js', js],
        ['index-123.css', ':root { color: black }'],
        ['nested/logo-123.png', 'image fixture'],
        ['private.js', 'not in manifest'],
      ]
    ) await Deno.writeTextFile(`${dir}/${assetRoot}/${path}`, body);
    await Deno.writeTextFile(
      `${dir}/manifest.json`,
      JSON.stringify({
        'index.html': {
          file: `${assetRoot}/index-123.js`,
          css: [`${assetRoot}/index-123.css`],
          assets: [`${assetRoot}/nested/logo-123.png`],
        },
      }),
    );
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('webAssets: byte-static index and manifest-only assets have validators and exact headers', () =>
  bundle(async (dir) => {
    const service = await createWebAssets(dir);
    assert(service.ready);
    const index = service.index(request())!;
    assertEquals(index.status, 200);
    assertEquals(await index.text(), html);
    assertEquals(index.headers.get('content-type'), 'text/html; charset=utf-8');
    assertEquals(index.headers.get('cache-control'), 'private, no-cache');
    assertEquals(index.headers.get('referrer-policy'), 'no-referrer');
    assertEquals(index.headers.get('x-content-type-options'), 'nosniff');
    assertStringIncludes(
      index.headers.get('content-security-policy')!,
      "frame-ancestors 'none'",
    );
    const tag = index.headers.get('etag')!;
    assertMatch(tag, /^"[a-f0-9]{64}"$/);
    const cached = service.index(
      request('/', { 'if-none-match': `"other", ${tag}` }),
    )!;
    assertEquals(cached.status, 304);
    assertEquals(cached.body, null);
    assertEquals(cached.headers.get('etag'), tag);

    for (
      const [path, mime] of [
        ['index-123.js', 'text/javascript; charset=utf-8'],
        ['index-123.css', 'text/css; charset=utf-8'],
        ['nested/logo-123.png', 'image/png'],
      ]
    ) {
      const res = service.asset(request(), path)!;
      assertEquals(res.headers.get('content-type'), mime);
      assertEquals(
        res.headers.get('cache-control'),
        'public, max-age=31536000, immutable',
      );
      assertEquals(res.headers.get('x-content-type-options'), 'nosniff');
      const etag = res.headers.get('etag')!;
      assertMatch(etag, /^"[a-f0-9]{64}"$/);
      assertEquals(
        service.asset(request('/', { 'if-none-match': etag }), path)?.status,
        304,
      );
      await res.body?.cancel();
    }
    for (
      const invalid of [
        '',
        '../index.html',
        '/index-123.js',
        'nested\\logo-123.png',
        'private.js',
        'bad\0.js',
        'nested/%2e/logo-123.png',
      ]
    ) {
      assertEquals(service.asset(request(), invalid), null, invalid);
    }
    await Deno.writeTextFile(
      `${dir}/${assetRoot}/index-123.js`,
      'changed on disk',
    );
    assertEquals(await service.asset(request(), 'index-123.js')!.text(), js);
  }));

Deno.test('UI hat: the facade serves the real mounted routes at root and under a prefix', () =>
  bundle(async (dir) => {
    const webAssets = await createWebAssets(dir);
    const bag = { webAssets };
    const ui = (await findHats({ app: bag })).find(({ name }) => name === 'ui');
    assert(ui);
    const core = await pathfinder({ roots: ['core/'] });
    const layer = await loadHat(ui, bag);
    const missing = await createWebAssets(`${dir}/missing`);
    assertEquals(missing.ready, false);
    assertEquals(missing.index(request()), null);
    const fallback = facade(core, [await loadHat(ui, { webAssets: missing })]);
    assertEquals(await (await fallback(request())).text(), 'Hello World!\n');
    for (const prefix of ['', '/music']) {
      const app = facade(core, [layer], {
        publicAddress: { prefix: () => Promise.resolve(prefix) },
      });
      assertEquals(await (await app(request(`${prefix}/`))).text(), html);
      const asset = await app(request(`${prefix}/${assetRoot}/index-123.js`));
      assertEquals(asset.status, 200);
      assertEquals(await asset.text(), js);
      for (
        const path of [
          '/_ui/',
          '/favicon.ico',
          '/assets/index-123.js',
          '/unknown/deep',
          `/${assetRoot}/private.js`,
          `/${assetRoot}/nested/logo-123.png/`,
        ]
      ) {
        const miss = await app(request(`${prefix}${path}`));
        assertEquals(miss.status, 404, path);
        assertEquals(await miss.json(), { detail: 'Not Found' });
      }
    }
  }));
