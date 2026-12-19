import type { Artist } from '../../protocol/types.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { artistRoute, MediaItemActions, RouteLink } from './LibraryParts.tsx';

export function ArtistCard(props: { artist: Artist }) {
  return (
    <article class='artist-card'>
      <RouteLink route={artistRoute(props.artist.id)} class='artist-card-link'>
        <ArtworkImage artwork={props.artist.artwork} size={160} />
        <span class='line-label' title={props.artist.label}>
          {props.artist.label}
        </span>
      </RouteLink>
      <MediaItemActions
        item={{ kind: 'artist', id: props.artist.id }}
        title={props.artist.label}
        personal={props.artist.personal}
      />
    </article>
  );
}
