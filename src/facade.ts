// src/facade.ts — one HTTP entry point over core + N layers. The grammar:
//   1. /_<name>/… → that layer, prefix stripped, then mount rules below.
//      /_/ = no layer = core's own tree (core/, never globbed, named by core).
//   2. Each layer's mounts: a path that is a mount's prefix or prefix/… is
//      claimed by that mount and the app sees the path relative to it
//      (/rest/ping → /ping; /restping is NOT the /rest mount). A path no
//      prefix is claimed by any candidate falls back to direct mount lookups.
//   3. Lookup across candidates: one hit → that app; several → first whose
//      manifest headers match; none → bare 404 from core.
// A layer's routes are 100% the layer's responsibility — core never lends,
// pins, or backstops a route for any layer, and has no opinion on /_status
// (pathfinder's per-hat Layer 0, in that hat's own format).
// Candidates are filtered by the bind this facade serves (src/binds.ts): the
// default listen (no listenPort, or listenPort === defaultPort) serves
// unported layers only; an extra bind serves the layers whose claimed ports
// map to it after MELOFON_LISTEN_<layer> / MELOFON_LISTEN_REPLACE_<claimed>.
// `info` (Deno.serve's second handler argument, carrying remoteAddr) must be
// forwarded into every app call, or pathfinder's Layer 0 loopback guard sees
// no peer and fails closed.
//
// MELOFON_DEBUG_LOG_REQUEST: a three-event trace per request (diagnosing
// stream-vs-browse stalls — see plans/diag-request-trace). `accept` at
// facade entry, `headers` when the handler returns a Response (waitMs),
// `done` when Deno.serve's info.completed settles (bodyMs; skipped when the
// caller fakes info without completed — tests). Credentials (u/p/t/s/apiKey)
// are always redacted. Compact by default: the full header dump stays
// behind MELOFON_DEBUG_LOG_HEADERS and rides the accept line.
import type { PathfinderApp } from '@pathfinder/pathfinder';
import type { Layer, Mount } from './layers.ts';
import { createPortMapping, type PortMapping } from './binds.ts';
import { type Log, scopedLog } from './logging.ts';
import type { PublicAddress } from './public-address.ts';

/** Wildcards do not opt API callers into HTML. Prefer explicit HTML on ties. */
export function acceptsHtml(request: Pick<Request, 'headers'>): boolean {
  let html = 0;
  let json = 0;
  for (const range of (request.headers.get('accept') ?? '').split(',')) {
    const [type, ...parameters] = range.toLowerCase().split(';');
    const media = type.trim();
    if (media !== 'text/html' && media !== 'application/json') continue;
    const quality = parameters.find((parameter) => /^\s*q\s*=/.test(parameter));
    const value = quality?.slice(quality.indexOf('=') + 1).trim();
    const q = value === undefined
      ? 1
      : /^(?:0?(?:\.\d{1,3})?|1(?:\.0{0,3})?)$/.test(value)
      ? Number(value)
      : 0;
    if (media === 'text/html') html = Math.max(html, q);
    else json = Math.max(json, q);
  }
  return html > 0 && html >= json;
}

function headersMatch(request: Request, layer: Layer): boolean {
  return layer.headers.length > 0 &&
    layer.headers.every((h) =>
      request.headers.get(h.name)?.includes(h.includes) ?? false
    );
}

// The mount a path belongs to, plus the path relative to it. Prefix claim
// first (/rest/ping → /ping); a bare remainder no prefix matches falls back
// to a lookup in each mount app, so /_opensubsonic/ping works too.
function claims(mount: Mount, path: string): boolean {
  return mount.prefix !== '' &&
    (path === mount.prefix || path.startsWith(`${mount.prefix}/`));
}

function layerDispatch(
  layer: Layer,
  method: string,
  path: string,
  claimedOnly = false,
  viaAlias = false,
): { app: PathfinderApp; path: string } | null {
  for (const mount of layer.mounts) {
    if (claims(mount, path)) {
      return { app: mount.app, path: path.slice(mount.prefix.length) || '/' };
    }
  }
  if (claimedOnly) return null;
  for (const mount of layer.mounts) {
    const result = mount.app.lookup(method, path);
    if (result.kind !== 'match') continue;
    // Unclaimed routes can opt into one ingress through Pathfinder route metadata.
    const route = (result.data as { meta?: { hatRoute?: string } })?.meta
      ?.hatRoute;
    if (route === 'alias' && !viaAlias || route === 'direct' && viaAlias) {
      continue;
    }
    return { app: mount.app, path };
  }
  return null;
}

