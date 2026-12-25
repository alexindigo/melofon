import { type Log, scopedLog } from '../logging.ts';
import type { State } from '../state.ts';
import { hostPattern } from './manifest.ts';
import {
  abortable,
  publicAddress,
  resolveAddresses,
  unspecifiedAddress,
} from '../net-address.ts';
import { pinnedRequest, type Representation } from '../net-transport.ts';
import { createReleaseSet, releaseOrThrow } from '../releases.ts';

export function matchesHost(pattern: string, host: string): boolean {
  return pattern.startsWith('*.')
    ? host.endsWith(pattern.slice(1)) && host !== pattern.slice(2)
    : host === pattern;
}
export function intersectHosts(
  requested: string[],
  approved: string[],
): string[] {
  const result = new Set<string>();
  const subset = (a: string, b: string) =>
    a === b ||
    b.startsWith('*.') && (a.startsWith('*.')
        ? a.slice(2).endsWith(b.slice(1))
        : matchesHost(b, a));
  for (const a of requested.map(hostPattern)) {
    for (const b of approved.map(hostPattern)) {
      if (subset(a, b)) {
        result.add(a);
      } else if (subset(b, a)) result.add(b);
    }
  }
  return [...result].sort();
}
export async function parentGrant(hosts: string[]): Promise<string[]> {
  const all = await Deno.permissions.query({ name: 'net' });
  if (all.state === 'granted' && !all.partial) return hosts;
  const result: string[] = [];
  for (const host of hosts) {
    try {
      const status = await Deno.permissions.query({ name: 'net', host });
      if (status.state === 'granted' && !status.partial) result.push(host);
    } catch { /* A scope that cannot be delegated grants nothing. */ }
  }
  return result;
}
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
/**
 * One wait of `ms`. Starting it while it runs keeps the original expiry, so
 * everything done before stop() shares the same wait.
 */
export function createDeadline(ms: number, expire: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    start() {
      timer ??= setTimeout(expire, ms);
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
/** Connect errors raised before any server was reached. */
const PRE_CONNECT_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
  'ECONNREFUSED',
]);
export function preConnectFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && PRE_CONNECT_CODES.has(code);
}
/** What a request learned about each address: reached a server or not. */
export type AddressOutcomes = Map<string, 'reached' | 'unreachable'>;
/**
 * Addresses for one attempt, rotated to start after the last address used:
 * untried first, then those that reached a server, then unreachable ones.
 */
export function attemptAddresses(
  addresses: string[],
  outcomes: ReadonlyMap<string, 'reached' | 'unreachable'>,
  lastUsed?: string,
): string[] {
  const start = lastUsed === undefined ? 0 : addresses.indexOf(lastUsed) + 1;
  const rotated = addresses.map((_, i) =>
    addresses[(start + i) % addresses.length]
  );
  const rank = (address: string) => {
    const outcome = outcomes.get(address);
    return outcome === undefined ? 0 : outcome === 'reached' ? 1 : 2;
  };
  return rotated
    .map((address, i) => ({ address, i }))
    .sort((a, b) => rank(a.address) - rank(b.address) || a.i - b.i)
    .map(({ address }) => address);
}
/**
 * One attempt: an address that fails before connecting does not use up the
 * attempt; the next address is tried. Out of addresses, the last error wins.
 */
export async function requestFirstReachable<T>(
  addresses: string[],
  outcomes: AddressOutcomes,
  signal: AbortSignal,
  send: (address: string) => Promise<T>,
): Promise<T> {
  let last: unknown = new Error('No address to connect to');
  for (const address of addresses) {
    try {
      const result = await send(address);
      outcomes.set(address, 'reached');
      return result;
    } catch (error) {
      if (signal.aborted || !preConnectFailure(error)) {
        outcomes.set(address, 'reached');
        throw error;
      }
      outcomes.set(address, 'unreachable');
      last = error;
    }
  }
  throw last;
}
export interface NetworkAuthority {
  plugin: string;
  /** Operator-approved hosts; also the trust context for plugin requests. */
  hosts: string[];
  ratePerMinute: number;
  signal: AbortSignal;
}
export interface CoreNetworkAuthority {
  caller: string;
  /** Core owner policy, evaluated on every logical redirect URL. */
  hosts: (url: URL) => boolean;
  /** Hosts entered by the user, never hosts learned from fetched content. */
  trustedHosts: string[];
  ratePerMinute: number;
  signal: AbortSignal;
}
type Authority = NetworkAuthority | CoreNetworkAuthority;
type Limits = { timeoutMs: number; maxBytes: number };
type ExecuteLimits = Limits & {
  /**
   * What `timeoutMs` covers. `total`: everything, including the body.
   * `response`: the wait for the final response, including rate waits, DNS and
   * redirects; the body then has only its idle limit and size cap.
   */
  timeoutCovers: 'total' | 'response';
};
export interface BufferedResponse {
  response: Response;
  /** Final logical URL; it does not grant additional address authority. */
  url: string;
}
export interface ReplayableRequest {
  method: string;
  headers: Headers;
  body: Uint8Array<ArrayBuffer> | null;
}

