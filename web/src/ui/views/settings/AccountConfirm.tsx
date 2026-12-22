import type { JSX } from '@solidjs/web';
import { Button } from '../../primitives/Button.tsx';
import { Dialog } from '../../primitives/Dialog.tsx';
import { SettingsError, useSettingsAction } from './SettingsParts.tsx';

export function AccountConfirm(props: {
  title: string;
  accept: string;
  opener: HTMLElement;
  dismiss(): void;
  run(): Promise<void>;
  children: JSX.Element;
}) {
  const action = useSettingsAction();
  return (
    <Dialog
      title={props.title}
      opener={props.opener}
      onDismiss={props.dismiss}
      beforeClose={() => !action.busy()}
    >
      {(close) => (
        <form
          class='settings-form'
          onSubmit={(event) => {
            event.preventDefault();
            void action.run(props.run, props.dismiss);
          }}
        >
          <p>{props.children}</p>
          <SettingsError message={action.error()} />
          <div class='settings-action-row'>
            <Button onClick={close} disabled={action.busy()}>Cancel</Button>
            <Button
              type='submit'
              class='settings-danger'
              disabled={action.busy()}
            >
              {props.accept}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