// A routing view, never a new Request: cloning loses the incoming transport's
// upgrade association. Forward all other properties/methods to the original
// receiver, preserving body, signal and WebSocket transport for EVERY mount.
// The facade still owns the original URL (including for completion tracing).
function repath(request: Request, path: string): Request {
  const url = new URL(request.url);
  if (url.pathname === path) return request;
  url.pathname = path;
  return new Proxy(request, {
    get(target, property) {
      if (property === 'url') return url.href;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

interface TraceInfo {
  remoteAddr?: { hostname?: string };
  completed?: Promise<void>;
}

// Presence only: forwarding metadata can remove local privilege, never grant it.
function hasForwardedHeaders(request: Request): boolean {
  return [
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-real-ip',
    'forwarded',
  ].some((name) => request.headers.has(name));
}

export function facade(
  coreApp: PathfinderApp,
  layers: Layer[] | (() => Layer[]),
  opts: {
    listenPort?: number;
    defaultPort?: number;
    env?: Record<string, string>;
    mapping?: PortMapping;
    debugLogRequests?: boolean;
    debugLogHeaders?: boolean;
    log?: Log;
    setupMode?: boolean;
    publicAddress?: Pick<PublicAddress, 'prefix'>;
  } = {},
): (request: Request, info?: unknown) => Promise<Response> {
  const mapping = opts.mapping ?? createPortMapping(opts.env ?? {});
  // The `/` hello answers on the default listen only; on an extra bind `/`
  // belongs to the bind's hats (the owntone hat serves no Vue → 404).
  const isDefaultListen = opts.listenPort === undefined ||
    opts.listenPort === opts.defaultPort;
  let nextReqId = 0;
  let inflight = 0;
  const log = opts.log ?? scopedLog('facade');
  return async (request: Request, info?: unknown): Promise<Response> => {
    const current = typeof layers === 'function' ? layers() : layers;
    const candidates = current.filter((layer) =>
      isDefaultListen
        ? layer.ports.length === 0
        : mapping.actual(layer).includes(opts.listenPort!)
    );
    const debug = opts.debugLogRequests === true;
    const url = new URL(request.url);
    let path = url.pathname;
    let reqId = 0;
    const started = performance.now();
    if (debug) {
      reqId = ++nextReqId;
      inflight++;
      const peer = (info as TraceInfo | undefined)?.remoteAddr?.hostname ??
        '?';
      log.event('http_accept', {
        request,
        req: reqId,
        inflight,
        peer,
        traceHeaders: opts.debugLogHeaders === true,
      });
    }

    // Wraps each dispatch branch: with debug off it is the identity.
    const respond = (res: Promise<Response>): Promise<Response> => {
      if (!debug) return res;
      return res.then((response) => {
        const waitMs = Math.round(performance.now() - started);
        log.event('http_headers', {
          request,
          req: reqId,
          inflight,
          status: response.status,
          waitMs,
        });
        const completed = (info as TraceInfo | undefined)?.completed;
        if (completed === undefined) {
          // Tests calling the facade without Deno.serve's info: no `done`.
          inflight--;
        } else {
          const done = (aborted: boolean) => {
            inflight--;
            const bodyMs = Math.round(
              performance.now() - started - waitMs,
            );
            log.event('http_done', {
              request,
              req: reqId,
              inflight,
              bodyMs,
              aborted,
            });
          };
          void completed.then(
            () => done(false),
            () => done(true), // client disconnected mid-body
          );
        }
        return response;
      });
    };

    // Only the default listen moves. Like Navidrome's BasePath mounts and
    // root redirect (server/server.go:50-55,224-232), every downstream router
    // sees its usual namespace. Keep root health, like Navidrome's /ping
    // (server/server.go:177). Match a segment boundary and strip exactly once.
    const prefix = isDefaultListen
      ? await opts.publicAddress?.prefix() ?? ''
      : '';
    if (prefix) {
      if (
        path === prefix &&
        (request.method === 'GET' || request.method === 'HEAD')
      ) {
        return respond(Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: `${prefix}/${url.search}` },
          }),
        ));
      }
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        path = path.slice(prefix.length) || '/';
      } else if (path === '/' && request.method === 'GET') {
        return respond(Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: `${prefix}/` },
          }),
        ));
      } else if (path !== '/_/health') {
        return respond(Promise.resolve(
          Response.json({ detail: 'Not Found' }, { status: 404 }),
        ));
      }
    }

    // Every core/hat dispatch crosses this boundary AFTER mount/alias stripping.
    // Pathfinder's inherited Layer 0 status tree also grants loopback privilege;
    // extend its fail-closed disqualifier without changing the transport info.
    const dispatch = (app: PathfinderApp, path: string): Promise<Response> => {
      if (
        (path === '/_status' || path.startsWith('/_status/')) &&
        hasForwardedHeaders(request)
      ) {
        return Promise.resolve(
          Response.json({ detail: 'Not Found' }, { status: 404 }),
        );
      }
      return app(repath(request, path), info);
    };

    if (isDefaultListen && path === '/' && opts.setupMode) {
      const headers = { vary: 'Accept', 'cache-control': 'no-store' };
      const response = request.method === 'GET' && acceptsHtml(request)
        ? new Response(null, {
          status: 302,
          headers: { ...headers, location: `${prefix}/setup` },
        })
        : Response.json({ detail: 'Not Found' }, { status: 404, headers });
      return respond(Promise.resolve(response));
    }

    // /_/ — the "no layer" prefix: core's own tree.
    if (path === '/_' || path.startsWith('/_/')) {
      const rest = path.slice(2) || '/';
      const peer = (info as TraceInfo | undefined)?.remoteAddr?.hostname;
      if (
        rest !== '/health' && rest !== '/_status' &&
        (!isLoopback(peer) || hasForwardedHeaders(request))
      ) {
        return respond(
          Promise.resolve(
            Response.json({ detail: 'Not Found' }, { status: 404 }),
          ),
        );
      }
      return await respond(dispatch(coreApp, rest));
    }

    // Force prefix: /_<name> strip → that layer, then mount rules.
    for (const layer of candidates) {
      const prefix = `/_${layer.name}`;
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        const rest = path.slice(prefix.length) || '/';
        const target = layerDispatch(layer, request.method, rest, false, true);
        if (target !== null) {
          return await respond(
            dispatch(target.app, target.path),
          );
        }
        return respond(
          Promise.resolve(
            Response.json({ detail: 'Not Found' }, { status: 404 }),
          ),
        );
      }
    }

    // A claimed namespace belongs only to its claiming hats, even when an
    // unrelated mount's positional route could match the original bare path.
    // Keep bare aliases/root mounts unchanged when no candidate claims it.
    const claimedOnly = candidates.some((layer) =>
      layer.mounts.some((mount) => claims(mount, path))
    );
    const hits: { layer: Layer; app: PathfinderApp; path: string }[] = [];
    for (const layer of candidates) {
      const target = layerDispatch(layer, request.method, path, claimedOnly);
      if (target !== null) hits.push({ layer, ...target });
    }
    if (hits.length === 1) {
      return await respond(
        dispatch(hits[0].app, hits[0].path),
      );
    }
    if (hits.length > 1) {
      const match = hits.find((h) => headersMatch(request, h.layer));
      if (match) {
        return await respond(dispatch(match.app, match.path));
      }
    }
    // Keep protocol clients' unauthenticated reachability probe on the default
    // listen when no hat handles the root.
    if (
      hits.length === 0 && isDefaultListen && path === '/' && !opts.setupMode &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      return respond(Promise.resolve(
        new Response(
          request.method === 'HEAD' ? null : 'Hello World!\n',
          { headers: { 'content-type': 'text/plain; charset=utf-8' } },
        ),
      ));
    }
    return respond(
      Promise.resolve(Response.json({ detail: 'Not Found' }, { status: 404 })),
    );
  };
}

function isLoopback(peer: string | undefined): boolean {
  if (peer === '::1') return true;
  peer = peer?.replace(/^::ffff:/i, '');
  if (!peer || !/^127(?:\.\d{1,3}){3}$/.test(peer)) return false;
  return peer.split('.').every((part) => Number(part) <= 255);
}
