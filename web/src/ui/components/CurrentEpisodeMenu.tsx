import { onCleanup, Show } from 'solid-js';
import type { PlaybackMedia, Podcast } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { EpisodeMenu } from './EpisodeMenu.tsx';

function EpisodeDetailMenu(props: {
  id: string;
  podcast: Pick<Podcast, 'id' | 'title'>;
}) {
  const app = useApp();
  const detail = app.podcasts.openEpisode(props.id);
  onCleanup(detail.dispose);
  return (
    <Show when={detail.state.data}>
      {(episode) => (
        <EpisodeMenu episode={episode()} podcast={props.podcast} row={false} />
      )}
    </Show>
  );
}

export function CurrentEpisodeMenu(
  props: { current: PlaybackMedia | null | undefined },
) {
  const app = useApp();
  const episode = () =>
    props.current?.kind === 'episode' ? props.current.episode : null;
  return (
    <Show when={app.podcasts.canProgress() && episode()?.id} keyed>
      {(id) => (
        <EpisodeDetailMenu
          id={id}
          podcast={{ id: episode()!.podcastId, title: episode()!.podcastTitle }}
        />
      )}
    </Show>
  );
}
