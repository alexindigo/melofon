import { playerMessage } from '../../client/library-display.ts';
import { isNoTarget } from '../../client/players.ts';

export type CopyResult =
  | 'applied'
  | 'conflict'
  | { error: unknown }
  | undefined;

export function reportQueueCopy(
  result: CopyResult,
  destination: string,
  app: { setNotice(message: string): void; reportError(error: unknown): void },
  menu?: {
    close(): void;
    conflict(message: string): void;
    status(message: string): void;
  },
): void {
  if (result === undefined) return; // The queue owner discarded a stale write.
  if (result === 'applied') {
    app.setNotice(`Queue copied to ${destination}.`);
    menu?.close();
  } else if (result === 'conflict') {
    const message =
      'The destination queue changed. Review the replacement again.';
    if (menu) menu.conflict(message);
    else app.setNotice(message);
  } else if (menu && !isNoTarget(result.error)) {
    menu.status(playerMessage(result.error));
  } else {
    menu?.close();
    app.reportError(result.error);
  }
}
