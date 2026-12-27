/** Same-origin media links include the configured public path prefix. */
export function songMediaUrls(id: string, isVideo: boolean, prefix: string) {
  const segment = encodeURIComponent(id);
  return {
    streamUrl: `${prefix}/api/v1/songs/${segment}/stream`,
    hlsUrl: isVideo ? `${prefix}/api/v1/videos/${segment}/hls.m3u8` : null,
  };
}

export function episodeStreamUrl(id: string, prefix: string) {
  return `${prefix}/api/v1/podcast-episodes/${encodeURIComponent(id)}/stream`;
}
