import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { Album, Artist } from '../../protocol/types.ts';
import { AlbumCard } from './AlbumCard.tsx';
import { ArtistCard } from './ArtistCard.tsx';

export function ResultSection(props: { title: string; children: JSX.Element }) {
  return (
    <section class='catalog-result-section' aria-label={props.title}>
      <h2>{props.title}</h2>
      {props.children}
    </section>
  );
}

export function AlbumResults(props: { items: readonly Album[] }) {
  return (
    <div class='catalog-card-grid'>
      <For each={props.items} keyed={(album) => album.id}>
        {(album) => <AlbumCard album={album()} />}
      </For>
    </div>
  );
}

export function ArtistResults(props: { items: readonly Artist[] }) {
  return (
    <div class='catalog-card-grid is-artists'>
      <For each={props.items} keyed={(artist) => artist.id}>
        {(artist) => <ArtistCard artist={artist()} />}
      </For>
    </div>
  );
}
