// src/boots/raop-ffi.ts — the RAOP FFI transport: OwnTone's RAOP C loaded
// IN-PROCESS via Deno.dlopen (helper/raop/libmelofon_raop.so — same class as
// DuckDB / node-av loading as addons; no helper binary, no process spawn,
// users never compile). This module is the only file that touches
// Deno.dlopen. The C API is flat and callback-free (helper/raop/ffi.h):
// commands in, events drained by raop_poll — no UnsafeCallback hazard.
//
// Library resolution order: MELOFON_RAOP_LIB → the repo's helper/raop build
// → /usr/lib/melofon/ (packaging). A missing or unloadable library is a loud
// error at boot creation — never a half-spawned thing at play time.
//
// Transitional device-oriented path, retained until boot adoption: one master
// stream, many devices. The additive createFfiStream port below has one native
// PCM/pacer owner with immutable attachments and no receiver-writer election.
// Explicit streams are independent. Compatibility masters match
// per stream+quality+encrypt, so N selected outputs share OwnTone's synced
// multi-speaker model. The boot pumps PCM per output; this module designates
// the first writer as THE FEED and silently accepts-and-drops the other
// handles' writes (their decode is wasted CPU, the wire stays sane). When
// the feed's handle closes, the next writer takes over — but only after the
// close PROVES native cleanup: a failed free keeps the token, so no bytes
// are optimistically routed through a broken native state (plan
// atv3-session-recycle).
import type {
  AirplayAppendError,
  AirplayAppendResult,
  AirplayAppendStatus,
  AirplayCancelResult,
  AirplayCompletionKey,
  AirplayCompletionResult,
  AirplayControl,
  AirplayCredentials,
  AirplayDriver,
  AirplayInput,
  AirplayMarkerResult,
  AirplayProfile,
  AirplayProgressSnapshot,
  AirplaySourceCancelResult,
  AirplaySourceCutoff,
  AirplayTimelineStream,
  AirplayTransport,
  HelperEventFn,
  PairingCredentialConsumer,
} from './airplay-profile.ts';
import { appLogger, type EventFacts, type Log, scopedLog } from '../logging.ts';
import { createOperationScope } from '../operations.ts';
import { createReleaseSet, releaseOrThrow } from '../releases.ts';
import type { QueueClock } from '../lookups/queue.ts';

const START_PARAMETERS = [
  'pointer',
  'buffer',
  'i32',
  'buffer',
  'i32',
  'i32',
  'i32',
  'u32',
  'u32',
  'u16',
  'i32',
  'i32',
  'buffer',
  'buffer',
  'i32',
  'buffer',
  'usize',
  'buffer',
  'usize',
] as const;

