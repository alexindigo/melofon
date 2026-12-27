import type { CommandSource, OutputRegistration, Outputs } from '../player.ts';
import {
  type AdmissionResult,
  createOutputAdmission,
  type OutputAdmission,
  PreparationError,
  type PreparationRequest,
} from '../output-admission.ts';
import {
  createPlaybackCapacity,
  type PlaybackCapacity,
} from '../playback-capacity.ts';
import { createMdnsResolver, type MdnsResolver } from '../mdns-resolver.ts';
import type { MdnsService } from '../mdns.ts';
import type { SpeakerAdapterView, SpeakerSessionView } from '../speakers.ts';
import type {
  BeginPairingCommit,
  SpeakerCredentials,
} from '../speaker-credentials.ts';
import { outputAuthority, outputPlayerId } from '../player-outputs.ts';
import {
  airplayInstance,
  normalizeAirplayAddress,
  sameAirplayAddress,
} from './airplay-address.ts';
import { createFfiSpawn, createFfiStream } from './raop-ffi.ts';
import { createOperationScope } from '../operations.ts';
import { createReleaseSet, releaseOrThrow } from '../releases.ts';
import {
  airplayAbilities,
  type AirplayAppendInput,
  type AirplayCredentials,
  type AirplayDriver,
  type AirplayExactStream,
  type AirplayInput,
  airplayOutputId,
  type AirplayPlaybackStream,
  type AirplayProfile,
  type AirplaySpawn,
  type AirplayStream,
  type AirplayTimelineStream,
  type AirplayTransport,
  type PairingCredentialConsumer,
  passwordRequiredFromTxt,
  profileFromService,
  validateAirplayProfile,
} from './airplay-profile.ts';

