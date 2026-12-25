import type { ApiResponse } from '../protocol/responses.ts';
import { resolveMediaUrl } from '../protocol/urls.ts';
import type { VideoAudioTrack, VideoDiscovery } from '../protocol/video.ts';
import { catalogUrl, resolveArtwork } from './catalog-query.ts';
import {
  type CollectionPorts,
  createCollectionReads,
} from './collection-reads.ts';

function videoPath(id: string): string {
  return `/videos/${encodeURIComponent(id)}`;
}

export function audioTrackLabel(track: VideoAudioTrack): string {
  const name = track.title || track.language || `Track ${track.index}`;
  return track.channels ? `${name} (${track.channels} ch)` : name;
}

export function createVideos(ports: CollectionPorts) {
  const { api } = ports;
  const reads = createCollectionReads(
    ports,
    (changes) => !!changes.libraries?.aspects.includes('catalog'),
  );

  function list(libraryId: string) {
    return async (offset: number, signal: AbortSignal) => {
      const { data, url } = await api.request<ApiResponse<'GET /videos'>>(
        catalogUrl('/videos', { offset, ...(libraryId && { libraryId }) }),
        { signal },
      );
      return {
        items: data.videos.map((video) => resolveArtwork(video, url)),
        offset: data.offset,
        total: data.total,
      };
    };
  }

  function detail(id: string) {
    return async (signal: AbortSignal) => {
      const { data, url } = await api.request<ApiResponse<'GET /videos/{id}'>>(
        videoPath(id),
        { signal, priority: 'interactive' },
      );
      return resolveArtwork(data.video, url);
    };
  }

  async function discover(
    id: string,
    signal: AbortSignal,
  ): Promise<VideoDiscovery> {
    const { data, url } = await api.request<
      ApiResponse<'GET /videos/{id}/playback'>
    >(
      `${videoPath(id)}/playback`,
      {
        signal,
        priority: 'interactive',
      },
    );
    return {
      ...data,
      hls: resolveMediaUrl(url, data.hls).href,
      captions: data.captions.map((caption) => ({
        ...caption,
        href: resolveMediaUrl(url, caption.href).href,
      })),
    };
  }

  return {
    page: reads.page,
    resource: reads.resource,
    reset: reads.reset,
    list,
    detail,
    discover,
  };
}

export type Videos = ReturnType<typeof createVideos>;
