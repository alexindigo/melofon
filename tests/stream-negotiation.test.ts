import { assert, assertEquals } from '@std/assert';
import type { AudioDetails, AudioProfile } from '../src/media.ts';
import {
  type ClientCapabilities,
  type Limitation,
  negotiate,
} from '../src/stream-negotiation.ts';

function limitation(
  name: string,
  comparison: string,
  values: string[],
): Limitation {
  return { name, comparison, values, required: true };
}

function fixture(limitations: Limitation[]) {
  const source: AudioDetails = {
    protocol: 'http',
    container: 'flac',
    codec: 'flac',
    audioSamplerate: 48000,
    audioChannels: 2,
    audioBitrate: 1000000,
  };
  const profiles: AudioProfile[] = [{
    format: 'mp3',
    container: 'mp3',
    codec: 'mp3',
    contentType: 'audio/mpeg',
    bitRateKbps: 192,
    sampleRates: [32000, 44100, 48000],
    channelCounts: [1, 2],
  }];
  const info: ClientCapabilities = {
    name: 'Constraint player',
    platform: 'Test',
    transcodingProfiles: [{
      container: 'mp3',
      audioCodec: 'mp3',
      protocol: 'http',
    }],
    codecProfiles: [{ type: 'AudioCodec', name: 'mp3', limitations }],
  };
  return { source, profiles, info };
}

function decide(f: ReturnType<typeof fixture>) {
  const before = structuredClone(f);
  const result = negotiate(f.source, f.info, f.profiles, {
    intent: 'audio',
    hasVideo: false,
  });
  assertEquals(f, before, 'negotiation does not mutate its inputs');
  if (result.canTranscode) {
    assertEquals(result.selection?.kind, 'transcode');
    if (result.selection?.kind === 'transcode') {
      assertEquals(
        result.selection.sampleRate,
        result.transcodeStream!.audioSamplerate,
      );
      assertEquals(
        result.selection.channels,
        result.transcodeStream!.audioChannels,
      );
      assertEquals(
        result.selection.bitRateKbps,
        result.transcodeStream!.audioBitrate! / 1000,
      );
    }
  } else {
    assertEquals(result.selection, undefined);
    assertEquals(result.transcodeStream, undefined);
    assert(result.errorReason);
  }
  return result;
}

const cases: {
  name: string;
  field: string;
  conditions: [string, string[]][];
  expected?: number;
}[] = [
  {
    name: 'sample-rate intersection',
    field: 'audioSamplerate',
    conditions: [['Equals', ['32000', '48000']], ['LessThanEqual', ['44100']]],
    expected: 32000,
  },
  {
    name: 'upper bound between encoder rates',
    field: 'audioSamplerate',
    conditions: [['LessThanEqual', ['40000']]],
    expected: 32000,
  },
  {
    name: 'excluded current encoder rate',
    field: 'audioSamplerate',
    conditions: [['NotEquals', ['48000']]],
    expected: 44100,
  },
  {
    name: 'impossible rate intersection',
    field: 'audioSamplerate',
    conditions: [['Equals', ['48000']], ['LessThanEqual', ['44100']]],
  },
  {
    name: 'unsupported rate equality',
    field: 'audioSamplerate',
    conditions: [['Equals', ['40000']]],
  },
  {
    name: 'downward fitting never raises the rate',
    field: 'audioSamplerate',
    conditions: [['GreaterThanEqual', ['96000']]],
  },
  {
    name: 'channel intersection',
    field: 'audioChannels',
    conditions: [['Equals', ['1', '2']], ['NotEquals', ['2']]],
    expected: 1,
  },
  {
    name: 'channel upper bound',
    field: 'audioChannels',
    conditions: [['LessThanEqual', ['1']]],
    expected: 1,
  },
  {
    name: 'impossible channel intersection',
    field: 'audioChannels',
    conditions: [['GreaterThanEqual', ['2']], ['NotEquals', ['2']]],
  },
  {
    name: 'bitrate intersection',
    field: 'audioBitrate',
    conditions: [['Equals', ['64000', '192000']], ['LessThanEqual', [
      '128000',
    ]]],
    expected: 64000,
  },
  {
    name: 'bitrate interval',
    field: 'audioBitrate',
    conditions: [['GreaterThanEqual', ['64000']], ['LessThanEqual', [
      '128000',
    ]]],
    expected: 128000,
  },
  {
    name: 'consecutive bitrate exclusions',
    field: 'audioBitrate',
    conditions: [['NotEquals', ['192000', '191999', '191998']]],
    expected: 160000,
  },
  {
    name: 'excluded bitrate upper bound',
    field: 'audioBitrate',
    conditions: [['LessThanEqual', ['128000']], ['NotEquals', ['128000']]],
    expected: 112000,
  },
  {
    name: 'impossible bitrate interval',
    field: 'audioBitrate',
    conditions: [['GreaterThanEqual', ['128000']], ['LessThanEqual', [
      '64000',
    ]]],
  },
];