/** Snapshot a body once, within the caller's whole-operation abort budget. */
export async function normalizeRequest(
  url: URL,
  init: RequestInit,
  signal: AbortSignal,
): Promise<ReplayableRequest> {
  signal.throwIfAborted();
  const input = new Request(url, { ...init, signal });
  const headers = new Headers(input.headers);
  if (!input.body) return { method: input.method, headers, body: null };
  const reader = input.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (part.done) break;
      const bytes = new Uint8Array(part.value);
      chunks.push(bytes);
      length += bytes.length;
    }
  } finally {
    try {
      await abortable(reader.cancel(), signal);
    } catch {
      // Preserve the read/abort failure; cancellation may itself fail.
    } finally {
      reader.releaseLock();
    }
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return { method: input.method, headers, body };
}

/** Evolve the current state, never restoring credentials from the original init. */
export function redirectRequest(
  current: ReplayableRequest,
  status: number,
  from: URL,
  to: URL,
): ReplayableRequest {
  const next = { ...current, headers: new Headers(current.headers) };
  if (
    (status === 301 || status === 302) && current.method === 'POST' ||
    status === 303 && !['GET', 'HEAD'].includes(current.method)
  ) {
    next.method = 'GET';
    next.body = null;
    for (
      const header of [
        'content-encoding',
        'content-language',
        'content-location',
        'content-type',
        'content-length',
        'transfer-encoding',
      ]
    ) next.headers.delete(header);
  }
  if (from.origin !== to.origin) {
    for (
      const header of [
        'authorization',
        'proxy-authorization',
        'cookie',
        'host',
      ]
    ) next.headers.delete(header);
  }
  return next;
}

export interface StreamLimits {
  /** Whole open budget, including rate waits, DNS and all redirect headers. */
  openTimeoutMs: number;
  /** Pending body-read budget; downstream backpressure is not upstream idleness. */
  idleTimeoutMs: number;
}
export interface OwnedResponse {
  response: Response;
  representation: Representation;
  /** Final logical URL, not a fixture endpoint or a newly trusted address. */
  url: string;
  /** Idempotent; also releases an unread body or a pending read. */
  close(): Promise<void>;
}

