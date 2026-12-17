import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { AV_CODEC_ID_AAC, AV_CODEC_ID_H264, Decoder, Demuxer } from 'node-av';
import { createMedia, videoStreamDimensions } from '../src/media.ts';

const CLIP =
  'tests/fixtures/library/Fixture Artist/Fixture Album/03 - Clip.mp4';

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

async function decodedVideo(bytes: ArrayBuffer) {
  await using input = await Demuxer.open(Buffer.from(bytes));
  const video = input.video();
  assert(video);
  using decoder = await Decoder.create(video);
  let count = 0;
  for await (const packet of input.packets(video.index)) {
    if (!packet) continue;
    try {
      for (const frame of await decoder.decodeAll(packet)) {
        count++;
        frame.free();
      }
    } finally {
      packet.free();
    }
  }
  for (const frame of await decoder.decodeAll(null)) {
    count++;
    frame.free();
  }
  assert(count > 0, 'video must contain decodable frames');
  return {
    width: video.codecpar.width,
    height: video.codecpar.height,
    duration: input.duration,
    videoCodec: video.codecpar.codecId,
    audioCodec: input.audio()?.codecpar.codecId,
    frames: count,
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
