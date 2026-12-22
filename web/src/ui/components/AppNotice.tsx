import { useApp } from '../context.ts';
import { ToastHost } from '../primitives/ToastHost.tsx';

export function AppNotice(props: { inline?: boolean; onDismiss?(): void }) {
  const app = useApp();
  function dismiss(): void {
    props.onDismiss?.();
    app.setNotice(null);
  }
  return (
    <ToastHost inline={props.inline} message={app.notice()} dismiss={dismiss} />
  );
}