const SYMBOLS = {
  raop_log_consumer: { parameters: ['i32'], result: 'i32' },
  raop_log_poll: { parameters: ['buffer', 'usize'], result: 'i32' },
  raop_new: { parameters: [], result: 'pointer' },
  raop_stream_new: { parameters: [], result: 'pointer' },
  raop_stream_metadata: {
    parameters: ['pointer', 'buffer', 'buffer', 'u32', 'u32'],
    result: 'i32',
    nonblocking: true,
  },
  raop_stream_id: { parameters: ['pointer'], result: 'u64' },
  raop_stream_epoch: { parameters: ['pointer'], result: 'u64' },
  raop_stream_append: {
    parameters: ['pointer', 'u64', 'u64', 'buffer', 'usize', 'buffer'],
    result: 'i32',
  },
  raop_stream_cancel: { parameters: ['pointer', 'u64'], result: 'i32' },
  raop_stream_append_source: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'buffer', 'usize', 'buffer'],
    result: 'i32',
  },
  raop_stream_seal: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_end: {
    parameters: ['pointer', 'u64', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_drained: { parameters: ['pointer', 'u64'], result: 'i32' },
  raop_stream_timeline_metadata: {
    parameters: [
      'pointer',
      'u64',
      'u64',
      'u64',
      'u64',
      'u64',
      'buffer',
      'buffer',
    ],
    result: 'i32',
  },
  raop_stream_compatibility_silence: {
    parameters: ['pointer', 'u64', 'u64'],
    result: 'i32',
  },
  raop_stream_source: {
    parameters: ['pointer', 'u64', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_range: {
    parameters: ['pointer', 'u64', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_progress: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'buffer'],
    result: 'i32',
    nonblocking: true,
  },
  raop_stream_completion_poll: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'buffer'],
    result: 'i32',
    nonblocking: true,
  },
  raop_stream_completion_attachment: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_completion_revise: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'u64', 'buffer', 'usize'],
    result: 'i32',
  },
  raop_stream_completion_ack: {
    parameters: ['pointer', 'u64', 'u64', 'u64', 'u64'],
    result: 'i32',
  },
  raop_stream_close_input: { parameters: ['pointer'], result: 'i32' },
  raop_stream_cancel_v2: {
    parameters: ['pointer', 'u64', 'buffer', 'usize'],
    result: 'i32',
  },
  raop_stream_cancel_source: {
    parameters: ['pointer', 'u64', 'u64', 'buffer', 'usize'],
    result: 'i32',
  },
  raop_stream_cancel_source_poll: {
    parameters: ['pointer', 'u64', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_cancel_poll: {
    parameters: ['pointer', 'u64', 'buffer'],
    result: 'i32',
  },
  raop_stream_cancel_ack: { parameters: ['pointer', 'u64'], result: 'i32' },
  raop_stream_attach: { parameters: ['pointer'], result: 'pointer' },
  raop_attachment_id: { parameters: ['pointer'], result: 'u64' },
  raop_stream_write: {
    parameters: ['pointer', 'buffer', 'usize'],
    result: 'i32',
  },
  raop_stream_reset: {
    parameters: ['pointer'],
    result: 'i32',
    nonblocking: true,
  },
  raop_stream_free: {
    parameters: ['pointer'],
    result: 'i32',
    nonblocking: true,
  },
  raop_start_v2: {
    parameters: START_PARAMETERS,
    result: 'i32',
  },
  raop_start_v3: {
    parameters: [...START_PARAMETERS, 'buffer', 'i32', 'buffer', 'usize'],
    result: 'i32',
  },
  raop_probe_v2: {
    parameters: START_PARAMETERS,
    result: 'i32',
  },
  raop_write: { parameters: ['pointer', 'buffer', 'usize'], result: 'i32' },
  raop_volume: { parameters: ['pointer', 'i32'], result: 'i32' },
  raop_flush: { parameters: ['pointer'], result: 'i32' },
  raop_teardown: { parameters: ['pointer'], result: 'i32' },
  raop_pin: { parameters: ['pointer', 'buffer'], result: 'i32' },
  raop_poll: { parameters: ['pointer', 'buffer', 'usize'], result: 'i32' },
  raop_credential_poll: {
    parameters: ['pointer', 'buffer', 'buffer', 'usize'],
    result: 'i32',
  },
  raop_credential_ack: { parameters: ['pointer', 'u64'], result: 'i32' },
  // -1 = the native free could not be queued; the handle is leaked by design
  // and close() must report failure, not retirement success (ffi.h).
  raop_free: { parameters: ['pointer'], result: 'i32', nonblocking: true },
} as const;

type RaopLibrary = Deno.DynamicLibrary<typeof SYMBOLS>;

const REPO_LIB_PATH = decodeURIComponent(
  new URL('../../helper/raop/libmelofon_raop.so', import.meta.url).pathname,
);
const SYSTEM_LIB_PATH = '/usr/lib/melofon/libmelofon_raop.so';

function resolveLibPath(): string {
  const env = Deno.env.get('MELOFON_RAOP_LIB')?.trim();
  if (env) return env;
  for (const path of [REPO_LIB_PATH, SYSTEM_LIB_PATH]) {
    try {
      Deno.statSync(path);
      return path;
    } catch { /* try the next */ }
  }
  throw new Error(
    'RAOP library not found — build it with: make -C helper/raop ' +
      `(or set MELOFON_RAOP_LIB; tried ${REPO_LIB_PATH}, ${SYSTEM_LIB_PATH})`,
  );
}

let loaded: RaopLibrary | undefined;
let logDrain: (() => void) | undefined;
const nativeLogClock: QueueClock = {
  now: () => Date.now(),
  schedule(run, delayMs) {
    const timer = setTimeout(run, delayMs);
    Deno.unrefTimer(timer);
    return () => clearTimeout(timer);
  },
};
let logClock = nativeLogClock;
let logDrainMs: number | undefined;
const logBuffer = new Uint8Array(32768);
let diagnosticLog: Log = scopedLog('raop-native');
let activeHandles = 0;
let activeStreams = 0;
function startLogDrain(): void {
  const delayMs = activeHandles || activeStreams ? 25 : 1000;
  if (logDrain !== undefined && logDrainMs === delayMs) return;
  logDrain?.();
  logDrainMs = delayMs;
  logDrain = logClock.schedule(() => {
    logDrain = undefined;
    drainLogs();
    startLogDrain();
  }, delayMs);
}
function drainLogs(): void {
  if (!loaded) return;
  for (let i = 0; i < 512; i++) {
    const n = loaded.symbols.raop_log_poll(logBuffer, BigInt(logBuffer.length));
    if (n <= 0) return;
    diagnosticLog.event(
      'native_record',
      JSON.parse(
        decode.decode(logBuffer.subarray(0, n)),
      ) as EventFacts['native_record'],
    );
  }
}
/** Quiesce/free owned transports first. Keep the shared consumer through last free. */
export function shutdownNativeLogging(): void {
  if (!loaded) return;
  drainLogs();
  if (activeHandles !== 0 || activeStreams !== 0) return;
  logDrain?.();
  logDrain = undefined;
  logDrainMs = undefined;
  loaded.symbols.raop_log_consumer(0);
  loaded.close();
  loaded = undefined;
}

function loadLibrary(
  log: Log = scopedLog('raop-native'),
  clock = nativeLogClock,
): RaopLibrary {
  if (loaded !== undefined) return loaded;
  const path = resolveLibPath();
  diagnosticLog = log;
  logClock = clock;
  try {
    const library = Deno.dlopen(path, SYMBOLS);
    if (library.symbols.raop_log_consumer(1) < 0) {
      library.close();
      throw new Error('RAOP diagnostic consumer already owned');
    }
    loaded = library;
    startLogDrain();
    drainLogs();
    addEventListener('unload', shutdownNativeLogging, { once: true });
  } catch (err) {
    throw new Error(`RAOP library ${path} failed to load`, { cause: err });
  }
  return loaded;
}

/** Reserve the fast cadence before native allocation can start its thread.
 * A failed allocation releases immediately; a failed free retains ownership. */
function retainNativeLogging(kind: 'handle' | 'stream'): () => void {
  if (kind === 'handle') activeHandles++;
  else activeStreams++;
  startLogDrain();
  return () => {
    if (kind === 'handle') activeHandles--;
    else activeStreams--;
    startLogDrain();
  };
}

const text = new TextEncoder();
const decode = new TextDecoder();

/** raop.c enum raop_devtype values for raop_start's devtype param. */
const DEVTYPE: Record<string, number> = {
  apex1: 0,
  apex2: 1,
  apex3: 2,
  appletv: 3,
  appletv4: 4,
  homepod: 5,
  other: 6,
};

function cstr(value: string): Uint8Array {
  const out = new Uint8Array(text.encode(value).length + 1);
  out.set(text.encode(value));
  return out; // NUL-terminated (Uint8Array is zero-filled)
}

// ---------------------------------------------------------------------------
// Feed election: exactly one handle writes into the shared RAOP stream.

let feed: symbol | null = null;

// ---------------------------------------------------------------------------

class FfiTransport implements AirplayTransport {
  readonly attachmentId: bigint;
  private readonly lib: RaopLibrary;
  private readonly handle: Deno.PointerObject;
  private readonly token = Symbol('raop');
  private readonly onEvent: HelperEventFn;
  private readonly pollTimer: ReturnType<typeof setInterval>;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private credentialPending = false;
  private readonly releaseLogging: () => void;
  /** PCM write generation (plan atv3-session-recycle): bumped synchronously
   * before every FLUSH/TEARDOWN/close, so a pcm() call already parked in
   * backpressure from BEFORE the discontinuity abandons its remaining
   * bytes instead of letting an old chunk cross into the new state. */
  private writeGen = 0;

  constructor(
    lib: RaopLibrary,
    onEvent: HelperEventFn,
    private readonly onCredential?: PairingCredentialConsumer,
    private readonly stream?: Deno.PointerObject,
  ) {
    this.lib = lib;
    this.onEvent = onEvent;
    const releaseLogging = retainNativeLogging('handle');
    let handle: Deno.PointerObject | null;
    try {
      handle = stream
        ? lib.symbols.raop_stream_attach(stream)
        : lib.symbols.raop_new();
      if (handle === null) {
        throw new Error('raop_new failed (out of memory or loop thread)');
      }
    } catch (error) {
      releaseLogging();
      throw error;
    }
    this.releaseLogging = releaseLogging;
    drainLogs();
    this.handle = handle;
    this.attachmentId = lib.symbols.raop_attachment_id(handle);
    // Events arrive at state-change rates; a light interval is plenty (and
    // avoids UnsafeCallback entirely — we poll).
    this.pollTimer = setInterval(() => {
      void this.drainCredential();
      this.drainEvents();
    }, 25);
  }

  private async drainCredential(): Promise<void> {
    if (this.closed || this.credentialPending || !this.onCredential) return;
    this.credentialPending = true;
    const bytes = new Uint8Array(129);
    const revision = new BigUint64Array(1);
    try {
      const kind = this.lib.symbols.raop_credential_poll(
        this.handle,
        revision,
        bytes,
        BigInt(bytes.length),
      );
      if (kind === 0) return;
      if (kind !== 1 && kind !== 2) {
        throw new Error('RAOP credential copy failed');
      }
      const key = kind === 2 ? null : decode.decode(bytes.subarray(0, 128));
      if (key !== null) {
        appLogger().registerSecrets([key]);
        if (!/^[0-9a-fA-F]{128}$/.test(key) || bytes[128] !== 0) {
          throw new Error('Invalid RAOP credential output');
        }
      }
      await this.onCredential({
        revision: revision[0],
        key,
        isCurrent: () => !this.closed,
      });
      // close fences synchronously, before its asynchronous native free. Never
      // touch that pointer from a late private consumer completion.
      if (!this.closed) {
        if (
          this.lib.symbols.raop_credential_ack(this.handle, revision[0]) !== 1
        ) {
          throw new Error('RAOP credential acknowledgement failed');
        }
        this.onEvent('credential', key === null ? 'cleared' : 'saved');
      }
    } catch {
      // Retain the lease for retry. Arbitrary consumer errors may contain the
      // key; neither those errors nor the credential become diagnostic events.
      if (!this.closed) this.onEvent('credential', 'unavailable');
    } finally {
      bytes.fill(0);
      revision.fill(0n);
      this.credentialPending = false;
    }
  }

  private drainEvents() {
    const buf = new Uint8Array(256);
    for (;;) {
      // An event handler may have closed (and natively freed) this
      // transport on the previous iteration — never poll the freed handle.
      if (this.closed) return;
      let n: number;
      try {
        n = this.lib.symbols.raop_poll(this.handle, buf, BigInt(buf.length));
      } catch {
        return; // handle already freed
      }
      if (n <= 0) return;
      try {
        const ev = JSON.parse(decode.decode(buf.subarray(0, n))) as {
          event?: string;
          value?: string;
        };
        if (typeof ev.event === 'string') this.onEvent(ev.event, ev.value);
      } catch { /* not JSON — drop */ }
    }
  }

  start(
    profile: Readonly<AirplayProfile>,
    input: AirplayInput,
    credentials?: AirplayCredentials,
  ): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('raop start on a closed transport'));
    }
    const password = credentials?.password ?? null;
    const pairingKey = credentials?.pairingKey ?? null;
    appLogger().registerSecrets([
      password ?? undefined,
      pairingKey ?? undefined,
    ]);
    // Keep a non-NULL buffer even for an empty password, distinct from absent.
    const passwordBytes = password === null ? null : cstr(password);
    const keyBytes = pairingKey === null ? null : text.encode(pairingKey);
    // Validate before calling C. Native length-delimited validation is
    // independent, including callers that do not use this adapter.
    if (
      (password !== null &&
        (password.includes('\0') || passwordBytes!.length - 1 > 4096)) ||
      (pairingKey !== null && !/^[0-9a-fA-F]{128}$/.test(pairingKey))
    ) {
      passwordBytes?.fill(0);
      keyBytes?.fill(0);
      return Promise.reject(new Error('Invalid RAOP credential input'));
    }
    let rc: number;
    try {
      const open = input.probe
        ? this.lib.symbols.raop_probe_v2
        : this.lib.symbols.raop_start_v2;
      const args = [
        this.handle,
        cstr(profile.host),
        profile.port,
        cstr(profile.name),
        input.volume,
        DEVTYPE[profile.devtype],
        profile.encrypt ? 1 : 0,
        input.positionMs,
        input.lengthMs,
        profile.wantedMetadata,
        profile.supportsAuthSetup ? 1 : 0,
        profile.requiresAuth ? 1 : 0,
        cstr(input.title),
        cstr(input.artist),
        profile.hasPassword ? 1 : 0,
        passwordBytes,
        BigInt(passwordBytes === null ? 0 : passwordBytes.length - 1),
        keyBytes,
        BigInt(keyBytes?.length ?? 0),
      ] as const;
      const startup = input.probe || !profile.wantedMetadata
        ? undefined
        : input.startup;
      const art = startup?.artwork;
      rc = startup
        ? this.lib.symbols.raop_start_v3(
          ...args,
          cstr(startup.album),
          art?.format === 'image/png' ? 1 : art ? 2 : 0,
          art?.bytes ?? null,
          BigInt(art?.bytes.length ?? 0),
        )
        : open(...args);
    } finally {
      passwordBytes?.fill(0);
      keyBytes?.fill(0);
    }
    return rc < 0
      ? Promise.reject(
        new Error(
          rc === -2 ? 'RAOP active stream busy' : 'raop start enqueue failed',
        ),
      )
      : Promise.resolve();
  }

  send(cmd: AirplayControl): Promise<void> {
    // A send on a closed transport must not silently report a successful
    // start — the caller learns the enqueue never happened.
    if (this.closed) {
      return Promise.reject(
        new Error(`raop ${String(cmd.cmd)} on a closed transport`),
      );
    }
    const s = this.lib.symbols;
    let rc = 0;
    switch (cmd.cmd) {
      case 'volume':
        rc = s.raop_volume(this.handle, cmd.volume);
        break;
      case 'flush':
        this.writeGen++; // before the native call — stale writers stop now
        rc = s.raop_flush(this.handle);
        break;
      case 'teardown':
        this.writeGen++;
        rc = s.raop_teardown(this.handle);
        break;
      case 'pin':
        appLogger().registerSecrets([cmd.pin]);
        if (!/^[0-9]{4}$/.test(cmd.pin)) {
          return Promise.reject(new Error('Invalid speaker PIN'));
        }
        {
          const pin = cstr(cmd.pin);
          try {
            rc = s.raop_pin(this.handle, pin);
          } finally {
            pin.fill(0);
          }
        }
        break;
      default:
        return Promise.resolve();
    }
    // Native contract: 0 = enqueued onto the loop; < 0 = rejected (the
    // queue stays consistent — the promise rejects, never a silent lie).
    if (rc < 0) {
      return Promise.reject(
        new Error(`raop ${String(cmd.cmd)} enqueue failed`),
      );
    }
    return Promise.resolve();
  }

  async pcm(chunk: Uint8Array): Promise<void> {
    if (this.stream) {
      throw new Error('PCM belongs to the RAOP stream, not its attachment');
    }
    const gen = this.writeGen;
    if (this.closed || this.writeGen !== gen) return;
    // Transitional device input is exclusive too: never report dropped PCM as
    // accepted. Production playback uses the fixed-player stream input instead.
    if (feed === null) feed = this.token;
    if (feed !== this.token) throw new Error('RAOP compatibility input busy');
    let offset = 0;
    while (offset < chunk.length) {
      // Abandon the remaining bytes when a FLUSH/TEARDOWN/close landed
      // while this call was parked in backpressure (plan
      // atv3-session-recycle: no old chunk crosses the discontinuity).
      if (this.closed || this.writeGen !== gen) return;
      const accepted = this.lib.symbols.raop_write(
        this.handle,
        chunk.subarray(offset),
        BigInt(chunk.length - offset),
      );
      if (accepted < 0) throw new Error('raop_write failed');
      if (accepted === 0) {
        // High-water mark in the library: backpressure, retry shortly.
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      offset += accepted;
    }
  }

  ownsSharedFeed(): boolean {
    return feed === this.token;
  }

  cancelPcm(): void {
    this.writeGen++;
  }

  close(): Promise<void> {
    // Memoized, including rejection: a repeated close must not turn a
    // failed retirement into a success.
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.writeGen++; // cancel in-flight stale PCM writes before native free
    clearInterval(this.pollTimer);
    this.closePromise = (async () => {
      try {
        this.lib.symbols.raop_teardown(this.handle);
      } catch { /* the library is already gone */ }
      let rc: number;
      try {
        rc = await this.lib.symbols.raop_free(this.handle);
      } catch {
        rc = -1;
      }
      if (rc < 0) {
        // The handle is leaked by design (never a UAF). The feed token is
        // NOT released: no optimistic rerouting through broken native
        // state — the boot's blocked lifecycle record keeps this loud.
        throw new Error('raop_free failed: native cleanup not proven');
      }
      // The feed token releases only at proven native cleanup.
      if (feed === this.token) feed = null;
      drainLogs();
      this.releaseLogging();
    })();
    return this.closePromise;
  }
}

