import { Show } from 'solid-js';
import { useApp } from '../context.ts';

/** Menu content shared by catalog action menus and collection headers. */
export function DownloadMenu(
  props: { kind: string; id: string; close(): void },
) {
  const { downloads } = useApp();
  return (
    <Show when={downloads.link(props.kind, props.id)}>
      {(href) => (
        <>
          <a
            class='menu-action download-link'
            href={href()}
            download
            onClick={props.close}
          >
            {props.kind === 'song' ? 'Download original' : 'Download ZIP'}
          </a>
          <label class='menu-action checkbox-field'>
            <input
              type='checkbox'
              checked={downloads.compatibleTags()}
              disabled={!downloads.preferenceReady()}
              onChange={(event) =>
                downloads.setCompatibleTags(event.currentTarget.checked)}
            />
            Use ID3v2.3 for MP3 files
          </label>
        </>
      )}
    </Show>
  );
}
