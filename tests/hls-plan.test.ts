import { assertEquals, assertMatch, assertNotEquals } from '@std/assert';
import {
  estimateBandwidth,
  hlsLayoutId,
  planFixedSegments,
  planRemuxSegments,
  targetDuration,
} from '../src/hls-plan.ts';

Deno.test('HLS layout IDs identify the ordered published durations', () => {
  const early = hlsLayoutId([16, 16]);
  assertMatch(early, /^[a-f0-9]{12}$/);
  assertEquals(early, hlsLayoutId([16, 16]));
  const actual = hlsLayoutId([10, 10, 12.2]);
  assertNotEquals(early, actual);
  assertNotEquals(actual, hlsLayoutId([10, 12.2, 10]));
});

Deno.test('HLS fixed segment planning covers the video without an empty tail', () => {
  assertEquals(planFixedSegments(20, 10), [10, 10]);
  assertEquals(planFixedSegments(23.25, 10), [10, 10, 3.25]);
  assertEquals(planFixedSegments(0.25, 10), [0.25]);
  assertEquals(planFixedSegments(0, 10), null);
  assertEquals(planFixedSegments(-5, 10), null);
  assertEquals(planFixedSegments(Infinity, 10), null);
  assertEquals(planFixedSegments(10, NaN), null);
  assertEquals(planFixedSegments(10, 0), null);
});

Deno.test('HLS remux plans use the actual eligible keyframe timestamps', () => {
  assertEquals(planRemuxSegments([0, 0.5, 2.25, 4.5, 5], 6, 2), [
    2.25,
    2.25,
    1.5,
  ]);
  assertEquals(planRemuxSegments([0, 1, 2, 3], 4, 2), [2, 2]);
  assertEquals(planRemuxSegments([0], 1.25, 2), [1.25]);
});

Deno.test('HLS remux planning defers to the muxer when boundaries cannot be relied on', () => {
  assertEquals(planRemuxSegments([], 6, 2), null);
  assertEquals(planRemuxSegments([0.1, 2.25], 6, 2), null);
  assertEquals(planRemuxSegments([0, 3, 2], 6, 2), null);
  assertEquals(planRemuxSegments([0, 2, 2], 6, 2), null);
  assertEquals(planRemuxSegments([0, 6], 6, 2), null);
  assertEquals(planRemuxSegments([0, NaN], 6, 2), null);
  assertEquals(planRemuxSegments([0], Infinity, 2), null);
  assertEquals(planRemuxSegments([0], 6, 0), null);
  assertEquals(planRemuxSegments([0, 4, 4.5], 6, 2), null);
  assertEquals(planRemuxSegments([0, 1.99, 2.25], 4, 2, 0.02), null);
  assertEquals(planRemuxSegments([0, 1.97, 2.25], 4, 2, 0.02), [2.25, 1.75]);
  assertEquals(planRemuxSegments([0, 2.25], 4, 2, NaN), null);
});

Deno.test('HLS target duration bounds every segment including irregular remux cuts', () => {
  assertEquals(targetDuration([2, 2, 0.8]), 2);
  assertEquals(targetDuration([2, 2.1, 0.4]), 3);
  assertEquals(targetDuration([0.4]), 1);
});

Deno.test('HLS bandwidth estimate includes audio and MPEG-TS framing', () => {
  const video = { videoKbps: 2000, audioKbps: 128 };
  assertEquals(estimateBandwidth({}, video), 2553600);
  assertEquals(estimateBandwidth({ kbps: 500 }, video), 753600);
  assertEquals(estimateBandwidth({}, { ...video, sourceKbps: 3000 }), 3600000);
});
