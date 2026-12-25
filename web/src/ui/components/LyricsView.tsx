import { createEffect, createMemo, For, onCleanup, Show } from 'solid-js';
import {
  currentCue,
  currentLine,
  lyricFragments,
  lyricsPosition,
  showVocalLayers,
} from '../../client/lyrics.ts';
import type { LyricsCue } from '../../protocol/lyrics.ts';
import { useApp } from '../context.ts';
import { Select } from '../primitives/Select.tsx';

function LyricText(props: {
  text: string;
  cues: LyricsCue[] | null;
  position: number | null;
}) {
  const active = createMemo(() =>
    props.position === null || !props.cues
      ? -1
      : currentCue(props.cues, props.position)
  );
  return (
    <Show when={props.cues?.length} fallback={props.text}>
      <For each={lyricFragments(props.text, props.cues!)}>
        {(fragment) => (
          <span class={{ 'is-current-cue': fragment.cue === active() }}>
            {fragment.text}
          </span>
        )}
      </For>
    </Show>
  );
}

export function LyricsView(props: { songId: string | null; position: number }) {
  const { lyrics } = useApp();
  const variant = () => lyrics.state.variants[lyrics.state.selected];
  const active = createMemo(() =>
    variant() ? currentLine(variant(), props.position) : -1
  );
  const position = () => lyricsPosition(variant(), props.position);
  let lines!: HTMLDivElement;
  createEffect(() => props.songId, (id) => void lyrics.show(id));
  onCleanup(() => void lyrics.show(null));
  createEffect(() => [variant(), active()] as const, () => {
    lines.querySelector('[aria-current="true"]')?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
      container: 'nearest',
    } as ScrollIntoViewOptions);
  });
  return (
    <section class='lyrics-view' id='expanded-lyrics' aria-label='Lyrics'>
      <header class='lyrics-heading'>
        <h3>Lyrics</h3>
        <Show when={lyrics.state.variants.length > 1}>
          <Select
            label='Lyrics version'
            options={lyrics.state.variants.map((option, index) => ({
              value: String(index),
              label: [
                option.language,
                option.kind ?? 'main',
                option.isSynced ? 'synced' : 'plain',
                option.title || option.artist,
              ].filter(Boolean).join(' / '),
            }))}
            value={String(lyrics.state.selected)}
            onChange={(id) => lyrics.select(Number(id))}
          />
        </Show>
      </header>
      <div class='lyrics-lines' ref={lines}>
        <Show
          when={!lyrics.state.error}
          fallback={
            <button
              class='secondary-action'
              type='button'
              onClick={() => void lyrics.refresh()}
            >
              Retry lyrics
            </button>
          }
        >
          <For
            each={variant()?.lines}
            fallback={
              <p role='status'>
                {lyrics.state.loading
                  ? 'Loading lyrics...'
                  : 'No lyrics available.'}
              </p>
            }
          >
            {(line, index) => (
              <div
                class='lyric-line'
                aria-current={active() === index() ? 'true' : undefined}
              >
                <Show
                  when={showVocalLayers(variant(), line)}
                  fallback={
                    <LyricText
                      text={line.text}
                      cues={line.cues}
                      position={active() === index() ? position() : null}
                    />
                  }
                >
                  <For each={line.vocals}>
                    {(vocal) => (
                      <p class='lyric-vocal'>
                        <span class='lyric-agent line-label'>
                          {variant().agents?.find((agent) =>
                            agent.id === vocal.agentId
                          )?.name ?? vocal.agentId}
                        </span>
                        <LyricText
                          text={vocal.text}
                          cues={vocal.cues}
                          position={active() === index() ? position() : null}
                        />
                      </p>
                    )}
                  </For>
                </Show>
              </div>
            )}
          </For>
        </Show>
      </div>
    </section>
  );
}