/** Fixed-owner port. Explicit streams have independent native audio lifetimes;
 * compatibility transports share their separate legacy group.
 * A failed native free retains ownership/logging and cannot become success on
 * another close call. Attachments release before their shared stream storage. */
export function createFfiStream(
  log: Log = scopedLog('raop-native'),
): AirplayTimelineStream {
  const lib = loadLibrary(log);
  const releaseLogging = retainNativeLogging('stream');
  let handle: Deno.PointerObject | null;
  try {
    handle = lib.symbols.raop_stream_new();
    if (!handle) throw new Error('raop_stream_new failed');
  } catch (error) {
    releaseLogging();
    throw error;
  }
  const id = lib.symbols.raop_stream_id(handle);
  let epoch = lib.symbols.raop_stream_epoch(handle);
  const operations = createOperationScope('RAOP stream');
  const releases = createReleaseSet();
  let closing: Promise<void> | undefined;
  let generation = 0;
  const writers = new Set<Promise<void>>();
  let resetting: Promise<void> | undefined;
  const u64 = (...values: bigint[]) => {
    for (const value of values) {
      if (
        typeof value !== 'bigint' || value < 0n || value > 0xffffffffffffffffn
      ) {
        throw new RangeError('RAOP timeline requires unsigned 64-bit bigints');
      }
    }
  };
  const status = (value: bigint, error: bigint) => {
    const name =
      (['accepted', 'backpressure', 'canceled', 'error', 'not-ready'] as const)[
        Number(value)
      ];
    const reason = (['invalid', 'busy', 'allocation', 'closing'] as const)[
      Number(error) - 1
    ];
    if (!name || (name === 'error' ? !reason : error !== 0n)) {
      throw new Error('Invalid RAOP timeline status ABI');
    }
    return name === 'error'
      ? { status: name, error: reason }
      : { status: name };
  };
  const marker = (
    captured: bigint,
    source: bigint,
    target: bigint,
    end: boolean,
  ) =>
    operations.run(() => {
      u64(captured, source, target);
      if (resetting && captured === epoch) {
        return Object.freeze(
          {
            streamId: id,
            epoch: captured,
            source,
            target,
            inputEnd: 0n,
            status: 'not-ready',
          } as const,
        );
      }
      const r = new BigUint64Array(6);
      const rc = end
        ? lib.symbols.raop_stream_end(handle, captured, target, r)
        : lib.symbols.raop_stream_seal(handle, captured, source, target, r);
      if (rc !== 0 || r[0] !== captured || r[1] !== source || r[2] !== target) {
        throw new Error('Invalid RAOP marker receipt ABI');
      }
      return Object.freeze({
        streamId: id,
        epoch: r[0],
        source: r[1],
        target: r[2],
        inputEnd: r[3],
        ...status(r[4], r[5]),
      }) as AirplayMarkerResult;
    });
  const completionKey = (key: AirplayCompletionKey) => {
    u64(key.epoch, key.source, key.target, key.revision);
    if (!key.epoch || !key.source || !key.revision) {
      throw new RangeError('RAOP completion requires nonzero identities');
    }
  };
  const progressErrors = [
    'none',
    'allocation',
    'encoder',
    'cipher',
    'send',
    'sync',
    'overdue',
    'transport',
  ] as const;
  const projectProgress = (
    captured: bigint,
    source: bigint,
    attachment: bigint,
    r: BigUint64Array,
  ): AirplayProgressSnapshot => {
    const state = (['waiting', 'scheduled', 'failed'] as const)[Number(r[4])];
    const error = progressErrors[Number(r[5])];
    if (
      r[0] !== captured || r[1] !== source || r[2] !== attachment ||
      !state || !error || (state === 'failed') !== (error !== 'none') ||
      r[9] > r[8] || r[14] > r[12] || r[12] + r[13] > r[9]
    ) throw new Error('Invalid RAOP progress snapshot ABI');
    return Object.freeze({
      streamId: id,
      epoch: r[0],
      source: r[1],
      attachment: r[2],
      capturedNs: r[3],
      status: state,
      error,
      participants: r[6],
      coverageStart: r[7],
      submittedFrames: r[8],
      scheduledFrames: r[9],
      scheduleOriginNs: r[10],
      fedFrames: r[11],
      realFrames: r[12],
      silenceFrames: r[13],
      sourceFrames: r[14],
    });
  };
  const cancel = (
    captured: bigint,
    retire: readonly bigint[],
    source = 0n,
    capture?: (cutoff: AirplaySourceCutoff) => void,
  ) =>
    operations.run(async ({ signal }) => {
      u64(captured, source, ...retire);
      if (!captured || retire.some((id) => !id)) {
        throw new RangeError(
          'RAOP cancel requires nonzero epoch/attachment ids',
        );
      }
      const ids = new BigUint64Array(retire);
      const rc = source
        ? lib.symbols.raop_stream_cancel_source(
          handle,
          captured,
          source,
          ids,
          BigInt(ids.length),
        )
        : lib.symbols.raop_stream_cancel_v2(
          handle,
          captured,
          ids,
          BigInt(ids.length),
        );
      if (rc !== 0) {
        throw new Error(
          'raop_stream_cancel refused stale or unavailable epoch/source',
        );
      }
      epoch = captured + 1n;
      generation++;
      const receipt = new BigUint64Array(6);
      let capturedSource = false;
      let captureFailure: { error: unknown } | undefined;
      for (;;) {
        const rc = lib.symbols.raop_stream_cancel_poll(
          handle,
          captured,
          receipt,
        );
        if (
          rc !== 1 || receipt[0] !== captured || receipt[1] !== captured + 1n ||
          receipt[2] > 3n || receipt[5] > 1n
        ) throw new Error('Invalid RAOP cancel receipt ABI');
        if (source && capture && !capturedSource && receipt[5] === 1n) {
          const r = new BigUint64Array(15);
          const found = lib.symbols.raop_stream_cancel_source_poll(
            handle,
            captured,
            source,
            r,
          );
          if (found !== 1) {
            throw new Error('Missing applied RAOP source cutoff');
          }
          const progress = projectProgress(captured, source, 0n, r);
          if (
            progress.capturedNs !== receipt[4] ||
            progress.scheduledFrames !== receipt[3]
          ) {
            throw new Error('RAOP source cutoff disagrees with applied cancel');
          }
          capturedSource = true;
          // Admission is synchronous, but consumers publish paused intent before
          // adopting the captured generation. Never invoke capture reentrantly.
          await Promise.resolve();
          try {
            capture(Object.freeze({
              streamId: id,
              epoch: captured,
              nextEpoch: captured + 1n,
              source,
              admittedNs: receipt[4],
              progress,
            }));
          } catch (error) {
            // Keep joining transport readiness even if the consumer rejects its
            // projection. No callback failure releases or acknowledges native work.
            captureFailure = { error };
          }
        }
        if (receipt[2] !== 0n || signal.aborted) {
          if (captureFailure) throw captureFailure.error;
          const result = Object.freeze({
            streamId: id,
            epoch: receipt[0],
            nextEpoch: receipt[1],
            status: signal.aborted
              ? 'canceled'
              : (['ready', 'canceled', 'failed'] as const)[
                Number(receipt[2]) - 1
              ],
            cutoffFrames: receipt[5] === 1n ? receipt[3] : null,
            admittedNs: receipt[4],
          }) as AirplayCancelResult;
          return result;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
  const readCompletion = async (
    key: AirplayCompletionKey,
    signal: AbortSignal,
  ): Promise<AirplayCompletionResult | null> => {
    completionKey(key);
    const r = new BigUint64Array(12);
    const poll = () =>
      lib.symbols.raop_stream_completion_poll(
        handle,
        key.epoch,
        key.source,
        key.revision,
        r,
      );
    let rc = await poll();
    // Close settles native receipts before aborting operations, but the
    // worker can have already copied a still-pending receipt. Read the settled
    // value while this operation still owns the handle.
    if (rc === 1 && r[6] === 0n && signal.aborted) rc = await poll();
    if (rc === 0) return null;
    const state =
      (['pending', 'complete', 'canceled', 'failed'] as const)[Number(r[6])];
    const error = progressErrors[Number(r[7])];
    if (
      rc !== 1 || r[0] !== id || r[1] !== key.epoch || r[2] !== key.source ||
      r[3] !== key.target || r[5] !== key.revision || !state || !error ||
      r[10] > BigInt(Number.MAX_SAFE_INTEGER) || r[11] > r[10]
    ) {
      throw new Error('Invalid RAOP completion receipt ABI or target');
    }
    const attachments: AirplayCompletionResult['attachments'][number][] = [];
    for (let i = 0n; i < r[10]; i++) {
      const a = new BigUint64Array(8);
      const found = lib.symbols.raop_stream_completion_attachment(
        handle,
        key.epoch,
        key.source,
        key.revision,
        i,
        a,
      );
      const outcome =
        (['pending', 'complete', 'withdrawn', 'failed', 'canceled'] as const)[
          Number(a[2])
        ];
      const reason = progressErrors[Number(a[4])];
      if (
        found !== 1 || !a[0] || !outcome || a[3] > 1n || !reason || a[7] > a[6]
      ) {
        throw new Error('Invalid RAOP completion attachment ABI');
      }
      attachments.push(Object.freeze({
        attachment: a[0],
        session: a[1],
        outcome,
        excluded: a[3] === 1n,
        error: reason,
        coverageStart: a[5],
        submittedFrames: a[6],
        scheduledFrames: a[7],
      }));
    }
    if (
      BigInt(attachments.filter((a) => !a.excluded).length) !== r[11] ||
      (state === 'complete' && (!r[3] || !r[11] || error !== 'none' ||
        attachments.some((a) => !a.excluded && a.outcome !== 'complete')))
    ) {
      throw new Error('Invalid RAOP completion cohort ABI');
    }
    return Object.freeze({
      streamId: id,
      epoch: r[1],
      source: r[2],
      target: r[3],
      inputEnd: r[4],
      revision: r[5],
      status: state,
      error,
      transportEnd: r[8],
      capturedNs: r[9],
      required: r[11],
      attachments: Object.freeze(attachments),
    });
  };
  releases.add('stream', async () => {
    const rc = await lib.symbols.raop_stream_free(handle);
    if (rc < 0) {
      throw new Error('raop_stream_free failed: native cleanup not proven');
    }
    drainLogs();
    releaseLogging();
  }, 1);
  return {
    id,
    get epoch() {
      return epoch;
    },
    appendSource(input) {
      return operations.run(() => {
        u64(input.epoch, input.source, input.segment);
        if (
          resetting && input.epoch === epoch && input.source && input.segment &&
          input.pcm.length % 4 === 0
        ) {
          return Object.freeze(
            {
              streamId: id,
              epoch: input.epoch,
              source: input.source,
              segment: input.segment,
              sourceOffset: 0n,
              inputOffset: 0n,
              acceptedFrames: 0n,
              status: 'not-ready',
            } as const,
          );
        }
        const r = new BigUint64Array(8);
        const rc = lib.symbols.raop_stream_append_source(
          handle,
          input.epoch,
          input.source,
          input.segment,
          input.pcm,
          BigInt(input.pcm.length),
          r,
        );
        const outcome = status(r[6], r[7]);
        const frames = BigInt(Math.floor(input.pcm.length / 4));
        if (
          rc !== 0 || r[0] !== input.epoch || r[1] !== input.source ||
          r[2] !== input.segment || r[3] > frames ||
          (outcome.status === 'accepted' && r[3] !== frames) ||
          (outcome.status === 'backpressure' && frames > 0n &&
            r[3] >= frames) ||
          (!['accepted', 'backpressure'].includes(outcome.status) &&
            r[3] !== 0n)
        ) {
          throw new Error('Invalid RAOP source append receipt ABI');
        }
        return Object.freeze({
          streamId: id,
          epoch: r[0],
          source: r[1],
          segment: r[2],
          acceptedFrames: r[3],
          sourceOffset: r[4],
          inputOffset: r[5],
          ...outcome,
        });
      });
    },
    seal: (captured, source, target) => marker(captured, source, target, false),
    endStream: (captured, target) => marker(captured, 0n, target, true),
    metadata(input) {
      return operations.run(() => {
        u64(
          input.epoch,
          input.source,
          input.sourceFrame,
          input.originFrame,
          input.durationFrames,
        );
        const result = lib.symbols.raop_stream_timeline_metadata(
          handle,
          input.epoch,
          input.source,
          input.sourceFrame,
          input.originFrame,
          input.durationFrames,
          cstr(input.title),
          cstr(input.artist),
        );
        if (result === 1) return 'accepted' as const;
        if (result === 0) return 'backpressure' as const;
        if (result === 2) return 'canceled' as const;
        throw new Error(`RAOP metadata admission failed: ${result}`);
      });
    },
    waitDrain(captured) {
      return operations.run(async ({ signal }) => {
        u64(captured);
        for (;;) {
          const result = lib.symbols.raop_stream_drained(handle, captured);
          if (signal.aborted || result < 0) {
            throw new Error('RAOP drain failed or canceled');
          }
          if (result === 1) return;
          if (result !== 0) throw new Error('Invalid RAOP drain observation');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
    },
    compatibilitySilence: (captured, source) =>
      operations.run(() => {
        u64(captured, source);
        if (
          lib.symbols.raop_stream_compatibility_silence(
            handle,
            captured,
            source,
          ) !== 0
        ) {
          throw new Error('RAOP compatibility silence refused');
        }
      }),
    pollCompletion: (key) =>
      operations.run(({ signal }) => readCompletion(key, signal)),
    waitCompletion(key) {
      return operations.run(async ({ signal }) => {
        for (;;) {
          const receipt = await readCompletion(key, signal);
          if (!receipt) throw new Error('RAOP completion receipt absent');
          if (receipt.status !== 'pending') return receipt;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
    },
    reviseCompletion(key, exclude) {
      return operations.run(() => {
        completionKey(key);
        u64(...exclude);
        const ids = new BigUint64Array(exclude);
        if (
          lib.symbols.raop_stream_completion_revise(
            handle,
            key.epoch,
            key.source,
            key.target,
            key.revision,
            ids,
            BigInt(ids.length),
          ) !== 0
        ) {
          throw new Error('RAOP completion revision refused');
        }
        return Object.freeze({ ...key, revision: key.revision + 1n });
      });
    },
    ackCompletion(key) {
      return operations.run(() => {
        completionKey(key);
        if (
          lib.symbols.raop_stream_completion_ack(
            handle,
            key.epoch,
            key.source,
            key.target,
            key.revision,
          ) !== 0
        ) {
          throw new Error(
            'RAOP completion ack refused pending or mismatched result',
          );
        }
      });
    },
    source(captured, source) {
      return operations.run(() => {
        u64(captured, source);
        const r = new BigUint64Array(7);
        const rc = lib.symbols.raop_stream_source(handle, captured, source, r);
        if (rc === 0) return null;
        if (
          rc !== 1 || r[0] !== captured || r[1] !== source || r[3] > r[2] ||
          r[4] > 1n || (r[4] === 1n && r[5] !== r[2])
        ) {
          throw new Error('Invalid RAOP source snapshot ABI');
        }
        return Object.freeze({
          streamId: id,
          epoch: r[0],
          source: r[1],
          acceptedFrames: r[2],
          fedFrames: r[3],
          sealed: r[4] === 1n,
          target: r[4] ? r[5] : null,
          inputEnd: r[4] ? r[6] : null,
        });
      });
    },
    range(captured, index) {
      return operations.run(() => {
        u64(captured, index);
        const r = new BigUint64Array(8);
        const rc = lib.symbols.raop_stream_range(handle, captured, index, r);
        if (rc === 0) return null;
        const kind =
          (['real', 'underrun', 'padding', 'drain', 'compatibility'] as const)[
            Number(r[2])
          ];
        if (
          rc !== 1 || r[0] !== captured || r[1] !== index || !kind || !r[7] ||
          (kind === 'real'
            ? !r[3] // segment zero denotes coalesced input identities
            : r[3] !== 0n || r[4] !== 0n || r[5] !== 0n)
        ) {
          throw new Error('Invalid RAOP range snapshot ABI');
        }
        return Object.freeze({
          streamId: id,
          epoch: r[0],
          index: r[1],
          kind,
          source: r[3],
          segment: r[4],
          sourceOffset: r[5],
          transportStart: r[6],
          frames: r[7],
        });
      });
    },
    progress(captured, source = 0n, attachment = 0n) {
      return operations.run(async () => {
        u64(captured, source, attachment);
        const r = new BigUint64Array(15);
        const rc = await lib.symbols.raop_stream_progress(
          handle,
          captured,
          source,
          attachment,
          r,
        );
        if (rc === 0) return null;
        if (rc !== 1) throw new Error('Invalid RAOP progress read ABI');
        return projectProgress(captured, source, attachment, r);
      });
    },
    cancel: (captured, retire = []) => cancel(captured, retire),
    cancelSource(captured, source, retire = [], capture) {
      return operations.run(async () => {
        u64(source);
        if (!source) {
          throw new RangeError('RAOP source requires a nonzero identity');
        }
        const result = await cancel(captured, retire, source, capture);
        const r = new BigUint64Array(15);
        const rc = lib.symbols.raop_stream_cancel_source_poll(
          handle,
          captured,
          source,
          r,
        );
        if (
          rc !== 0 && rc !== 1 || (result.cutoffFrames !== null && rc !== 1)
        ) {
          throw new Error('Invalid RAOP source cutoff ABI');
        }
        const progress = rc === 1
          ? projectProgress(captured, source, 0n, r)
          : null;
        if (
          progress && (progress.capturedNs !== result.admittedNs ||
            progress.scheduledFrames !== result.cutoffFrames)
        ) {
          throw new Error('RAOP source cutoff disagrees with cancel receipt');
        }
        return Object.freeze({
          ...result,
          source,
          progress,
        }) as AirplaySourceCancelResult;
      });
    },
    ackCancel(captured) {
      return operations.run(() => {
        if (
          typeof captured !== 'bigint' || captured <= 0n ||
          captured > 0xffffffffffffffffn ||
          lib.symbols.raop_stream_cancel_ack(handle, captured) !== 0
        ) {
          throw new Error(
            'raop_stream_cancel_ack refused pending or absent result',
          );
        }
      });
    },
    append(input) {
      return operations.run(() => {
        for (const value of [input.epoch, input.segment]) {
          if (
            typeof value !== 'bigint' || value < 0n ||
            value > 0xffffffffffffffffn
          ) {
            throw new RangeError(
              'RAOP identity requires an unsigned 64-bit bigint',
            );
          }
        }
        // Match native precedence: malformed/stale requests still receive their
        // own receipt; a valid current request cannot overtake a submitted reset
        // while it joins the previously admitted transitional writers.
        if (
          resetting && input.epoch === epoch && input.segment !== 0n &&
          input.pcm.length % 4 === 0
        ) {
          return Object.freeze(
            {
              streamId: id,
              epoch: input.epoch,
              segment: input.segment,
              acceptedFrames: 0n,
              status: 'not-ready',
            } as const,
          );
        }
        const receipt = new BigUint64Array(5);
        const rc = lib.symbols.raop_stream_append(
          handle,
          input.epoch,
          input.segment,
          input.pcm,
          BigInt(input.pcm.length),
          receipt,
        );
        const statuses: AirplayAppendStatus[] = [
          'accepted',
          'backpressure',
          'canceled',
          'error',
          'not-ready',
        ];
        const errors: AirplayAppendError[] = [
          'invalid',
          'busy',
          'allocation',
          'closing',
        ];
        const status = statuses[Number(receipt[3])];
        const error = errors[Number(receipt[4]) - 1];
        const frames = BigInt(Math.floor(input.pcm.length / 4));
        if (
          rc !== 0 || receipt[0] !== input.epoch ||
          receipt[1] !== input.segment ||
          !status || receipt[2] > frames ||
          (status === 'accepted' && receipt[2] !== frames) ||
          (status === 'backpressure' && receipt[2] >= frames) ||
          (!['accepted', 'backpressure'].includes(status) &&
            receipt[2] !== 0n) ||
          (status === 'error' ? !error : receipt[4] !== 0n)
        ) throw new Error('Invalid RAOP append receipt ABI');
        return Object.freeze({
          streamId: id,
          epoch: receipt[0],
          segment: receipt[1],
          acceptedFrames: receipt[2],
          status,
          ...(status === 'error' ? { error } : {}),
        }) as AirplayAppendResult;
      });
    },
    attach(onEvent, onCredential) {
      if (operations.closed) throw new Error('RAOP stream is closed');
      const transport = new FfiTransport(lib, onEvent, onCredential, handle);
      releases.add(
        `attachment:${transport.attachmentId}`,
        () => transport.close(),
      );
      return {
        id: transport.attachmentId,
        streamId: id,
        transport,
        start: (profile, input, credentials) =>
          transport.start(profile, input, credentials),
      };
    },
    pcm(chunk) {
      const current = generation;
      const barrier = resetting;
      const writing = operations.run(async ({ signal }) => {
        // Capture admission before waiting: a later reset cancels queued input
        // too. Only replacement input admitted after that reset may survive it.
        await barrier;
        if (chunk.length % 4) {
          throw new Error('RAOP PCM requires whole stereo frames');
        }
        let offset = 0;
        while (offset < chunk.length) {
          if (signal.aborted || generation !== current) {
            throw new Error('RAOP PCM producer canceled');
          }
          const accepted = lib.symbols.raop_stream_write(
            handle,
            chunk.subarray(offset),
            BigInt(chunk.length - offset),
          );
          if (accepted < 0) {
            throw new Error(
              accepted === -2
                ? 'RAOP active stream busy'
                : 'raop_stream_write failed',
            );
          }
          offset += accepted;
          if (accepted === 0) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      });
      writers.add(writing);
      void writing.then(
        () => writers.delete(writing),
        () => writers.delete(writing),
      );
      return writing;
    },
    cancelPcm() {
      generation++;
    },
    reset() {
      // Fence at submission, not when the event-loop callback eventually runs.
      // Join admitted native writers only; decoder acquisition/cleanup belongs
      // to the source owner and must not hold this transport control boundary.
      generation++;
      const previous = resetting;
      const admitted = [...writers];
      const work = operations.run(async () => {
        await previous;
        await Promise.allSettled(admitted);
        if (await lib.symbols.raop_stream_reset(handle) < 0) {
          throw new Error('raop_stream_reset failed');
        }
      });
      resetting = work;
      // A failed reset remains a rejected admission barrier until close. Never
      // accept replacement PCM after an unproven local reset.
      void work.then(() => {
        if (resetting === work) resetting = undefined;
      }, () => {});
      return work;
    },
    close() {
      if (!closing) {
        // Settle retained waiters before C1 joins them, without a drain or FLUSH
        // wait. C3 still owns every attachment and the eventual native free.
        lib.symbols.raop_stream_close_input(handle);
        const settled = operations.close();
        closing = settled.then(() =>
          releaseOrThrow(releases, 'RAOP stream release failed')
        ).then(() => {});
      }
      return closing;
    },
  };
}

/** The default transport factory for the AirPlay boot: FFI, in-process.
 * Resolves and loads the RAOP library EAGERLY so a missing build is a loud
 * startup error, not a surprise at play time. */
export function createFfiSpawn(log: Log = scopedLog('raop-native')): (
  onEvent: HelperEventFn,
  onCredential?: PairingCredentialConsumer,
) => AirplayDriver {
  let lib: RaopLibrary | null = null;
  try {
    lib = loadLibrary(log);
  } catch (err) {
    log.event('ffi_load_failed', { error: err });
  }
  return (onEvent, onCredential) => {
    if (lib === null) {
      throw new Error(
        'RAOP library not available (see startup log; build helper/raop)',
      );
    }
    const transport = new FfiTransport(lib, onEvent, onCredential);
    return {
      transport,
      start: (profile, input, credentials) =>
        transport.start(profile, input, credentials),
    };
  };
}

/** Exported for the gated FFI smoke test only. */
export const raopFfiInternals = { resolveLibPath, loadLibrary, drainLogs };