export function createAirplayDevices(deps: {
  outputs: Outputs;
  admission?: OutputAdmission;
  resolver?: MdnsResolver;
  spawn?: AirplaySpawn;
  stream?: () => AirplayExactStream;
  credentials?: Pick<SpeakerCredentials, 'session'>;
  changed?(): void;
}) {
  const { outputs } = deps;
  // Native storage and demand belong to each fixed-player port. Physical
  // receiver exclusivity remains with membership and the release chains below.
  const capacity = createPlaybackCapacity({ protocol: 'AirPlay' });
  const admission = deps.admission ??
    createOutputAdmission({
      endpoint: (id) => {
        const output = outputs.get(id, { includeIgnored: true });
        return output?.host
          ? {
            id,
            protocol: output.type,
            address: output.host,
            ...(output.port === undefined ? {} : { port: output.port }),
          }
          : null;
      },
    });
  const resolver = deps.resolver ?? createMdnsResolver();
  const configurationRevisions = new Map<string, number>();
  const sessions = new Map<string, { key: string; view: SpeakerSessionView }>();
  const sessionKey = (id: string) => {
    const row = outputs.get(id, { includeIgnored: true });
    return JSON.stringify([
      outputs.revision(id),
      outputs.membershipRevision(id),
      row?.type,
      row?.host,
      row?.port,
      row?.receiverIdentity,
    ]);
  };
  outputs.onCommand((id, command) => {
    if (command.forget || command.ignore) {
      const identity = outputs.get(id, { includeIgnored: true })
        ?.receiverIdentity;
      if (identity !== undefined) {
        configurationRevisions.set(
          identity,
          (configurationRevisions.get(identity) ?? 0) + 1,
        );
      }
      admission.invalidate(id);
    }
  });
  const spawn = deps.spawn ?? createFfiSpawn();
  const streamFactory = deps.stream ?? createFfiStream;
  const newStreamOwner = (capacity?: PlaybackCapacity) => {
    const operations = createOperationScope('AirPlay playback stream');
    const releases = createReleaseSet();
    let native: AirplayExactStream | undefined;
    let nativeClosing: Promise<void> | undefined;
    let retained: { release(): void } | undefined;
    let nativeReleased = false;
    let closing: Promise<void> | undefined;
    let attachment = 0;
    const attachments = new WeakMap<
      AirplayTransport,
      () => bigint | undefined
    >();
    const closeNative = () =>
      nativeClosing ??= native?.close() ?? Promise.resolve();
    releases.add('native', async () => {
      await closeNative();
      nativeReleased = true;
    }, 1);
    releases.add('capacity', () => {
      // C3 attempts all phases after failures too. A failed native free is not
      // permission to release the resource slot, even after the last device.
      if (!nativeReleased) throw new Error('AirPlay stream release not proven');
      retained?.release();
    }, 2);
    const acquire = () => {
      if (operations.closed) {
        throw new Error('AirPlay playback stream is closed');
      }
      if (!native) {
        retained = capacity?.retain();
        try {
          native = streamFactory();
        } catch (error) {
          // No native resource was acquired. Keep the same owner reusable and
          // release only this failed allocation's capacity retention.
          retained?.release();
          retained = undefined;
          throw error;
        }
      }
      return native;
    };
    const timeline = (): AirplayTimelineStream => {
      const input = acquire();
      // Transitional exact-only injected adapters can still serve their old
      // callers. Never synthesize timeline success/progress for such a backend.
      for (
        const method of [
          'appendSource',
          'metadata',
          'seal',
          'endStream',
          'waitDrain',
          'compatibilitySilence',
          'source',
          'range',
          'progress',
          'pollCompletion',
          'waitCompletion',
          'reviseCompletion',
          'ackCompletion',
          'cancelSource',
        ]
      ) {
        if (typeof Reflect.get(input, method) !== 'function') {
          throw new Error('AirPlay timeline backend unavailable');
        }
      }
      return input as AirplayTimelineStream;
    };
    const retirementIds = (retire: readonly AirplayTransport[]) =>
      retire.flatMap((transport) => {
        if (!attachments.has(transport)) {
          throw new Error('Foreign AirPlay retirement attachment');
        }
        const id = attachments.get(transport)?.();
        return id === undefined ? [] : [id];
      });
    const cancelable = <T>(run: () => Promise<T>) =>
      operations.run(async ({ signal }) => {
        // Revoke native polls before C1 joins them. C3 memoizes and joins the
        // same native release, including quarantine on failure.
        const abort = () => {
          void closeNative().catch(() => {});
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
          return await run();
        } finally {
          signal.removeEventListener('abort', abort);
        }
      });
    const stream = Object.freeze<AirplayPlaybackStream>({
      get id() {
        return native?.id ?? null;
      },
      get epoch() {
        return native?.epoch ?? null;
      },
      append: (input: AirplayAppendInput) =>
        operations.run(() => acquire().append(input)),
      cancel: (epoch: bigint, retire: readonly AirplayTransport[] = []) =>
        cancelable(() => acquire().cancel(epoch, retirementIds(retire))),
      ackCancel: (epoch: bigint) =>
        operations.run(() => acquire().ackCancel(epoch)),
      appendSource: (input) =>
        operations.run(() => timeline().appendSource(input)),
      metadata: (input) => operations.run(() => timeline().metadata(input)),
      seal: (...args) => operations.run(() => timeline().seal(...args)),
      endStream: (...args) =>
        operations.run(() => timeline().endStream(...args)),
      waitDrain: (epoch) => cancelable(() => timeline().waitDrain(epoch)),
      compatibilitySilence: (...args) =>
        operations.run(() => timeline().compatibilitySilence(...args)),
      source: (...args) => operations.run(() => timeline().source(...args)),
      range: (...args) => operations.run(() => timeline().range(...args)),
      progress: (...args) => operations.run(() => timeline().progress(...args)),
      pollCompletion: (key) =>
        operations.run(() => timeline().pollCompletion(key)),
      waitCompletion: (key) => cancelable(() => timeline().waitCompletion(key)),
      reviseCompletion: (...args) =>
        operations.run(() => timeline().reviseCompletion(...args)),
      ackCompletion: (key) =>
        operations.run(() => timeline().ackCompletion(key)),
      cancelSource: (epoch, source, retire = [], capture) =>
        cancelable(() =>
          timeline().cancelSource(epoch, source, retirementIds(retire), capture)
        ),
      pcm: (chunk: Uint8Array) => operations.run(() => acquire().pcm(chunk)),
      cancelPcm: () => native?.cancelPcm(),
      reset: () => operations.run(() => native?.reset()),
      close() {
        if (!closing) {
          const completion = Promise.withResolvers<void>();
          closing = completion.promise;
          const settled = operations.close();
          native?.cancelPcm();
          void settled.then(() =>
            releaseOrThrow(releases, 'AirPlay playback stream release failed')
          ).then(() => completion.resolve(), completion.reject);
        }
        return closing;
      },
    });
    return {
      capacity,
      operations,
      releases,
      stream,
      attach: (...args: Parameters<AirplayStream['attach']>) =>
        acquire().attach(...args),
      register(
        close: () => Promise<void>,
        transport: AirplayTransport,
        id: () => bigint | undefined,
      ) {
        releases.add(`attachment:${++attachment}`, close);
        attachments.set(transport, id);
      },
    };
  };
  type StreamOwner = ReturnType<typeof newStreamOwner>;
  const streams = new WeakMap<AirplayPlaybackStream, StreamOwner>();
  const streamInputs = new WeakMap<AirplayInput, StreamOwner>();
  const drivers = new WeakMap<AirplayDriver['transport'], AirplayDriver>();
  const attachmentIds = new WeakMap<AirplayTransport, bigint>();
  const privateInputs = new WeakMap<AirplayInput, AirplayCredentials>();
  const receipts = new WeakMap<AirplayInput, PairingCredentialConsumer>();
  const consumers = new WeakMap<AirplayTransport, PairingCredentialConsumer>();
  // Same receiver, different membership: activation waits for proven release of
  // the previous transport. This is not the cross-receiver stream limit (f04).
  const releases = new Map<string, Promise<void>>();
  const closers = new WeakMap<AirplayTransport, () => Promise<void>>();
  const receiverIdentity = (id: string, service: MdnsService) => {
    const identity = airplayInstance(service.name)?.id;
    if (!identity) {
      throw new PreparationError('invalid', 'Receiver identity is missing');
    }
    const bound = outputs.get(id, { includeIgnored: true })?.receiverIdentity;
    if (bound !== undefined && bound !== identity) {
      throw new PreparationError(
        'invalid',
        'Address belongs to a different receiver',
      );
    }
    return identity;
  };
  const admitted = admission.register<
    'AirPlay',
    AirplayProfile,
    AirplayInput,
    AirplayTransport,
    { event: string; value?: string }
  >('AirPlay', {
    async prepare(endpoint, signal) {
      const receiverRevisions = new Map(configurationRevisions);
      const service = await resolver.resolve(
        endpoint.address,
        endpoint.port,
        signal,
      );
      const identity = receiverIdentity(endpoint.id, service);
      if (
        receiverRevisions.get(identity) !== configurationRevisions.get(identity)
      ) {
        throw new PreparationError(
          'cancelled',
          'Receiver configuration changed during lookup',
        );
      }
      const current = outputs.get(endpoint.id, { includeIgnored: true });
      const hasPassword = passwordRequiredFromTxt(service.txt);
      if (
        !signal.aborted && current?.host === endpoint.address &&
        current.port === endpoint.port &&
        (current.hasPassword ?? false) !== hasPassword
      ) {
        outputs.update(endpoint.id, { hasPassword });
      }
      const config = profileFromService(service, endpoint.address);
      if (
        !signal.aborted && current?.host === endpoint.address &&
        current.port === endpoint.port
      ) {
        if (
          current.receiverIdentity !== identity ||
          !outputs.lifetime(endpoint.id).discovered ||
          (config.model !== undefined && current.model !== config.model)
        ) {
          outputs.register(
            {
              ...current,
              model: config.model,
              requiresAuth: config.requiresAuth,
              hasPassword,
              receiverIdentity: identity,
            },
            { kind: 'internal', via: 'airplay-preparation' },
            'restore',
          );
          if (outputs.lifetime(endpoint.id).adopted) {
            await outputs.adopt(endpoint.id);
          }
        } else if (current.requiresAuth !== config.requiresAuth) {
          outputs.update(endpoint.id, { requiresAuth: config.requiresAuth });
        }
      }
      return {
        config,
        source: 'dns-sd',
        expiresAt: Date.now() + service.ttlMs,
      };
    },
    validate: validateAirplayProfile,
    create(onEvent) {
      // Generic admission publishes before supplying start input. Publish a
      // deferred driver, then bind exactly once to the captured stream at start;
      // no ambient current-player slot and no change to shared admission.
      let bound: AirplayDriver | undefined;
      let closing: Promise<void> | undefined;
      const transport: AirplayTransport = {
        send: (command) =>
          bound
            ? bound.transport.send(command)
            : Promise.reject(new Error('AirPlay attachment not started')),
        pcm: (chunk) =>
          bound
            ? bound.transport.pcm(chunk)
            : Promise.reject(new Error('AirPlay attachment not started')),
        ownsSharedFeed: () => bound?.transport.ownsSharedFeed() ?? false,
        cancelPcm: () => bound?.transport.cancelPcm(),
        close: () => closing ??= bound?.transport.close() ?? Promise.resolve(),
      };
      drivers.set(transport, {
        transport,
        start(profile, input, credentials) {
          if (closing || bound) {
            return Promise.reject(new Error('AirPlay attachment already used'));
          }
          const owner = streamInputs.get(input);
          const attach = owner ? owner.attach : spawn;
          const pending: { event: string; value?: string }[] = [];
          let constructing = true;
          bound = attach(
            (event, value) => {
              // A factory may report synchronously. Publish those events only
              // after the acquired handle is bound, so a reentrant close cannot
              // settle before owning/releasing the newly constructed attachment.
              if (constructing) pending.push({ event, value });
              else onEvent({ event, value });
            },
            async (change) => {
              const consumer = consumers.get(transport);
              if (!consumer) throw new Error('Pairing consumer unavailable');
              await consumer(change);
            },
          );
          if (owner) {
            attachmentIds.set(
              transport,
              (bound as ReturnType<AirplayStream['attach']>).id,
            );
          }
          constructing = false;
          for (const event of pending) onEvent(event);
          if (closing) {
            return Promise.reject(
              new Error('AirPlay attachment closed before start'),
            );
          }
          return bound.start(profile, input, credentials);
        },
      });
      return transport;
    },
    start(transport, config, input) {
      const receipt = receipts.get(input);
      if (receipt) consumers.set(transport, receipt);
      return drivers.get(transport)!.start(
        config,
        input,
        privateInputs.get(input),
      );
    },
    close: (transport) =>
      (closers.get(transport) ?? (() => transport.close()))(),
  });
  type Permit = Parameters<typeof admitted.activate>[0];
  const contexts = new WeakMap<
    Permit,
    {
      id: string;
      receiverIdentity?: string;
      authority(): boolean;
      current(): boolean;
      capacity?: PlaybackCapacity;
      capacityCurrent(): boolean;
      stream?: StreamOwner;
    }
  >();
  const protocol: Omit<typeof admitted, 'prepare' | 'activate'> & {
    prepare(
      request: PreparationRequest & {
        capacity?: PlaybackCapacity;
        stream?: AirplayPlaybackStream;
      },
    ): ReturnType<typeof admitted.prepare>;
    activate(
      permit: Parameters<typeof admitted.activate>[0],
      input: AirplayInput,
      lifecycle: Parameters<typeof admitted.activate>[2],
      beginPairingCommit?: BeginPairingCommit,
    ): ReturnType<typeof admitted.activate>;
  } = {
    ...admitted,
    async prepare(request) {
      const stream = request.stream ? streams.get(request.stream) : undefined;
      if (
        request.stream && (!stream || stream.capacity !== request.capacity)
      ) {
        return {
          ok: false,
          error: new PreparationError('stale', 'foreign playback stream'),
        };
      }
      const prepare = async (signal: AbortSignal) => {
        const incarnation = outputs.revision(request.id);
        const context = {
          id: request.id,
          receiverIdentity: undefined as string | undefined,
          authority: outputAuthority(outputs, request.id),
          current: () => true,
          capacity: request.capacity,
          capacityCurrent: request.capacity?.authority() ?? (() => true),
          stream,
        };
        const result = await admitted.prepare({
          ...request,
          signal,
          isCurrent: () =>
            request.isCurrent() &&
            outputs.revision(request.id) === incarnation &&
            context.authority() &&
            context.current() && context.capacityCurrent() &&
            !stream?.operations.closed,
        });
        if (result.ok) {
          context.receiverIdentity = airplayInstance(
            admitted.facts(request.id)?.service ?? '',
          )?.id;
          contexts.set(result.value, context);
        }
        return result;
      };
      if (!stream) return await prepare(request.signal);
      try {
        return await stream.operations.run(({ signal }) =>
          prepare(AbortSignal.any([signal, request.signal]))
        );
      } catch {
        return {
          ok: false,
          error: new PreparationError('cancelled', 'Playback stream closed'),
        };
      }
    },
    async activate(
      permit,
      input,
      lifecycle,
      beginPairingCommit?: BeginPairingCommit,
    ) {
      const context = contexts.get(permit);
      contexts.delete(permit);
      if (!context) {
        return {
          ok: false,
          error: new PreparationError('stale', 'foreign or consumed permit'),
        };
      }
      const receiver = context.receiverIdentity;
      if (receiver === undefined) {
        return {
          ok: false,
          error: new PreparationError(
            'invalid',
            'Receiver identity is missing',
          ),
        };
      }
      const activate = async (): Promise<AdmissionResult<AirplayTransport>> => {
        const owner = context.stream;
        const privateInput = { ...input };
        if (owner) streamInputs.set(privateInput, owner);
        const previous = releases.get(receiver);
        let release!: () => void, failed!: (error: unknown) => void;
        const released = new Promise<void>((resolve, reject) => {
          release = resolve;
          failed = reject;
        });
        releases.set(receiver, released);
        void released.catch(() => {});
        let published: AirplayTransport | undefined;
        let retained: { release(): void } | undefined;
        try {
          if (!context.capacityCurrent()) {
            throw new PreparationError(
              'cancelled',
              'Playback reservation expired',
            );
          }
          // Explicit streams retain capacity with native storage, not individual
          // attachments. Compatibility callers keep their previous lifetime.
          if (!owner) retained = context.capacity?.retain();
          await previous;
          if (deps.credentials) {
            const snapshot = await deps.credentials.session(context.id, {
              pairing: input.probe === true,
            });
            context.current = snapshot.isCurrent;
            privateInputs.set(privateInput, {
              password: snapshot.password,
              // Explicit Pair requests a fresh PIN even when an older key exists.
              pairingKey: input.probe ? null : snapshot.pairingKey,
            });
            const row = outputs.get(context.id);
            const incarnation = outputs.revision(context.id);
            receipts.set(privateInput, async (change) => {
              if (beginPairingCommit && change.key === null) {
                throw new Error('Explicit pairing did not produce a key');
              }
              const current = () => {
                const latest = outputs.get(context.id);
                return change.isCurrent() && context.authority() &&
                  context.current() &&
                  outputs.revision(context.id) === incarnation &&
                  latest?.host === row?.host && latest?.port === row?.port &&
                  latest?.receiverIdentity === row?.receiverIdentity;
              };
              await snapshot.acceptPairing(
                change.key,
                current,
                beginPairingCommit,
              );
            });
          }
          const result = await admitted.activate(permit, privateInput, {
            onEvent: lifecycle.onEvent,
            publish(transport) {
              let closing: Promise<void> | undefined;
              const close = () =>
                closing ??= (async () => {
                  try {
                    await transport.close();
                    retained?.release();
                    release();
                  } catch (error) {
                    failed(error);
                    throw error;
                  }
                })();
              closers.set(transport, close);
              published = {
                send: (command) => transport.send(command),
                pcm: (chunk) => transport.pcm(chunk),
                ownsSharedFeed: () => transport.ownsSharedFeed(),
                cancelPcm: () => transport.cancelPcm(),
                close,
              };
              owner?.register(
                close,
                published,
                () => attachmentIds.get(transport),
              );
              lifecycle.publish(published);
            },
          });
          return result.ok ? { ok: true, value: published! } : result;
        } catch {
          // No arbitrary dependency error (or plaintext) crosses into public state.
          return {
            ok: false,
            error: new PreparationError(
              'start-failed',
              'Speaker credentials unavailable',
            ),
          };
        } finally {
          if (!published) {
            retained?.release();
            // Do not let a canceled queued attempt bypass an earlier cleanup.
            if (previous) void previous.then(release, failed);
            else release();
          }
          void released.then(() => {
            if (releases.get(receiver) === released) {
              releases.delete(receiver);
            }
          }, () => {});
          privateInputs.delete(privateInput);
          receipts.delete(privateInput);
          streamInputs.delete(privateInput);
        }
      };
      if (!context.stream) return await activate();
      try {
        return await context.stream.operations.run(activate);
      } catch {
        return {
          ok: false,
          error: new PreparationError('cancelled', 'Playback stream closed'),
        };
      }
    },
  };
  const accept = (id: string, service: MdnsService) => {
    const row = outputs.get(id, { includeIgnored: true });
    if (!row?.host) return;
    receiverIdentity(id, service);
    const hasPassword = passwordRequiredFromTxt(service.txt);
    if ((row.hasPassword ?? false) !== hasPassword) {
      outputs.update(id, { hasPassword });
    }
    const profile = profileFromService(service, row.host);
    protocol.observe(id, {
      config: profile,
      source: 'dns-sd',
      expiresAt: Date.now() + service.ttlMs,
    });
    if (row.requiresAuth !== profile.requiresAuth) {
      outputs.update(id, { requiresAuth: profile.requiresAuth });
    }
  };
  return {
    capacity,
    admission,
    protocol,
    createStream(capacity?: PlaybackCapacity): AirplayPlaybackStream {
      const owner = newStreamOwner(capacity);
      streams.set(owner.stream, owner);
      return owner.stream;
    },
    async preparePlayback(id: string, signal: AbortSignal): Promise<boolean> {
      const revision = outputs.revision(id);
      const owner = outputs.get(id);
      const current = outputAuthority(outputs, id);
      const result = await protocol.prepare({
        id,
        signal,
        targetRevision: admission.describe(id).targetRevision,
        isCurrent: () =>
          owner !== null && outputPlayerId(owner) !== null && current() &&
          outputs.revision(id) === revision,
      });
      // Preparation supplies facts, not a start grant. The boot owns activation.
      return result.ok;
    },
    describe(id: string): SpeakerAdapterView {
      const preparation = admission.describe(id);
      const facts = protocol.facts(id);
      const saved = sessions.get(id);
      return {
        preparation,
        abilities: facts ? airplayAbilities(facts) : null,
        session: structuredClone(
          saved?.key === sessionKey(id) ? saved.view : {
            connection: 'disconnected',
            authentication: 'none',
          },
        ),
      };
    },
    sessionChanged(
      id: string,
      view: SpeakerSessionView,
      isCurrent: () => boolean = () => true,
    ) {
      if (!isCurrent()) return;
      const key = sessionKey(id), previous = sessions.get(id);
      if (
        previous?.key === key &&
        JSON.stringify(previous.view) === JSON.stringify(view)
      ) return;
      sessions.set(id, { key, view: structuredClone(view) });
      deps.changed?.();
    },
    observe: accept,
    observationId(service: MdnsService): string {
      const parsed = airplayInstance(service.name);
      if (!parsed) {
        throw new PreparationError('invalid', 'Receiver identity is missing');
      }
      const rows = outputs.list({ includeIgnored: true }).filter((o) =>
        o.type === 'AirPlay'
      );
      // An acquired identity wins over endpoint aliases, including after restart.
      const known = outputs.identity({
        id: parsed.id,
        type: 'AirPlay',
        receiverIdentity: parsed.id,
      });
      if (rows.some((row) => row.id === known)) return known;
      const provisional = rows.find((o) =>
        o.receiverIdentity === undefined &&
        sameAirplayAddress(o.host, service.address) &&
        (o.port === undefined || o.port === service.port)
      );
      return provisional?.id ?? parsed.id;
    },
    withdraw(id: string, source?: CommandSource) {
      // Withdrawal is not forgetting: revoke live facts/attempts first, then
      // release only observation-owned registry entries.
      admission.invalidate(id);
      outputs.withdraw(id, source);
    },
    register(
      row: OutputRegistration,
      source?: CommandSource,
      service?: MdnsService,
    ) {
      let id = row.id;
      if (service) {
        id = outputs.register({
          ...row,
          hasPassword: passwordRequiredFromTxt(service.txt),
          receiverIdentity: receiverIdentity(id, service),
        }, source);
      } else id = outputs.restore(row, source);
      if (service) {
        try {
          accept(id, service);
        } catch (error) {
          protocol.fail(
            id,
            error instanceof PreparationError
              ? error
              : new PreparationError('invalid', 'invalid receiver observation'),
          );
        }
      }
      return id;
    },
    async registerAddress(
      input: {
        name?: string;
        host: string;
        port?: number;
        connectionStrategy?: OutputRegistration['connectionStrategy'];
      },
      source?: CommandSource,
    ) {
      const host = normalizeAirplayAddress(input.host);
      const receiverRevisions = new Map(configurationRevisions);
      const candidates = outputs.list({ includeIgnored: true }).filter((o) =>
        o.type === 'AirPlay' && sameAirplayAddress(o.host, host)
      );
      const existing = candidates.find((o) => o.port === input.port) ??
        (input.port === undefined && candidates.length === 1
          ? candidates[0]
          : undefined);
      let id = existing?.id ??
        airplayOutputId(
          input.port === undefined ? host : `${host}:${input.port}`,
        );
      id = outputs.restore(
        existing ?? {
          id,
          name: input.name ?? host,
          host,
          type: 'AirPlay',
          selected: outputs.get(id, { includeIgnored: true })?.selected ??
            false,
          volume: outputs.airplayRegistrationVolume(id),
          ...(input.port === undefined ? {} : { port: input.port }),
          ...(input.connectionStrategy === undefined
            ? {}
            : { connectionStrategy: input.connectionStrategy }),
        },
        source,
      );
      const configureAddress = () =>
        outputs.restore({
          ...outputs.get(id, { includeIgnored: true })!,
          host,
          ...(input.port === undefined ? {} : { port: input.port }),
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.connectionStrategy === undefined
            ? {}
            : { connectionStrategy: input.connectionStrategy }),
        }, source);
      let revision = outputs.revision(id);
      const isCurrent = () =>
        outputs.get(id, { includeIgnored: true }) !== null &&
        outputs.revision(id) === revision;
      const controller = new AbortController();
      // Catalog preparation has no playback authority; permits are discarded.
      // In particular, an ignored receiver can be explicitly adopted without
      // granting it the playback authority that ignore revokes.
      const prepared = await admitted.prepare({
        id,
        targetRevision: admission.describe(id).targetRevision,
        signal: controller.signal,
        refresh: true,
        isCurrent,
      });
      const resolved = outputs.identity({ id, type: 'AirPlay' });
      if (
        !prepared.ok &&
        (prepared.error.code === 'invalid' ||
          prepared.error.code === 'unsupported')
      ) {
        // An already adopted endpoint may report failed preparation without
        // changing its durable configuration. Rejection never grants adoption.
        return outputs.lifetime(id).adopted
          ? outputs.get(id, { includeIgnored: true })
          : null;
      }
      // Acquiring a known hardware ID retires the provisional row and its
      // permit. Follow that identity, rather than treating resolution as a
      // cancelled address command. Actual forget/ignore cancellation never
      // binds the identity (prepare fences it before registration).
      if (
        !prepared.ok && prepared.error.code === 'cancelled' && resolved === id
      ) {
        if (
          isCurrent() && !outputs.lifetime(id).adopted &&
          !outputs.ignored().includes(id)
        ) {
          admission.invalidate(id);
          outputs.unregister(id, source);
        }
        return null;
      }
      if (resolved !== id) {
        admission.invalidate(id);
        id = resolved;
        revision = outputs.revision(id);
        const canonical = await admitted.prepare({
          id,
          targetRevision: admission.describe(id).targetRevision,
          signal: controller.signal,
          refresh: true,
          isCurrent,
        });
        if (!canonical.ok) return null;
      }
      if (!isCurrent()) return null;
      const acquired = outputs.get(id, { includeIgnored: true });
      if (
        acquired?.receiverIdentity !== undefined &&
        receiverRevisions.get(acquired.receiverIdentity) !==
          configurationRevisions.get(acquired.receiverIdentity)
      ) {
        // An alias lookup begun before forget/ignore cannot re-adopt that receiver.
        if (!outputs.lifetime(id).adopted) {
          admission.invalidate(id);
          outputs.unregister(id, source);
        }
        return null;
      }
      if (!isCurrent()) return null;
      configureAddress();
      return await outputs.adopt(id);
    },
    /** End address lookups. Admission stays open: sessions close through it. */
    cancel() {
      resolver.close();
    },
    close() {
      resolver.close();
      admission.close();
    },
  };
}

export type AirplayDevices = ReturnType<typeof createAirplayDevices>;
