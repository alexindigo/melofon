import type { ArtworkDescriptor, ArtworkRef, HatContext } from './types.ts';
import { artworkUrl } from './artwork.ts';
import { isEffectiveAdmin } from './auth.ts';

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
) {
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
export function artworkFacts(context: HatContext) {
  return async (ref: ArtworkRef) => {
    const result = await context.app.artwork.describe(ref, {
      username: context.state.user.username,
      asAdmin: isEffectiveAdmin(context),
    });
    if (result.kind !== 'image') return null;
    const descriptor = result.descriptor;
    return {
      url: artworkUrl(
        ref,
        descriptor.version,
        await context.app.publicAddress.prefix(),
      ),
      version: descriptor.version,
      width: descriptor.width,
      height: descriptor.height,
      thumbHash: descriptor.thumbHash ?? null,
      dominantColor: descriptor.dominantColor ?? null,
    };
  };
}
