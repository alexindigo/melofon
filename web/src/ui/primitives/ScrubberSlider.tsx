import { createSignal, Show } from 'solid-js';
import { durationText } from '../../client/library-display.ts';
import { RangeLane } from './RangeLane.tsx';
import { timelineMode } from './timeline-mode.ts';

export function ScrubberSlider(props: {
  position: number;
  duration: number;
  live: boolean;
  seekable: boolean;
  seek(value: number): void;
}) {
  const [preview, setPreview] = createSignal<number>();
  const mode = () => timelineMode(props.live, props.duration);
  return (
    <Show
      when={mode() !== 'live'}
      fallback={<span class='timeline-live line-label'>Live</span>}
    >
      <div class='timeline'>
        <span class='tnum' aria-label='Elapsed time'>
          {durationText(preview() ?? props.position)}
        </span>
        <Show when={mode() === 'range'}>
          <RangeLane
            label='Track progress'
            value={props.position}
            max={props.duration}
            step={5_000}
            valueText={durationText}
            disabled={!props.seekable}
            onPreview={setPreview}
            onEnd={() => setPreview(undefined)}
            onCommit={props.seek}
          />
          <span class='tnum' aria-label='Track duration'>
            {durationText(props.duration)}
          </span>
        </Show>
      </div>
    </Show>
  );
}
