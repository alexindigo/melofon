import type { ArtworkDescriptor, ArtworkRef, HatContext } from './types.ts';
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
 * projects currently available facts after authorized source resolution. */
export function artworkFacts(context: HatContext, prefix?: string) {
  return async (ref: ArtworkRef): Promise<Sent<wire.Artwork> | null> => {
    const result = await context.app.artwork.describe(ref, {
      username: context.state.user.username,
    });
    if (result.kind !== 'image') return null;
    const descriptor = result.descriptor;
    return {
      url: artworkUrl(
        ref,
        descriptor.version,
        prefix ?? await context.app.publicAddress.prefix(),
      ),
      version: descriptor.version,
      width: descriptor.width,
      height: descriptor.height,
      thumbHash: descriptor.thumbHash ?? null,
      dominantColor: descriptor.dominantColor ?? null,
    };
  };
}
