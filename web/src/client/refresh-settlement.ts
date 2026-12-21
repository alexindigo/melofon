/** Full rereads can supersede each other. Wait for publication or teardown,
 * not the completion of a particular (possibly aborted) transport. */
export function createRefreshSettlement() {
  let pending: PromiseWithResolvers<void> | undefined;

  function wait(): Promise<void> {
    return (pending ??= Promise.withResolvers()).promise;
  }

  function settle(): void {
    const before = pending;
    pending = undefined;
    before?.resolve();
  }

  return { wait, settle };
}
