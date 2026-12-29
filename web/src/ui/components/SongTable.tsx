import { createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { durationText } from '../../client/library-display.ts';
import type { Song } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Dialog } from '../primitives/Dialog.tsx';
import { PlayingIndicator } from '../primitives/PlayingIndicator.tsx';
import {
  albumRoute,
  ArtistLink,
  MediaItemActions,
  PageFooter,
  ResultsStatus,
  RouteLink,
  usePage,
  useResource,
} from './LibraryParts.tsx';

function SongFacts(props: { id: string }) {
  const { catalog } = useApp();
  const song = useResource(() => {
    const id = props.id;
    return (signal) => catalog.song(id, signal);
  });
  const playlists = usePage(() => catalog.songPlaylists(props.id));
  return (
    <>
      <ResultsStatus
        busy={song.state.busy}
        error={song.state.error}
        empty={false}
        label='song details'
        retry={song.refresh}
      />
      <Show when={song.state.data}>
        {(data) => (
          <dl class='song-facts'>
            <dt>File</dt>
            <dd>{data().path ?? data().fileName}</dd>
            <dt>Format</dt>
            <dd>{data().contentType}</dd>
            <Show when={data().sizeBytes != null}>
              <dt>Size</dt>
              <dd>{data().sizeBytes?.toLocaleString()} bytes</dd>
            </Show>
            <Show when={data().metadata?.bitRateKbps}>
              <dt>Bit rate</dt>
              <dd>{data().metadata?.bitRateKbps} kbps</dd>
            </Show>
            <Show when={data().metadata?.bitDepth}>
              <dt>Bit depth</dt>
              <dd>{data().metadata?.bitDepth} bit</dd>
            </Show>
            <Show when={data().metadata?.sampleRate}>
              <dt>Sample rate</dt>
              <dd>{data().metadata?.sampleRate} Hz</dd>
            </Show>
            <Show when={data().metadata?.channels}>
              <dt>Channels</dt>
              <dd>{data().metadata?.channels}</dd>
            </Show>
            <Show when={data().metadata?.comment}>
              <dt>Comment</dt>
              <dd>{data().metadata?.comment}</dd>
            </Show>
          </dl>
        )}
      </Show>
      <h3>Playlists</h3>
      <ul>
        <For each={playlists.state.data?.items}>
          {(playlist) => <li>{playlist.name}</li>}
        </For>
      </ul>
      <PageFooter
        state={playlists.state}
        label='playlists'
        more={playlists.more}
        retry={playlists.refresh}
      />
    </>
  );
}

function SongInspector(props: { song: Song }) {
  const [opened, setOpened] = createSignal(false);
  const details = 'Details';
  return (
    <Dialog
      title={props.song.label}
      trigger={(open) => (
        <Button
          aria-label={`${details} for ${props.song.label}`}
          onClick={(event) => {
            open(event.currentTarget);
            setOpened(true);
          }}
        >
          {details}
        </Button>
      )}
    >
      {() => (
        <Show when={opened()}>
          <SongFacts id={props.song.id} />
        </Show>
      )}
    </Dialog>
  );
}

export function SongTable(props: {
  songs: readonly Song[];
  label: string;
  trackNumbers?: boolean;
  scope?: import('../../client/catalog.ts').LibraryScope;
  occurrence?: {
    actions(song: () => Song, index: () => number): JSX.Element;
    over(event: DragEvent, index: number): void;
    drop(event: DragEvent, index: number): void;
    target(index: number): boolean;
  };
}) {
  const app = useApp();
  return (
    <Show when={props.songs.length}>
      <table class='song-table' aria-label={props.label}>
        <thead>
          <tr>
            <Show when={props.trackNumbers}>
              <th scope='col'>Track</th>
            </Show>
            <th scope='col'>Song</th>
            <th scope='col'>Artist</th>
            <th class='song-album' scope='col'>Album</th>
            <th class='song-time' scope='col'>Time</th>
            <th scope='col'>
              <span class='visually-hidden'>Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <For each={props.songs} keyed={(song) => song.id}>
            {(song, index) => (
              <tr
                class={{
                  'is-playing': app.playing()?.id === song().id,
                  'playlist-drop-target': props.occurrence?.target(index()),
                }}
                onDragOver={(event) => props.occurrence?.over(event, index())}
                onDrop={(event) => props.occurrence?.drop(event, index())}
              >
                <Show when={props.trackNumbers}>
                  <td class='tnum'>{song().track ?? '—'}</td>
                </Show>
                <th scope='row'>
                  <div class='song-title'>
                    <Show when={app.playing()?.id === song().id}>
                      <PlayingIndicator />
                    </Show>
                    <span class='line-label' title={song().label}>
                      {song().label}
                    </span>
                  </div>
                </th>
                <td>
                  <ArtistLink id={song().artistId} label={song().artistLabel} />
                </td>
                <td class='song-album'>
                  <Show
                    when={song().albumId}
                    keyed
                    fallback={song().albumLabel ?? '—'}
                  >
                    {(id) => (
                      <RouteLink class='line-label' route={albumRoute(id)}>
                        {song().albumLabel ?? 'Album'}
                      </RouteLink>
                    )}
                  </Show>
                </td>
                <td class='tnum song-time'>
                  {durationText(song().durationMs)}
                </td>
                <td class='song-actions-cell'>
                  <div class='song-actions'>
                    {props.occurrence?.actions(song, index)}
                    <SongInspector song={song()} />
                    <MediaItemActions
                      item={{ kind: 'song', id: song().id }}
                      title={song().label}
                      personal={song().personal}
                      scope={props.scope}
                    />
                  </div>
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </Show>
  );
}
