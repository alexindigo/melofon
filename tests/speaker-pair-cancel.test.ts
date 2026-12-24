import { assert, assertEquals, assertRejects } from '@std/assert';
import { HttpError } from '@pathfinder/pathfinder';
import { core } from '../layers/melofon/errors.ts';
import type { AirplaySpawn } from '../src/boots/airplay-profile.ts';
import { SpeakerError } from '../src/speaker-errors.ts';
import { engineForTesting, type Queries } from '../src/store/engine.ts';
import {
  pairingKey,
  receiver,
  speakerConsumer,
  speakerMedia,
} from './helpers/speaker-consumer.ts';

async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'pair-cancel-' });
  await speakerMedia(dir);
  let holdStart = false;
  let active!: {
    closed: boolean;
    event: Parameters<AirplaySpawn>[0];
    receipt: NonNullable<Parameters<AirplaySpawn>[1]>;
  };
  const started = Promise.withResolvers<void>();
  const releaseStart = Promise.withResolvers<void>();
  let closeGate: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  const closing = Promise.withResolvers<void>();
  const spawn: AirplaySpawn = (event, receipt) => {
    const driver: typeof active = { closed: false, event, receipt: receipt! };
    active = driver;
    return {
      transport: {
        send: () => Promise.resolve(),
        pcm: () => Promise.resolve(),
        async close() {
          driver.closed = true;
          releaseStart.resolve();
          closing.resolve();
          if (closeGate && !(await closeGate.promise)) {
            throw new Error('Fixture transport close failure');
          }
        },
        cancelPcm() {},
        ownsSharedFeed: () => false,
      },
      start() {
        if (holdStart) {
          started.resolve();
          return releaseStart.promise;
        }
        event('state', 'password');
        return Promise.resolve();
      },
    };
  };
  const service = receiver(1, 7000, { sf: '200' });
  const t = await speakerConsumer(dir, [service], {
    root: crypto.randomUUID(),
    spawn,
  });
  t.discover(service);
  const response = async (r: Response, status: number) => {
    const body = await r.text();
    assertEquals(r.status, status, body);
    return body;
  };
  await response(await t.write('1', 'adopt'), 200);
  const key = pairingKey();
  return {
    ...t,
    response,
    deletePair: () => t.write('1', 'pair', 'DELETE'),
    stored: () => t.f.store.speakers.loadCredential('1', 'pairing-key'),
    state: async () => (await t.read('1')).airplay.pairing?.state ?? null,
    close: async () => {
      releaseStart.resolve();
      closeGate?.resolve(true);
      await t.close();
      await Deno.remove(dir, { recursive: true });
    },
    holdStart: () => {
      holdStart = true;
      return started.promise;
    },
    holdClose: () => {
      closeGate = Promise.withResolvers<boolean>();
      return { seen: closing.promise, release: closeGate.resolve };
    },
    complete: () => {
      active.event('credential', 'saved');
      active.event('state', 'stopped');
    },
    submit: async () => {
      await response(await t.write('1', 'pin', 'POST', { pin: '1234' }), 202);
    },
    receipt: () => {
      const driver = active;
      return driver.receipt({
        key,
        revision: 1n,
        isCurrent: () => !driver.closed,
      });
    },
    closed: () => active.closed,
  };
}

for (const state of ['preparing', 'awaitingPin', 'pairing'] as const) {
  Deno.test(`DELETE pair cancels ${state}, stays idle and saves no credential`, async () => {
    const t = await setup();
    let start: Promise<Response> | undefined;
    try {
      const started = state === 'preparing' ? t.holdStart() : undefined;
      if (started) {
        start = t.write('1', 'pair');
        await started;
      } else await t.response(await t.write('1', 'pair'), 202);
      if (state === 'pairing') await t.submit();
      assertEquals(await t.state(), state);
      await t.response(await t.deletePair(), 204);
      if (start) {
        await t.response(await start, 202);
        start = undefined;
      }
      assertEquals(await t.state(), null);
      assert(t.closed());
      if (state === 'pairing') await assertRejects(t.receipt);
      assertEquals(await t.stored(), null);
      await t.response(await t.deletePair(), 204);
      await t.response(await t.write('missing', 'pair', 'DELETE'), 404);
    } finally {
      try {
        await t.close();
      } finally {
        await start?.catch(() => {});
      }
    }
  });
}

