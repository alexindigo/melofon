import { Show } from 'solid-js';
import type { Playlist } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { CollectionDialog } from './CollectionDialog.tsx';

export function PlaylistDialog(props: {
  opener: HTMLElement | null;
  playlist?: Playlist;
  queue?(signal: AbortSignal): Promise<string[]>;
  dismiss(): void;
  created?(playlist: Playlist): void;
}) {
  const { playlists, setNotice } = useApp();
  let created: Playlist | undefined;

  async function save(form: FormData, signal: AbortSignal): Promise<void> {
    const fields = {
      name: String(form.get('name') ?? ''),
      comment: String(form.get('comment') ?? '').trim() || null,
      isPublic: form.has('public'),
    };
    if (props.playlist) {
      return await playlists.edit(props.playlist, fields, signal);
    }
    const ids = await props.queue?.(signal);
    if (ids && !ids.length) {
      throw new Error('The queue contains no catalog songs.');
    }
    created = await playlists.create(fields, signal, ids);
  }

  return (
    <CollectionDialog
      title={props.playlist
        ? 'Edit playlist'
        : props.queue
        ? 'Save queue as playlist'
        : 'New playlist'}
      opener={props.opener}
      action={props.playlist ? 'Save playlist' : 'Create playlist'}
      save={save}
      dismiss={props.dismiss}
      saved={() => {
        if (created) {
          setNotice(`Created ${created.name}.`);
          props.created?.(created);
        }
      }}
    >
      <Show when={props.queue}>
        <p>
          Only catalog songs are saved. Stations and stream URLs are skipped.
        </p>
      </Show>
      <label>
        Name <input name='name' required value={props.playlist?.name ?? ''} />
      </label>
      <label>
        Comment{' '}
        <textarea name='comment' value={props.playlist?.comment ?? ''} />
      </label>
      <label class='checkbox-field'>
        <input
          type='checkbox'
          name='public'
          checked={props.playlist?.isPublic ?? false}
        />{' '}
        Public playlist
      </label>
    </CollectionDialog>
  );
}
