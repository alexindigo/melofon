import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createHash } from 'node:crypto';
import {
  cleanReceiveParts,
  createFileReceiver,
  createReceivePart,
  type FileReceiveCode,
  removeReceivePart,
} from '../src/file-receive.ts';
import { idleClock } from './helpers/idle-clock.ts';

class ReceiveError extends Error {
  constructor(
    readonly code: FileReceiveCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}
const receiver = createFileReceiver((code, message, field) =>
  new ReceiveError(code, message, field)
);
const bytes = new TextEncoder().encode('generated receiver fixture');
const sha256 = createHash('sha256').update(bytes).digest('hex');

/** A limit which is never reached. */
const idle = idleClock().deadline.bind(undefined, 1);

function body(value = bytes) {
  return new Blob([value]).stream();
}

Deno.test('file receiver preserves strict optional length and canonical digest parsing', () => {
  assertEquals(receiver.length(), undefined);
  assertEquals(receiver.length(null), undefined);
  assertEquals(receiver.length('0'), 0);
  assertEquals(receiver.length('0012'), 12);
  assertEquals(receiver.length('9007199254740991'), Number.MAX_SAFE_INTEGER);
  for (
    const value of ['', ' 1', '+1', '-1', '1.0', '1e2', '9007199254740992']
  ) {
    const error = assertThrows(() => receiver.length(value), ReceiveError);
    assertEquals(error.code, 'invalid_field');
    assertEquals(error.field, 'Content-Length');
    assertEquals(error.message, 'Invalid Content-Length');
  }
  assertEquals(receiver.digest(), undefined);
  assertEquals(receiver.digest(null), undefined);
  const digest = createHash('sha256').update(bytes).digest('base64');
  assertEquals(receiver.digest(`sha-256=:${digest}:`), sha256);
  for (
    const value of [
      '',
      'sha256=abc',
      'sha-256=:abc:',
      'sha-256=:' + 'A'.repeat(42) + 'B=:',
      `sha-256=:${digest}:, sha-256=:${digest}:`,
    ]
  ) {
    const error = assertThrows(() => receiver.digest(value), ReceiveError);
    assertEquals(error.code, 'invalid_field');
    assertEquals(error.field, 'Content-Digest');
    assertEquals(error.message, 'Invalid Content-Digest');
  }
});

Deno.test('file receiver hashes complete chunks with and without a disk target', async () => {
  const directory = await Deno.makeTempDir();
  const part = await createReceivePart(directory);
  try {
    for (const file of [undefined, part.file]) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 7));
          controller.enqueue(new Uint8Array());
          controller.enqueue(bytes.subarray(7));
          controller.close();
        },
      });
      assertEquals(
        await receiver.receive(
          stream,
          new AbortController().signal,
          idle,
          bytes.length,
          bytes.length,
          sha256,
          file,
        ),
        { sizeBytes: bytes.length, sha256 },
      );
      assertEquals(stream.locked, false);
    }
    assertEquals(await Deno.readFile(part.path), bytes);
  } finally {
    await part.file.close();
    await removeReceivePart(directory, part.path);
    await Deno.remove(directory);
  }
});

Deno.test('file receiver completes short disk writes without losing bytes', async () => {
  const directory = await Deno.makeTempDir();
  const part = await createReceivePart(directory);
  let writes = 0;
  try {
    const target = {
      write(buffer: Uint8Array) {
        writes++;
        return part.file.write(buffer.subarray(0, 2));
      },
    };
    assertEquals(
      await receiver.receive(
        body(),
        new AbortController().signal,
        idle,
        bytes.length,
        undefined,
        undefined,
        target,
      ),
      { sizeBytes: bytes.length, sha256 },
    );
    assert(writes > 1);
    assertEquals(await Deno.readFile(part.path), bytes);
  } finally {
    await part.file.close();
    await removeReceivePart(directory, part.path);
    await Deno.remove(directory);
  }
});

