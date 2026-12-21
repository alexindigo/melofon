import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { durationText } from '../../client/library-display.ts';
import { episodeStatus } from '../../client/podcasts.ts';
import type { Episode } from '../../protocol/types.ts';
import { CollectionDialog } from '../components/CollectionDialog.tsx';
import { EpisodeStatusBadge } from '../components/EpisodeStatusBadge.tsx';
import {
  PageFooter,
  ResultsStatus,
  RouteLink,
} from '../components/LibraryParts.tsx';
import { PodcastRefresh } from '../components/PodcastRefresh.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Button } from '../primitives/Button.tsx';
import { Screen } from '../primitives/Screen.tsx';

const publicationDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
});

function EpisodeRow(props: { episode: Episode }) {
  const app = useApp();
  const [busy, setBusy] = createSignal(false);
  const request = new AbortController();
  onCleanup(() => request.abort());
  const title = () => props.episode.title || 'Untitled episode';
  const status = () => props.episode.status;
  const published = () =>
    props.episode.publishedAtMs === null
      ? null
      : new Date(props.episode.publishedAtMs);

  async function download() {
    if (busy()) return;
    setBusy(true);
    try {
      await app.podcasts.download(
        props.episode.id,
        status() !== 'downloading' && status() !== 'completed',
        request.signal,
      );
    } catch (error) {
      if (!request.signal.aborted) app.reportError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li class='collection-row episode-row'>
      <div class='collection-row-facts'>
        <strong class='line-label' title={title()}>{title()}</strong>
        <div class='episode-meta tnum'>
          <Show when={published()}>
            {(date) => (
              <time datetime={date().toISOString()}>
                {publicationDate.format(date())}
              </time>
            )}
          </Show>
          <Show when={props.episode.durationMs !== null}>
            <span>{durationText(props.episode.durationMs)}</span>
          </Show>
        </div>
        <Show when={props.episode.description}>
          {(description) => (
            <p class='collection-description'>{description()}</p>
          )}
        </Show>
      </div>
      <EpisodeStatusBadge status={status()} />
      <Show when={app.podcasts.canWrite()}>
        <Button disabled={busy()} onClick={() => void download()}>
          {episodeStatus(status()).action}
        </Button>
      </Show>
    </li>
  );
}

export function PodcastDetailView(props: { id: string }) {
  const app = useApp();
  const { detail, episodes, dispose } = app.podcasts.openChannel(props.id);
  const [opener, setOpener] = createSignal<HTMLElement>();
  const items = createMemo(() =>
    new Map(episodes.state.data?.items.map((e) => [e.id, e]))
  );
  const title = () =>
    detail.state.data?.title || detail.state.data?.feedUrl || 'Podcast';
  onCleanup(dispose);

  return (
    <Screen
      title={title()}
      tools={
        <Show when={detail.state.data && app.podcasts.canWrite()}>
          <PodcastRefresh id={props.id} />
          <Button onClick={(event) => setOpener(event.currentTarget)}>
            Delete podcast
          </Button>
        </Show>
      }
    >
      <div class='catalog-scroll detail-body'>
        <nav aria-label='Podcast path'>
          <RouteLink route={{ section: 'podcasts' }}>All podcasts</RouteLink>
        </nav>
        <ResultsStatus
          busy={detail.state.busy}
          error={detail.state.error}
          empty={false}
          label='podcast'
          retry={detail.refresh}
        />
        <Show when={detail.state.data}>
          {(podcast) => (
            <>
              <div class='media-summary'>
                <ArtworkImage artwork={podcast().artwork} size={320} />
                <div class='media-summary-facts'>
                  <p class='line-label' title={podcast().feedUrl}>
                    {podcast().feedUrl}
                  </p>
                  <Show when={podcast().status === 'error'}>
                    <p role='status'>Could not refresh this feed.</p>
                  </Show>
                  <Show when={podcast().description}>
                    {(description) => (
                      <p class='collection-description'>{description()}</p>
                    )}
                  </Show>
                </div>
              </div>
              <h2>Episodes</h2>
              <p class='collection-instruction'>
                Episode playback needs a server stream route and is not
                available yet.
              </p>
              <ul class='collection-list' aria-label='Podcast episodes'>
                <For each={[...items().keys()]}>
                  {(id) => (
                    <Show when={items().get(id)}>
                      {(episode) => <EpisodeRow episode={episode()} />}
                    </Show>
                  )}
                </For>
              </ul>
              <PageFooter
                state={episodes.state}
                label='episodes'
                retry={episodes.refresh}
                more={episodes.more}
              />
            </>
          )}
        </Show>
      </div>
      <Show when={app.podcasts.canWrite() && opener()} keyed>
        {(button) => (
          <CollectionDialog
            title='Delete podcast'
            action='Delete podcast'
            opener={button}
            dismiss={() => setOpener(undefined)}
            save={(_, signal) => app.podcasts.remove(props.id, signal)}
            saved={() => app.navigate({ section: 'podcasts' })}
          >
            <p>
              Delete "{title()}" and its downloaded episodes for this household?
            </p>
          </CollectionDialog>
        )}
      </Show>
    </Screen>
  );
}
