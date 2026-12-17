import { assertEquals, assertThrows } from '@std/assert';
import { parseStreamOptions } from '../layers/melofon/stream.ts';
import {
  capabilitiesInput,
  capabilitiesPayload,
} from '../layers/melofon/playback-capabilities.ts';
import { hlsOptions, hlsQuery } from '../layers/melofon/hls.ts';
import type { HatRequest } from '../layers/melofon/types.ts';

Deno.test('native stream options floor milliseconds to whole core seconds', () => {
  assertEquals(
    parseStreamOptions(new URLSearchParams('startMs=83417&maxBitRateKbps=96')),
    { format: undefined, maxBitRateKbps: 96, timeOffset: 83, id3v23: false },
  );
  for (
    const [value, seconds] of [
      ['0', 0],
      ['999', 0],
      ['1000', 1],
      ['9007199254740991', 9007199254740],
    ] as const
  ) {
    assertEquals(
      parseStreamOptions(new URLSearchParams({ startMs: value })).timeOffset,
      seconds,
    );
  }
  assertEquals(parseStreamOptions(new URLSearchParams()).timeOffset, undefined);
});

Deno.test('native stream options opt in only to ID3v2.3', () => {
  assertEquals(
    parseStreamOptions(new URLSearchParams('id3=v2.3')).id3v23,
    true,
  );
  assertEquals(parseStreamOptions(new URLSearchParams()).id3v23, false);
  assertThrows(() => parseStreamOptions(new URLSearchParams('id3=v2.4')));
});

Deno.test('native capability mappers convert ceilings and only bitrate limitation values', () => {
  const comparison = { comparison: 'equals', isRequired: true };
  const coreComparison = { comparison: 'Equals', required: true };
  const other = { name: 'audioChannels', values: ['2'] };
  const native = {
    name: 'Browser',
    platform: 'Linux',
    maxAudioBitrateKbps: 320,
    maxTranscodingAudioBitrateKbps: 192,
    codecProfiles: [{
      type: 'audioCodec',
      name: 'mp3',
      limitations: [{
        ...comparison,
        name: 'audioBitrateKbps',
        values: ['64', '160'],
      }, { ...comparison, ...other }],
    }],
  };
  const core = {
    name: 'Browser',
    platform: 'Linux',
    maxAudioBitrate: 320000,
    maxTranscodingAudioBitrate: 192000,
    codecProfiles: [{
      type: 'AudioCodec',
      name: 'mp3',
      limitations: [{
        ...coreComparison,
        name: 'audioBitrate',
        values: ['64000', '160000'],
      }, { ...coreComparison, ...other }],
    }],
  };
  assertEquals(capabilitiesInput(native, 65536), core);
  assertEquals(capabilitiesPayload(core), {
    ...native,
    directPlayProfiles: [],
    transcodingProfiles: [],
  });
  assertEquals(capabilitiesPayload(null), null);
  assertThrows(() =>
    capabilitiesInput({ maxAudioBitrateKbps: 9007199254741 }, 65536)
  );
  assertThrows(() =>
    capabilitiesInput({ maxTranscodingAudioBitrateKbps: 9007199254741 }, 65536)
  );
  assertThrows(() => capabilitiesInput(native, 1));
});

Deno.test('native HLS maps bitrate kbps rendition parameters both ways', () => {
  const _raw = new Request(
    'http://melofon.home/hls.m3u8?bitRateKbps=100@160x90&bitRateKbps=400',
  );
  const renditions = hlsOptions({ _raw } as HatRequest);
  assertEquals(renditions, [
    { kbps: 100, width: 160, height: 90, dimensionField: 'bitRate' },
    { kbps: 400 },
  ]);
  assertEquals(renditions.map(hlsQuery), [
    '?bitRateKbps=100%40160x90',
    '?bitRateKbps=400',
  ]);
});
