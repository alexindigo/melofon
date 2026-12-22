import type { ComponentProps } from 'solid-js';
import { Dialog } from '../primitives/Dialog.tsx';
import { AppNotice } from './AppNotice.tsx';

export function ManagementDialog(
  props: Omit<ComponentProps<typeof Dialog>, 'banner' | 'panelClass'>,
) {
  return (
    <Dialog
      {...props}
      panelClass='management-dialog'
      banner={(focusHeading) => <AppNotice inline onDismiss={focusHeading} />}
    />
  );
}
