import type { PlaybackMedia } from '../../web/src/protocol/types.ts';

export const episodeFixtures = [
  { number: 1, seconds: 24 },
  { number: 2, seconds: 12 },
  { number: 3, seconds: 18 },
  { number: 4, seconds: 30 },
] as const;

export function episodeCode(number: number) {
  return 20000 + number * 100;
}

export function markedPcm(code: number, seconds: number) {
  const pcm = new Int16Array(seconds * 44100 * 2);
  for (let i = 0; i < pcm.length; i += 2) {
    pcm[i] = code;
    pcm[i + 1] = Math.floor(i / 88200);
  }
  return new Uint8Array(pcm.buffer);
}

export function markedMediaCode(media: PlaybackMedia | null): number | null {
  if (!media) return null;
  if (media.kind === 'station' || media.kind === 'url') return 200;
  const number = media.kind === 'song'
    ? /Song (\d+)/.exec(media.song.label)?.[1]
    : media.kind === 'episode'
    ? /Episode (\d+)/.exec(media.episode.title ?? '')?.[1]
    : undefined;
  return number
    ? (media.kind === 'song'
      ? 1000 + Number(number) * 100
      : episodeCode(Number(number)))
    : null;
}

export function podcastFeed(origin: string, published: boolean) {
  const items = episodeFixtures.slice(0, published ? 4 : 2).map((
    { number, seconds },
  ) =>
    `<item><title>Episode ${number}</title><guid>household-episode-${number}</guid>` +
    `<pubDate>${
      new Date(1700000000000 + number * 86400000).toUTCString()
    }</pubDate>` +
    `<itunes:duration>${seconds}</itunes:duration>` +
    `<enclosure url="${origin}/episode-${number}.flac" type="audio/flac"/></item>`
  ).join('');
  return '<?xml version="1.0"?>' +
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>' +
    `<title>Household Podcast</title><description>Local marked fixtures</description><link>${origin}</link>` +
    items + '</channel></rss>';
}
