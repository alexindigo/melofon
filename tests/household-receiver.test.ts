import { assert, assertEquals } from '@std/assert';
import type { FakeRaopSession, RaopWireEvent } from './helpers/fake-raop.ts';
import { heardAt, receiverWindow } from './household/receiver.ts';

function wireFixture(): FakeRaopSession {
  const audio = { address: '127.0.0.1', port: 4000 };
  const control = { address: '127.0.0.1', port: 4001 };
  const timing = { address: '127.0.0.1', port: 4002 };
  const senderControl = { address: '127.0.0.1', port: 5001 };
  const senderTiming = { address: '127.0.0.1', port: 5002 };
  const request = new Uint8Array(32), reply = new Uint8Array(32);
  request.set([0x80, 0xd2, 1, 0]);
  new DataView(request.buffer).setBigUint64(24, 0x1234000000000000n);
  reply.set([0x80, 0xd3, 1, 0]);
  reply.set(request.subarray(24), 8);
  new DataView(reply.buffer).setBigUint64(16, 0x9123456700000000n);
  new DataView(reply.buffer).setBigUint64(24, 0x9123456700000000n);
  const sync = new Uint8Array(20);
  sync.set([0x90, 0xd4, 0, 7]);
  const origin = 0xffffff00;
  new DataView(sync.buffer).setUint32(4, (origin - 88200) >>> 0);
  new DataView(sync.buffer).setUint32(16, origin);
  new DataView(sync.buffer).setBigUint64(8, 0x9123456800000000n);
  // Independent uncompressed ALAC stereo block containing a song/second mark.
  const bits: number[] = [];
  function put(n: number, width: number) {
    for (let i = width - 1; i >= 0; i--) bits.push(n >>> i & 1);
  }
  put(1, 3);
  put(0, 16);
  put(0, 1);
  put(0, 2);
  put(1, 1);
  for (let i = 0; i < 352; i++) {
    put(1700, 16);
    put(93, 16);
  }
  put(7, 3);
  const packet = new Uint8Array(12 + Math.ceil(bits.length / 8));
  packet.set([0x80, 0x60]);
  new DataView(packet.buffer).setUint16(2, 65535);
  new DataView(packet.buffer).setUint32(4, origin);
  new DataView(packet.buffer).setUint32(8, 1234);
  bits.forEach((bit, i) => packet[12 + (i >> 3)] |= bit << (7 - (i & 7)));
  return {
    sdp:
      'a=rtpmap:96 AppleLossless\r\na=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\n',
    endpoints: { audio, control, timing, senderControl, senderTiming },
    wire: [
      {
        kind: 'timing-request',
        atMs: 0,
        data: request,
        peer: senderTiming,
        local: timing,
      },
      {
        kind: 'timing-reply',
        atMs: 2,
        data: reply,
        peer: senderTiming,
        local: timing,
      },
      {
        kind: 'record',
        atMs: 1000,
        rtpInfo: `seq=65536;rtptime=${origin}`,
        latencyFrames: 11025,
      },
      {
        kind: 'control',
        atMs: 1002,
        data: sync,
        peer: senderControl,
        local: control,
      },
      {
        kind: 'audio',
        atMs: 1010,
        data: packet,
        peer: senderControl,
        local: audio,
      },
    ],
  } as FakeRaopSession;
}

Deno.test('household receiver: arrival is not sound; only the measured presentation clock produces a mark', () => {
  const f = wireFixture();
  assertEquals(heardAt(f, 1010, 10000).heard, null);
  const sample = heardAt(f, 3260, 10000);
  assertEquals(sample.issues, []);
  assertEquals(sample.uncertaintyMs, 1);
  assertEquals(sample.heard?.code, 1700);
  assertEquals(sample.heard?.second, 93);
  assert(sample.heard && sample.heard.atMs > 9998 && sample.heard.atMs < 10000);
});

Deno.test('household receiver: three hours retain sparse sequence-wrap anchors, not every audio packet', () => {
  const f = wireFixture();
  const wire = f.wire.filter((event) => event.kind !== 'audio');
  for (let second = 0; second <= 10800; second++) {
    const data = new Uint8Array(12);
    new DataView(data.buffer).setUint16(2, second * 125 % 65536);
    wire.push({
      kind: 'audio',
      atMs: second * 1000 + 1010,
      data,
      peer: f.endpoints!.senderControl!,
      local: f.endpoints!.audio,
    });
  }
  const bounded = receiverWindow(wire, 10801010);
  assert(bounded.length < 110);
  assertEquals(
    bounded.filter((event) => event.kind === 'timing-request').length,
    1,
  );
  assertEquals(
    bounded.filter((event) => event.kind === 'timing-reply').length,
    1,
  );
  assertEquals(receiverWindow(bounded, 10801010), bounded);
});

Deno.test('household receiver: a new wire epoch discards earlier audio but retains clock and RECORD evidence', () => {
  const f = wireFixture();
  const flush: RaopWireEvent = {
    kind: 'flush',
    atMs: 2000,
    rtpInfo: 'seq=0;rtptime=1000',
  };
  const bounded = receiverWindow([...f.wire, flush], 2000);
  assertEquals(bounded.some((event) => event.kind === 'audio'), false);
  assertEquals(bounded.some((event) => event.kind === 'record'), true);
  assertEquals(bounded.at(-1), flush);
});

Deno.test('household receiver: sparse three-hour replay preserves sequence wraps and final measured playout', () => {
  const f = wireFixture();
  const original = f.wire.find((event) => event.kind === 'audio')!;
  if (!('data' in original)) throw new Error('Missing audio fixture');
  const intervalMs = 15000 * 352 * 1000 / 44100;
  for (let i = 1; i <= 91; i++) {
    const data = original.data.slice();
    const view = new DataView(data.buffer);
    view.setUint16(2, (65535 + i * 15000) % 65536);
    view.setUint32(4, (0xffffff00 + i * 15000 * 352) >>> 0);
    f.wire.push({
      kind: 'audio',
      atMs: 1010 + i * intervalMs,
      data,
      peer: f.endpoints!.senderControl!,
      local: f.endpoints!.audio,
    });
  }
  const throughMs = 3260 + 91 * intervalMs;
  const first = heardAt(f, throughMs, 20000);
  assertEquals(first.issues, []);
  assertEquals(first.heard?.code, 1700);
  assertEquals(first.heard?.second, 93);
  assert(first.heard && first.heard.atMs > 19998);
  assertEquals(heardAt(f, throughMs, 20000), first);
});
