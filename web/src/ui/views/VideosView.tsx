import { For, Show } from 'solid-js';
import {
  CatalogScope,
  PageFooter,
  RouteLink,
  usePage,
} from '../components/LibraryParts.tsx';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';
import { Screen } from '../primitives/Screen.tsx';
import { SegmentedControl } from '../primitives/SegmentedControl.tsx';

const modes = [
  { value: 'grid', label: 'Artwork', icon: 'albums' },
  { value: 'list', label: 'List', icon: 'list' },
] as const;

export function VideosView() {
  const app = useApp();
  const page = usePage(() => app.videos.list(app.source()), app.videos);
  return (
    <Screen
      title='Videos'
      tools={
        <>
          <CatalogScope />
          <SegmentedControl
            label='Videos view'
            options={modes}
            value={app.viewMode()}
            onChange={app.setViewMode}
            disabled={!app.preferencesReady()}
            iconOnly
          />
        </>
      }
    >
      <div class='catalog-scroll detail-body'>
        <ul
          aria-label='Music videos'
          class={['collection-list', {
            'collection-grid': app.viewMode() === 'grid',
          }]}
        >
          <For each={page.state.data?.items} keyed={(video) => video.id}>
            {(video) => (
              <li class='video-card'>
                <RouteLink
                  route={{ section: 'videos', id: video().id }}
                  class='video-card-link'
                >
                  <ArtworkImage artwork={video().artwork} size={320} />
                  <div class='collection-row-facts'>
                    <strong class='line-label' title={video().label}>
                      {video().label}
                    </strong>
                    <Show when={video().artistLabel}>
                      {(artist) => (
                        <p class='line-label' title={artist()}>{artist()}</p>
                      )}
                    </Show>
                  </div>
                </RouteLink>
              </li>
            )}
          </For>
        </ul>
        <PageFooter
          state={page.state}
          label='videos'
          retry={page.refresh}
          more={page.more}
        />
      </div>
    </Screen>
  );
}
