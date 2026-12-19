import { encodeHex } from '@std/encoding/hex';
import { ifNoneMatch } from '@std/http/etag';

const assetPrefix = '_ui/assets/';
const indexCsp = "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; " +
  "font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

const mimeTypes = new Map([
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['json', 'application/json'],
  ['png', 'image/png'],
  ['svg', 'image/svg+xml'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['ico', 'image/vnd.microsoft.icon'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['wasm', 'application/wasm'],
]);

interface AssetRecord {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  etag: string;
}

interface ManifestEntry {
  file?: string;
  css?: string[];
  assets?: string[];
}

function safeAssetPath(path: string): boolean {
  // Vite file names are URL path segments, not escape sequences or OS paths.
  return !path.includes('..') &&
    path.split('/').every((segment) =>
      /^[a-zA-Z0-9_.-]+$/.test(segment) && segment !== '.'
    );
}

async function record(bytes: Uint8Array<ArrayBuffer>, contentType: string) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return { bytes, contentType, etag: `"${encodeHex(new Uint8Array(hash))}"` };
}

function serve(
  request: Request,
  { bytes, contentType, etag }: AssetRecord,
  extra: Record<string, string>,
): Response {
  const headers = {
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
    etag,
    ...extra,
  };
  const condition = request.headers.get('if-none-match');
  if (condition !== null && !ifNoneMatch(condition, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : bytes, { headers });
}

function manifestPaths(manifest: Record<string, ManifestEntry>): Set<string> {
  const paths = new Set<string>();
  for (const entry of Object.values(manifest)) {
    for (
      const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]
    ) {
      if (!file?.startsWith(assetPrefix)) continue;
      const relative = file.slice(assetPrefix.length);
      if (!safeAssetPath(relative)) {
        throw new Error(`Invalid web asset: ${file}`);
      }
      paths.add(relative);
    }
  }
  return paths;
}

async function loadBundle(distDir: string): Promise<
  {
    index: AssetRecord;
    assets: ReadonlyMap<string, AssetRecord>;
  } | null
> {
  let manifest: string;
  let html: Uint8Array<ArrayBuffer>;
  try {
    html = await Deno.readFile(`${distDir}/index.html`);
    manifest = await Deno.readTextFile(`${distDir}/manifest.json`);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  const root = `${await Deno.realPath(distDir)}/${assetPrefix}`;
  const assets = new Map<string, AssetRecord>();
  for (const path of manifestPaths(JSON.parse(manifest))) {
    const file = `${root}${path}`;
    if (await Deno.realPath(file) !== file) {
      throw new Error(`Web asset must not be a symlink: ${path}`);
    }
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
    assets.set(
      path,
      await record(
        await Deno.readFile(file),
        mimeTypes.get(ext) ?? 'application/octet-stream',
      ),
    );
  }
  return { index: await record(html, 'text/html; charset=utf-8'), assets };
}

/** Snapshot a built bundle once. URL paths never participate in file reads. */
export async function createWebAssets(distDir = 'web/dist') {
  const bundle = await loadBundle(distDir);
  return Object.freeze({
    ready: bundle !== null,
    index(request: Request): Response | null {
      return bundle && serve(request, bundle.index, {
        'cache-control': 'private, no-cache',
        'referrer-policy': 'no-referrer',
        'content-security-policy': indexCsp,
      });
    },
    asset(request: Request, path: string): Response | null {
      const entry = safeAssetPath(path) ? bundle?.assets.get(path) : undefined;
      return entry
        ? serve(request, entry, {
          'cache-control': 'public, max-age=31536000, immutable',
        })
        : null;
    },
  });
}
