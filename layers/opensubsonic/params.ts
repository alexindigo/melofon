// layers/opensubsonic/params.ts — request params: merged query+form, typed
// getters, the required-param failure, and the musicFolderId wire-int
// mapping. Shared module at the layer root, outside the walked mount tree.
import { fail, notFound } from '#opensubsonic/envelope.ts';
import {
  decimalNumber,
  jsonInteger,
  legacyInteger,
  safeInteger,
} from '#opensubsonic/numbers.ts';
import type { HatContext, HatRequest } from '#opensubsonic/types.ts';

// Merged request params, Navidrome's postFormToQueryParams model: form body
// first (wins), query string appended after. Credentials and op args arrive
// identically via GET query or POST form.
export async function params(request: HatRequest): Promise<URLSearchParams> {
  const merged = new URLSearchParams();
  if (request.method === 'POST') {
    const contentType = request.headers.get('content-type') ?? '';
    const essence = contentType.split(';', 1)[0]
      .replace(/^[ \t]+|[ \t]+$/g, '').toLowerCase();
    if (essence === 'application/x-www-form-urlencoded') {
      const form = await request.body.form();
      for (const [key, value] of form) {
        if (typeof value === 'string') merged.append(key, value);
      }
    }
  }
  for (const [key, value] of request.query) merged.append(key, value);
  return merged;
}

// Whole-number entry point for route-specific required/range/filter contracts.
export function integerParam(raw: string | null): number | null {
  return raw === null ? null : legacyInteger(raw);
}

export function decimalParam(raw: string | null): number | null {
  return raw === null ? null : decimalNumber(raw);
}

export function safeIntegerParam(raw: string | null): number | null {
  return raw === null ? null : safeInteger(raw);
}

export function videoSizeParam(raw: string) {
  if (!/^\d+x\d+$/.test(raw)) return null;
  const [width, height] = raw.split('x').map(integerParam);
  return width && height ? { width, height } : null;
}

/** Optional metadata boolean, using Navidrome req.Bool's true tokens. */
export function optionalBool(raw: string | null): boolean | undefined {
  return raw === null
    ? undefined
    : ['true', 'on', '1'].includes(raw.toLowerCase());
}

/** Body-number policy: optional callers handle absence, never coerce strings. */
export function jsonIntegerParam(value: unknown): value is number {
  return jsonInteger(value);
}

export function intParam(
  params: URLSearchParams,
  name: string,
  fallback: number,
): number {
  const value = integerParam(params.get(name));
  return value !== null && value >= 0 ? value : fallback;
}

export function requiredParam(
  context: HatContext,
  name: string,
): string | Response {
  const value = context.state.params?.get(name);
  if (value === null || value === undefined || value === '') {
    return fail(context, 10, 'Required parameter is missing');
  }
  return value;
}

// Presence is distinct from content for search3's required empty sync query.
// Other required arguments retain requiredParam's nonempty contract.
export function presentParam(
  context: HatContext,
  name: string,
): string | Response {
  const params = context.state.params;
  return params?.has(name)
    ? params.get(name)!
    : fail(context, 10, 'Required parameter is missing');
}

export function safeIntParam(
  params: URLSearchParams,
  name: string,
  fallback: number,
): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = safeInteger(raw);
  return value !== null && value >= 0 ? value : fallback;
}

// These documented limits belong to the wire, never whole-catalog core calls.
export function boundedCountParam(
  params: URLSearchParams,
  name: string,
): number {
  return Math.min(500, safeIntParam(params, name, 10));
}

export function yearParam(
  context: HatContext,
  name: string,
): number | undefined | Response {
  const raw = context.state.params!.get(name);
  if (raw === null) return undefined;
  const value = safeInteger(raw);
  return raw.trim() !== '' && value !== null
    ? value
    : fail(context, 10, `${name} must be a finite safe integer year`);
}

export function hexDecode(hex: string): string {
  if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new Error('bad hex');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

// The hash supplies only the legacy preference, never identity or reverse lookup.
function preferredFolderId(id: string): number {
  return Number(BigInt(`0x${id.slice(0, 8)}`) & 0x7fffffffn);
}

export async function wireFolders(app: HatContext['app']) {
  const folders = await app.libraries.list();
  const ids = await app.hatData.integerIds(
    'folder',
    folders.map((f) => ({ id: f.id, preferred: preferredFolderId(f.id) })),
    0x7fffffff,
  );
  return folders.map((folder) => ({ ...folder, wireId: ids[folder.id] }));
}

// Resolve the wire int or a legacy storage hash. Only an omitted/empty
// parameter is unscoped; a supplied unknown folder is a protocol error.
export async function folderIdParam(
  context: HatContext,
): Promise<string | undefined | Response> {
  const raw = context.state.params!.get('musicFolderId');
  if (raw === null || raw === '') return undefined;
  // Full core IDs remain accepted, including the all-decimal 32-hex form.
  if (/^[a-fA-F0-9]{32}$/.test(raw)) {
    const folders = await context.app.libraries.list();
    return folders.find((folder) => folder.id === raw)?.id ?? notFound(context);
  }
  if (!/^\d+$/.test(raw)) return notFound(context);
  const n = Number(raw);
  const folders = await wireFolders(context.app);
  return folders.find((folder) => folder.wireId === n)?.id ?? notFound(context);
}
