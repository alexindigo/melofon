import type { JSX } from '@solidjs/web';
import type { Album } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import {
  albumRoute,
  ArtistLink,
  MediaItemActions,
  RouteLink,
} from './LibraryParts.tsx';

export function AlbumLink(
  props: { album: Album; class?: string; children?: JSX.Element },
) {
  return (
    <RouteLink
      route={albumRoute(props.album.id)}
      class={props.class ?? 'line-label'}
      title={props.album.label}
    >
      {props.children ?? props.album.label}
    </RouteLink>
  );
}

export function AlbumActions(props: { album: Album }) {
  return (
    <MediaItemActions
      item={{ kind: 'album', id: props.album.id }}
      title={props.album.label}
      personal={props.album.personal}
    />
  );
}

export function AlbumCard(props: { album: Album }) {
  const app = useApp();
  return (
    <article class='album-card'>
      <AlbumLink album={props.album} class='album-cover-link'>
        <ArtworkImage
          artwork={props.album.artwork}
          size={640}
          playing={app.playing()?.albumId === props.album.id}
        />
        <span class='visually-hidden'>{props.album.label} artwork</span>
      </AlbumLink>
      <div class='album-card-caption'>
        <div>
          <AlbumLink album={props.album} />
          <ArtistLink
            id={props.album.artistId}
            label={props.album.artistLabel}
          />
        </div>
        <div class='album-card-actions'>
          <AlbumActions album={props.album} />
        </div>
      </div>
    </article>
  );
}
