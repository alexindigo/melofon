// External consumer only. Never import the app, open its DB, or use its decoder.
import { strict as assert } from 'node:assert';
import { createTestHttp } from '../tests/helpers/http.ts';

const origin = 'http://melofon.home:8000';
const username = 'production-admin';
const password = 'production-smoke-password';
const settingKey = 'airplay.defaultSpeakerVolume';
const settingValue = 37;
const deviceName = 'production-smoke';

export type Profile = 'current' | 'v0.3.0';

export function parseProfile(value: string): Profile {
  assert(value === 'current' || value === 'v0.3.0', 'Unknown HTTP profile');
  return value;
}

function object(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  assert(
    typeof value === 'string' && value.length > 0,
    'Expected nonempty text',
  );
  return value;
}

function integer(value: unknown): number {
  assert(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  );
  return value;
}

export function sessionFacts(
  profile: Profile,
  status: number,
  payload: unknown,
) {
  assert.equal(status, profile === 'current' ? 201 : 200);
  const result = object(payload);
  const user = object(result[profile === 'current' ? 'me' : 'user']);
  assert.equal(user.username, username);
  assert.equal(user.role, 'admin');
  return { id: text(user.id), key: text(result.key) };
}

export function currentUserId(profile: Profile, payload: unknown): string {
  const result = object(payload);
  return text((profile === 'current' ? object(result.me) : result).id);
}

export function scanCompleted(profile: Profile, payload: unknown): boolean {
  const scan = object(object(payload).scan);
  const active = scan[profile === 'current' ? 'isScanning' : 'scanning'];
  const ended =
    scan[profile === 'current' ? 'lastScanEndedAtMs' : 'lastScanMs'];
  assert.equal(typeof active, 'boolean', 'Scan activity must be explicit');
  assert.equal(scan.lastError, null, 'Scan must not fail');
  if (ended !== null) integer(ended);
  if (scan.queued !== null) {
    const queued = object(scan.queued);
    assert(queued.mode === 'full' || queued.mode === 'quick');
    object(queued.scope);
  }
  return active === false && scan.queued === null && ended !== null;
}

export type QueueFacts = {
  songIds: string[];
  currentIndex: number;
  positionMs: number;
  changedBy: string;
  changedAtMs: number;
};

export function savedQueueFacts(
  profile: Profile,
  payload: unknown,
): QueueFacts {
  const result = object(payload);
  const queue = object(result.queue);
  assert(Array.isArray(queue.songIds) && queue.songIds.length > 0);
  const songIds = queue.songIds.map(text);
  const currentIndex = integer(queue.currentIndex);
  assert(currentIndex < songIds.length);
  let changedAtMs: number;
  if (profile === 'v0.3.0') {
    assert(
      !('version' in result),
      'Old profile must not receive revisioned data',
    );
    const changedAt = text(queue.changedAt);
    changedAtMs = integer(Date.parse(changedAt));
    assert.equal(new Date(changedAtMs).toISOString(), changedAt);
  } else {
    assert.equal(result.version, 1, 'Pre-versioned queue must initialize once');
    changedAtMs = integer(queue.updatedAtMs);
    assert.equal(integer(queue.positionAtMs), changedAtMs);
  }
  return {
    songIds,
    currentIndex,
    positionMs: integer(queue.positionMs),
    changedBy: text(queue.changedBy),
    changedAtMs,
  };
}

export function assertSavedQueue(
  profile: Profile,
  payload: unknown,
  expected: QueueFacts,
) {
  assert.deepEqual(savedQueueFacts(profile, payload), expected);
}

export function assertSetting(profile: Profile, payload: unknown) {
  const result = object(payload);
  const setting = profile === 'current' ? object(result.setting) : result;
  assert.equal(setting.key, settingKey);
  assert.equal(setting.value, settingValue);
}

export function assertPlaylist(
  profile: Profile,
  payload: unknown,
  entries: unknown,
  saved: Saved,
) {
  const playlist = object(object(payload).playlist);
  assert.equal(playlist.id, saved.playlistId);
  assert.equal(playlist.name, 'Production smoke');
  assert.equal(playlist.songCount, 1);
  if (profile === 'v0.3.0') {
    assert.equal(playlist.owner, username);
    assert.deepEqual(playlist.trackIds, [saved.songId]);
  } else {
    assert.equal(object(playlist.owner).id, saved.userId);
    const songs = object(entries).songs;
    assert(Array.isArray(songs));
    assert.deepEqual(songs.map((song) => text(object(song).id)), [
      saved.songId,
    ]);
  }
}

