import { For, onCleanup, Show } from 'solid-js';
import { audioTrackLabel } from '../../client/videos.ts';
import {
  ArtistLink,
  ResultsStatus,
  RouteLink,
  useResource,
} from '../components/LibraryParts.tsx';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Screen } from '../primitives/Screen.tsx';
import { Select } from '../primitives/Select.tsx';

export function VideoPlayerView(props: { id: string }) {
  const app = useApp();
  const detail = useResource(() => app.videos.detail(props.id), app.videos);
  return (
    <Screen
      title={detail.state.data?.title ?? 'Video'}
      tools={<RouteLink route={{ section: 'videos' }}>All videos</RouteLink>}
    >
      <div class='catalog-scroll detail-body'>
        <Show
          when={detail.state.data}
          fallback={
            <ResultsStatus
              busy={detail.state.busy}
              error={detail.state.error}
              empty={false}
              label='video'
              retry={detail.refresh}
            />
          }
        >
          {(video) => (
            <VideoStage
              id={props.id}
              title={video().label}
              artist={video().artistLabel}
              artistId={video().artistId}
            />
          )}
        </Show>
      </div>
    </Screen>
  );
}

function VideoStage(
  props: { id: string; title: string; artist: string; artistId: string | null },
) {
  const app = useApp();
  const player = app.videoPlayer;
  let close: (() => void) | undefined;
  onCleanup(() => close?.());

  return (
    <div class='video-stage'>
      <div class='video-facts'>
        <Show when={props.artist}>
          <ArtistLink id={props.artistId} label={props.artist} />
        </Show>
        <span class='video-target'>Plays on this browser</span>
      </div>
      <video
        ref={(element) => {
          close = app.mountVideo(props.id, element);
        }}
        controls={player.state.ready}
        playsinline
        preload='metadata'
        aria-label={props.title}
      >
        <For each={player.state.playback?.captions}>
          {(caption) => (
            <track kind='captions' label={caption.name} src={caption.href} />
          )}
        </For>
      </video>
      <div class='video-controls'>
        <Show when={player.state.playback?.audioTracks.length}>
          <Select
            label='Audio track'
            prefix='Audio track:'
            value={player.state.audioTrack === null
              ? ''
              : String(player.state.audioTrack)}
            options={[
              { value: '', label: 'Default' },
              ...(player.state.playback?.audioTracks ?? []).map((track) => ({
                value: String(track.index),
                label: audioTrackLabel(track),
              })),
            ]}
            onChange={(value) =>
              player.selectAudioTrack(value === '' ? null : Number(value))}
          />
        </Show>
        <Show when={player.state.busy}>
          <p role='status'>Loading video...</p>
        </Show>
        <Show when={player.state.error}>
          {(error) => (
            <>
              <p role='alert'>
                {error() instanceof Error
                  ? (error() as Error).message
                  : 'Could not load video.'}
              </p>
              <Show when={!player.state.ready}>
                <Button onClick={player.retry}>Try again</Button>
              </Show>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
