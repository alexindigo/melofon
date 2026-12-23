import { useApp } from '../context.ts';
import { ToastHost } from '../primitives/ToastHost.tsx';

export function AppNotice(props: { inline?: boolean; onDismiss?(): void }) {
  const app = useApp();
  function dismiss(): void {
    props.onDismiss?.();
    app.setNotice(null);
  }
  function retry(): void {
    const action = app.notice()?.retry;
    dismiss();
    void action?.().catch(app.reportError);
  }
  return (
    <ToastHost
      inline={props.inline}
      message={app.notice()?.text ?? null}
      retry={app.notice()?.retry ? retry : undefined}
      dismiss={dismiss}
    />
  );
}
