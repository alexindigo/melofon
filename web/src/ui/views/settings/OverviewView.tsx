import { For, onCleanup, Show } from 'solid-js';
import { useApp } from '../../context.ts';
import { SettingsReadStatus } from './SettingsParts.tsx';

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours.toLocaleString()}h ${minutes % 60}m` : `${minutes}m`;
}

export function OverviewView() {
  const app = useApp();
  const overview = app.serverOverview();
  onCleanup(overview.dispose);
  return (
    <>
      <SettingsReadStatus state={overview.state} retry={overview.refresh} />
      <Show when={overview.state.data}>
        {(data) => (
          <>
            <section class='settings-card' aria-label='Server'>
              <h2>Server</h2>
              <dl class='settings-metrics'>
                <div>
                  <dt>Version</dt>
                  <dd>{data().server.version}</dd>
                </div>
                <div>
                  <dt>Uptime</dt>
                  <dd>{duration(data().server.uptimeMs)}</dd>
                </div>
                <div>
                  <dt>API version</dt>
                  <dd>{data().server.api.version}</dd>
                </div>
              </dl>
              <h3>Listening addresses</h3>
              <ul class='settings-list'>
                <For
                  each={data().server.listens}
                  fallback={<li>None reported</li>}
                >
                  {(listen) => (
                    <li>
                      <strong>{listen.hostname}:{listen.port}</strong>{' '}
                      ({listen.kind}) <span>{listen.hats.join(', ')}</span>
                    </li>
                  )}
                </For>
              </ul>
            </section>
            <section class='settings-card' aria-label='Warnings'>
              <h2>Warnings</h2>
              <ul class='settings-list'>
                <For
                  each={data().server.warnings}
                  fallback={<li>No warnings reported.</li>}
                >
                  {(warning) => <li>{warning.message}</li>}
                </For>
              </ul>
            </section>
            <section class='settings-card' aria-label='Catalog statistics'>
              <h2>Catalog statistics</h2>
              <dl class='settings-metrics'>
                <div>
                  <dt>Songs</dt>
                  <dd>{data().statistics.songCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Videos</dt>
                  <dd>{data().statistics.videoCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Albums</dt>
                  <dd>{data().statistics.albumCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Artists</dt>
                  <dd>{data().statistics.artistCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Browse artists</dt>
                  <dd>
                    {data().statistics.browseArtistCount.toLocaleString()}
                  </dd>
                </div>
                <div>
                  <dt>Duration</dt>
                  <dd>{duration(data().statistics.durationMs)}</dd>
                </div>
              </dl>
            </section>
          </>
        )}
      </Show>
    </>
  );
}