export function setupCode(log: string): string {
  const codes = log.split('\n').filter((line) =>
    /\bevent=setup_code\b/.test(line)
  ).map((line) =>
    /\bcode="?([A-Z2-9]{4}(?:-[A-Z2-9]{4}){2})"?(?:\s|$)/.exec(line)?.[1]
  );
  assert.equal(codes.length, 1, 'Expected exactly one setup-code event');
  assert(codes[0], 'Setup-code event must carry a code');
  return codes[0];
}

export function assertCleanLogs(log: string, seeded: boolean) {
  assert(log.trim(), 'Application logs must be present');
  assert(
    log.trimEnd().split('\n').length <= 2000,
    'Bounded application log capture overflowed',
  );
  assert(!/\blevel=(?:error|fatal)\b/.test(log), 'Application logged an error');
  assert(
    !/^error:|Uncaught|error while loading shared libraries|symbol lookup error/im
      .test(log),
    'Runtime error in application logs',
  );
  if (seeded) {
    assert(!/\bevent=setup_code\b/.test(log), 'Seeded install entered wizard');
  }
}

// A real decoded 440 Hz fixture, not merely a nonempty HTTP response. Ignore
// the first/last quarter second for codec padding; bounds describe content.
export function assertTone(pcm: Uint8Array) {
  assert.equal(pcm.length % 4, 0, 'Expected stereo s16le frames');
  const frames = pcm.length / 4;
  assert(
    frames >= 44100 * 1.9 && frames <= 44100 * 2.2,
    'Expected two seconds of audio',
  );
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (const channel of [0, 1]) {
    let energy = 0;
    let crossings = 0;
    let previous = 0;
    const start = 11025;
    const end = frames - 11025;
    for (let frame = start; frame < end; frame++) {
      const sample = view.getInt16(frame * 4 + channel * 2, true);
      energy += sample * sample;
      if (frame > start && previous <= 0 && sample > 0) crossings++;
      previous = sample;
    }
    const rms = Math.sqrt(energy / (end - start));
    const frequency = crossings * 44100 / (end - start);
    assert(rms > 500 && rms < 5000, `Expected fixture amplitude: ${rms}`);
    assert(
      Math.abs(frequency - 440) < 5,
      `Expected fixture frequency: ${frequency}`,
    );
  }
}

async function command(executable: string, args: string[]) {
  const child = new Deno.Command(executable, {
    args,
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch { /* process already exited */ }
  }, 60_000);
  try {
    const result = await child.output();
    assert(
      result.success,
      `${executable}: ${new TextDecoder().decode(result.stderr)}`,
    );
    return result.stdout;
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(runDir: string) {
  await command('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=44100:duration=2',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    `${runDir}/music/tone.wav`,
  ]);
}

async function decode(path: string, codec: string) {
  const probe = JSON.parse(new TextDecoder().decode(
    await command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=codec_name,channels,sample_rate',
      '-of',
      'json',
      path,
    ]),
  ));
  assert.equal(probe.streams.length, 1);
  assert.equal(probe.streams[0].codec_name, codec);
  assert.equal(probe.streams[0].channels, 2);
  assert.equal(Number(probe.streams[0].sample_rate), 44100);
  const pcm = await command('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-i',
    path,
    '-map',
    '0:a:0',
    '-ac',
    '2',
    '-ar',
    '44100',
    '-f',
    's16le',
    'pipe:1',
  ]);
  assertTone(pcm);
}