async function ownResponse(
  response: Response,
  representation: Representation,
  url: string,
  signal: AbortSignal,
  arm: () => void,
  disarm: () => void,
  release: () => Promise<void>,
): Promise<OwnedResponse> {
  const reader = response.body?.getReader();
  if (!reader) {
    await release();
    return { response, representation, url, close: () => Promise.resolve() };
  }
  const releases = createReleaseSet();
  releases.add('response reader', () => reader.releaseLock());
  releases.add('response transport', release, 1);
  let output: ReadableStreamDefaultController<Uint8Array>;
  let finished = false;
  let closing: Promise<void> | undefined;
  const finish = () => {
    if (closing) return closing;
    finished = true;
    disarm();
    signal.removeEventListener('abort', abort);
    closing = (async () => {
      try {
        await reader.cancel();
      } catch {
        /* Preserve the original body failure. */
      } finally {
        await releaseOrThrow(releases, 'Response release failed');
      }
    })();
    return closing;
  };
  const abort = () => {
    if (finished) return;
    output.error(signal.reason);
    void finish();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    },
    async pull(controller) {
      if (finished) return;
      try {
        arm();
        const part = await abortable(reader.read(), signal);
        disarm();
        if (finished) return;
        if (part.done) {
          controller.close();
          await finish();
        } else controller.enqueue(part.value);
      } catch (error) {
        if (!finished) controller.error(error);
        await finish();
      }
    },
    cancel: finish,
  }, { highWaterMark: 0 });
  return {
    response: new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    representation,
    url,
    close() {
      if (!finished) {
        output.error(new DOMException('Response stream closed', 'AbortError'));
      }
      return finish();
    },
  };
}
export function createLookupNetwork(options: {
  version?: string;
  log?: Log;
  state?: Pick<State, 'declare' | 'getTyped'>;
  /** Test-only origin mapping; original authority is always checked first. */
  fixtures?: Record<string, string>;
  /** Test-only DNS answers; connections are still pinned to checked addresses. */
  resolve?: (host: string) => Promise<string[]>;
  /** Test-only trust anchor; verification and hostname checks stay enabled. */
  ca?: string;
  /** Test-only transport wrapper; address/authority checks still precede it. */
  request?: typeof pinnedRequest;
} = {}) {
  const log = options.log ?? scopedLog('lookups');
  const next = new Map<string, number>();
  options.state?.declare('net.maxRedirects', {
    type: 'integer',
    default: 5,
    minimum: 0,
    maximum: 20,
  });
  const streamDeclarations = {
    streamOpenTimeoutSeconds: {
      type: 'number',
      default: 10,
      minimum: 0.001,
      maximum: 600,
    },
    streamBodyIdleSeconds: {
      type: 'number',
      default: 10,
      minimum: 0.001,
      maximum: 600,
    },
    streamBufferBytes: {
      type: 'integer',
      default: 65536,
      minimum: 1,
      maximum: 1048576,
    },
  };
  for (const [key, schema] of Object.entries(streamDeclarations)) {
    options.state?.declare(`net.${key}`, schema);
  }
  const declarations = {
    requestTimeoutSeconds: {
      type: 'number',
      default: 10,
      minimum: 0.001,
      maximum: 600,
    },
    bodyIdleSeconds: {
      type: 'number',
      default: 10,
      minimum: 0.001,
      maximum: 600,
    },
    requestAttempts: {
      type: 'integer',
      default: 2,
      minimum: 1,
      maximum: 10,
    },
  };
  for (const [key, schema] of Object.entries(declarations)) {
    options.state?.declare(`lookups.${key}`, schema);
  }
  const settings = async () => {
    const read = async (key: keyof typeof declarations) =>
      Number(
        await options.state?.getTyped(`lookups.${key}`) ??
          declarations[key].default,
      );
    return {
      responseMs: await read('requestTimeoutSeconds') * 1000,
      idleMs: await read('bodyIdleSeconds') * 1000,
      attempts: await read('requestAttempts'),
    };
  };
  async function execute(
    authority: Authority,
    input: string,
    init: RequestInit,
    limits: ExecuteLimits,
    destination?: string,
    stream?: { idleMs: number; bufferBytes: number },
  ): Promise<BufferedResponse & { size: number; lease?: OwnedResponse }> {
    const caller = 'caller' in authority ? authority.caller : authority.plugin;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      authority.signal,
      ...(init.signal ? [init.signal] : []),
      controller.signal,
    ]);
    const deadline = createDeadline(
      limits.timeoutMs,
      () =>
        controller.abort(
          new Error(
            stream ? 'Stream open timed out' : 'Lookup request timed out',
          ),
        ),
    );
    deadline.start();
    try {
      let url = new URL(input);
      let requestState: ReplayableRequest | undefined;
      const initialHost = url.hostname;
      const trustedHosts = 'caller' in authority
        ? authority.trustedHosts
        : authority.hosts;
      const budget = stream
        ? { responseMs: limits.timeoutMs, idleMs: stream.idleMs, attempts: 1 }
        : await settings();
      const maxRedirects = Number(
        await options.state?.getTyped('net.maxRedirects') ?? 5,
      );
      for (let redirects = 0; redirects <= maxRedirects; redirects++) {
        const host = url.hostname;
        // Per hop: which resolved addresses reached a server, and where the
        // previous attempt connected, so a retry moves on to the next one.
        const outcomes: AddressOutcomes = new Map();
        let lastAddress: string | undefined;
        for (let attempt = 1; attempt <= budget.attempts; attempt++) {
          let status: string | number = 'error';
          const request = new AbortController();
          const requestSignal = AbortSignal.any([signal, request.signal]);
          let phaseTimer: ReturnType<typeof setTimeout> | undefined;
          const arm = (ms: number, phase: string) => {
            clearTimeout(phaseTimer);
            phaseTimer = setTimeout(
              () => request.abort(new Error(`Lookup ${phase} timed out`)),
              ms,
            );
          };
          let transportFailure = false;
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          let transport: Awaited<ReturnType<typeof pinnedRequest>> | undefined;
          let file: Deno.FsFile | undefined;
          let partial: string | undefined;
          let transferred = false;
          let failure: { error: unknown } | undefined;
          const releases = createReleaseSet();
          const release = async (prior?: { error: unknown }) => {
            clearTimeout(phaseTimer);
            request.abort();
            try {
              await reader?.cancel();
            } catch {
              // The original fetch/read failure (or abort reason) owns the
              // outcome; an already-errored stream cannot be cancelled again.
            }
            try {
              await releaseOrThrow(releases, 'Network transfer release failed');
            } catch (error) {
              if (prior) {
                throw new AggregateError(
                  [prior.error, error],
                  'Network transfer release failed',
                );
              }
              throw error;
            } finally {
              log.event('lookup_request', { plugin: caller, host, status });
            }
          };
          try {
            // Waits afresh only when a response had already begun.
            deadline.start();
            signal.throwIfAborted();
            if (
              !['http:', 'https:'].includes(url.protocol) || url.username ||
              url.password || !(typeof authority.hosts === 'function'
                ? authority.hosts(url)
                : authority.hosts.some((p) =>
                  matchesHost(p, host)
                ))
            ) throw new Error(`Host not granted: ${host}`);
            const current = requestState ??= await normalizeRequest(
              url,
              init,
              signal,
            );
            const start = Math.max(
              Date.now(),
              next.get(caller) ?? 0,
            );
            next.set(
              caller,
              start + 60000 / authority.ratePerMinute,
            );
            // Every attempt/hop reserves a slot. Rate waits are bounded by the
            // caller/job budget, not by the time allowed for a server response.
            await delay(start - Date.now(), signal);
            signal.throwIfAborted();
            const endpoint = options.fixtures?.[host];
            const target = endpoint
              ? new URL(`${url.pathname}${url.search}`, endpoint)
              : url;
            const headers = new Headers(current.headers);
            headers.set(
              'user-agent',
              `Melofon/${
                options.version ?? '0.1.0'
              } (+https://github.com/alexindigo/melofon)`,
            );
            arm(budget.responseMs, 'response');
            transportFailure = true;
            const addresses = await abortable(
              (options.resolve ?? resolveAddresses)(target.hostname),
              requestSignal,
            );
            transportFailure = false;
            // Redirects do not extend the user's trust to a new host. Trust
            // belongs to the original context, not to an address's DNS answer.
            const trusted = trustedHosts.some((pattern) =>
              matchesHost(pattern, host)
            ) &&
              (redirects === 0 || host === initialHost);
            if (
              !addresses.length ||
              addresses.some(unspecifiedAddress) ||
              !trusted && !endpoint &&
                addresses.some((address) => !publicAddress(address))
            ) {
              throw new Error(
                `Private or non-public destination refused: ${host}`,
              );
            }
            signal.throwIfAborted();
            transportFailure = true;
            transport = await requestFirstReachable(
              attemptAddresses(addresses, outcomes, lastAddress),
              outcomes,
              requestSignal,
              (address) => {
                lastAddress = address;
                return (options.request ?? pinnedRequest)(
                  target,
                  address,
                  {
                    ...init,
                    method: current.method,
                    body: current.body,
                    headers,
                  },
                  requestSignal,
                  options.ca,
                  stream?.bufferBytes,
                );
              },
            );
            const ownedTransport = transport;
            releases.add('transport', () => ownedTransport.close(), 3);
            const response = transport.response;
            transportFailure = false;
            clearTimeout(phaseTimer);
            status = response.status;
            if (
              [301, 302, 303, 307, 308].includes(response.status) &&
              response.headers.has('location')
            ) {
              await response.body?.cancel();
              const target = new URL(response.headers.get('location')!, url);
              requestState = redirectRequest(
                current,
                response.status,
                url,
                target,
              );
              url = target;
              break;
            }
            if (limits.timeoutCovers === 'response') deadline.stop();
            if (stream) {
              signal.throwIfAborted();
              const lease = await ownResponse(
                response,
                transport.representation,
                url.href,
                requestSignal,
                () => arm(stream.idleMs, 'body idle'),
                () => clearTimeout(phaseTimer),
                release,
              );
              transferred = true;
              return {
                response: lease.response,
                url: lease.url,
                size: 0,
                lease,
              };
            }
            reader = response.body?.getReader();
            if (reader) {
              const ownedReader = reader;
              releases.add('reader lock', () => ownedReader.releaseLock());
            }
            const chunks: Uint8Array[] = [];
            let length = 0;
            if (
              Number(response.headers.get('content-length')) > limits.maxBytes
            ) {
              throw new Error('Lookup response exceeds size cap');
            }
            if (destination) {
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              partial = `${destination}.${crypto.randomUUID()}.part`;
              file = await Deno.open(partial, { createNew: true, write: true });
              releases.add('partial file', () => file?.close(), 1);
              releases.add('partial path', async () => {
                if (partial) await Deno.remove(partial);
              }, 2);
            }
            while (reader) {
              arm(budget.idleMs, 'body idle');
              transportFailure = true;
              const part = await reader.read();
              transportFailure = false;
              clearTimeout(phaseTimer);
              if (part.done) break;
              length += part.value.length;
              if (length > limits.maxBytes) {
                throw new Error('Lookup response exceeds size cap');
              }
              if (file) {
                let offset = 0;
                while (offset < part.value.length) {
                  signal.throwIfAborted();
                  offset += await file.write(part.value.subarray(offset));
                }
              } else chunks.push(part.value);
            }
            signal.throwIfAborted();
            if (file) {
              file.close();
              file = undefined;
              await Deno.rename(partial!, destination!);
              partial = undefined;
              return {
                response: new Response(null, {
                  status: response.status,
                  headers: response.headers,
                }),
                size: length,
                url: url.href,
              };
            }
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.length;
            }
            return {
              response: new Response(
                [204, 205, 304].includes(response.status) ? null : bytes,
                {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers,
                },
              ),
              size: length,
              url: url.href,
            };
          } catch (error) {
            failure = {
              error: signal.aborted
                ? signal.reason
                : request.signal.aborted
                ? request.signal.reason
                : error,
            };
            // Caller cancellation/revocation is never retried. HTTP status,
            // grants, redirect policy and size caps are not transport failures.
            signal.throwIfAborted();
            if (!transportFailure || attempt === budget.attempts) {
              throw request.signal.aborted ? request.signal.reason : error;
            }
          } finally {
            if (!transferred) await release(failure);
          }
        }
      }
      throw new Error('Too many lookup redirects');
    } finally {
      deadline.stop();
    }
  }
  async function fetchResult(
    authority: Authority,
    input: string,
    init: RequestInit = {},
    limits: Limits,
  ): Promise<BufferedResponse> {
    const { response, url } = await execute(authority, input, init, {
      ...limits,
      timeoutCovers: 'total',
    });
    return { response, url };
  }
  return {
    fetchResult,
    /** Core-only streaming lease. Published body failures are never retried. */
    async stream(
      authority: CoreNetworkAuthority,
      input: string,
      init: RequestInit = {},
      limits?: StreamLimits,
    ): Promise<OwnedResponse> {
      const read = async (key: keyof typeof streamDeclarations) =>
        Number(
          await options.state?.getTyped(`net.${key}`) ??
            streamDeclarations[key].default,
        );
      const openMs = limits?.openTimeoutMs ??
        await read('streamOpenTimeoutSeconds') * 1000;
      const idleMs = limits?.idleTimeoutMs ??
        await read('streamBodyIdleSeconds') * 1000;
      const bufferBytes = await read('streamBufferBytes');
      if (
        ![openMs, idleMs].every((value) => Number.isFinite(value) && value > 0)
      ) {
        throw new Error('Stream timeouts must be positive and finite');
      }
      const result = await execute(
        authority,
        input,
        init,
        {
          timeoutMs: openMs,
          maxBytes: Infinity,
          timeoutCovers: 'response',
        },
        undefined,
        { idleMs, bufferBytes },
      );
      return result.lease!;
    },
    async fetch(
      authority: Authority,
      input: string,
      init: RequestInit = {},
      limits: Limits,
    ): Promise<Response> {
      return (await fetchResult(authority, input, init, limits)).response;
    },
    /**
     * `timeoutMs` bounds the wait for the response, not the transfer: a body
     * that keeps arriving may take as long as it needs.
     */
    async toFile(
      authority: Authority,
      input: string,
      destination: string,
      limits: Limits,
    ): Promise<{ size: number; contentType: string | null }> {
      const { response, size } = await execute(
        authority,
        input,
        {},
        { ...limits, timeoutCovers: 'response' },
        destination,
      );
      return { size, contentType: response.headers.get('content-type') };
    },
  };
}
export const createNetwork = createLookupNetwork;
export type LookupNetwork = ReturnType<typeof createLookupNetwork>;
