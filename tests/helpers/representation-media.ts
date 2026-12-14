import { assert } from '@std/assert';
import { createMedia } from '../../src/media.ts';

// Streaming MP3/ADTS AAC have no WAV data-length header. Runtime probes still
// have to establish size sensitivity for the installed native decoder.
export async function representationMedia(format: 'mp3' | 'aac') {
  const media = createMedia();
  const result = await media.transcodeAudio(
    'tests/fixtures/media/clip.flac',
    format,
  );
  assert(result);
  try {
    const bytes = new Uint8Array(
      await new Response(result.stream).arrayBuffer(),
    );
    await result.completion;
    assert(
      bytes.length > 8192,
      'diagnostic requires an incomplete 8192-byte prefix',
    );
    return bytes;
  } finally {
    await media.close();
  }
}

export async function representationDuration(bytes: Uint8Array<ArrayBuffer>) {
  const media = createMedia();
  function closeInput() {
    return Promise.resolve();
  }
  let pcm: Awaited<ReturnType<typeof media.decodeInputPcm>> | undefined;
  try {
    pcm = await media.decodeInputPcm({
      body: new Blob([bytes]).stream(),
      close: closeInput,
    });
    let frames = 0;
    for await (const chunk of pcm) frames += chunk.length / 4;
    assert(frames > 0);
    return Math.round(frames / 44100 * 1000);
  } finally {
    try {
      await pcm?.return();
      await pcm?.completion;
    } finally {
      await media.close();
    }
  }
}