Deno.test('file receiver retains exact missing, interrupted, length, digest and limit errors', async () => {
  for (
    const [stream, max, length, digest, code, message] of [
      [
        null,
        100,
        undefined,
        undefined,
        'upload_incomplete',
        'Upload body is missing',
      ],
      [
        body(new Uint8Array()),
        100,
        undefined,
        undefined,
        'upload_incomplete',
        'Upload verification failed',
      ],
      [body(), 1, 1, undefined, 'too_large', 'Upload is too large'],
      [
        body(),
        100,
        1,
        undefined,
        'upload_incomplete',
        'Upload length mismatch',
      ],
      [
        body(),
        100,
        bytes.length + 1,
        undefined,
        'upload_incomplete',
        'Upload verification failed',
      ],
      [
        body(),
        100,
        undefined,
        '0'.repeat(64),
        'upload_incomplete',
        'Upload verification failed',
      ],
      [
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error('private transport details'));
          },
        }),
        100,
        undefined,
        undefined,
        'upload_incomplete',
        'Upload body interrupted',
      ],
    ] as const
  ) {
    const error = await assertRejects(
      () =>
        receiver.receive(
          stream,
          new AbortController().signal,
          idle,
          max,
          length,
          digest,
        ),
      ReceiveError,
      message,
    );
    assertEquals(error.code, code);
    assertEquals(error.message, message);
    assertEquals(stream?.locked ?? false, false);
  }
});

Deno.test('file receiver cancels rejected streams and ignores cancellation failures', async () => {
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      cancelled++;
      return Promise.reject(new Error('cancel failed'));
    },
  }, { highWaterMark: 0 });
  await assertRejects(
    () =>
      receiver.receive(
        stream,
        new AbortController().signal,
        idle,
        1,
        undefined,
        undefined,
      ),
    ReceiveError,
    'Upload is too large',
  );
  assertEquals(cancelled, 1);
  assertEquals(stream.locked, false);
});

Deno.test('file receiver releases a pending read on disconnect and preserves the abort reason', async () => {
  const reading = Promise.withResolvers<void>();
  const abort = new AbortController();
  const reason = new Error('fixture disconnect');
  let cancellation: unknown;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      reading.resolve();
    },
    cancel(value) {
      cancellation = value;
    },
  }, { highWaterMark: 0 });
  const pending = receiver.receive(
    stream,
    abort.signal,
    idle,
    100,
    undefined,
    undefined,
  );
  const rejected = assertRejects(() => pending, Error, reason.message);
  await reading.promise;
  abort.abort(reason);
  assertEquals(await rejected, reason);
  assertEquals(cancellation, reason);
  assertEquals(stream.locked, false);
});

/** Asks for one chunk at a time, so a test decides when each one arrives. */
function askedBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let asked = Promise.withResolvers<void>();
  let cancellation: unknown;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    pull: () => asked.resolve(),
    cancel(value) {
      cancellation = value;
    },
  }, { highWaterMark: 0 });
  return {
    stream,
    cancellation: () => cancellation,
    asked: () => asked.promise,
    async send(value: Uint8Array) {
      asked = Promise.withResolvers<void>();
      controller.enqueue(value);
      await asked.promise;
    },
    end: () => controller.close(),
  };
}

Deno.test('file receiver ends a body that falls silent as incomplete', async () => {
  const clock = idleClock();
  const sent = askedBody();
  const pending = receiver.receive(
    sent.stream,
    new AbortController().signal,
    clock.deadline.bind(undefined, 1),
    100,
    undefined,
    undefined,
  );
  const rejected = assertRejects(() => pending, ReceiveError, 'arriving');
  await sent.asked();
  await sent.send(bytes);
  clock.expire();
  assertEquals((await rejected).code, 'upload_incomplete');
  assert(sent.cancellation() instanceof DOMException);
  assertEquals(sent.stream.locked, false);
  assertEquals(clock.running(), 0);
});

