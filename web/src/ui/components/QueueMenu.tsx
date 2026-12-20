import { createSignal, onCleanup, Show } from 'solid-js';
import { playerMessage } from '../../client/library-display.ts';
import { isNoTarget } from '../../client/players.ts';
import { useApp } from '../context.ts';
import { Menu } from '../primitives/Menu.tsx';
import { Select } from '../primitives/Select.tsx';

type CopyDecision = { id: string; version: number };

export function QueueMenu(props: { hasItems: boolean }) {
  const { players, queue, reportError, setNotice } = useApp();
  const [destination, setDestination] = createSignal('');
  const [confirm, setConfirm] = createSignal<CopyDecision>();
  const [notice, setStatus] = createSignal('');
  const [waiting, setWaiting] = createSignal(false);
  let reading: AbortController | undefined;
  let version = 0;
  let startReplace: HTMLButtonElement | undefined;
  let back: HTMLButtonElement | undefined;
  const targets = () =>
    players.state.players.filter((p) => p.id !== players.state.selectedId);
  const target = () => targets().find((p) => p.id === destination());
  const busy = () => waiting() || queue.state.writing;
  const canCopy = () => !!target() && props.hasItems && !busy();

  function returnToChoices(): void {
    setConfirm(undefined);
    queueMicrotask(() => startReplace?.focus({ preventScroll: true }));
  }

  function reset(): void {
    version++;
    reading?.abort();
    reading = undefined;
    setDestination('');
    setConfirm(undefined);
    setStatus('');
    setWaiting(false);
  }
  onCleanup(reset);

  async function prepare(): Promise<void> {
    const id = target()?.id;
    if (!id || !canCopy()) return;
    const controller = reading = new AbortController();
    setWaiting(true);
    setStatus('');
    try {
      const expected = await queue.copyTargetVersion(id, controller.signal);
      if (reading === controller && target()?.id === id) {
        setConfirm({ id, version: expected });
        queueMicrotask(() => back?.focus({ preventScroll: true }));
      }
    } catch (error) {
      if (reading === controller) {
        setStatus(playerMessage(error));
        returnToChoices();
      }
    } finally {
      if (reading === controller) {
        reading = undefined;
        setWaiting(false);
      }
    }
  }
  async function copy(
    where: 'next' | 'end' | 'replace',
    close: () => void,
  ): Promise<void> {
    const choice = target();
    const decision = confirm();
    if (!choice || !canCopy()) return;
    if (where === 'replace' && decision?.id !== choice.id) return;
    const at = version;
    setWaiting(true);
    try {
      const outcome = where === 'replace'
        ? await queue.copyReplace(choice.id, decision!.version)
        : await queue.copyAdd(choice.id, { where });
      if (at !== version) return;
      if (outcome === 'conflict') {
        returnToChoices();
        setStatus(
          'The destination queue changed. Review the replacement again.',
        );
        return;
      }
      if (outcome !== 'applied') return;
      setNotice(`Queue copied to ${choice.name}.`);
      close();
    } catch (error) {
      if (at !== version) return;
      if (isNoTarget(error)) {
        close();
        reportError(error);
      } else setStatus(playerMessage(error));
    } finally {
      if (at === version) setWaiting(false);
    }
  }

  return (
    <Menu
      icon='dots'
      label='Queue actions'
      title='Copy queue'
      panelClass='queue-copy-menu'
      onOpenChange={(open) => {
        if (!open) reset();
      }}
    >
      {(close) => (
        <Show
          when={targets().length > 0}
          fallback={<p>No other household players.</p>}
        >
          <Select
            label='Destination player'
            value={destination()}
            options={[
              { value: '', label: 'Destination player' },
              ...targets().map((p) => ({ value: p.id, label: p.name })),
            ]}
            onChange={(value) => {
              setDestination(value);
              setConfirm(undefined);
              setStatus('');
            }}
            disabled={busy()}
          />
          <Show when={notice()}>{(text) => <p role='status'>{text()}</p>}</Show>
          <Show when={!props.hasItems && !busy()}>
            <p>Nothing to copy.</p>
          </Show>
          <Show
            when={confirm()}
            fallback={
              <>
                <button
                  class='menu-action'
                  type='button'
                  disabled={!canCopy()}
                  onClick={() => void copy('end', close)}
                >
                  Add to end
                </button>
                <button
                  class='menu-action'
                  type='button'
                  disabled={!canCopy()}
                  onClick={() => void copy('next', close)}
                >
                  Add to play next
                </button>
                <button
                  class='menu-action'
                  type='button'
                  ref={startReplace}
                  disabled={!canCopy()}
                  onClick={() => void prepare()}
                >
                  Replace queue...
                </button>
              </>
            }
          >
            <p>This replaces the queue on {target()?.name}.</p>
            <button
              class='menu-action'
              type='button'
              disabled={!canCopy() || confirm()?.id !== target()?.id}
              onClick={() => void copy('replace', close)}
            >
              Replace queue
            </button>
            <button
              class='menu-action'
              type='button'
              ref={back}
              disabled={busy()}
              onClick={returnToChoices}
            >
              Back
            </button>
          </Show>
        </Show>
      )}
    </Menu>
  );
}
