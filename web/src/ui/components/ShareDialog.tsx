import { createSignal, Show } from 'solid-js';
import { shareDateInput, type ShareKind } from '../../client/shares.ts';
import type { Share } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { Button } from '../primitives/Button.tsx';
import { Dialog } from '../primitives/Dialog.tsx';
import { CollectionDialog } from './CollectionDialog.tsx';

export type ShareForm =
  & { opener: HTMLElement }
  & (
    | { action: 'create'; kind: ShareKind; id: string; title: string }
    | { action: 'edit'; share: Share }
    | { action: 'delete'; share: Share }
  );

export function ShareDialog(props: { form: ShareForm; dismiss(): void }) {
  const app = useApp();
  const form = props.form;
  const share = form.action === 'create' ? undefined : form.share;
  const [expiry, setExpiry] = createSignal(
    !share ? 'default' : share.expiresAtMs === null ? 'never' : 'date',
  );
  const [expiration, setExpiration] = createSignal(
    share?.expiresAtMs == null ? '' : shareDateInput(share.expiresAtMs),
  );
  const [created, setCreated] = createSignal<Share>();
  const [feedback, setFeedback] = createSignal('');
  let result: Share | undefined;

  async function save(fields: FormData, signal: AbortSignal) {
    if (form.action === 'delete') {
      await app.shares.remove(form.share.id, signal);
      return;
    }
    const values = {
      description: String(fields.get('description') ?? ''),
      expiry: String(fields.get('expiry') ?? ''),
      expiresAt: String(fields.get('expiresAt') ?? ''),
      downloadable: String(fields.get('downloadable') ?? ''),
    };
    if (form.action === 'edit') {
      await app.shares.edit(form.share, values, signal);
    } else {result = await app.shares.create(
        form.kind,
        [form.id],
        values,
        signal,
      );}
  }

  async function copy(share: Share) {
    const copied = await app.shares.copy(share);
    setFeedback(
      copied
        ? 'Link copied.'
        : 'Could not copy. Select and copy the link manually.',
    );
  }

  return (
    <Show
      when={created()}
      keyed
      fallback={
        <CollectionDialog
          title={form.action === 'create'
            ? 'Create share'
            : form.action === 'delete'
            ? 'Delete share'
            : 'Edit share'}
          action={form.action === 'create'
            ? 'Create share'
            : form.action === 'delete'
            ? 'Delete share'
            : 'Save changes'}
          opener={form.opener}
          dismiss={() => {
            if (!result) props.dismiss();
          }}
          save={save}
          saved={() => {
            if (result) setCreated(result);
          }}
        >
          <Show
            when={form.action !== 'delete'}
            fallback={
              <p>Delete this share? The public link will stop working.</p>
            }
          >
            <p class='collection-instruction'>
              {form.action === 'create'
                ? `${form.title}. Anyone with the link can open this share.`
                : 'Anyone with the link can open this share until it expires.'}
            </p>
            <label>
              Description
              <textarea
                name='description'
                rows={2}
                value={share?.description ?? ''}
              />
            </label>
            <label>
              Expiration
              <select
                name='expiry'
                value={expiry()}
                onChange={(event) => setExpiry(event.currentTarget.value)}
              >
                <Show when={!share}>
                  <option value='default'>Server default</option>
                </Show>
                <option value='never' selected={expiry() === 'never'}>
                  Never
                </option>
                <option value='date' selected={expiry() === 'date'}>
                  At a specific time
                </option>
              </select>
            </label>
            <Show when={expiry() === 'date'}>
              <label>
                Expires at (local time)
                <input
                  name='expiresAt'
                  type='datetime-local'
                  required
                  value={expiration()}
                  onInput={(event) => setExpiration(event.currentTarget.value)}
                />
              </label>
            </Show>
            <label>
              Allow downloads
              <select name='downloadable'>
                <Show when={!share}>
                  <option value='default'>Server default</option>
                </Show>
                <option value='yes' selected={share?.isDownloadable === true}>
                  Yes
                </option>
                <option value='no' selected={share?.isDownloadable === false}>
                  No
                </option>
              </select>
            </label>
          </Show>
        </CollectionDialog>
      }
    >
      {(share) => (
        <Dialog
          title='Share created'
          opener={form.opener}
          onDismiss={props.dismiss}
        >
          {(close) => (
            <div class='collection-form'>
              <label>
                Share link
                <input
                  type='url'
                  readonly
                  value={share.url}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
              <p role='status'>{feedback()}</p>
              <div class='collection-actions'>
                <Button onClick={close}>Done</Button>
                <Button
                  variant='primary'
                  disabled={!share.url}
                  onClick={() => void copy(share)}
                >
                  Copy link
                </Button>
              </div>
            </div>
          )}
        </Dialog>
      )}
    </Show>
  );
}
