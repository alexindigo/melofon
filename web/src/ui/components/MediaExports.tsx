import { createSignal, Show } from 'solid-js';
import { isDownloadKind } from '../../client/downloads.ts';
import { isShareKind } from '../../client/shares.ts';
import { useApp } from '../context.ts';
import { Menu } from '../primitives/Menu.tsx';
import { DownloadMenu } from './DownloadMenu.tsx';
import { ShareDialog, type ShareForm } from './ShareDialog.tsx';

export function ShareAction(props: {
  kind: string;
  id: string;
  title: string;
  close(): void;
  opener(): HTMLElement;
  show(form: ShareForm): void;
}) {
  const { shares } = useApp();
  function create() {
    const kind = props.kind;
    if (!isShareKind(kind)) return;
    props.close();
    props.show({
      action: 'create',
      kind,
      id: props.id,
      title: props.title,
      opener: props.opener(),
    });
  }
  return (
    <Show when={shares.available() && isShareKind(props.kind)}>
      <button type='button' class='menu-action' onClick={create}>
        Share...
      </button>
    </Show>
  );
}

export function MediaExports(
  props: { kind: string; id: string; title: string },
) {
  const app = useApp();
  const [form, show] = createSignal<ShareForm>();
  return (
    <>
      <Show
        when={(app.downloads.available() && isDownloadKind(props.kind)) ||
          (app.shares.available() && isShareKind(props.kind))}
      >
        <Menu
          label={`Actions for ${props.title}`}
          title={props.title}
          icon='dots'
        >
          {(close, opener) => (
            <>
              <DownloadMenu kind={props.kind} id={props.id} close={close} />
              <ShareAction
                {...props}
                close={close}
                opener={opener}
                show={show}
              />
            </>
          )}
        </Menu>
      </Show>
      <Show when={app.shares.available() && form()} keyed>
        {(request) => (
          <ShareDialog
            form={request}
            dismiss={() => show(undefined)}
          />
        )}
      </Show>
    </>
  );
}
