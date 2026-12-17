import { assert, assertEquals, assertMatch, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import {
  AV_CODEC_ID_AAC,
  AV_CODEC_ID_H264,
  AV_CODEC_ID_MP3,
  avRescaleQ,
  Decoder,
  Demuxer,
  type Frame,
} from 'node-av';
import {
  createMedia,
  type Media,
  videoStreamDimensions,
} from '../src/media.ts';
import { createStream } from '../src/stream.ts';
import { createUserService } from '../src/user.ts';
import { videoSizeParam } from '../layers/opensubsonic/params.ts';
import { apiFixture } from './helpers/api.ts';
import { createTestHttp } from './helpers/http.ts';

const CLIP =
  'tests/fixtures/library/Fixture Artist/Fixture Album/03 - Clip.mp4';
const SONG =
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3';

Deno.test('video size syntax accepts positive decimal pairs', () => {
  assertEquals(videoSizeParam('81x70'), { width: 81, height: 70 });
  for (const invalid of ['', '0x70', '81x-70', '81x70x60', '81.5x70']) {
    assertEquals(videoSizeParam(invalid), null);
  }
});

Deno.test('stream play decides HEAD video format and validates size before encoding', async () => {
  const media = createMedia();
  try {
    const stream = createStream({
      ...media,
      transcodeVideo() {
        throw new Error('HEAD must not enter the encoder');
      },
    });
    const request = new Request('http://melofon.home/rest/stream', {
      method: 'HEAD',
    });
    const file = { path: CLIP, isVideo: true };
    const direct = await stream.play(request, file, 'mp4');
    assertEquals(direct?.headers.get('accept-ranges'), 'bytes');
    const video = await stream.play(request, file, 'mp4', undefined, {
      timeOffset: 1,
    });
    assertEquals(video?.headers.get('content-type'), 'video/mp4');
    assertEquals(video?.headers.get('accept-ranges'), 'none');
    const audio = await stream.play(request, file, 'wav', undefined, {
      converted: true,
    });
    assertEquals(audio?.headers.get('content-type'), 'audio/mpeg');
    const audioWithSize = await stream.play(request, file, 'mp3', undefined, {
      videoSize: { width: 9999, height: 9999 },
    });
    assertEquals(audioWithSize?.headers.get('content-type'), 'audio/mpeg');
    await assertRejects(
      () =>
        stream.play(request, file, undefined, undefined, {
          videoSize: { width: 160, height: 121 },
        }),
      Error,
      'size must fit the source',
    );
  } finally {
    await media.close();
  }
});

Deno.test('progressive video dimensions fit an even rectangle without upscaling', () => {
  const source = { width: 160, height: 120 };
  assertEquals(videoStreamDimensions(source, { width: 81, height: 70 }, 4096), {
    width: 80,
    height: 60,
  });
  assertEquals(
    videoStreamDimensions(source, { width: 160, height: 63 }, 4096),
    {
      width: 84,
      height: 62,
    },
  );
  assertEquals(
    videoStreamDimensions(source, { width: 300, height: 300 }, 4096),
    source,
  );
  assertEquals(videoStreamDimensions(source, {}, 64), {
    width: 64,
    height: 48,
  });
  assertEquals(videoStreamDimensions({ width: 159, height: 119 }, {}, 4096), {
    width: 158,
    height: 118,
  });
  assertEquals(
    videoStreamDimensions(source, { width: 1, height: 60 }, 4096),
    null,
  );
});

async function decodedVideo(bytes: ArrayBuffer, sampleFrame = 0) {
  await using input = await Demuxer.open(Buffer.from(bytes));
  const video = input.video();
  assert(video);
  using decoder = await Decoder.create(video);
  let count = 0;
  const timestamps: number[] = [];
  let sample: { width: number; height: number; luma: number[] } | undefined;
  function observe(frame: Frame) {
    using owned = frame;
    timestamps.push(Number(avRescaleQ(owned.pts, owned.timeBase, {
      num: 1,
      den: 1000,
    })));
    if (count++ !== sampleFrame) return;
    const { width, height } = owned;
    const plane = owned.data?.[0];
    assert(plane);
    const luma = [];
    for (let y = 0; y < height; y += 8) {
      for (let x = 0; x < width; x += 8) {
        luma.push(plane[y * owned.linesize[0] + x]);
      }
    }
    sample = { width, height, luma };
  }
  for await (const packet of input.packets(video.index)) {
    if (!packet) continue;
    try {
      for (const frame of await decoder.decodeAll(packet)) observe(frame);
    } finally {
      packet.free();
    }
  }
  for (const frame of await decoder.decodeAll(null)) observe(frame);
  assert(sample, 'video must contain the requested decoded frame');
  return {
    ...sample,
    duration: input.duration,
    videoCodec: video.codecpar.codecId,
    videoTimescale: video.timeBase.den / video.timeBase.num,
    audioCodec: input.audio()?.codecpar.codecId,
    frames: count,
    timestamps,
  };
}

Deno.test('media produces fragmented video with a bounded size and trimmed preroll', async () => {
  const media = createMedia();
  try {
    const result = await media.transcodeVideo(CLIP, {
      width: 80,
      height: 80,
      startSeconds: 1,
      maxBitRateKbps: 100,
    });
    assert(result);
    const bytes = await new Response(result.stream).arrayBuffer();
    await result.completion;
    assert(Buffer.from(bytes).includes(Buffer.from('moof')));
    const facts = await decodedVideo(bytes);
    assertEquals(facts.width, 80);
    assertEquals(facts.height, 60);
    assertEquals(facts.videoCodec, AV_CODEC_ID_H264);
    assertEquals(facts.audioCodec, AV_CODEC_ID_AAC);
    assertEquals(facts.frames, 10);
    assert(facts.duration > 0 && facts.duration < 2);

    const pastEnd = await media.transcodeVideo(CLIP, { startSeconds: 2 });
    assert(pastEnd);
    assertEquals(
      (await new Response(pastEnd.stream).arrayBuffer()).byteLength,
      0,
    );
    await pastEnd.completion;
  } finally {
    await media.close();
  }
});

async function writeVideoFixture(path: string, args: string[]) {
  const result = await new Deno.Command('ffmpeg', {
    args: ['-hide_banner', '-loglevel', 'error', ...args, path],
  }).output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
}

Deno.test('a video seek only muxes audio when frames survive the trim', async () => {
  const directory = await Deno.makeTempDir({
    prefix: 'progressive-short-audio-',
  });
  try {
    // Matroska has no per-stream duration in AVStream, so the transcoder must
    // establish whether audio actually survives by decoding and trimming it.
    const path = `${directory}/short-audio.mkv`;
    await writeVideoFixture(path, [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=64x48:rate=25:duration=3.4',
      '-f',
      'lavfi',
      '-i',
      'sine=sample_rate=48000:duration=1.25',
      '-c:v',
      'libx264',
      '-g',
      '85',
      '-threads',
      '2',
      '-c:a',
      'aac',
    ]);
    await using f = await videoStreamFixture(path);
    const normal = await decodedMp4(
      await f.request('&format=mp4&converted=true&timeOffset=1'),
    );
    assertEquals(normal.audioCodec, AV_CODEC_ID_AAC);
    // One seek outlasts the staging window; the other reaches EOF within it.
    for (const [offset, count] of [[2, 35], [3, 10]]) {
      const afterAudio = await decodedMp4(
        await f.request(`&format=mp4&converted=true&timeOffset=${offset}`),
      );
      assertEquals(afterAudio.videoCodec, AV_CODEC_ID_H264);
      assertEquals(afterAudio.audioCodec, undefined);
      assertEquals(afterAudio.frames, count);
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('progressive video retains audio that starts after the staging window', async () => {
  const directory = await Deno.makeTempDir({
    prefix: 'progressive-delayed-audio-',
  });
  try {
    const path = `${directory}/delayed-audio.mkv`;
    await writeVideoFixture(path, [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=64x48:rate=25:duration=2',
      '-itsoffset',
      '1.25',
      '-f',
      'lavfi',
      '-i',
      'sine=sample_rate=48000:duration=0.5',
      '-c:v',
      'libx264',
      '-bf',
      '0',
      '-threads',
      '2',
      '-c:a',
      'aac',
    ]);
    await using f = await videoStreamFixture(path);
    const facts = await decodedMp4(
      await f.request('&format=mp4&converted=true'),
    );
    assertEquals(facts.audioCodec, AV_CODEC_ID_AAC);
    assertEquals(facts.videoCodec, AV_CODEC_ID_H264);
    assertEquals(facts.frames, 50);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('progressive video preserves 10 ms VFR and 40 ms CFR frame spacing', async (t) => {
  const directory = await Deno.makeTempDir({
    prefix: 'progressive-timestamps-',
  });
  const media = createMedia();
  try {
    for (const spacing of [10, 40]) {
      await t.step(`${spacing} ms`, async () => {
        const path = `${directory}/${spacing}.mp4`;
        await writeVideoFixture(path, [
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=64x48:rate=25',
          '-frames:v',
          '6',
          '-vf',
          `settb=1/1000,setpts=if(eq(N\\,1)\\,${spacing}\\,N*40)`,
          '-fps_mode',
          'passthrough',
          '-enc_time_base',
          '1:1000',
          '-c:v',
          'libx264',
          '-bf',
          '0',
          '-threads',
          '2',
        ]);
        const expected = [0, spacing, 80, 120, 160];
        const source = await decodedVideo((await Deno.readFile(path)).buffer);
        assertEquals(source.timestamps.slice(0, expected.length), expected);
        const result = await media.transcodeVideo(path);
        assert(result);
        const bytes = await new Response(result.stream).arrayBuffer();
        await result.completion;
        const output = await decodedVideo(bytes);
        assertEquals(output.videoTimescale, 90_000);
        assertEquals(output.timestamps.slice(0, expected.length), expected);
      });
    }
  } finally {
    await media.close();
    await Deno.remove(directory, { recursive: true });
  }
});

async function videoStreamFixture(clip = CLIP) {
  let media!: Media;
  const fixture = await apiFixture({
    allLayers: true,
    services(f) {
      media = createMedia(undefined, f.state);
      return Promise.resolve({
        stream: createStream(
          media,
          f.cfg,
          undefined,
          function fixtureSource(id) {
            if (id === 'clip') {
              return Promise.resolve({ path: clip, isVideo: true });
            }
            if (id === 'song') {
              return Promise.resolve({ path: SONG, isVideo: false });
            }
            return Promise.resolve(null);
          },
        ),
        user: createUserService(f.store, f.cfg),
      });
    },
  });
  return {
    media,
    state: fixture.state,
    origin: fixture.origin,
    request(params = '', init?: RequestInit, id = 'clip') {
      return fixture.request(
        `/rest/stream?id=${id}&u=admin&p=password-admin&v=1.16.1&c=video-stream${params}`,
        init,
      );
    },
    async [Symbol.asyncDispose]() {
      try {
        await fixture.close();
      } finally {
        await media.close();
      }
    },
  };
}

async function decodedMp4(response: Response) {
  assertEquals(response.status, 200);
  assertEquals(response.headers.get('content-type'), 'video/mp4');
  assertEquals(response.headers.get('accept-ranges'), 'none');
  const bytes = await response.arrayBuffer();
  assert(Buffer.from(bytes).includes(Buffer.from('moof')));
  return await decodedVideo(bytes);
}

Deno.test('video stream size fits a decoded MP4 to the requested box', async () => {
  await using f = await videoStreamFixture();
  const facts = await decodedMp4(await f.request('&size=81x70'));
  assertEquals([facts.width, facts.height], [80, 60]);
});

Deno.test('video stream converted=true delivers H.264/AAC fragmented MP4 from form POST', async () => {
  await using f = await videoStreamFixture();
  const response = await f.request('&converted=false', {
    method: 'POST',
    body: new URLSearchParams({ converted: 'true' }),
  });
  const facts = await decodedMp4(response);
  assertEquals(facts.videoCodec, AV_CODEC_ID_H264);
  assertEquals(facts.audioCodec, AV_CODEC_ID_AAC);
  assertEquals(facts.frames, 20);
});

Deno.test('video stream timeOffset trims the decoded video; offsets at EOF are empty', async () => {
  await using f = await videoStreamFixture();
  const source = (await Deno.readFile(CLIP)).buffer;
  const start = await decodedVideo(source);
  const target = await decodedVideo(source, 10);
  for (const params of ['&converted=true', '&format=mp4']) {
    const response = await f.request(`${params}&timeOffset=1`);
    assertEquals(response.headers.get('x-content-duration'), '2');
    const facts = await decodedMp4(response);
    assertEquals(facts.frames, 10);
    assert(facts.duration > 0 && facts.duration < 2);
    assert(
      lumaDistance(facts.luma, target.luma) <
        lumaDistance(facts.luma, start.luma),
      'first decoded frame must match the one-second source frame',
    );
    const empty = await f.request(`${params}&timeOffset=2`);
    assertEquals(empty.status, 200);
    assertEquals(empty.headers.get('content-type'), 'video/mp4');
    assertEquals((await empty.arrayBuffer()).byteLength, 0);
  }
});

function lumaDistance(actual: number[], reference: number[]) {
  assertEquals(actual.length, reference.length);
  return actual.reduce(
    (sum, value, index) => sum + Math.abs(value - reference[index]),
    0,
  );
}

Deno.test('video stream bitrate ceiling selects MP4 only with a video format', async () => {
  await using f = await videoStreamFixture();
  const facts = await decodedMp4(await f.request('&format=mp4&maxBitRate=40'));
  assertEquals(facts.frames, 20);
  const audio = await f.request('&maxBitRate=40');
  assertEquals(audio.headers.get('content-type'), 'audio/mpeg');
  await audio.arrayBuffer();
});

Deno.test('video stream keeps raw and the unmodified container range-readable', async () => {
  await using f = await videoStreamFixture();
  const original = await Deno.readFile(CLIP);
  for (
    const params of [
      '&format=raw&converted=true&size=nope&timeOffset=1&maxBitRate=40',
      '&format=mp4&converted=false',
    ]
  ) {
    const response = await f.request(params, {
      headers: { range: 'bytes=0-99' },
    });
    assertEquals(response.status, 206);
    assertEquals(response.headers.get('content-type'), 'video/mp4');
    assertEquals(
      new Uint8Array(await response.arrayBuffer()),
      original.slice(0, 100),
    );
  }
});

Deno.test('video stream keeps default and explicit audio extraction', async (t) => {
  await using f = await videoStreamFixture();
  for (
    const params of [
      '',
      '&format=mp3&converted=true&size=80x80',
      '&format=mp3&size=nope',
      '&format=mp3&size=9999x9999',
      '&format=mp2&converted=true',
      '&format=flac&converted=true',
    ]
  ) {
    await t.step(params || 'default', async () => {
      const response = await f.request(params);
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type'), 'audio/mpeg');
      await using audio = await Demuxer.open(
        Buffer.from(await response.arrayBuffer()),
      );
      assertEquals(audio.video(), undefined);
      assertEquals(audio.audio()?.codecpar.codecId, AV_CODEC_ID_MP3);
    });
  }
  const video = await decodedMp4(await f.request('&format=mp4&converted=true'));
  assertEquals(video.videoCodec, AV_CODEC_ID_H264);
});

Deno.test('video stream options stay scoped to video files', async () => {
  await using f = await videoStreamFixture();
  const response = await f.request(
    '&format=mp3&size=not-a-size&converted=true',
    undefined,
    'song',
  );
  assertEquals(response.status, 200);
  assertEquals(
    new Uint8Array(await response.arrayBuffer()),
    await Deno.readFile(SONG),
  );
});

Deno.test('video stream HEAD shares GET headers without entering the encoder', async () => {
  await using f = await videoStreamFixture();
  const transcode = f.media.transcodeVideo;
  let started = 0;
  f.media.transcodeVideo = function recordVideoStart(...args) {
    started++;
    return transcode(...args);
  };
  const head = await f.request('&size=81x70&timeOffset=1', { method: 'HEAD' });
  assertEquals(head.status, 200);
  assertEquals((await head.arrayBuffer()).byteLength, 0);
  assertEquals(head.headers.get('content-type'), 'video/mp4');
  assertEquals(head.headers.get('accept-ranges'), 'none');
  assertEquals(head.headers.get('x-content-duration'), '2');
  assertEquals(started, 0);
  const get = await f.request('&size=81x70&timeOffset=1');
  await get.arrayBuffer();
  assertEquals(started, 1);
  for (const name of ['content-type', 'accept-ranges', 'x-content-duration']) {
    assertEquals(head.headers.get(name), get.headers.get(name), name);
  }
});

Deno.test('video stream rejects malformed sizes and bounds violations with code 10', async () => {
  await using f = await videoStreamFixture();
  await f.state.set('media.hls.maxDimension', '100');
  for (
    const size of [
      '',
      'nope',
      '80x',
      '80x0',
      '-80x80',
      '80.5x80',
      '1x80',
      '101x80',
      '80x101',
    ]
  ) {
    const response = await f.request(`&size=${encodeURIComponent(size)}`);
    assertEquals(response.status, 200);
    assertMatch(
      await response.text(),
      /status="failed".*error code="10"/s,
      size,
    );
  }
  await f.state.set('media.hls.maxDimension', '4096');
  const tooWide = await f.request('&size=161x120');
  assertMatch(await tooWide.text(), /status="failed".*error code="10"/s);
});

Deno.test('video stream client abort cancels an in-flight native encoder and releases its body', async () => {
  await using f = await videoStreamFixture();
  const transcode = f.media.transcodeVideo;
  const finished = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const client = new AbortController();
  let nativeDone = false;
  let bodyCancelled = false;
  let serverSignal: AbortSignal | undefined;
  f.media.transcodeVideo = async function observeVideoCleanup(path, options) {
    serverSignal = options?.signal;
    const result = await transcode(path, options);
    assert(result);
    void result.completion.then(function markNativeDone() {
      nativeDone = true;
      finished.resolve();
    }, finished.reject);
    const reader = result.stream.getReader();
    let pulled = false;
    return {
      ...result,
      stream: new ReadableStream<Uint8Array>({
        async pull(controller) {
          // Hold native backpressure after the first chunk so the actual
          // encode cannot finish into the socket buffer before the abort.
          if (pulled) return cancelled.promise;
          pulled = true;
          const first = await reader.read();
          assert(!first.done);
          controller.enqueue(first.value);
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
            bodyCancelled = true;
            cancelled.resolve();
          }
        },
      }, { highWaterMark: 0 }),
    };
  };
  try {
    const response = await f.request('&converted=true', {
      signal: client.signal,
    });
    assertEquals(response.status, 200);
    assert(response.body);
    const reader = response.body.getReader();
    try {
      assert(!(await reader.read()).done);
      assertEquals(nativeDone, false);
      client.abort();
      await assertRejects(() => reader.read(), DOMException);
    } finally {
      reader.releaseLock();
    }
    await createTestHttp(f.origin).until(
      () => nativeDone && bodyCancelled,
      'video body cancellation and native cleanup',
    );
    await finished.promise;
    assertEquals(serverSignal?.aborted, true);
  } finally {
    client.abort();
    cancelled.resolve();
  }
});
