import { createSignal, For, onCleanup, Show } from 'solid-js';
import { ResultsStatus, RouteLink } from '../components/LibraryParts.tsx';
import { PodcastRefresh } from '../components/PodcastRefresh.tsx';
import { SubscribeDialog } from '../components/SubscribeDialog.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Button } from '../primitives/Button.tsx';
import { Screen } from '../primitives/Screen.tsx';

export function PodcastsView() {
  const app = useApp();
  const list = app.podcasts.open();
  const [opener, setOpener] = createSignal<HTMLElement>();
  onCleanup(list.dispose);
  return (
    <Screen
      title='Podcasts'
      tools={
        <Show when={app.podcasts.canWrite()}>
          <Show when={list.state.data?.length}>
            <PodcastRefresh />
          </Show>
          <Button
            variant='primary'
            onClick={(event) => setOpener(event.currentTarget)}
          >
            Subscribe
          </Button>
        </Show>
      }
    >
      <div class='catalog-scroll detail-body'>
        <ul
          class='collection-list collection-grid'
          aria-label='Podcast channels'
        >
          <For each={list.state.data} keyed={(podcast) => podcast.id}>
            {(podcast) => {
              const title = () => podcast().title || podcast().feedUrl;
              return (
                <li class='podcast-card'>
                  <RouteLink
                    class='podcast-card-link'
                    route={{ section: 'podcasts', id: podcast().id }}
                    title={title()}
                  >
                    <ArtworkImage artwork={podcast().artwork} size={320} />
                    <strong class='line-label'>{title()}</strong>
                  </RouteLink>
                  <Show when={podcast().status !== 'completed'}>
                    <p>
                      {podcast().status === 'error'
                        ? 'Feed unavailable'
                        : 'Waiting for refresh'}
                    </p>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
        <ResultsStatus
          busy={list.state.busy}
          error={list.state.error}
          empty={list.state.data?.length === 0}
          label='podcasts'
          retry={list.refresh}
        />
      </div>
      <Show when={app.podcasts.canWrite() && opener()} keyed>
        {(button) => (
          <SubscribeDialog
            opener={button}
            dismiss={() => setOpener(undefined)}
          />
        )}
      </Show>
    </Screen>
  );
}