for (const outcome of ['cancelled', 'complete', 'failed'] as const) {
  Deno.test(`pairing cancellation at the commit boundary: ${outcome}`, async () => {
    const t = await setup();
    const hold = holdWrite(
      t,
      outcome === 'cancelled' ? 'write' : 'commit',
      outcome === 'failed',
    );
    let receipt: Promise<boolean> | undefined;
    let cancellation: Promise<unknown> | undefined;
    try {
      await t.response(await t.write('1', 'pair'), 202);
      await t.submit();
      assertEquals(await t.state(), 'pairing');
      receipt = t.receipt().then(() => true, () => false);
      await hold.seen;
      // Drive the already-authenticated operation: HTTP auth also uses the
      // single store lane and cannot pass a deliberately held transaction.
      cancellation = core(() => t.cancelPairing('1')).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (outcome === 'cancelled') {
        assertEquals(await cancellation, undefined);
        assert(t.closed());
      } else {
        // The owner starts synchronously at operation admission. It must not
        // release the transport until it knows whether the write committed.
        assertEquals(t.closed(), false);
      }
      hold.release();
      assertEquals(await receipt, outcome === 'complete');
      const reply = await cancellation;
      if (outcome === 'complete') {
        assert(reply instanceof HttpError);
        assertEquals(reply.status, 409);
        assertEquals(reply.body, {
          code: 'pairing_completed',
          message: 'Pairing finished before it could be cancelled',
          details: { state: 'complete' },
        });
        assertEquals(await t.state(), 'complete');
        assert((await t.stored()) !== null);
        await t.response(await t.deletePair(), 204);
        assertEquals(await t.state(), 'complete');
      } else {
        assertEquals(await t.stored(), null);
        if (outcome === 'failed') {
          assert(reply instanceof HttpError);
          assertEquals(reply.status, 500);
          assertEquals(await t.state(), 'pairing');
          await t.response(await t.deletePair(), 204);
        }
        assertEquals(await t.state(), null);
      }
    } finally {
      hold.restore();
      await receipt;
      await cancellation;
      await t.close();
    }
  });
}

Deno.test('pairing keeps the receiver reserved after losing membership during commit', async () => {
  const t = await setup();
  const hold = holdWrite(t, 'commit', false);
  let receipt: Promise<void> | undefined;
  try {
    await t.response(await t.write('1', 'pair'), 202);
    await t.submit();
    receipt = t.receipt();
    void receipt.catch(() => {});
    await hold.seen;
    // Change membership without waiting in the held store lane. This also
    // interrupts the attempt, but COMMIT still owns its transport.
    assert(t.outputs.setMembers(1, ['1']));
    assertEquals(t.closed(), false);
    const start = t.pair('1');
    void start.catch(() => {});
    // An admitted Pair publishes 'preparing' synchronously, then waits for
    // settings from the held store lane. Fail before awaiting in that case.
    assertEquals(t.devices.describe('1').session?.pairing, undefined);
    const pairBusy = await assertRejects(() => start, SpeakerError);
    assertEquals(pairBusy.code, 'speaker_busy');
    const retryBusy = await assertRejects(() => t.retry('1'), SpeakerError);
    assertEquals(retryBusy.code, 'speaker_busy');
    hold.release();
    await receipt;
    assert(t.closed());
    // The fake transport physically closes before the retirement promise's
    // continuations finish. Use the normal authenticated path for the next Pair.
    await t.response(await t.write('1', 'pair'), 202);
    assertEquals(await t.state(), 'awaitingPin');
    assertEquals(t.closed(), false);
  } finally {
    hold.restore();
    await receipt?.catch(() => {});
    await t.close();
  }
});

Deno.test('credential replacement joins the retirement of a completed pairing', async () => {
  const t = await setup();
  const close = t.holdClose();
  let replacement: Promise<void> | undefined;
  try {
    await t.response(await t.write('1', 'pair'), 202);
    await t.submit();
    await t.receipt();
    t.complete();
    await close.seen;
    assertEquals(await t.state(), 'complete');
    const saved = Promise.withResolvers<void>();
    replacement = t.changeCredentials('1', () => {
      saved.resolve();
      return Promise.resolve();
    });
    void replacement.catch(() => {});
    await saved.promise;
    close.release(false);
    await assertRejects(
      () => replacement!,
      Error,
      'Speaker session could not be released',
    );
  } finally {
    close.release(true);
    await replacement?.catch(() => {});
    await t.close();
  }
});

/** Hold the real credential transaction before or after its commit decision.
 * No sleeps, no parallel connection and no credential values in the receipt. */
function holdWrite(
  t: Awaited<ReturnType<typeof setup>>,
  at: 'write' | 'commit',
  fail: boolean,
) {
  const engine = engineForTesting(t.f.store);
  const exclusive = engine.exclusive.bind(engine);
  const seen = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  engine.exclusive = <T>(fn: (q: Queries) => Promise<T>) =>
    exclusive((q) => {
      let credential = false;
      return fn({
        ...q,
        async run(sql: string) {
          const insert = sql.startsWith('INSERT INTO speaker_credentials');
          credential ||= insert;
          if (
            (at === 'write' && insert) ||
            (at === 'commit' && credential && sql === 'COMMIT')
          ) {
            seen.resolve();
            await release.promise;
            if (fail) throw new Error('Fixture commit failure');
          }
          await q.run(sql);
        },
      });
    });
  return {
    seen: seen.promise,
    release: release.resolve,
    restore() {
      release.resolve();
      engine.exclusive = exclusive;
    },
  };
}
