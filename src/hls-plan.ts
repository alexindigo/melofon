import { createHash } from 'node:crypto';

/** Identify the ordered durations exactly as published in the playlist. */
export function hlsLayoutId(segments: readonly number[]): string {
  return createHash('sha256').update(JSON.stringify(segments)).digest('hex')
    .slice(0, 12);
}

/** Plan on the video timeline, starting at the first displayed frame. */
export function planFixedSegments(
  durationSec: number,
  segmentSeconds: number,
): number[] | null {
  const count = Math.ceil(durationSec / segmentSeconds);
  if (
    !Number.isFinite(durationSec) || !Number.isFinite(segmentSeconds) ||
    segmentSeconds <= 0 || count < 1 || count > 0xffffffff
  ) return null;
  return Array.from(
    { length: count },
    (_, index) =>
      Math.min(segmentSeconds, durationSec - index * segmentSeconds),
  );
}

/** Keyframes are ordered packet timestamps, relative to the first video frame. */
export function planRemuxSegments(
  keyframeSec: readonly number[],
  durationSec: number,
  segmentSeconds: number,
  audioLeadSec = 0,
): number[] | null {
  if (
    !Number.isFinite(durationSec) || durationSec <= 0 ||
    !Number.isFinite(segmentSeconds) || segmentSeconds <= 0 ||
    !Number.isFinite(audioLeadSec) || audioLeadSec < 0 ||
    keyframeSec[0] !== 0
  ) return null;
  const durations: number[] = [];
  let previous = 0;
  let start = 0;
  for (const time of keyframeSec.slice(1)) {
    if (!Number.isFinite(time) || time <= previous || time >= durationSec) {
      return null;
    }
    previous = time;
    // FFmpeg cuts on the first keyframe at or after each absolute deadline.
    const deadline = (durations.length + 1) * segmentSeconds;
    if (time < deadline - audioLeadSec) continue;
    // Depending on packet interleaving, audio can anchor the muxer clock.
    // Only publish early when both possible origins select the same keyframes.
    if (time < deadline) return null;
    // If the muxer would catch up with a short interior segment, use its
    // completed manifest rather than advertising a different grouping.
    if (time - start < segmentSeconds) return null;
    durations.push(time - start);
    start = time;
  }
  durations.push(durationSec - start);
  return durations;
}

export function targetDuration(durations: readonly number[]): number {
  return durations.reduce(
    (longest, duration) => Math.max(longest, Math.ceil(duration)),
    1,
  );
}

/** Estimate bits/s from the encoder limits or source bitrate until TS exists. */
export function estimateBandwidth(
  options: { kbps?: number },
  video: { videoKbps: number; audioKbps: number; sourceKbps?: number },
): number {
  const kbps = video.sourceKbps ??
    ((options.kbps ?? video.videoKbps) + video.audioKbps);
  // Allow for MPEG-TS framing and overhead beyond the elementary streams.
  return Math.ceil(kbps * 1200);
}
