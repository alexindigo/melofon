import { Show } from 'solid-js';
import { episodeMenuPolicy } from '../../client/episode-actions.ts';
import type { Episode, Podcast } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { Menu } from '../primitives/Menu.tsx';

export function EpisodeMenu(props: {
  episode: Episode;
  podcast: Pick<Podcast, 'id' | 'title'>;
  row: boolean;
}) {
  const app = useApp();
  const title = () => props.episode.title || 'Untitled episode';
  const policy = () =>
    episodeMenuPolicy(props.episode, {
      progress: app.podcasts.canProgress(),
      canPlay: app.podcasts.canPlay(),
      targetKind: app.playback().kind,
      row: props.row,
    });

  return (
    <Show when={policy().visible}>
      <Menu icon='dots' label={`Actions for ${title()}`} title={title()}>
        {(close) => (
          <>
            <Show when={policy().startOver}>
              <button
                class='menu-action'
                type='button'
                onClick={() => {
                  close();
                  void app.episodeActions.startOver(
                    props.episode,
                    props.podcast,
                  );
                }}
              >
                Start over
              </button>
            </Show>
            <Show when={policy().queue}>
              <button
                class='menu-action'
                type='button'
                onClick={() => {
                  close();
                  void app.runMediaAction('next', {
                    kind: 'episode',
                    id: props.episode.id,
                  }, []);
                }}
              >
                Play next
              </button>
              <button
                class='menu-action'
                type='button'
                onClick={() => {
                  close();
                  void app.runMediaAction('end', {
                    kind: 'episode',
                    id: props.episode.id,
                  }, []);
                }}
              >
                Add to queue
              </button>
            </Show>
            <Show when={policy().mark}>
              {(mark) => (
                <button
                  class='menu-action'
                  type='button'
                  onClick={() => {
                    close();
                    void app.episodeActions.mark(props.episode, mark().value);
                  }}
                >
                  {mark().label}
                </button>
              )}
            </Show>
          </>
        )}
      </Menu>
    </Show>
  );
}
