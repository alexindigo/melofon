import type { ApiResponse } from '../protocol/responses.ts';
import type { ApiClient } from './api.ts';

const formats = [
  ['mp3', 'mp3', 'audio/mpeg'],
  ['mp4', 'aac', 'audio/mp4; codecs="mp4a.40.2"'],
  ['aac', 'aac', 'audio/aac'],
  ['flac', 'flac', 'audio/flac'],
  ['ogg', 'vorbis', 'audio/ogg; codecs="vorbis"'],
  ['ogg', 'opus', 'audio/ogg; codecs="opus"'],
  ['wav', 'pcm_s16le', 'audio/wav; codecs="1"'],
] as const;

export function browserCapabilities(
  name: string,
  supports: (mime: string) => boolean,
) {
  const playable = formats.filter(([, , mime]) => supports(mime));
  return {
    name,
    platform: 'Web',
    directPlayProfiles: playable.map(([container, codec]) => ({
      containers: [container],
      audioCodecs: [codec],
      protocols: ['http'],
    })),
    transcodingProfiles: playable.filter(([container]) =>
      container === 'mp3' || container === 'aac'
    )
      .map(([container, audioCodec]) => ({
        container,
        audioCodec,
        protocol: 'http',
      })),
  };
}

export function createCapabilities(
  api: ApiClient,
  name: string,
  supports: (mime: string) => boolean,
) {
  let generation: number | undefined;
  let pending: Promise<void> | undefined;
  function start(): Promise<void> {
    const at = api.generation;
    if (at === generation && pending) return pending;
    generation = at;
    return pending = declare(at).catch((error) => {
      if (at === generation) pending = undefined;
      if (at === api.generation) throw error;
    });
  }
  async function declare(at: number) {
    const { data } = await api.request<
      ApiResponse<'GET /me/playback-capabilities'>
    >(
      '/me/playback-capabilities',
    );
    if (at === api.generation && data.capabilities === null) {
      await api.request('/me/playback-capabilities', {
        method: 'PUT',
        body: browserCapabilities(name, supports),
      });
    }
  }
  return { start };
}
