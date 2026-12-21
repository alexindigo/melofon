import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { Share } from '../../client/shares.ts';
import { PageFooter, RouteLink } from '../components/LibraryParts.tsx';
import { ShareDialog, type ShareForm } from '../components/ShareDialog.tsx';
import { useApp } from '../context.ts';
import { Menu } from '../primitives/Menu.tsx';
import { Screen } from '../primitives/Screen.tsx';

export function SharesView() {
  const app = useApp();
  const page = app.shares.open();
  const byId = createMemo(() =>
    new Map(page.state.data?.items.map((share) => [share.id, share]))
  );
  const [form, show] = createSignal<ShareForm>();
  onCleanup(page.dispose);

  async function copy(share: Share) {
    const ok = await app.shares.copy(share);
    app.setNotice(
      ok
        ? 'Link copied.'
        : 'Could not copy. Open the link to copy its address.',
    );
  }

  return (
    <Screen
      title='Shares'
      tools={<RouteLink route={{ section: 'settings' }}>Account</RouteLink>}
    >
      <div class='catalog-scroll detail-body'>
        <p class='collection-instruction'>
          Create a share from a song, album or playlist's actions.
        </p>
        <ul class='collection-list' aria-label='Shares'>
          <For each={[...byId().keys()]}>
            {(id) => (
              <Show when={byId().get(id)}>
                {(share) => {
                  const fallback = () =>
                    `${share().kind[0].toUpperCase()}${
                      share().kind.slice(1)
                    } share`;
                  const title = () => share().description || fallback();
                  const expiration = () => {
                    const expiresAt = share().expiresAtMs;
                    return expiresAt === null
                      ? 'No expiration'
                      : `${expiresAt <= app.now() ? 'Expired' : 'Expires'} ${
                        new Date(expiresAt).toLocaleString()
                      }`;
                  };
                  return (
                    <li class='collection-row share-row'>
                      <div class='collection-row-facts'>
                        <strong class='line-label' title={title()}>
                          {title()}
                        </strong>
                        <p class='line-label'>
                          {share().owner.username} · {share().kind} ·{' '}
                          {share().isDownloadable
                            ? 'Downloads allowed'
                            : 'Streaming only'}
                        </p>
                        <p class='line-label'>{expiration()}</p>
                      </div>
                      <Menu
                        icon='dots'
                        label={`Actions for ${title()}`}
                        title={title()}
                      >
                        {(close, opener) => {
                          function open(action: 'edit' | 'delete') {
                            close();
                            show({ action, share: share(), opener: opener() });
                          }
                          return (
                            <>
                              <Show when={share().url}>
                                <a
                                  class='menu-action'
                                  href={share().url}
                                  target='_blank'
                                  rel='noopener noreferrer'
                                  onClick={close}
                                >
                                  Open share
                                </a>
                                <button
                                  type='button'
                                  class='menu-action'
                                  onClick={() => {
                                    close();
                                    void copy(share());
                                  }}
                                >
                                  Copy link
                                </button>
                              </Show>
                              <button
                                type='button'
                                class='menu-action'
                                onClick={() => open('edit')}
                              >
                                Edit share
                              </button>
                              <button
                                type='button'
                                class='menu-action'
                                onClick={() => open('delete')}
                              >
                                Delete share
                              </button>
                            </>
                          );
                        }}
                      </Menu>
                    </li>
                  );
                }}
              </Show>
            )}
          </For>
        </ul>
        <PageFooter
          state={page.state}
          label='shares'
          retry={page.refresh}
          more={page.more}
        />
      </div>
      <Show when={form()} keyed>
        {(request) => (
          <ShareDialog
            form={request}
            dismiss={() => show(undefined)}
          />
        )}
      </Show>
    </Screen>
  );
}