Deno.test('file receiver waits afresh after every byte, not after empty chunks or its own writes', async () => {
  const clock = idleClock();
  const sent = askedBody();
  const whileWriting: number[] = [];
  const pending = receiver.receive(
    sent.stream,
    new AbortController().signal,
    clock.deadline.bind(undefined, 1),
    100,
    undefined,
    undefined,
    {
      write(buffer) {
        whileWriting.push(clock.running());
        return Promise.resolve({ bytesWritten: buffer.length });
      },
    },
  );
  await sent.asked();
  assertEquals(clock.started(), 1);
  for (let n = 1; n <= 50; n++) {
    await sent.send(new Uint8Array([n]));
    assertEquals(clock.started(), n + 1);
  }
  await sent.send(new Uint8Array());
  assertEquals(clock.started(), 51);
  sent.end();
  assertEquals((await pending).sizeBytes, 50);
  assertEquals(whileWriting, Array(50).fill(0));
  assertEquals(clock.running(), 0);
});

Deno.test('file receiver checks an already-aborted signal before reading', async () => {
  const abort = new AbortController();
  const reason = new Error('already closed');
  abort.abort(reason);
  let reads = 0;
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      reads++;
    },
    cancel() {
      cancelled++;
    },
  }, { highWaterMark: 0 });
  assertEquals(
    await assertRejects(
      () =>
        receiver.receive(stream, abort.signal, idle, 100, undefined, undefined),
      Error,
      reason.message,
    ),
    reason,
  );
  assertEquals(reads, 0);
  assertEquals(cancelled, 1);
  assertEquals(stream.locked, false);
});

Deno.test('file receiver preserves disk errno errors for the caller policy', async () => {
  const directory = await Deno.makeTempDir();
  const part = await createReceivePart(directory);
  try {
    for (const code of ['ENOSPC', 'EDQUOT', 'EACCES', 'EIO']) {
      const error = Object.assign(new Error('fixture disk failure'), { code });
      part.file.write = () => Promise.reject(error);
      const stream = body();
      assertEquals(
        await assertRejects(() =>
          receiver.receive(
            stream,
            new AbortController().signal,
            idle,
            100,
            undefined,
            undefined,
            part.file,
          )
        ),
        error,
      );
      assertEquals(stream.locked, false);
    }
  } finally {
    await part.file.close();
    await removeReceivePart(directory, part.path);
    await Deno.remove(directory);
  }
});

Deno.test('receive parts are private random exclusive files with idempotent removal', async () => {
  const directory = await Deno.makeTempDir();
  const first = await createReceivePart(directory);
  const second = await createReceivePart(directory);
  const randomUUID = crypto.randomUUID;
  try {
    assert(first.path !== second.path);
    assertEquals(
      (await Deno.stat(first.path)).mode! & 0o777,
      0o600 & ~Deno.umask(),
    );
    await first.file.write(bytes);
    crypto.randomUUID = () =>
      first.path.slice(directory.length + 1, -5) as ReturnType<
        typeof crypto.randomUUID
      >;
    const error = await assertRejects(() => createReceivePart(directory));
    assertEquals((error as { code: string }).code, 'EEXIST');
    assertEquals(await Deno.readFile(first.path), bytes);
  } finally {
    crypto.randomUUID = randomUUID;
    await first.file.close();
    await second.file.close();
    await removeReceivePart(directory, first.path);
    await removeReceivePart(directory, first.path);
    await removeReceivePart(directory, second.path);
    await Deno.remove(directory);
  }
});

Deno.test('receive part cleanup touches only owned regular names and rejects foreign parents', async () => {
  const directory = await Deno.makeTempDir();
  const outside = await Deno.makeTempDir();
  const part = await createReceivePart(directory);
  await part.file.close();
  try {
    const other = `${outside}/other.part`;
    await Deno.writeFile(other, bytes);
    await Deno.writeFile(`${directory}/other.part`, bytes);
    await Deno.mkdir(`${directory}/${crypto.randomUUID()}.part`);
    await Deno.symlink(other, `${directory}/${crypto.randomUUID()}.part`);
    await assertRejects(
      () => removeReceivePart(directory, other),
      Error,
      'Unowned upload part',
    );
    await cleanReceiveParts(directory);
    await assertRejects(() => Deno.stat(part.path), Deno.errors.NotFound);
    assertEquals([...Deno.readDirSync(directory)].length, 3);
    assertEquals(await Deno.readFile(other), bytes);
    await assertRejects(
      () => removeReceivePart(directory, `${directory}/other.part/child`),
    );
  } finally {
    await Deno.remove(directory, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});