function client(profile: Profile) {
  const http = createTestHttp(origin);
  let key = '';
  async function json(
    path: string,
    method = 'GET',
    body?: unknown,
    status = 200,
    signal?: AbortSignal,
  ) {
    const response = await http.request(path, {
      method,
      signal,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(
      response.status,
      status,
      `${method} ${path}: HTTP ${response.status}`,
    );
    return await response.json();
  }
  async function login() {
    const status = profile === 'current' ? 201 : 200;
    const result = await json('/api/v1/session', 'POST', {
      username,
      password,
      use: 'bearer',
      deviceName,
    }, status);
    const facts = sessionFacts(profile, status, result);
    key = facts.key;
    return facts;
  }
  async function media(path: string) {
    const response = await http.request(path, {
      headers: { Authorization: `Bearer ${key}` },
    });
    assert.equal(response.status, 200);
    return new Uint8Array(await response.arrayBuffer());
  }
  return { http, json, login, media, profile };
}

type Consumer = ReturnType<typeof client>;

async function proveWebUi(c: Consumer) {
  const page = await c.http.request('/', { headers: { Accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  const html = await page.text();
  assert.match(html, /<div id="app"><\/div>/);
  const entry = /<script\b[^>]*\bsrc="\.\/(_ui\/assets\/[^"\s]+\.js)"/.exec(
    html,
  )?.[1];
  assert(entry, 'Built HTML must reference the manifest-listed entry module');
  const asset = await c.http.request(`/${entry}`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type') ?? '', /^text\/javascript\b/);
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
  assert(
    (await asset.arrayBuffer()).byteLength > 0,
    'Built entry must not be empty',
  );
  console.log(
    'PASS WebUI: final image serves the HTML and its JavaScript entry',
  );
}

export type Saved = {
  userId: string;
  libraryId: string;
  songId: string;
  playlistId: string;
  queue?: QueueFacts;
};

async function scanComplete(c: Consumer) {
  await c.http.until(async (signal) => {
    const result = await c.json(
      '/api/v1/admin/scans/current',
      'GET',
      undefined,
      200,
      signal,
    );
    return scanCompleted(c.profile, result);
  }, 'completed library scan');
}

async function createPlaylist(c: Consumer, songId: string): Promise<string> {
  // Native v1 currently reads playlists; OpenSubsonic owns public creation.
  const body = new URLSearchParams({
    u: username,
    p: password,
    v: '1.16.1',
    c: 'production-smoke',
    f: 'json',
    name: 'Production smoke',
    songId,
  });
  const response = await c.http.request('/rest/createPlaylist.view', {
    method: 'POST',
    headers: { Origin: origin },
    body,
  });
  assert.equal(response.status, 200);
  const result = (await response.json())['subsonic-response'];
  assert.equal(result.status, 'ok');
  assert.equal(result.playlist.name, 'Production smoke');
  assert.equal(result.playlist.songCount, 1);
  return result.playlist.id;
}

async function mediaProof(
  c: Consumer,
  runDir: string,
  scenario: string,
  songId: string,
) {
  const route = `/api/v1/songs/${encodeURIComponent(songId)}/stream`;
  await c.json('/api/v1/me/playback-capabilities', 'PUT', {
    name: 'Production direct',
    platform: 'HTTP',
    directPlayProfiles: [{
      containers: [],
      audioCodecs: [],
      protocols: ['http'],
    }],
  });
  const direct = await c.media(route);
  assert.deepEqual(direct, await Deno.readFile(`${runDir}/music/tone.wav`));
  const directPath = `${runDir}/${scenario}-direct.wav`;
  await Deno.writeFile(directPath, direct);
  await decode(directPath, 'pcm_s16le');
  await c.json('/api/v1/me/playback-capabilities', 'PUT', {
    name: 'Production transcode',
    platform: 'HTTP',
    directPlayProfiles: [],
    transcodingProfiles: [{
      container: 'mp3',
      audioCodec: 'mp3',
      protocol: 'http',
    }],
  });
  const transcodePath = `${runDir}/${scenario}-transcoded.mp3`;
  await Deno.writeFile(transcodePath, await c.media(route));
  await decode(transcodePath, 'mp3');
  console.log(
    `PASS ${scenario}: direct bytes and negotiated MP3 independently probed/decoded`,
  );
}

async function exercise(c: Consumer, runDir: string, scenario: string) {
  if (c.profile === 'current') await proveWebUi(c);
  const me = await c.login();
  const { library } = await c.json('/api/v1/admin/libraries', 'POST', {
    name: 'Production fixture',
    path: '/music',
  }, 201);
  await c.json('/api/v1/admin/scans', 'POST', { mode: 'full' }, 202);
  await scanComplete(c);
  const { songs } = await c.json('/api/v1/songs');
  assert.equal(songs.length, 1);
  const songId = songs[0].id;
  await mediaProof(c, runDir, scenario, songId);
  const playlistId = await createPlaylist(c, songId);
  await c.json('/api/v1/admin/settings', 'PATCH', {
    changes: [{ key: settingKey, value: settingValue }],
  });
  const saved: Saved = {
    userId: me.id,
    libraryId: library.id,
    songId,
    playlistId,
  };
  if (c.profile === 'v0.3.0') {
    const result = await c.json('/api/v1/me/queue', 'PUT', {
      songIds: [songId],
      currentIndex: 0,
      positionMs: 750,
    });
    const queue = savedQueueFacts(c.profile, result);
    assert.deepEqual(queue, {
      songIds: [songId],
      currentIndex: 0,
      positionMs: 750,
      changedBy: deviceName,
      changedAtMs: queue.changedAtMs,
    });
    saved.queue = queue;
    assertSavedQueue(c.profile, await c.json('/api/v1/me/queue'), queue);
  }
  await Deno.writeTextFile(`${runDir}/${scenario}.json`, JSON.stringify(saved));
  console.log(
    `PASS ${scenario}: account, scanned library, playlist and setting created`,
  );
}

async function verify(c: Consumer, runDir: string, scenario: string) {
  if (c.profile === 'current') await proveWebUi(c);
  const receipt = scenario === 'upgrade' ? 'upgrade-old' : scenario;
  const saved: Saved = JSON.parse(
    await Deno.readTextFile(`${runDir}/${receipt}.json`),
  );
  const me = await c.login();
  assert.equal(me.id, saved.userId);
  assert.equal(
    currentUserId(c.profile, await c.json('/api/v1/me')),
    saved.userId,
  );
  const { libraries } = await c.json('/api/v1/admin/libraries');
  assert.equal(libraries.length, 1);
  assert.equal(libraries[0].id, saved.libraryId);
  assert.equal(libraries[0].name, 'Production fixture');
  assert.equal(libraries[0].path, '/music');
  await scanComplete(c);
  const { songs } = await c.json('/api/v1/songs');
  assert.deepEqual(songs.map((song: { id: string }) => song.id), [
    saved.songId,
  ]);
  const path = `/api/v1/playlists/${encodeURIComponent(saved.playlistId)}`;
  const playlist = await c.json(path);
  const entries = c.profile === 'current'
    ? await c.json(`${path}/songs`)
    : null;
  assertPlaylist(c.profile, playlist, entries, saved);
  assertSetting(
    c.profile,
    await c.json(`/api/v1/admin/settings/${settingKey}`),
  );
  if (scenario === 'upgrade' || scenario === 'upgrade-old') {
    assert(saved.queue, 'Upgrade receipt must contain the old saved queue');
    assertSavedQueue(c.profile, await c.json('/api/v1/me/queue'), saved.queue);
    console.log(
      `PASS ${scenario}: retained queue facts/timestamp (${c.profile})`,
    );
  }
  await mediaProof(c, runDir, `${scenario}-restart`, saved.songId);
  console.log(
    `PASS ${scenario}: retained account/library/playlist/setting and media`,
  );
}

async function main() {
  const [phase, runDir, scenario, profileName] = Deno.args;
  const profile = parseProfile(profileName);
  assert(
    /^\.test-tmp\/production\.[A-Za-z0-9]+$/.test(runDir),
    'Task-owned scratch required',
  );
  assert(
    ['wizard', 'seeded', 'shared', 'upgrade-old', 'upgrade'].includes(scenario),
  );
  assert.equal(profile, scenario === 'upgrade-old' ? 'v0.3.0' : 'current');
  if (phase === 'fixture') return await fixture(runDir);
  if (phase === 'logs') {
    assertCleanLogs(
      await Deno.readTextFile(`${runDir}/${scenario}.log`),
      scenario === 'seeded' || scenario.startsWith('upgrade'),
    );
    console.log(`PASS ${scenario}: no application errors in bounded logs`);
    return;
  }
  const ips = await Deno.resolveDns('melofon.home', 'A');
  assert(
    ips.length > 0 &&
      ips.every((ip) => !ip.startsWith('127.') && ip !== '0.0.0.0'),
  );
  const c = client(profile);
  await c.http.ready();
  switch (phase) {
    case 'ready':
      return;
    case 'setup':
      await c.json('/setup', 'POST', {
        code: setupCode(await Deno.readTextFile(`${runDir}/${scenario}.log`)),
        username,
        password,
      }, 201);
      console.log('PASS wizard: first admin accepted over non-loopback HTTP');
      return;
    case 'exercise':
      return await exercise(c, runDir, scenario);
    case 'verify':
      return await verify(c, runDir, scenario);
    case 'verify-restart':
      return await verify(c, runDir, scenario);
    default:
      throw new Error(`Unknown production-smoke phase: ${phase}`);
  }
}

if (import.meta.main) await main();