for (const test of cases) {
  Deno.test(`negotiation: ${test.name} is independent of limitation order`, () => {
    const limitations = test.conditions.map(([comparison, values]) =>
      limitation(test.field, comparison, values)
    );
    for (const order of [limitations, [...limitations].reverse()]) {
      const result = decide(fixture(order));
      assertEquals(result.canTranscode, test.expected !== undefined);
      assertEquals(
        result.transcodeStream?.[test.field as keyof AudioDetails],
        test.expected,
      );
    }
  });
}

Deno.test('negotiation: limitations across codec profiles and fields intersect', () => {
  const limitations = [
    limitation('audioSamplerate', 'Equals', ['32000', '48000']),
    limitation('audioChannels', 'Equals', ['1', '2']),
    limitation('audioBitrate', 'Equals', ['64000', '192000']),
    limitation('audioSamplerate', 'LessThanEqual', ['40000']),
    limitation('audioChannels', 'NotEquals', ['2']),
    limitation('audioBitrate', 'LessThanEqual', ['128000']),
  ];
  for (const order of [limitations, [...limitations].reverse()]) {
    const f = fixture([]);
    f.info.codecProfiles = order.map((lim) => ({
      type: 'AudioCodec',
      name: 'MP3',
      limitations: [{ ...lim, required: false }],
    }));
    f.info.codecProfiles.push({
      type: 'AudioCodec',
      name: 'aac',
      limitations: [limitation('audioSamplerate', 'Equals', ['1'])],
    });
    assertEquals(decide(f).transcodeStream, {
      protocol: 'http',
      container: 'mp3',
      codec: 'mp3',
      audioSamplerate: 32000,
      audioChannels: 1,
      audioBitrate: 64000,
    });
  }
});

Deno.test('negotiation: unspecified encoder domains still produce positive integer facts', () => {
  for (const field of ['audioSamplerate', 'audioChannels']) {
    const f = fixture([
      limitation(field, 'NotEquals', [
        field === 'audioChannels' ? '2' : '48000',
      ]),
    ]);
    f.profiles[0].sampleRates = null;
    f.profiles[0].channelCounts = null;
    assertEquals(
      decide(f).transcodeStream?.[field as keyof AudioDetails],
      field === 'audioChannels' ? 1 : 47999,
    );
    f.info.codecProfiles![0].limitations = [
      limitation(field, 'Equals', ['1.5']),
    ];
    assertEquals(decide(f).canTranscode, false);
  }
});

Deno.test('negotiation: MP3 bitrate table follows the fitted MPEG frame sample rate', () => {
  const f = fixture([
    limitation('audioSamplerate', 'LessThanEqual', ['24000']),
    limitation('audioBitrate', 'LessThanEqual', ['24000']),
  ]);
  f.profiles[0].sampleRates!.push(22050, 24000);
  for (
    const limits of [
      f.info.codecProfiles![0].limitations!,
      [limitation('audioBitrate', 'LessThanEqual', ['24000'])],
    ]
  ) {
    f.info.codecProfiles![0].limitations = limits;
    const stream = decide(f).transcodeStream;
    assertEquals({
      audioSamplerate: stream?.audioSamplerate,
      audioBitrate: stream?.audioBitrate,
    }, {
      audioSamplerate: 24000,
      audioBitrate: 24000,
    });
  }
  f.info.codecProfiles![0].limitations = [
    limitation('audioBitrate', 'LessThanEqual', ['32000']),
  ];
  assertEquals(decide(f).transcodeStream?.audioSamplerate, 48000);
  f.info.codecProfiles![0].limitations.push(
    limitation('audioBitrate', 'LessThanEqual', ['7999']),
  );
  assertEquals(decide(f).canTranscode, false);
});

Deno.test('negotiation: channel bounds select supported layouts and reject unsupported equality', () => {
  const f = fixture([limitation('audioChannels', 'LessThanEqual', ['5'])]);
  f.source.audioChannels = 6;
  f.profiles[0].channelCounts = [2, 6];
  assertEquals(decide(f).transcodeStream?.audioChannels, 2);
  f.info.codecProfiles![0].limitations = [
    limitation('audioChannels', 'Equals', ['5']),
  ];
  assertEquals(decide(f).canTranscode, false);
});

Deno.test('negotiation: a valid starting target retains the baseline preferences', () => {
  const f = fixture([]);
  f.source.audioSamplerate = 47000;
  f.info.maxAudioBitrate = 128000;
  f.info.maxTranscodingAudioBitrate = 96000;
  f.info.transcodingProfiles![0].maxAudioChannels = 1;
  assertEquals(decide(f).selection, {
    kind: 'transcode',
    format: 'mp3',
    bitRateKbps: 96,
    sampleRate: 48000,
    channels: 1,
  });
});

Deno.test('negotiation: unfittable nonnumeric and missing facts reject the whole target', () => {
  for (const field of ['audioProfile', 'audioBitdepth']) {
    const f = fixture([
      limitation('audioSamplerate', 'LessThanEqual', ['40000']),
      limitation(field, 'Equals', [field === 'audioProfile' ? 'lc' : '16']),
    ]);
    assertEquals(decide(f).canTranscode, false);
  }
});
