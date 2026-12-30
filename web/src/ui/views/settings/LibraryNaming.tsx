import { createSignal, For, onCleanup, Show } from 'solid-js';
import { previewTexts } from '../../../client/admin-file-names.ts';
import type { AdminLibrary, NamingPreview } from '../../../protocol/admin.ts';
import { RouteLink } from '../../components/LibraryParts.tsx';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { PathRow } from './FileNamesParts.tsx';
import {
  guardSettingsForm,
  SettingsError,
  settingsError,
} from './SettingsParts.tsx';

function UnnamedAlbums(props: { preview: NamingPreview }) {
  const [open, setOpen] = createSignal(false);
  const hidden = () =>
    props.preview.unnamedCount - props.preview.unnamed.length;
  return (
    <Show when={props.preview.unnamedCount}>
      <Button
        class='path-more'
        aria-expanded={open() ? 'true' : 'false'}
        onClick={() => setOpen(!open())}
      >
        {open() ? 'Hide them' : 'Show them'}
      </Button>
      <Show when={open()}>
        <div class='path-stay'>
          <ul class='settings-list'>
            <For
              each={props.preview.unnamed}
              keyed={(album) => album.albumId}
            >
              {(album) => (
                <li>
                  <span>
                    <RouteLink
                      route={{
                        section: 'library',
                        view: 'albums',
                        id: album().albumId,
                      }}
                    >
                      {album().name ?? 'Unnamed album'}
                    </RouteLink>
                    , {album().artistName ?? 'Unknown artist'}
                  </span>
                  <span class='settings-secondary'>{album().message}</span>
                </li>
              )}
            </For>
          </ul>
          <Show when={hidden() > 0}>
            <p class='settings-secondary'>And {hidden()} more.</p>
          </Show>
        </div>
      </Show>
    </Show>
  );
}

/** Whether and how files of a library should be named. */
export function LibraryNaming(
  props: { library: AdminLibrary; saved(): void; cancel(): void },
) {
  const editor = useApp().adminFileNames.editor(props.library.id);
  onCleanup(editor.dispose);
  guardSettingsForm(editor.changed);
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (await editor.save()) props.saved();
  }
  return (
    <form
      class='settings-form'
      aria-label={`File names of ${props.library.name}`}
      onSubmit={(event) => void save(event)}
    >
      <Show
        when={editor.state.saved}
        fallback={
          <Show when={!editor.state.error}>
            <p role='status'>Loading...</p>
          </Show>
        }
      >
        <fieldset disabled={editor.state.busy}>
          <label class='settings-action-row'>
            <input
              name='naming'
              type='checkbox'
              checked={editor.state.isEnabled}
              onChange={(event) => editor.enable(event.currentTarget.checked)}
            />
            Suggest tidy file and folder names
          </label>
          <p class='settings-secondary'>
            You find them under Suggestions. Nothing is moved before you accept
            it, and you can undo it. Other programs that use these files will
            find them under their new names.
          </p>
          <label>
            Names<input
              class='path-template'
              name='template'
              value={editor.state.template}
              required
              autocomplete='off'
              spellcheck={false}
              onInput={(event) => editor.write(event.currentTarget.value)}
            />
          </label>
          <SettingsError message={editor.state.templateError ?? undefined} />
          <p class='settings-secondary'>
            Folders: {'{albumArtist} {album} {year}'}. File: also{' '}
            {'{disc} {track} {title} {artist}'}. On albums of several discs{' '}
            {'{track}'} becomes 2-01.
          </p>
        </fieldset>
        <div
          class='path-preview'
          aria-busy={editor.state.isLooking ? 'true' : 'false'}
        >
          <Show when={editor.state.preview}>
            {(preview) => (
              <>
                <Show when={preview().problem}>
                  {(problem) => (
                    <p class='settings-notice' role='status'>
                      No files of this library can be moved. {problem().message}
                    </p>
                  )}
                </Show>
                <Show when={preview().examples.length}>
                  <h4>Examples from this library</h4>
                  <div class='path-files'>
                    <For
                      each={preview().examples}
                      keyed={(example) => example.old}
                    >
                      {(example) => <PathRow {...example()} />}
                    </For>
                  </div>
                </Show>
                <For each={previewTexts(preview())} keyed={(text) => text}>
                  {(text) => <p>{text()}</p>}
                </For>
                <UnnamedAlbums preview={preview()} />
              </>
            )}
          </Show>
        </div>
      </Show>
      <Show when={editor.state.error}>
        {(error) => (
          <div class='settings-action-row'>
            <SettingsError message={settingsError(error())} />
            <Show when={!editor.state.saved}>
              <Button onClick={() => void editor.retry()}>Retry</Button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={editor.state.saveError}>
        {(error) => <SettingsError message={settingsError(error())} />}
      </Show>
      <div class='settings-action-row'>
        <Button disabled={editor.state.busy} onClick={props.cancel}>
          Cancel
        </Button>
        <Button
          type='submit'
          variant='primary'
          disabled={editor.state.busy || !editor.changed() ||
            !!editor.state.templateError}
        >
          Save
        </Button>
      </div>
    </form>
  );
}
