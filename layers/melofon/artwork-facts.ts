import type {
  ArtworkDescription,
  ArtworkDescriptor,
  ArtworkRef,
  HatContext,
} from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';
import { artworkUrl } from './artwork.ts';

const sourceKinds = {
  'album-file': 'albumFile',
  'album-candidate': 'albumCandidate',
  'artist-photo': 'artistPhoto',
  'radio-upload': 'radioUpload',
  'radio-stream': 'radioStream',
  'radio-name': 'radioName',
} as const;

export function artworkDescriptorPayload(
  { sourceKind, thumbHash, dominantColor, ...descriptor }: ArtworkDescriptor,
): Omit<Sent<wire.UploadedArtwork>, 'url'> {
  return {
    ...descriptor,
    thumbHash: thumbHash ?? null,
    dominantColor: dominantColor ?? null,
    sourceKind: Object.hasOwn(sourceKinds, sourceKind)
      ? sourceKinds[sourceKind as keyof typeof sourceKinds]
      : sourceKind,
  };
}

/** Core owns discovery, background computation and persistence. A hat only
 * projects currently available facts after authorized source resolution.
 * What a reply shows several of is named up front and described together. */
export function artworkFacts(
  context: HatContext,
  prefix?: string,
  page: readonly ArtworkRef[] = [],
  playback = false,
) {
  const user = { username: context.state.user.username };
  const key = (ref: ArtworkRef) => `${ref.kind}:${ref.id}`;
  const shown = new Set(page.map(key));
  let address = prefix === undefined ? undefined : Promise.resolve(prefix);
  let described: Promise<Map<string, ArtworkDescription>> | undefined;
  async function describePage() {
    const descriptions = playback
      ? await context.app.artwork.lastKnown(page)
      : await context.app.artwork.describePage(page, user);
    return new Map(page.map((ref, i) => [key(ref), descriptions[i]]));
  }
  return async (ref: ArtworkRef): Promise<Sent<wire.Artwork> | null> => {
    const result = shown.has(key(ref))
      ? (await (described ??= describePage())).get(key(ref))!
      : await context.app.artwork.describe(ref, user);
    if (result.kind !== 'image') return null;
    const descriptor = result.descriptor;
    return {
      url: artworkUrl(
        ref,
        descriptor.version,
        await (address ??= context.app.publicAddress.prefix()),
      ),
      version: descriptor.version,
      width: descriptor.width,
      height: descriptor.height,
      thumbHash: descriptor.thumbHash ?? null,
      dominantColor: descriptor.dominantColor ?? null,
    };
  };
}
