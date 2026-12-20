import { RangeLane } from './RangeLane.tsx';

export function VolumeSlider(props: {
  label: string;
  value: number;
  disabled?: boolean;
  begin?(): void;
  change?(value: number): void;
  commit?(value: number): void;
  commitUnchanged?(value: number): boolean;
  end?(): void;
}) {
  function percent(value: number): string {
    return `${value}%`;
  }
  return (
    <RangeLane
      label={props.label}
      value={props.value}
      max={100}
      step={1}
      disabled={props.disabled}
      valueText={percent}
      onBegin={props.begin}
      onEnd={props.end}
      onPreview={props.change}
      onCommit={props.commit}
      commitUnchanged={props.commitUnchanged}
    />
  );
}
