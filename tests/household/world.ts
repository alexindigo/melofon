// The house around the server, in its own process: fake AirPlay speakers with
// unicast DNS-SD answers, a radio station and a podcast host.
import dgram from 'node:dgram';
import { airplayAnswer } from '../mdns-builder.ts';
import { type FakeRaop, startFakeRaop } from '../helpers/fake-raop.ts';
import { type Heard, RADIO_CODE } from './checks.ts';
import { heardAt } from './receiver.ts';
import { podcastFeed } from './fixtures.ts';

export type SpeakerMode = 'up' | 'gone' | 'hung' | 'slow';

const count = Number(Deno.args[0]);
const port = Number(Deno.args[1]);
const basePort = 7100;
const episodeDirectory = Deno.args[2];

type Reply = 'ok' | 'refuse' | 'omit';
type Speaker = {
  mode: SpeakerMode;
  heard: Heard | null;
  packets: number;
  fake: FakeRaop | null;
  released: PromiseWithResolvers<void>;
  uncertaintyMs: number | null;
  issues: string[];
};
const speakers: Speaker[] = [];

async function start(index: number) {
  const speaker = speakers[index];
  // A hung speaker accepts requests and stops answering them.
  const answer = async () => {
    if (speaker.mode === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    while (speaker.mode === 'hung') await speaker.released.promise;
  };
  for (let attempt = 0;; attempt++) {
    try {
      speaker.fake = await startFakeRaop({
        bindAddress: `127.0.0.${11 + index}`,
        captureWire: true,
        port: basePort + index,
        get withholdTeardownReply() {
          return speaker.mode === 'hung';
        },
        beforeRecordReply: answer,
        beforeFlushReply: answer,
        async parameterReply(): Promise<Reply> {
          await answer();
          return 'ok';
        },
        onAudio() {
          speaker.packets++;
        },
      });
      return;
    } catch (error) {
      if (attempt === 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

function advertise(index: number) {
  const address = `127.0.0.${11 + index}`;
  const socket = dgram.createSocket('udp4');
  socket.bind(5353, address);
  socket.on('message', (message, peer) => {
    if (speakers[index].mode === 'gone' || speakers[index].mode === 'hung') {
      return;
    }
    const id = message.readUInt16BE(0);
    const name = `AABBCCDDEE0${index}@Speaker ${index + 1}._raop._tcp.local`;
    socket.send(
      airplayAnswer({
        id,
        instance: name,
        host: `speaker-${index + 1}.local`,
        address: address.split('.').map(Number),
        port: basePort + index,
        // Unencrypted and without a PIN, so that the audio can be read.
        txt: ['tp=UDP', 'am=AppleTV2,1', 'sr=44100', 'ss=16', 'ch=2'],
        questions: questions(message),
      }),
      peer.port,
      peer.address,
    );
  });
}

function questions(message: Uint8Array) {
  let name = '';
  let at = 12;
  while (message[at]) {
    const size = message[at];
    name += (name ? '.' : '') +
      new TextDecoder().decode(message.subarray(at + 1, at + 1 + size));
    at += size + 1;
  }
  return [{ name, type: message[at + 1] * 256 + message[at + 2] }];
}

async function setMode(index: number, mode: SpeakerMode) {
  const speaker = speakers[index];
  if (speaker.mode === mode) return;
  speaker.mode = mode;
  speaker.released.resolve();
  speaker.released = Promise.withResolvers();
  if (mode === 'gone') {
    speaker.fake?.close();
    speaker.fake = null;
  } else if (!speaker.fake) await start(index);
}

for (let index = 0; index < count; index++) {
  speakers.push({
    mode: 'up',
    heard: null,
    packets: 0,
    fake: null,
    released: Promise.withResolvers(),
    uncertaintyMs: null,
    issues: [],
  });
  await start(index);
  advertise(index);
}

let radio: 'on' | 'dropped' | 'stalled' = 'on';
let muted = false;
let published = false;

function radioStream() {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer), text = new TextEncoder();
  header.set(text.encode('RIFF'), 0);
  view.setUint32(4, 0xffffffff, true);
  header.set(text.encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, 44100, true);
  view.setUint32(28, 176400, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  header.set(text.encode('data'), 36);
  view.setUint32(40, 0xffffffff, true);
  const started = Date.now();
  let sent = 0;
  let timer: ReturnType<typeof setInterval>;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(header);
      timer = setInterval(() => {
        if (radio === 'dropped') {
          clearInterval(timer);
          controller.close();
          return;
        }
        // Real time plus a short burst, as stations do.
        const due = Math.floor((Date.now() - started) / 100) + 30;
        if (radio === 'stalled') return;
        while (sent < due && (controller.desiredSize ?? 0) > -20) {
          const pcm = new Int16Array(4410 * 2);
          for (let i = 0; i < pcm.length; i += 2) {
            pcm[i] = RADIO_CODE;
            pcm[i + 1] = Math.floor(sent / 10) % 30000;
          }
          controller.enqueue(new Uint8Array(pcm.buffer));
          sent++;
        }
      }, 100);
    },
    cancel() {
      clearInterval(timer);
    },
  });
}

Deno.serve({ hostname: '0.0.0.0', port, onListen() {} }, async (request) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/fault/mute/')) {
    muted = url.pathname.endsWith('/on');
    return new Response('ok');
  }
  const mode = url.pathname.match(/^\/speakers\/(\d+)\/(\w+)$/);
  if (mode) {
    await setMode(Number(mode[1]), mode[2] as SpeakerMode);
    return new Response('ok');
  }
  if (url.pathname === '/speakers') {
    for (const speaker of speakers) {
      if (!speaker.fake) continue;
      for (const session of speaker.fake.sessions) {
        const sample = heardAt(session, speaker.fake.nowMs(), Date.now());
        if (sample.heard && sample.heard.atMs > (speaker.heard?.atMs ?? 0)) {
          speaker.heard = sample.heard;
        }
        speaker.uncertaintyMs = sample.uncertaintyMs;
        speaker.issues = sample.issues;
      }
      const sessions = speaker.fake.sessions;
      for (let i = sessions.length - 1; i >= 0; i--) {
        if (
          sessions[i].closedAtMs !== null &&
          speaker.fake.nowMs() - sessions[i].closedAtMs! > 30000
        ) sessions.splice(i, 1);
      }
    }
    return Response.json(
      speakers.map(({ mode, heard, packets, fake, uncertaintyMs, issues }) => ({
        mode,
        heard: muted ? null : heard,
        packets,
        uncertaintyMs,
        issues,
        open: fake?.sessions.filter((s) => s.closedAtMs === null).length ?? 0,
      })),
    );
  }
  if (url.pathname.startsWith('/radio/set/')) {
    radio = url.pathname.split('/')[3] as typeof radio;
    return new Response('ok');
  }
  if (url.pathname === '/radio') {
    if (radio === 'dropped') return new Response('off air', { status: 503 });
    return new Response(radioStream(), {
      headers: { 'content-type': 'audio/wav', 'icy-name': 'House Radio' },
    });
  }
  if (url.pathname === '/podcast/publish') {
    published = true;
    return new Response('ok');
  }
  if (url.pathname === '/podcast.xml') {
    return new Response(podcastFeed(url.origin, published), {
      headers: { 'content-type': 'application/rss+xml' },
    });
  }
  const enclosure = /^\/episode-([1-4])\.flac$/.exec(url.pathname);
  if (enclosure && episodeDirectory) {
    return new Response(
      await Deno.readFile(`${episodeDirectory}/episode-${enclosure[1]}.flac`),
      {
        headers: { 'content-type': 'audio/flac' },
      },
    );
  }
  return new Response('not found', { status: 404 });
});
console.log('world ready');
