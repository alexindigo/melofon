# Melofon

Household music server: library + HTTP streamer + speaker control.
Greenfield replacement for Navidrome (OpenSubsonic stays so existing apps keep working).

Native API reference: [`API.md`](API.md). The published `/api/v1` contract
grows additively. `GET /api/v1/server` advertises `server.api` and the
WebSocket `hello` advertises `api`, both shaped as `{version, features}`.
Check `features` before sending new options.
The WebSocket sends collection-named invalidations with `{ids, aspects}`;
`ids: "*"` means refetch the whole collection. See
[Compatibility](API.md#compatibility) and [Events](API.md#events).
Native API timestamps use Unix milliseconds (`...AtMs`); lyric timing
uses `startMs`, `endMs`, and `offsetMs`, and podcast episodes use `durationMs`.
Use `songIds` for lists of song IDs, `songCount` and similar names for
totals on resources, `musicBrainzId` (with an entity prefix where needed),
and `podcastId` for an episode's podcast. Resource flags use `isX` names.
Native enum values use lowercase camelCase, such as `airplay`, `audioCodec`
and `equals`. Older spellings are rejected on input. `protocol` is an open
enum: accept unknown strings on read, but only send supported values.
OpenSubsonic and OwnTone keep their existing formats.

Where supported, filter native catalog requests with `libraryId` (one ID
or a comma-separated list). `genre` is a filter, not a sort. Native album
lists support `frequent` and `recent`. The native `personal` feature adds
stars, ratings and play facts to songs, albums and artists. Filter the
three catalog lists with `isStarred` and `minRating`, star with `PUT` on
the item's `/star` route, and set or clear a rating with `PUT` on `/rating`.
The `bookmarks` feature saves per-account song positions: list them with
`GET /api/v1/me/bookmarks` and save or remove them with `PUT` or `DELETE` on
`/api/v1/me/bookmarks/{songId}`.
With `downloads`, use `GET` or `HEAD` on the `/download` route of a song,
album, artist, or playlist. Songs are served as files with byte-range support;
collections are ZIPs. Add `?id3=v2.3` to opt into rewriting ID3v2.4 MP3 tags.
For generated song mixes, use `GET /api/v1/songs/{id}/mix`,
`GET /api/v1/albums/{id}/mix` or `GET /api/v1/artists/{id}/mix`.
The old `/radio` suffix is not supported; `/api/v1/radio-stations` is for
saved internet stations.
The native `podcasts-write` feature supports podcast subscriptions, background
refresh, and episode download management over `/api/v1`.
The native `shares` feature supports managing public links for songs, albums
and playlists at `/api/v1/shares` when `sharing.enabled` is on. Owners and
admins can manage the links; anyone with an active link can open it.

Native JSON errors use `{code, message, details?}` with one HTTP status per
code. Use `code` for branching and `details.field` to identify an invalid or
unknown input field. Malformed resource IDs in paths return 404 `not_found`.

Successful writes return 201 for creates, 200 with the updated resource
for `PUT` and `PATCH`, 202 for commands that continue in the background,
and 204 with no body for `DELETE` and transport commands. Single JSON
resources use named envelopes. Sign-in returns 201 `{me, key?}`; only
Bearer sign-in includes `key`. See [Conventions](API.md#conventions).
Both Cookie and Bearer sign-in report `Me.auth.kind: "session"` with
`auth.sessionId` matching `session.id`. Clients should tolerate new auth kinds;
`"apiKey"` is reserved but not implemented. `Me.session` will be `null` for
future API-key callers.
`Me` and admin `User` report the account's
[rights](API.md#account-rights). Gate role-restricted UI on known rights, not
on `role`; ignore unknown rights. Existing permissions are unchanged.
With the `proposals` feature and `admin.plugins` right, use
[`/api/v1/admin/proposals`](API.md#get-apiv1adminproposals) to list, accept or
reject lookup proposals. Lyrics acceptance can select individual entries.
See [Errors](API.md#errors) for codes and details.
HTTP 401 means not signed in (including rejected sign-in credentials).
Wrong current password and admin self-reset return 403.

Send `null` to clear a user's display name or email, or to reset a settings
override (`{"key":"...","value":null}`). Plugin revision keys match the short
form setting names. The top-level fields `isEnabled` and `hosts` use the
revision keys `enabled` and `hosts` unless a form setting takes the name,
in which case use `plugin.enabled` or `plugin.hosts` for the top-level field.

## Development and testing

### Prerequisites

Use Linux with Git, Bash and a working Podman or Docker installation. Rootless
Podman is recommended; `scripts/test` prefers it when both engines are installed.
Set `CONTAINER_ENGINE=docker` to choose Docker explicitly. The shared Dockerfile's
`dev` image supplies Deno, compilers and native libraries; you do not need those
installed on the host. The checkout is bind-mounted at `/app`, not copied.

### Open the devcontainer (optional)

Install VS Code's Dev Containers extension and open the checkout. Set
`dev.containers.dockerPath` to the absolute path of `.devcontainer/engine`, then
choose **Dev Containers: Reopen in Container**. The wrapper defaults to Docker;
for Podman, launch VS Code with `CONTAINER_ENGINE=podman` in its environment.
The workspace opens at `/app` with the same tools used by the test runner.

Run the launcher commands below in a **host terminal**, from the checkout root,
not the devcontainer terminal: the launcher needs the host engine to start
separate test containers. Opening a devcontainer is not required to run tests.

### Run tests

Start with the full suite:

```bash
scripts/test
```

Formatting, lint and type checks run first. The native RAOP helper is built
incrementally and its probes run once. Test groups then run in parallel, each
in a separate **1-CPU, 2-GiB container**, with no swap and a 512-process limit.
Test processes hold the runtime heartbeat so native async work can wake an idle
Deno event loop even before a store opens. The three heartbeat ownership test
files run without the preload so they can observe the first owner installing
the timer and the last owner clearing it.
The default group count is the host CPU count, capped at eight. Groups are
balanced using committed file timings. Expect roughly 15-20 minutes for an
eight-group run; the first image build/downloads and smaller machines take longer.

| # | Option                     | Use                                                                                                                                                                                                               |
| - | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | `--check-only`             | Formatting, lint and types only; no native build, probes or tests.                                                                                                                                                |
| 2 | `--shards N`               | Choose the number of parallel groups.                                                                                                                                                                             |
| 3 | `--shard i/N`              | Run only group `i` of `N`, after checks and native preparation.                                                                                                                                                   |
| 4 | `--select BASE`            | Select changed top-level test files since `BASE`. Shared source, helper, fixture or configuration changes run the full suite; documentation-only changes can select no tests. Checks and native probes still run. |
| 5 | `--results .test-tmp/NAME` | Keep successful-run logs, results and timings. Failed-run folders are kept automatically.                                                                                                                         |

For a quick check, use `scripts/test --check-only`. To match CI's eight groups,
or reproduce one failed CI group:

```bash
scripts/test --shards 8
scripts/test --shard 3/8  # Just group 3, instead of the full run above
```

For tests affected by your branch, fetch the latest remote refs first, then:

```bash
scripts/test --select origin/master
```

### Enable the pre-commit hook

From the checkout root, opt in to the tracked hook:

```bash
git config core.hooksPath .githooks
```

On commit, the hook runs `MELOFON_CHANGED=staged scripts/test --staged` in
the same container setup as `scripts/test`. It always runs formatting, lint
and type checks when files are staged. The Git index determines which test
files and native probes are needed; the checks and tests read the mounted
working tree. Documentation-only changes select no test groups. Native probes
run if a path under `helper/raop/` is staged or the native build stamp is
missing or stale.

### CI and browser coverage

Pull requests and pushes to `master` run the same checks, native build and
probes. CI prepares dependencies once, verifies they resolve offline, then
restores the helper and Deno/npm caches into eight separate shard jobs. Shards
use `--cached-only`; the combined summary fails if any shard, browser or final-image job
fails or has no result. Use `scripts/test --shards 8` locally to match the
grouping and resource limits.

After all eight shards pass, CI extends their prepared `dev` image with a pinned
Chromium version and Nginx, restores the same offline dependencies, and runs only
`tests/api-browser-media.test.ts`. Both `/` and `/music` must pass in real Chromium;
the normal `scripts/test` shards do not run these cases.

To opt in locally with rootless Podman, from the checkout root:

```bash
scripts/test --prepare-only .test-tmp/browser-prep
podman build --target browser --build-arg BROWSER_BASE=localhost/melofon-dev:local \
  --build-arg "BROWSER_UID=$(id -u)" --build-arg "BROWSER_GID=$(id -g)" \
  --memory=2g --memory-swap=2g --cpu-period=100000 --cpu-quota=100000 \
  -t localhost/melofon-browser:local .
scripts/test-browser localhost/melofon-browser:local
```

### Final production image smoke

From the checkout root on the approved rootless Podman build host:

```bash
scripts/test-production
```

This builds the Dockerfile's default final stage and pins its image ID. The
application runs its default command with its own code and dependencies; only
test data, fixture music and scratch are mounted. A separate dev-image consumer
uses `http://melofon.home:8000` on an internal project network, with discovery
disabled. Each container is limited to 1 CPU, 2 GiB without swap and 512 processes.

The smoke checks wizard setup and exit 75, env-seeded installation, authenticated
scan, exact direct bytes and independently decoded negotiated MP3, then account,
library, playlist, setting and media reads after a clean restart. An image-local
probe loads and closes RAOP FFI and confirms the mapped library path. This proves
native loading, not speaker playback.

It also builds the final image from an exact archive of v0.3.0, commit
`5708f373535a1aaa4b6950853646344f0a2d01d9`. That object must exist locally
(fetch release history first; shallow clones may need `git fetch --unshallow`).
The old image creates and reads back an account, scanned fixture, playlist,
nondefault setting and saved client queue through HTTP. After a clean old-image
shutdown, the current image opens the same data without credential seeds and
checks retained IDs, playlist ownership/entries, setting, exact queue facts and
timestamp, revision 1, and independently decoded media. The checks repeat after
a current-image restart. This covers representative v0.3.0 data, not arbitrary
historical upgrades or downgrades. The run-owned source archive is removed after
the build, including on failure; no old checkout or registry image is required.

CI runs this as an independent required job with full checkout history.
The old commit, both image IDs and assertion summary
are printed; failed-run logs remain under `.test-tmp/production.*`, successful
scratch is removed, and task-owned containers/networks are cleaned up on exit.

### Real AirPlay qualification (opt-in, isolated target only)

`tests/airplay-real-qualification.test.ts` is ignored unless
`MELOFON_QUALIFY_REAL=1`. Ordinary `scripts/test` runs do not forward this flag
or the private configuration and never select a household speaker. Do not run
the enabled test on a physical host or in the ordinary devcontainer. Use a
separately authorized real-device VM or dedicated project LXC on the home network,
with the normal native/media dependencies installed and `melofon.home` resolving
to the guest's non-loopback IP. A VM can bind-mount the checkout; the dedicated
LXC route receives an exact committed source archive, checksum-verified at both
ends. Historical qualification used the dedicated LXC route.
Historical arbat testing passed nine real-device protocol scenarios in November
2026, with separate user-confirmed real-music listening. Recovery and endurance
acceptance remain open. Those observations do not qualify the current branch,
other receivers or physical multi-room synchronization.

The enabled test takes exclusive control of **one explicitly named receiver**,
plays generated low-amplitude patterns at your chosen absolute `volume`, then
releases it. Arrange the listening window and safe volume locally first.
It uses real HTTP controls, the production decoder/native library and the
existing speaker credential owner. It does not launch the household server or
auto-resume its saved queues. Other speakers are not restored into the test graph.

Prepare a separate, stopped **private test server data directory** with that
receiver already adopted and its credentials configured through the normal
speaker API. Never point this test at the live server's database. Supply the
same `MELOFON_SECRET` locally when encrypted credentials are present; do not put
secrets in commands, receipts, or the config. An authentication requirement must
be declared as `none`, `password`, or `pairing-key`; missing required credentials
fail separately from unreachable hardware. The test uses the retained-session
`owntone` strategy to exercise natural A/B session reuse.

Create the evidence directory outside the checkout and separate from private
data. Put this JSON in a private file outside the checkout, mode `0600` (all
paths refer to the guest, and the model/firmware are operator-supplied facts):

```json
{
  "dataDir": "/home/tester/qualification/private/data",
  "evidenceDir": "/home/tester/qualification/evidence",
  "receiverId": "YOUR-ADOPTED-SPEAKER-ID",
  "receiverHost": "YOUR-RECEIVER-IP",
  "receiverPort": 7000,
  "receiverModel": "YOUR-APPLE-TV-MODEL",
  "firmware": "YOUR-FIRMWARE-VERSION",
  "credentialRequirement": "pairing-key",
  "volume": 10
}
```

Run **inside that guest**, from its source workspace, after configuring credentials
locally. This is deliberately separate from `scripts/test`:

```bash
export TMPDIR="$PWD/.test-tmp/real-qualification"
mkdir -p "$TMPDIR"
make -C helper/raop
MELOFON_RAOP_LIB="$PWD/helper/raop/libmelofon_raop.so" \
MELOFON_QUALIFY_REAL=1 \
MELOFON_QUALIFICATION_CONFIG=/home/tester/qualification/private/qualification.json \
deno test --frozen --node-modules-dir=auto \
  --allow-all \
  tests/airplay-real-qualification.test.ts
```

Deno requires `--allow-all` for the final `/proc/self/maps` assertion that proves
the shipping native library is mapped; enumerating read/FFI/sys permissions is
not sufficient. Keep this invocation restricted to the dedicated test guest.
The qualification API binds the guest's non-loopback NIC but rejects socket
peers other than that NIC before routing. Each run replaces the fixture's shared
administrator password with a random password before opening the listener.

Each run creates a new external evidence subdirectory containing
`qualification.json` and exact expected/accepted s16le stereo PCM. Scenarios cover
1/351/352/353/441-frame tails after a packet-aligned intro, gapless A/B, a 100 ms natural crossfade, manual Next
after accepted overlap, seek, held Stop bookmarks and fresh solo resume prefixes.
The report preserves native per-attachment session identities, frame coverage,
scheduled completion/cutoff timing, public position and the mapped production
library's SHA256. No raw credentials or authentication packets are saved.

DNS/TCP unavailability is recorded as `unverified-unreachable`, with the hardware
step ignored, **not qualified**. Once reachable, protocol, preparation, decoding,
assertion and cleanup failures fail the test and retain evidence. A successful
run proves exact PCM **at native admission** and scheduled submission to the real
receiver, not what its DAC rendered. Receiver-rendered prefix preservation,
audible tails/crossfade and multi-room synchronization remain explicitly
unverified without separately authorized listening/capture evidence. One Apple TV
cannot qualify two physical rooms. Keep such observations in a qualification
report outside the repository, referencing the run's evidence directory.

### Temporary files and troubleshooting

Temporary files, dependency caches and retained test logs live in the ignored
`.test-tmp/` directory. Successful runs remove their own scratch files unless
`--results` is set. With no tests or devcontainer using the checkout, run
`rm -rf -- .test-tmp/` from the checkout root to clean it; the next run downloads
dependencies again. This does not remove your `data/` directory.

| # | Problem                                                       | What to do                                                                                                                                                                                                                                                                                                   |
| - | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 | CPU-limit errors or too much parallel work on a small machine | Use `.devcontainer/engine` for Dev Containers so its CPU request is capped to available CPUs. Use `scripts/test --shards 1` to reduce test concurrency; keep the per-container limits unchanged.                                                                                                             |
| 2 | `Specifier not found in cache` with `--cached-only`           | Rerun normal `scripts/test` so preparation downloads and validates the complete graph, including server subprocesses and Workers. If needed, clean `.test-tmp/` first. A CI shard needs both the prepared Deno cache and `node_modules`; do not work around missing preparation by dropping `--cached-only`. |

## Start

```bash
export MELOFON_LISTEN=0.0.0.0:8000
export MELOFON_DATA=./data
export MELOFON_USER=admin
export MELOFON_PASSWORD=change-me
export MELOFON_SECRET=another-secret
mkdir -p "$MELOFON_DATA"
deno task start
```

For interactive first setup, omit `MELOFON_USER` and `MELOFON_PASSWORD`
(keep `MELOFON_SECRET`). With no admin, only setup and health are public.
Read the one-time code in the startup log and open `/setup`, then create the
admin with a matching Origin:

```bash
url=http://melofon.home:8000
curl -H 'content-type: application/json' -H "Origin: $url" \
  -d '{"code":"CODE-FROM-LOG","username":"admin","password":"your-password"}' \
  "$url/setup"
```

Melofon sends 201, shuts down and exits with code 75 after setup. Configure
systemd with `Restart=on-failure` (or `Restart=always`), or Docker Compose
with `restart: unless-stopped` (`docker run --restart unless-stopped`).
When started by hand, start it again. The next start serves the normal hats;
sign in with the admin you just created.

Scan sources live in the database (not env). Add each music folder once —
it persists and is scanned on every boot. Sign in as the env-seeded admin
(replace `melofon.home` with your server's address):

```bash
url=http://melofon.home:8000
curl -c cookies.txt -H 'content-type: application/json' -H "Origin: $url" \
  -d '{"username":"admin","password":"change-me"}' "$url/api/v1/session"
curl -b cookies.txt -H 'content-type: application/json' -H "Origin: $url" \
  -d '{"name": "Music", "path": "/path/to/music"}' \
  "$url/api/v1/admin/libraries"
```

`GET /api/v1/admin/libraries` lists sources; `PATCH` or `DELETE` its `/<id>`
edits or removes one. Paths must be absolute, readable, outside the data
directory and disjoint. Adding or moving a library starts a background scan;
moving keeps its id and song ids. Removal keeps stars, ratings and listens.
`POST /api/v1/admin/scans` with `{}` starts a full scan (or returns the running
one); `GET /api/v1/admin/scans/current` reads its status and last error.
`getMusicFolders` on `/rest` is the OpenSubsonic view of the same list.

`GET /_/health` reads memory only and never waits for the disk. An open store
returns HTTP 200 `{"ok":true}`, including while ordinary saves are pending.
After a database operation has been running for more than 10 seconds, the
200 response adds `"database":{"waitingMs":...}`. A busy disk is not a reason
to restart a server that is still playing music.
A failed published save awaiting retry returns HTTP 503
`{"ok":false,"persistence":{"pendingWrites":...}}` until recovered.
A missing, closing, closed or failed store returns 503 `{"ok":false}`.
All other core `/_/` admin routes (config, libraries, outputs, last-command)
are loopback-only: call them from inside the server's container or VM. Requests
carrying a forwarded header never count as loopback.
Settings for LAN clients are at `/api/v1/admin/settings`, signed in as admin.
Use JSON `true` and `false` for switches and JSON arrays for lists, not
`"on"`/`"off"` or comma-separated strings. Send `null` as a setting change's
`value` to reset it to its default. See [Settings](API.md#settings).
`airplay.defaultSpeakerVolume` sets the starting level for new AirPlay
speakers (integer 0-100, default 25).

Native v1 JSON responses include their documented fields even when a value
is unavailable: for example, cookie sign-in returns `key: null`, and browse
lists return `index: null` when no index is requested. Flags are always
`true` or `false`. Optional request fields can still be omitted.

`MELOFON_LISTEN` unset → Deno.serve default. Never commit `.env`, `.envrc`,
or anything under `data/` — keep deployment secrets out of source control.

### Outbound response streams

Core-owned HTTP response streams share the outbound host checks, DNS pinning
and redirect policy used by buffered downloads. Their admin settings are
`net.streamOpenTimeoutSeconds` (default 10 seconds, covering rate waits, DNS
and all redirect headers), `net.streamBodyIdleSeconds` (default 10 seconds
per pending read) and `net.streamBufferBytes` (default 65536 bytes for the
transport's web-stream queue, plus native socket/decoder buffers). Consumer
backpressure does not count as upstream idleness. Core source owners may
supply their own open/read budgets. Healthy streams have no lifetime timer
or cumulative byte cap; body failures are surfaced without hidden retries.
Buffered lookup and file-download limits remain separate.

### Player controls

Player stop pauses at the current song and spot and closes speaker connections,
so other devices can use them. Play continues at that spot, including after a
server restart. Previous goes to the previous song (or restarts the first);
restart resets the current song while keeping play or pause. The OwnTone hat's
previous follows its 3-second rule: restart after more than 3 seconds, previous
otherwise.

Players keep their own saved volume. Speakers store absolute levels from 0 to
100, and AirPlay receives those levels without a second master multiplier.
Newly discovered and manually registered AirPlay speakers start at 25/100
unless the admin changes `airplay.defaultSpeakerVolume`. Existing and saved
speaker levels are unchanged by that setting.
Moving a player slider moves its linked speakers by the same amount, capped at
0 and 100; returning from an extreme does not restore the old balance. Player
zero silences linked speakers only. An individual speaker change does not move
the player slider or other speakers. Joining a player starts linked and keeps
the speaker's level. On upgrade, stored speaker levels are unchanged and Home
starts at its loudest member's level (50 without members).

The OwnTone hat shows the household default player's loudest speaker as master
volume, including unlinked members. Setting that master moves the saved player
slider by the difference; linking and clipping still apply. With no members it
uses the saved player level. OwnTone output volume edits change only that
speaker, whether selected or not.

Signed-in clients send `POST /api/v1/players/{id}/{command}` for `play`, `pause`,
`stop`, `next`, `previous` or `restart`. These commands accept no body (omit
`Content-Type`) or JSON `{}`. `play` also accepts `{"entryId":"..."}` to play
that queue entry from its beginning without changing the order. Seek uses `POST
/api/v1/players/{id}/seek` with exactly one integer millisecond field:
`{"positionMs": 30000}` (absolute, nonnegative) or `{"seekMs": -10000}`
(relative). Commands return 204; read `GET /api/v1/players/{id}` for state.
Native player summaries, details, now-playing rows and app playback reports
use `starting`, `playing`, `paused` and `stopped`. A stop that keeps a resume
bookmark still reports `stopped`; player details do not repeat state in `current`.
`PATCH` that player with `{"repeat": "off"|"all"|"single", "isConsumeEnabled": true|false, "crossfadeMs": 0}`
to change saved modes or crossfade, optionally alongside `name`; it returns
the updated player. Starting without a speaker returns `no_target`. Players with
disjoint AirPlay speakers play independently, including after a fresh restore.
A speaker still belongs to only one player; transferring it waits for the old
connection to release before attaching it to the new player's stream.

An acquired RAOP hardware ID (the hex prefix before `@` in its announced name)
identifies one speaker entry across announcements, address aliases, adoption and
restore. A known ID resolves to that existing entry; an address without acquired
identity remains an address-only entry until its receiver is identified.

`crossfadeMs` is a saved per-player duration in integer milliseconds from 0 to
13000 (13 seconds), inclusive; it defaults to 0 (gapless). PATCH rejects values
outside that range with `400 invalid_field`. Legacy saved values outside the range
are rejected on load, not clamped or rewritten. Enabled crossfade mixes natural finite-song changes
once, before fanout to speakers, with complementary linear ramps. Explicit next,
previous, restart, seek, pause and stop never fade into their target. Short or
slow incoming sources can shorten or skip the overlap rather than delay outgoing
audio. The outgoing song stays current through its last mixed frame; the next
song's position includes the head already heard in that overlap. Changes apply
at the next uncommitted boundary, never to accepted audio. OwnTone has no new
crossfade field or route.

`PATCH /api/v1/players/{id}` accepts `{"isShuffleEnabled":true}` or
`{"isShuffleEnabled":false}`.
The server-wide `playback.shuffleMethod` setting applies to every player. Any
signed-in user can read its effective value as `shuffleMethod` on
`GET /api/v1/players/{id}`, even when shuffle is off:

- `melofon` (default): play each entry once per round, spreading artists and albums.
- `preshuffle`: scramble the upcoming entries once, then play the queue in order.
- `random`: pick a new entry each time without reordering the queue.

**Add to the queue** (`"end"`) appends the batch. With shuffle on,
`playback.reshuffleOnAdd` (default `false`) can reshuffle the whole upcoming
queue on append; it has no effect in Random mode. **Mix into the queue**
(`"mix"`) places the new entries among the upcoming ones without changing the
relative order of entries already there. In Random mode, mixing appends instead.

`POST /api/v1/players/{id}/queue/items` adds a batch with a body such as
`{"references":[{"kind":"album","id":"..."}],"where":"next","startPlaying":true}`.
Include `expectedVersion` in the body to require a matching queue version.
References accept `song`, `album`, `artist`, `playlist` or `station` with `id`,
`folder` with `libraryId` and canonical library-relative `path` (empty for the
root), or `url` with an HTTP(S) `url`. Artists expand their albums in catalog
order; folders include indexed descendants, songs first then subfolders in
name order. Playlists use the caller's existing visibility, keeping duplicates.
Saved entries retain song/station/URL references, not collection references.
`episode` is reserved and returns 400 `invalid_field` if submitted. Queue items
and now-playing media carry `kind` (`song`, `station`, or `url`); now-playing
rows use `playbackSource` to distinguish `server` from `app`.

`where` defaults to `"end"`; `"mix"` mixes into upcoming entries, `"next"`
inserts after the current entry (at the
head without one), and `{"position":0}` inserts at a zero-based position,
clamped to the end. `{"afterEntry":"..."}` inserts after that occurrence's
`entryId`; a missing anchor returns 404 `not_found`. Optional `clear:true`
clears first, so positions apply to the new queue and no anchor survives.
Optional `startPlaying:true` starts the first added entry;
otherwise the current entry, spot and play/pause stay unchanged unless cleared.
The 201 response contains `version`, `count` and added `items` in the queue-read
shape. Core resolves and prepares the batch before mutation; unavailable media,
start refusal and overflow leave the queue untouched. `playback.queueLimit`
defaults to 8192 entries per player; overflow returns 409 `queue_limit` with
`details.limit`, never a partial addition. OwnTone retains its existing add wire shape
and legacy playback-position semantics, subject to the same core queue limit.

Player state includes `queueVersion`. `GET /api/v1/players/{id}/queue` reads
`view=upNext` (default, includes the current song) or `view=all`, with `offset`
(default 0) and `limit`. The response has `version`, `currentEntryId`,
`startIndex` (whole-queue index of the view's beginning), `total` (view size),
`view`, `offset`, `limit` and `items`. Each item has a permanent `entryId`,
whole-queue `position`, original `reference`, and safe `song` or `media` facts.
Without a current song, up next starts at the queue head; stop retains the
current bookmark. Offsets count from the chosen view, not the whole queue.
Discard previously fetched pages if `version` changes, or if `currentEntryId`
changes while paging up next. Queue edits and media-fact changes advance the
version; playback navigation changes it only when the list order changes too.
The native hat's `melofon.queuePageRecords` and `melofon.queueMaxPageRecords`
settings default to 50 and 500; the default page size is capped by the maximum.

`POST /api/v1/players/{id}/queue/copy/replace` and `.../queue/copy/add`
copy into another player with `{"targetPlayerId":"2"}`; both return 204. All
IDs are opaque strings; pass back the ID returned by the API. The
source keeps its queue, modes, position and playback. Replace copies the whole
queue, current song, spot, repeat and consume; the destination keeps playing
or stays paused (an unstarted player is paused at the copied spot). If the source
has no current song and playback does not start, the destination stops instead.
Add copies the whole queue in order, accepting `"end"`, `"next"` or
`{"position":0}` as `where`.
Both accept `startPlaying:true` and optional destination `expectedVersion`.
Replace starts at the copied spot; add starts the first added entry. Copied
occurrences have new ids. Empty replace clears/stops; empty add adds nothing.
Volume, shuffle, crossfade and speaker membership stay with their players. Limit, stale
version and no-speaker refusals leave both players unchanged.
An applied command succeeds even if saving fails afterward; the server logs
the failure and retries the same whole transaction rather than asking the
client to apply the command again.

`PATCH /api/v1/players/{id}/queue/items/{entryId}` moves an occurrence with
`{"position":0,"expectedVersion":12}`. Position is its final zero-based index,
clamped to the end; moving preserves the current song, spot and source lifetime.
The 200 response contains the moved occurrence as `{entry}`.
`DELETE .../queue/items/{entryId}` removes one occurrence; `DELETE .../queue`
clears and stops, or with `?after=current` removes only what comes after the
current song, which plays on. Both DELETE routes accept optional `?expectedVersion=12`.
PATCH's `expectedVersion` is optional too. A stale version returns 409
`queue_conflict` with the current `details.version`, without applying the edit. Missing
entries return 404. Removing the current song chooses its successor and keeps
play/pause; removing the tail stops without wrapping, regardless of repeat.

### Web source recovery

The playback owner declares `playback.source.retryBackoffMs`, an ordered array
of retry delays (default `[1000, 2000, 5000]` milliseconds; an empty array disables
retries), and `playback.source.retryResetAudioMs` (default 30000 milliseconds).
A dropped live stream, including clean socket EOF, reopens a fresh decoder for
the same queue occurrence. PLS/M3U alternatives are tried in order within that
budget, retaining the original host trust. Only delivered audio in a stable
attempt replenishes the budget; repeated short flaps do not. Finite sources
complete normally on EOF; failed finite attempts resume after delivered samples.

Exhaustion skips the occurrence even with repeat-one. Repeat-all skips failed
occurrences until stable audio or successful completion makes progress; an
all-failed queue stops. Consume removes exhausted occurrences. Pause, stop,
next, clear and source handoff cancel pending waits and reads. Speaker recovery
remains separate. Reconnect diagnostics contain occurrence/attempt/reason facts,
never source URLs or their query credentials.

### Core radio playlist resolution

The core radio source resolver supports ordinary PLS/M3U wrappers around
HTTP(S) audio. Links are ordered alternatives for one station, visited lazily
within the caller's retry budget. Relative links use the final playlist URL.
Only the entered host grants LAN trust, including references back to that host;
redirects and playlist entries never grant another private host access. HLS
manifests and legacy `ICY 200 OK` status lines are rejected.

When constructed, the resolver declares `radio.resolveTimeoutSeconds` (default
10 seconds per resolution attempt), `radio.playlistMaxBytes` (65536 per
document), `radio.playlistMaxDepth` (4 nested playlist documents),
`radio.playlistMaxDocuments` (16) and `radio.playlistMaxEntries` (128). Document
and entry totals span the alternative traversal until it starts again at the
entered URL. `radio.playlistProbeBytes` (512) bounds wrapper-prefix inspection;
`radio.sourceRequestsPerMinute` (600) bounds request frequency through the net
owner. Final audio retains its inspection bytes and streams under the net
owner's pending-read idle budget, without the resolution lifetime/byte caps.
The server composes this resolver with ICY stripping and core-fed decoding for
station and URL queue sources. One elected AirPlay pump opens the source for all
selected receivers; pause, stop, next and output handoff cancel its network and
decoder lifetime. Live title publication is described under
[Now-playing expiry](#now-playing-expiry); source reconnect behavior and its
settings are described under [Web source recovery](#web-source-recovery).

OwnTone `POST /api/queue/items/add` accepts explicit HTTP(S) URLs alongside
library URIs, including LAN announcement URLs. Core resolves the complete batch
and prepares URL facts before applying clear, insertion or playback. Failed
admission preserves the old queue. Remote items expose `data_kind: "http"`,
their replayable entered URL and known duration, without a catalog `track_id`.
The OwnTone `uris` value is comma-separated: a comma inside a URL must remain
percent-encoded (`%2C`) after query decoding. Encode the whole `uris` query
parameter when submitting it, including URL query strings and fragments.

Core URL queue additions prepare facts before changing or publishing the queue.
`playback.source.prepareBytes` (1048576 bytes, at most 16777216) bounds the
retained audio prefix; native size-aware probing can need one additional prefix
copy. `playback.source.prepareTimeoutMs` (2000 ms) bounds the
body inspection and, separately, native inspection/decoding. Resolution also has
the radio owner's existing deadline. A completed bounded read gets its actual
decoded PCM duration; otherwise available container/stream duration is used,
including native size/bitrate facts when Content-Length is present.
ICY sources and usable audio without a determinable length are live-like, with
null duration and no-op seek. This does not promise unknown-length announcements
have a finite length. Real HTTP, format and audio failures preserve the old
queue. Inspection releases its connection and decoder; playback opens a fresh
source. No prepared files or audio cache survive the operation or restart.

Core media can decode owned compressed byte streams without giving FFmpeg a URL.
It probes and replays a bounded prefix, ignores MIME hints, and accepts direct
MP3, AAC, WAV, FLAC, Ogg and forward-readable MOV/MP4 containers. Playlists and
secondary network/file resources are not opened by FFmpeg. Finite inputs resume
or seek by decoding forward and discarding PCM up to the requested sample;
containers requiring backward compressed reads remain unsupported. Non-seekable
MP3 decoding follows FFmpeg's streaming padding behavior rather than promising
seekable-file gapless trimming.

The media owner declares `media.input.probeBytes` (65536 bytes),
`media.input.openBytes` (1048576 bytes consumed during acquisition),
`media.input.openTimeoutMs` (10000 milliseconds for probing/opening) and
`media.input.bufferBytes` (1048576 bytes per upstream chunk). Prefix storage and
one upstream chunk are bounded separately; native demux/decoder buffers are
additional. Successful live decoding has no total byte or lifetime cap. Caller
abort, iterator return and failed acquisition close the owned input; the PCM
completion promise settles after cleanup.

### Ignoring discovered speakers

Any signed-in user can hide an unadopted speaker with
`POST /api/v1/speakers/{id}/ignore` with no body or JSON `{}`. Deselect it first, even when
playback is paused. Adopted speakers must be forgotten before they can be ignored.
Ignore saves only an identity marker, which survives advertisements and restarts.
It does not save the discovered speaker's configuration or credentials.

Normal speaker reads and OwnTone output lists omit ignored devices. Use
`GET /api/v1/speakers?includeIgnored=true` (or the same query on a detail read)
to see them. An ignored device without a current observation has only `id`,
`isIgnored:true`, `isAdopted:false` and `isDiscovered:false`; no stale endpoint is restored.
`DELETE /api/v1/speakers/{id}/ignore` undoes ignore, including while offline.
Fresh observations become visible again. Explicit adoption also replaces ignore.
Writes use the usual cookie/Bearer authentication and Origin checks.

### Hat-private images

Core stores hats' image records as files in the server data directory, alongside
the database. Back up both together. Images stay private to their hat and owner.
The admin settings `hatData.maxImageBytes` (default 20971520, 20 MiB) and
`hatData.maxImagePixels` (default 64000000) bound accepted image bytes and
header dimensions. Supported headers are PNG, JPEG, GIF and WebP.

### Serving in a sub-folder

The core setting `server.baseUrl` is empty by default. Set it through the
admin settings API to a path such as `/music` or an HTTP(S) URL such as
`https://myhome.example/music`. Its path becomes the default listen's serving
prefix immediately; a trailing slash is normalized away. Paths must start
with one `/`, cannot be `/` alone or start with `/_`, and cannot contain a
query, fragment or dot segments. `MELOFON_BASE_URL` seeds this setting on
first boot only; it never replaces a stored choice.

With `/music`, use `/music/setup`, `/music/rest/...` and `/music/api/v1/...`.
Configure a reverse proxy to pass that prefix through. `GET /` redirects to
`/music/`; health answers at both `/music/_/health` and `/_/health`. Other
unprefixed paths return 404. Session cookies use `Path=/music`. OwnTone's
own listens keep their root paths (`/api/...`). For the curl examples above,
append `/music` to the request URL, while keeping `Origin` as just the scheme,
host and port.

A reverse proxy **must set or append at least one** of `X-Forwarded-For`,
`X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP` or `Forwarded` on every
request it forwards. Melofon treats a loopback peer without one as local
administration. This applies to any same-host proxy, with or without a prefix.
Most proxies add a forwarded header; nginx needs the `X-Forwarded-For` line below
(replace `<port>` with Melofon's listen port):

```nginx
location /music/ {
    proxy_pass http://127.0.0.1:<port>;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

The proxy must pass the public `Host` (including port) for Melofon's generated
addresses and `Origin` checks; if it cannot, configure a full `server.baseUrl`
for those instead.

Generated artist-image and share addresses include the serving prefix. A full
`server.baseUrl` supplies their public origin; a path-only setting uses the
request's own origin. `server.publicUrl`, when set, remains the separate share
address override and receives no base-URL prefix.

Change requests and WebSockets accept either the request's own Origin or the
configured full base URL's Origin. Cookies carry `Secure` on HTTPS requests,
or when the configured base URL is HTTPS and its host (including port) matches
the request's host. Forwarded headers never supply an origin, scheme or client
address.

### Speaker credential storage

Saved speaker passwords and pairing keys use authenticated encryption in DuckDB,
with a separate, versioned key derived from `MELOFON_SECRET`. Keep that deployment
secret stable and back it up separately from the database. Restoring credentials
requires the same secret. A missing secret refuses saved credential writes/reads;
a wrong secret or modified ciphertext fails authentication. Neither case creates
a new key or falls back to plaintext. Losing the secret means re-entering speaker
passwords and pairing again. Changing it is not automatic key rotation.

Credentials for unadopted speakers stay in memory until their session identity is
released or the server exits. Explicit adoption encrypts them atomically with the
saved speaker configuration; forget deletes both credential kinds with that
configuration. PINs are transient commands, not stored credentials. Public speaker
reads and notifications contain no password or pairing key.

Any signed-in user can set a receiver password with
`PUT /api/v1/speakers/{id}/password` and JSON `{ "password": "..." }`.
It returns 200 `{ "password": { "isSet": true } }`. Clearing with
`DELETE` on the same route returns 204 with no body.
An empty password is distinct from clearing it; passwords must contain no NUL and
fit the native bridge's 4096-byte UTF-8 limit. Replacement retires old credential
sessions and can recover an existing play intent after saving. It never overrides
Pause, Stop, deselection or forgetting. `has_password` in OwnTone remains the
receiver's advertised requirement, not whether Melofon has a password saved.

Pairing routes apply to protocols that need pairing (currently AirPlay).
Any signed-in user can start PIN pairing without playing music:
`POST /api/v1/speakers/{id}/pair` with no body or JSON `{}`, then wait for
`airplay.pairing.state` to become `awaitingPin` on the speaker read. Submit the
four displayed digits with `POST /api/v1/speakers/{id}/pin` and `{ "pin": "1234" }`.
Both commands return 202 with `{ "pairing": ... }`; acceptance is not completion.
The states are `preparing`, `awaitingPin`, `pairing`, `complete`, `failed` and
`cancelled`. Only `complete` with `isSaved:true` reports an adopted key saved to
disk. Temporary speakers keep the result in memory; adoption can save it later.

Pair uses a control-only probe, does not select a speaker or start the player,
and requests a fresh PIN even if a previous key exists. The setting
`airplay.pairingSeconds` bounds the whole operation (default 120 seconds).
Pause, Stop, selection changes, endpoint replacement and forget cancel it.
Use `DELETE /api/v1/speakers/{id}/pair` to cancel an active attempt before
its credential commit starts. If the commit has started, the server waits
for the outcome and reports completion or the write error instead.
A current playback PIN challenge can also accept a PIN through the same owner;
OwnTone's existing output `pin` field uses that owner. A PIN without either
an explicit pairing operation or a current challenge fails instead of succeeding
silently. Key export is acknowledged only after durable storage (or temporary
memory acceptance). Rejected keys clear saved state; network outages do not.
Real Apple TV pairing interoperability remains unverified by the automated fake
receiver, which does not implement cryptographic fruit pairing.

### Native artwork metadata

Song, album, artist, playlist, station and podcast reads expose `artwork` with a
versioned local `url`, original dimensions, `thumbHash` and `dominantColor`.
Song and video responses also return `streamUrl` and `hlsUrl` (`null` for
audio-only songs). Treat returned media URLs as opaque; do not build them
from IDs, even for playback.
Missing ordinary artwork is `null`. Facts are lazy: a cache miss returns null
hash/colour fields while computing them; the next read includes the saved facts.

Lists and details are available at `/api/v1/playlists`,
`/api/v1/radio-stations` and `/api/v1/podcasts` (append `/{id}` for details).
Collections use `{<plural>, offset, limit, total}`. Alongside catalog browse,
playlists, playlist tracks (`/api/v1/playlists/{id}/songs`), podcast episodes,
and radio stations accept `offset` and `limit`. Small collections return one
page. Playlist reads follow core visibility and remain private/no-store. Podcast
episodes at `/api/v1/podcasts/{id}/episodes` and
`/api/v1/podcast-episodes/{id}` use their channel's artwork. These projections
expose no server file paths. Cookie and Bearer credentials both work for the
metadata and image URLs; repeat image requests can use `If-None-Match` for 304.

With `playlists-write`, signed-in users can create playlists. Owners and
admins can edit metadata, append or replace songs, remove positions with
`DELETE .../songs?indexes=0,2`, and delete playlists. Export any visible
playlist at `/api/v1/playlists/{id}/m3u`. Follow `playlists` events to refetch.
See [the native API reference](API.md#catalog-and-media).

With `radio-write`, either signed-in role can create shared stations at
`/api/v1/radio-stations` and update or delete a station at `/{id}` under that
collection. Follow `radio-stations` events to refetch.

### Radio artwork uploads

Signed-in users can send raw PNG, JPEG, GIF or WebP bytes to
`PUT /api/v1/radio-stations/{id}/artwork`. Core validates and durably stores the
image; the response's `artwork` includes its versioned local `url` and original
dimensions. Cookie and Bearer authentication work over plain HTTP; change
requests follow the usual Origin policy. `DELETE` removes the override and
returns 204 with no body.
`radio.maxArtworkBytes` (default 20971520) and `radio.maxArtworkPixels` (default
64000000) bound uploads. Invalid images leave the previous override intact.
Back up `radio-images/` together with the database, just like `hat-images/`.

Without an override, a playing saved station can supply a direct image URL in
ICY `StreamUrl`. Core downloads it through the shared network owner, validates
its MIME, image header and decoded frame, and keeps it in `radio-images/`.
The entered stream host can be on the LAN; metadata and redirects cannot grant
access to a different private host. No website favicon or provider mapping is
used. `radio.artworkTimeoutMs` defaults to 10000 and
`radio.artworkRequestsPerMinute` to 60; the upload byte/pixel budgets also apply.
New metadata replaces the cover; an empty, invalid or unavailable image reveals
the fallback. Closing/reopening a source cancels pending acquisition; validated
art survives restart until replaced, removed with its station, or invalidated by
a stream URL edit. Uploads always win, and removing one reveals the stream image
when available.

Otherwise, core renders the station name as a PNG tile on a plain,
stream-URL-derived background. All hats share the same source, versions and
pixel/resize paths. `artwork.radioTileSize` defaults to 512 (64-2048 pixels);
`artwork.radioTileCharacters` defaults to 512 graphemes. Names wrap and shrink
to fit, with an ellipsis for overflow. The bundled GNU Unifont bitmap font
supports printable BMP Latin, Cyrillic, Greek and CJK names without system fonts
or network services; its licence is in `src/fonts/`. Unsupported characters use
a replacement glyph; complex-script shaping is not provided. Removing an upload
reveals the next available source. Generated images are disposable cache data.

### Now-playing expiry

Live radio keeps its station name separate from the raw ICY `StreamTitle`.
The existing household `GET /api/v1/now-playing` exposes it as
`media.streamTitle`. OwnTone clients re-fetch `/api/queue` after a `queue`
notification: the station stays in `title`, the on-air song goes in `album`,
and the first `" - "` separates an optional `artist`. Unsplit text stays whole.
Zero metadata blocks retain the title; an explicit empty title clears it.
Repeated facts do not invalidate views. Closing or replacing the source clears
its broadcast facts; stale callbacks cannot change the next source's views.

Apps explicitly report playback; fetching media does not report a play.
When sending a stopped report to `POST /api/v1/me/playback`, set
`recordListen: false` to suppress recording that listen. The default is `true`
and records only eligible listens.
Signed-in clients can read the household view at `GET /api/v1/now-playing`
and refetch when `/api/v1/events` sends a `now-playing` invalidation.
Each returned `positionMs` has a `positionAtMs` Unix millisecond anchor.
Animate only playing positions from that anchor, not from the last report time.
The native API identifies playlist owners, users reporting app playback, and
known household playback commanders as `{id, username}`. Use the ID as the
stable identity across renames. Saved queues follow the account ID, too.
OwnTone uses the stable account ID in `owntone.user` for playlists, initially
the first admin (including wizard-created accounts). Administrators can select
another existing user through `PATCH /api/v1/admin/settings` with
`{"changes":[{"key":"owntone.user","value":"USER-ID"}]}`.
Renames and restarts retain that selection. Resetting the value to `null`
disables playlist access, including after restart; a missing selected account
also grants no access and never falls back to another account. Playlist lists
remain own-only and lookup retains existing visibility rules.
Read `/api/v1/me/queue` for the saved queue and its `version`. Pass that
version as `expectedVersion` when replacing or clearing the queue to avoid
overwriting a newer save. Refetch on the account-only `saved-queue` event.
`/api/v1/me` session operations affect only the caller; admins revoke another
account's sessions through `/api/v1/admin/users/{id}/sessions`.
`DELETE /api/v1/admin/users/{id}` removes another account and its saved data
and signs out all of its devices.
Core expires playing/starting reports after their projected end plus
`playback.sessionGraceMinutes`, and paused reports after
`playback.pausedSessionMinutes` since the last report (both default to 30).
Expiry never records a listen. A background sweep removes expired reports
and notifies observers even when nobody reads the view. Its live setting
`playback.sessionSweepSeconds` bounds removal lateness, defaults to 1 second
(range 0.01-3600), and is configurable through the admin settings API.
The sweep waits for the earliest expiry and rechecks the clock at least hourly.
Reads hide expired reports
without deleting them; retained app-player identities survive expiry.

### Device playback abilities

`PUT /api/v1/me/playback-capabilities` replaces the current login's audio
declaration; `GET` returns `{capabilities: ...}` (`null` before registration).
Send an object with `name`, `platform`, optional `maxAudioBitrateKbps` and
`maxTranscodingAudioBitrateKbps` ceilings, `directPlayProfiles`,
`transcodingProfiles` and `codecProfiles`. The `audioBitrateKbps` limitation
also takes values in kbps, as integer strings. Codec profiles use `audioCodec`;
limitations use `isRequired` and comparisons `equals`, `notEquals`,
`lessThanEqual` or `greaterThanEqual`. The supported stream protocols are
`http` and `hls`, in that exact case. Core trims names, normalizes other
profile tokens to lowercase and removes duplicate token
values. Other logins keep independent declarations, even with the same device
name. Declarations survive restart and disappear with the login on sign-out,
revocation, password change or observed idle expiry. They are not published in
household events. `stream.capabilitiesMaxBytes` (default 65536) limits both the
submitted and normalized storage JSON's UTF-8 bytes; invalid or oversized replacements
leave the previous declaration intact. This records client-declared abilities,
not evidence of a connected speaker or a guarantee that a profile is supported.

### Song streams

`GET` and `HEAD /api/v1/songs/{id}/stream` authenticate with the current
cookie or Bearer login. Each request negotiates against that login's latest
declaration and current encoder settings. Without a declaration, the server
encodes MP3; an unavailable encoder or incompatible declaration returns a native
`incompatible_media` error (422), never arbitrary original bytes. Catalog video
ids on this route deliver audio only. Podcast ids are not song ids.

Optional query parameters are `format=mp3|aac|opus|ogg`, `maxBitRateKbps` (positive
integer kbps), and `startMs` (nonnegative integer milliseconds, rounded down to
whole seconds for 1-second precision). Unknown, repeated or
malformed parameters fail with 400. An explicit format replaces registered
profile/codec preferences and forces that encoder; an unavailable encoder fails
with 422. An explicit bitrate ceiling replaces registered bitrate ceilings,
still bounded by the encoder's configured default. Without a format override,
the cap uses only declared profiles (MP3 when undeclared), never inventing a
different codec to satisfy it. Registration itself is unchanged.

Use `id3=v2.3` to serve a direct MP3's ID3v2.4 tag as ID3v2.3 for older
players. Audio bytes and library files are unchanged. Length and byte
ranges describe the converted response. The option has no effect on
transcodes or other formats. Other `id3` values return 400 `invalid_field`.

Allowed originals retain byte ranges, ETag and conditional requests. Transcodes
have `Accept-Ranges: none`, no ETag or estimated length; `startMs` seeks encoded
audio and at/past EOF returns an empty 200. Original bytes ignore `startMs`.
HEAD never starts an encoder. Media reads, EOF and disconnects never update
now playing or record listens. Browser media uses same-origin cookies; this
route does not mint casting URLs.

### Video HLS

`GET /api/v1/videos/{id}/hls.m3u8` returns an authenticated H.264/AAC HLS
playlist. With no rendition request, compatible sources are remuxed. Optional
`bitRateKbps` is a positive safe integer in kbps, optionally followed by exact even
dimensions (`1000@640x360`); repeating it returns a master playlist. Alternatively
use `size=640x360`. `audioTrack` is a nonnegative demuxer stream index from the
video's indexed audio facts. Unknown/repeated parameters (except master
`bitRateKbps`), conflicting sizes, invalid dimensions and unknown audio tracks fail
with 400; audio-only and unknown ids return 404.

Core admits a complete HLS ladder before encoding any rung, for both native
and OpenSubsonic requests. Owner settings `media.hls.maxRenditions` (8),
`media.hls.maxDimension` (4096 pixels per dimension) and `media.hls.maxKbps`
(100000 kbps) bound requests. Explicit dimensions must not exceed the source.
Excessive requests are rejected, never clamped; native errors are 400
`invalid_field`, and OpenSubsonic admission errors are XML code 0.

Follow playlist-relative links as returned, including
`hls/segments/{index}.ts`. Every playlist and segment request needs its own
cookie or Bearer authentication; URLs contain only rendition/track choices.
Links preserve root, configured base-prefix and forced-hat mounts. Both the
native and OpenSubsonic APIs serve fixed VOD media playlists with every segment
and `#EXT-X-ENDLIST` on the first response. If the timing cannot be planned
reliably, the server waits for the muxer to finish before returning the playlist.
Requests for listed segments wait on the shared rendition producer until the
segments are ready. Native playlists and `video/MP2T` segments are `no-store`.
Core owns encoding, the bounded cache and read leases through EOF or
cancellation. Audio ability declarations do not negotiate video renditions.

`GET /api/v1/videos/{id}/playback` discovers `audioTracks` (actual demuxer
stream indices), safe `captions` descriptors and a relative `hls` link. Choose
an audio track with `audioTrack=<index>` on that HLS URL; each output multiplexes
one selected audio stream, rather than alternate-audio master groups. Caption
`href` links resolve against the discovery URL and default to WebVTT for an
HTML `<track>`. `GET /api/v1/videos/{id}/captions?key=<opaque-key>&format=vtt`
reads only that video's scanned sidecar or embedded text track; `format=srt`
is also supported. Keys must be passed unchanged, never interpreted as paths.
Both resources require cookie or Bearer authentication and are `no-store`.

## Catalog identity

### Browse ordering

The core setting `catalog.ignoredArticles` is an array of leading words ignored
by native catalog name ordering and OpenSubsonic artist indexes/alphabetical
album lists. Its default is `The, El, La, Los, Las, Le, Les, Os, As, O, A`,
preserving the OpenSubsonic defaults. Edit it through
`PATCH /api/v1/admin/settings` with, for example,
`{"changes":[{"key":"catalog.ignoredArticles","value":["The","A"]}]}`.
Each entry is one nonempty word (no whitespace or commas); `[]` disables
article stripping while retaining case/accent folding. Changes apply without a
scan or restart, invalidate native list validators, and send signed-in clients
a `libraries` invalidation with the `catalog` aspect. `reference.ignoredArticles` remains independent: it
controls matching external reference names, not browse order.

Native catalog collections, artist album memberships and search accept
`natural=true` (default off; `natural=false` retains lexical ordering). For
example, `/api/v1/songs?sort=name&natural=true` puts `Episode 2` before
`Episode 10`, before paging. The locale-independent core key folds case and
accents after resolving articles/optional sort tags, then compares ASCII digit
runs by numeric magnitude without a fixed precision limit. Leading zeros are
insignificant; equal keys use the entity id (the literal name for genres).
Punctuation and non-ASCII digits are ordinary text, not signs or decimals.
Other hats keep their existing defaults.

Native artists, albums, songs, artist-album memberships and search accept
`sortTags=true|false`, default **off**. A nonblank tagged sort name/title wins;
otherwise the normal article and filesystem-fallback key applies. Tagged sort
values are folded but are not article-stripped. Core still defaults off; each
hat chooses its own policy.

On artists and artist-album memberships, `sort=-name` reverses name order.
Album/song collections also accept `-artist`, `-year`, `-newest` and `-genre`
(genre still requires its filter). A minus reverses the existing mode, so
`-newest` is oldest-first. Missing values stay last; final ID ties stay ascending.
Random and personal selection modes keep their existing sort names.

Those name-ordered pages additionally accept `index=true` (default off), for
example `/api/v1/artists?sort=-name&natural=true&sortTags=true&index=true`.
The response adds the effective `ignoredArticles` list and
`index: [{key,label,offset,count}, ...]`: contiguous runs in
the **whole eligible sequence**, not just the current page. A–Z keys follow the
same resolved article/tag key as paging; other scripts and numeric initials
are retained, with `#` for an empty key. Numeric initials can recur under
natural ordering, so separate runs are not merged. Present Unknown/Various
artist groups have their own native keys/labels and remain last. Offsets/counts
are scoped and computed in the same catalog snapshot as rows and total.
Index metadata requires name order; it is not offered for other sort modes.
All options are strict booleans/allow-listed sorts and participate in validators.

### Stable identities

Scanning records an `afp/1` audio fingerprint from compressed audio packets,
excluding tags. Unchanged stat tuples reuse the cached fingerprint, including
same-filesystem moves. Song ids stay stable across tag edits and automatically
linked moves/renames, keeping stars, ratings and listens attached. External moves
link only when exactly one missing identity and one new path share a fingerprint;
links and ambiguous candidates are kept as history. First-seen is recorded once
when a scan first sees a file and carried across moves. Core indexes exact-audio
duplicate groups and retains missing identities; API/UI access comes later.

## OpenSubsonic capabilities and form POST

`GET` or form `POST /rest/getOpenSubsonicExtensions` (also `.view`) is public:
no credentials, `v` or `c` are required, and invalid supplied credentials do not
change its server-wide response. The existing `/_opensubsonic/` force prefix
works too. Other OpenSubsonic operations retain their authentication checks;
discovery is unavailable on OwnTone-exclusive listens.

For older players, add `id3v23=true` to `GET`, form `POST`, or
`HEAD /rest/download` (also `.view`). This serves leading ID3v2.4 tags as
ID3v2.3 on single MP3 downloads and on MP3 entries in album, artist, and
playlist ZIPs. The original audio, other formats, and library files are
unchanged. Without the option, downloads retain their original tags.

JSON returns `subsonic-response.openSubsonicExtensions` as
an array of `{name, versions}` objects. XML repeats `openSubsonicExtensions`
elements with a `name` attribute and `versions` children. The registry in
`layers/opensubsonic/capabilities.ts` advertises:

| # | Extension            | Versions |
| - | -------------------- | -------- |
| 1 | `formPost`           | 1        |
| 2 | `transcodeOffset`    | 1        |
| 3 | `transcoding`        | 1        |
| 4 | `songLyrics`         | 1, 2     |
| 5 | `indexBasedQueue`    | 1        |
| 6 | `playbackReport`     | 1        |
| 7 | `topSongsByArtistId` | 1        |
| 8 | `getPodcastEpisode`  | 1        |

Existing GET/POST operations accept `application/x-www-form-urlencoded` arguments,
including percent-encoded credentials/text and repeated fields such as star `id`.
The POST media-type essence is matched exactly and case-insensitively, allowing
ordinary token/quoted parameters. Suffixed lookalikes and unrelated media types
leave query parameters available and do not invoke the form decoder. The original
header and body still go through the native form decoder.
Form values precede query values: scalar getters use the first form value;
an empty first value stays empty (the login fields below treat it as not sent).
Repeated getters retain form values followed
by query values, including duplicates and their order. Both methods reach
the same injected core services and canonical state.

### Progressive video streaming

On `/rest/stream`, `converted=true` or `size=WxH` requests fragmented MP4
(H.264/AAC) for a video. `size` is a bounding box: scaling preserves aspect
ratio. As with HLS, the requested width and height must each fit within the
source video's corresponding dimension and `media.hls.maxDimension`.
Requests outside either limit return OpenSubsonic error 10.
`timeOffset` starts the conversion at the requested second. With `format=mp4`
or the source video container, a positive offset or a bitrate limit below
the source bitrate also requests conversion. `HEAD` returns the stream headers
without encoding. A bare video request or an explicit audio format extracts
audio, and `format=raw` serves the original file.

### Enhanced lyrics

`getOpenSubsonicExtensions` reports `songLyrics` versions `[1, 2]`.
Use `getLyricsBySongId?id=...&enhanced=true` to request word timing, exact
line ends, translations, pronunciations, and separate vocal parts when the
source supplies them. Without `enhanced=true`, the endpoint returns only the
main tracks, with line starts but no enhanced fields.

Enhanced LRC in embedded lyrics or a same-stem sidecar can supply word timing
and timed `[bg: <00:01.50>echo]` vocals for the preceding timed line. The last
empty word marker gives the last cue's end, not an exact line end. Local TTML
is not read. Embedded lyrics still take precedence over `.elrc`, `.lrc`, and
`.txt` sidecars, in that order, followed by a strong lookup candidate.

A `track.lyrics` lookup candidate keeps all tracks together in `entries`.
Optional `kind` is `main` (the default), `translation`, or `pronunciation`.
Synced lines may supply an exact `end` in milliseconds. An entry may define
`agents` (`id`, `role`, optional `name`), with one `main` and other roles
`voice`, `bg`, or `group`. Each line keeps combined `text`; it may contain
either simple `cues` or separate `vocals` (`agentId`, `text`, optional
`start`/`end`, and `cues`). In each vocal part, cue byte offsets are inclusive
UTF-8 positions into that part's `text`, not into the combined line.

Core acceptance supports `decisions.accept(candidateId, {lyricsEntries: [0, 2]})`.
Indexes select one or several variants in proposal order; omitting the option
selects the whole proposal. Empty, repeated and out-of-range indexes are rejected.
Completely identical selected entries are saved once, keeping the first in
proposal order. Differences in language spelling, timing or any rich field remain
separate. A subset or deduplicated selection has its own immutable candidate and
queued job, retaining the unchanged original proposal and its hash. There is no
candidate acceptance HTTP endpoint or UI yet.

Publication verifies every selected variant before replacing the track. MP3 uses
separate USLT frames and paired SYLT projections; other containers use TagLib's
lyrics array. A write that cannot retain the complete collection fails without
accepting the candidate. One variant uses the existing `.lrc`/`.txt` sidecar;
several use `<stem>.lyrics-<exact-variant-hash>.lrc` or `.txt`. These managed
sidecars are read together when no lyrics are embedded, ahead of loose sidecars.
Rich fields that ordinary LRC cannot retain use a validated `[melofon-v1:...]`
metadata header followed by readable lyrics. Old native entries and sidecar bytes
are archived before replacement.

## OpenSubsonic versions, logins and JSONP

Every response reports `version` 1.16.1, the implemented protocol, with
`type`, `serverVersion` and `openSubsonic` unchanged. The client's `v` is compared
with it by major and minor (the patch part is ignored; there is no minimum): an
older major gets code20, a newer major or a newer minor within major 1 gets code30.
A `v` that is not `digits.digits[.digits…]` is accepted without comparison.

Logins follow the specification. A password `p` together with a token `t` or salt
`s` is code43. API keys are not supported: `apiKey` alone is code42, and together
with any of `u`/`p`/`t`/`s` it is code43. Missing `u`, `v` or `c`, or no `p` and not
both `t` and `s`, is code10. Then comes the version check, then verification
(code40). The first value wins as above, but an empty `u`, `v`, `c`, `p`, `t`, `s`
or `apiKey` counts as not sent and never falls back to a later query value.
Public capability discovery is unaffected. Errors stay HTTP 200 envelopes.
XML errors from `stream`, `download`, `getCoverArt`, `getAvatar` and `hls.m3u8`
use `text/xml; charset=utf-8`; JSON errors there still follow `f`.

JSONP is off by default. With it off, `f=jsonp` is an unrecognized format and
answers XML. Enable it with
`PUT /_/config/opensubsonic.jsonp {"value":"on"}`; any other value disables it.
When it's on, a valid `callback` (`^[a-zA-Z_$][a-zA-Z0-9_$.]*$`) gets
`callback(json)` as `application/javascript` with `X-Content-Type-Options: nosniff`,
with U+2028/U+2029 escaped. A missing callback is code10 and an invalid one is
code0 `invalid callback parameter`. Both are plain JSON and never echo the callback.

## OpenSubsonic favourites, ratings and plays

Every star and unstar is kept as an event; nothing is overwritten or deleted, and
existing stars became events with their original dates. An item is starred while
its latest event is a star. Each star counts as a like, so starring an item again
moves it to the top: `starred` is the date of the most recent like (Navidrome's
rule), and `getStarred`, `getStarred2` and `getAlbumList(2)` `type=starred` list
newest like first.

Songs, albums and artists carry the requesting user's `starred`, `userRating`,
`averageRating` (all users, two decimals) and, for songs, albums and directories,
`playCount` and `played` (the latest scrobble time). Play counts are read through
the current catalog: an album counts its songs' plays, an artist the songs
crediting it as track artist. Fields without data are omitted, except the OpenSubsonic additions, which
are always sent: `played` (`""` when never played) on songs and albums, and
`userRating` (`0` when unrated) on ID3 albums.

`getStarred` answers the legacy folder-style shape (artists with id and name,
albums as directory children, songs) next to `getStarred2`; both honour
`musicFolderId`; an unknown folder returns error 70. Old-style IDs are looked
up, so `star?id=<albumId>` stars the album. `star`, `unstar` and `scrobble` skip
IDs that are not in the catalog and still answer ok; an item that has left the
catalog can still be unstarred. `setRating` on an unknown ID is code70, and a
`rating` that is not an integer 0–5 is code0 (missing is code10). `scrobble`
treats `submission` as true when missing or empty and otherwise only for
`true`/`on`/`1`; `time` values, when sent, must match the number of IDs (code0).

## OpenSubsonic catalog sync and selection

The deprecated `search` endpoint returns paged file matches for older clients.
It combines `artist`, `album`, `title` and `any` criteria with case-insensitive
substring matching. `newerThan` (epoch milliseconds) selects files first seen
after the given time. The response includes the total before applying `count`
and `offset`.

`search3` requires the `query` parameter, but `query=` enumerates the catalog for
offline sync. Artists, albums and songs have independent count/offset pairs
(defaults20/0); zero suppresses a group. Counts and offsets are nonnegative safe
integers, with invalid/unsafe values falling back to those defaults. Search has
no500 ceiling. Deterministic pages sort by label and canonical ID, so duplicate
labels do not skip or repeat rows over an **unchanged catalog**. There is no
cross-request snapshot guarantee during rescans. Nonempty search keeps the
existing case-insensitive substring/ILIKE behavior.

`getRandomSongs` applies indexed genre equality, independently optional inclusive
`fromYear`/`toYear` and `musicFolderId` together **before** sampling. Unknown years
do not satisfy a supplied bound; reversed random bounds return an empty pool.
Music videos and albumless songs remain eligible. Each response has unique song
IDs; requests do not share an exclusion list or promise a weighted/seeded shuffle.
Supplied malformed/unsafe years fail with code10 rather than broadening selection.

Random `size`, `getSongsByGenre.count` and both album-list `size` parameters
default to10 and cap valid positive values at500; zero returns an empty list.
Invalid/unsafe counts retain the default fallback. Genre/album offsets default
to0 and require nonnegative safe integers. Album `byYear` keeps its documented
reverse chronological behavior when `fromYear > toYear`. Core and OwnTone
whole-catalog consumers are not subject to these OpenSubsonic wire caps.

The existing physical-source integer/hash compatibility remains in place;
unmatched folders return empty selections. This documents catalog selection,
not complete source-qualified artist/album aggregate or date/history semantics.

Whole-number request fields establish mathematical integrality before conversion
to a JavaScript Number. Whole-valued decimal/exponent forms (`1.0`, `.1e1`,
`1000e-3`) and unsigned hexadecimal/binary/octal integers remain valid where the
field's range permits. Rounded fractions (`1.0000000000000001`) and nonzero
underflow (`1e-400`) are invalid and follow that field's existing fallback/error
policy. Required years still reject blanks; legacy blank-zero and negative-zero
behavior is preserved in the fields that already allowed it.

Safe-integer catalog fields retain their documented range. Legacy fields—search2
counts/offsets, playlist removal indexes, HLS segment indexes and OwnTone integer
arguments—continue accepting finite unsafe whole numbers with their previous
rounded Number representation. This is not lossless representation or a new
safe-only limit. OwnTone signed values, paging `-1` sentinel and first-valid
absolute/relative command precedence remain in place. Fractional bookmark/client
queue positions and scrobble seconds retain their separate number contracts.

## OpenSubsonic podcast places

An episode has one ID for both its details and audio (`streamId` equals `id`).
Released `stream-episode-...` IDs remain readable by app audio, download, cover,
detail, bookmark and podcast-report routes. Native episode resources stay strict.

Episode bookmarks are the caller's shared podcast place, also used by the web
app and household players. `createBookmark` saves milliseconds without a comment.
`getBookmarks` lists started, unplayed episodes with a downloaded copy; removing
the copy hides the bookmark without losing the place. All three episode reads
include `bookmarkPosition` for positive unplayed progress, without song play
counts or played dates. Personal responses are private and not cached.

`deleteBookmark` marks an existing place played while retaining its position.
Missing places and already-played ones are unchanged. Play then starts at zero;
the web app's "Mark as not played" restores the retained place.
Podcast `reportPlayback` saves moved playing, paused and stopped positions;
starting participates in duplicate detection but saves nothing. Identical
positions from the same person, app and episode do not overwrite a newer place.
`ignoreScrobble=true` saves nothing, stopped alone does not mean played, and
episode scrobbles remain successful no-ops. Old hidden bookmark rows are not
imported. Saved app queues and episode listening history are not supported.

Tempus, DSub and Ultrasonic request sequences are tested against pinned upstream
source, not against apps running on phones.

## OpenSubsonic browsing

Every advertised artist ID resolves in `getArtist` and `getMusicDirectory`,
including track-only performers: they have zero albums and empty album/child
lists, and can appear in both favourites endpoints. Artist indexes still list
album artists. `getArtist` albums sort by year ascending, then name and ID.

Artist indexes and alphabetical album lists ignore the leading articles
`The El La Los Las Le Les Os As O A`, fold accents and lowercase their sort key.
Article matching is case-sensitive and requires a following space, as in
Navidrome. Index groups are A–W, X-Z (X/Y/Z), [Unknown] (names starting with `[`) and
`#` for unmatched names; group labels sort ascending. `getIndexes.lastModified`
is the last finished scan's start time in epoch milliseconds. `ifModifiedSince` at or
after it omits `index`, while retaining `lastModified` and `ignoredArticles`.

Album and song `created` dates are first-seen dates, retained across retags and
moves. An album uses the earliest first-seen among its listed files; `newest`
orders that date descending, with ID ties. `recent` and `frequent` include only
albums the requesting user has played. `byGenre` and `byYear` select album
membership and count/time the whole album, rather than only matching songs.
`byYear` orders by the newest matching track year, while the album's displayed
year still describes the whole album.
Existing music-folder aggregate scope and empty unmatched-folder behavior stay
in place. Song Child `parent` points to its album, and album Child `parent` to
its album artist across browsing, lists and legacy search.

## Native last-command snapshot

`GET /_/last-command` reads the playback and output owners' current command
records through the native API, with `Cache-Control: no-store`:

```bash
curl http://127.0.0.1:8000/_/last-command
```

Before either owner has recorded a command, the response is
`{"playback":null,"outputs":null}`. Each missing record is independently null.
A populated snapshot can look like:

```json
{
  "playback": {
    "kind": "seek",
    "detail": "position_ms=75000",
    "source": { "kind": "http", "client": "example-controller" },
    "atMs": 1791408896789,
    "intent": "play",
    "queueCleared": false
  },
  "outputs": {
    "kind": "setEnabled",
    "source": { "kind": "internal", "via": "example-controller" },
    "selection": [{ "id": "example-output", "selected": true }]
  }
}
```

`kind` names the existing command; optional playback `detail` keeps its legacy
detail string. `source.kind` is `http` or `internal`; existing optional `via`,
`peer`, `userAgent`, `user` and `client` identify the stored attribution.
Playback `atMs` is the command's Unix timestamp in milliseconds, not the GET
time. `intent` is `play`, `pause`, `stop` or `none`; `queueCleared` records the
existing queue-clear flag. Outputs expose only `kind`, `source` and optional
`selection` entries (`id`, `selected`), with no output timestamp, target,
volume or PIN payload inferred.

These are independent latest records, not a transaction, total chronology or
durable history. They last only for the process lifetime; restart begins empty
or records commands actually performed by boot/restore. Internal discovery,
preparation or restoration can replace the latest output record. Accepted/no-op
commands may be recorded without changing state. Reading does not record a
command. The endpoint is unauthenticated but loopback-only. OwnTone `/api/player` retains its eight existing
keys and has no `last_command` field. This is a Melofon-specific diagnostic view.

## AirPlay connection strategies

AirPlay runs in-process via `helper/raop/libmelofon_raop.so` and Deno FFI.
RAOP uses verbatim lossless ALAC. To help Apple TV receivers start after
being idle, Melofon sends the startup metadata the receiver advertises
support for before sending audio. For receivers that accept artwork, it
sends the cached cover or a small neutral image if no cached cover is available.

Each registered speaker has a persisted `connectionStrategy`, exposed on
native `GET /_/outputs` and updated with
`PUT /_/outputs/<id> {"connectionStrategy":"melofon"}`. Registration accepts
the optional same field. OwnTone wire payloads remain unchanged.

| Choice              | Idle / restart                                                                        | Detected seek / queue-entry transition                                   |
| ------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `melofon` (default) | Release locally on Pause/Stop; fresh session on Play                                  | Retire and replace after proven local close                              |
| `owntone`           | FLUSH once, retain up to ten seconds from local idle entry, quick reuse; then release | FLUSH/re-pump existing connection                                        |
| `audiostation`      | Immediate release/fresh resume under its distinct saved identity                      | Conservative Melofon fallback, not measured Synology seek/track behavior |

Set the default for **genuinely new IDs only** with native
`PUT /_/config/airplay.connectionStrategy.default {"value":"owntone"}`.
Legacy rows migrate to Melofon and existing choices survive discovery gaps,
same-ID registrations and unrelated settings writes. Only the three exact
lowercase values are accepted. The UI face is later work.

Playing strategy changes apply at the next discontinuity/idle transition;
switching an OwnTone idle hold to immediate release retires it now. Deselect,
unregister and queue clear release immediately for every choice. OwnTone's
FLUSH compatibility path can be problematic on ATV3; it is an operator choice,
not a guessed model policy. A recognized Apple model is not required for
playback; a complete supported receiver profile is required.

Recovery is finite per explicit demand: initial attempt plus at most seven
automatic slots, default seconds `0,2,5,10,20,30,60`. Pause/Stop/no-op commands
cancel retry authority; catalog/volume/PIN/settings/connected updates do not
refill its budget. `airplay.retry=off` cancels retry work. Exhaustion preserves
queue and selected-speaker preference and requires new explicit demand.
Local release has a five-second final-write budget; failure blocks replacement
until a separately authorized process restart. Local close proves neither
remote acknowledgment nor sound/other-controller availability. Normal decoder
EOF does not truncate buffered audio or change engine track-end semantics.

## Output preparation

Registered speakers, prepared targets, connected sessions and audible playback
are distinct. The shared `src/output-admission.ts` boundary owns preparation,
endpoint revisions, cancellation and single-use activation permits. Protocol
adapters validate acquired facts; the AirPlay coordinator cannot start from a
bare registered address or restore a prepared permit from disk.

Native POST/GET outputs include `preparation`: `unresolved`, `preparing`,
`ready` or `failed`, with target revision and evidence/failure information.
Selection and volume remain operator preferences even when preparation fails.
The OwnTone output/player wire shape is unchanged.

`GET /api/v1/speakers` and its detail route expose independent
`state.preparation`, `state.connection` (`disconnected`, `connecting`,
`connected`, `failed`). AirPlay exposes its connection strategy, pairing state
and pending authentication under `airplay`. `airplay.authentication` is `none`,
`passwordRequired` for a playback challenge on a receiver advertising password
protection, or `pinRequired` for a pairing or playback PIN challenge. A completed
handshake clears the pending action. Session failures include a safe `state.error`.

`abilities` is null until fresh supported receiver facts are available and
becomes null again when they expire. AirPlay reports `isVolumeSupported` and
`isSeekSupported`, `isPinSupported` when receiver verification requires a PIN,
`isPasswordSupported` when the receiver advertises password protection, and
the bridge input format `pcm`, not AAC or
the ALAC wire encoding. Set or clear passwords with the password route above.
These facts do not imply connection or audio delivery. Clients refetch
on `/api/v1/events` `speakers` invalidations, including fact expiry; OwnTone
keeps its `outputs` notification and snake_case auth fields. Reading or
publishing status never creates a playback demand or renews retry authority.

Any signed-in user can `POST /api/v1/speakers/{id}/retry` with JSON `{}`.
It refreshes preparation and renews the bounded retry budget only for that
speaker's current failed playback demand. An explicit Pause or Stop remains
paused or stopped; retry does not select or adopt a speaker. The response is a
current `{speaker}` snapshot, not a promise of connection or sound. Pause, Stop,
forget, deselection or an endpoint change cancels pending playback preparation.

Playback starts require a selected target. No selection or a known-gone idle
speaker fails before changing the clock, queue or bookmark; queue-add-with-play
also leaves the old queue and options intact on refusal. Unknown restored
targets get bounded preparation (`speakers.preparationSeconds`, default 5).
OwnTone reports start refusals as HTTP 500 with explanatory text; an empty
play remains a no-op. Connection and authentication failures after preparation
appear in speaker state. Healthy peers keep playing; loss of the last selected
or usable target pauses at the bookmark. Discovery withdrawal alone does not
interrupt an already connected session. Restart resumes only after fresh target
preparation; otherwise it restores the queue paused at the saved position.

AirPlay manual registration and `MELOFON_AIRPLAY_HOST` perform bounded,
target-specific unicast DNS-SD lookup independently of automatic browsing.
`airplay.mdns=off` disables browsing, not explicit preparation. TXT/SRV/address
completion and supported UDP/44100-Hz/16-bit/stereo configuration are required.
Missing receiver facts never become guessed metadata/auth/encryption settings;
a received optional key's absence can use its documented protocol default.
Password-required receivers can be prepared; the session uses the privately
stored password. Missing or rejected credentials surface as an authentication
challenge in speaker state. Preparation failures follow the existing finite
recovery policy.

### Wi-Fi / Ethernet source changes

Established AirPlay sessions check the kernel's preferred sender source every
two seconds. If a receiver's preferred source changes (including a metric-only
switch with both interfaces still up), the obsolete session is released and
the existing finite `airplay.retry` policy may reconnect at the retained/current
playback position. Startup spanning incompatible RTSP/RTP sources is rejected.
Other receivers whose preferred source is unchanged continue playing.

`airplay.retry=off` still permits detection and local release, but prevents
automatic reconnection. Pause, Stop and deselection cancel recovery authority;
successful reconnects do not refill the demand's retry budget. If no usable
output remains, the existing paused bookmark is retained. OwnTone idle hold
can release obsolete sockets without resuming a user-paused/stopped player.

This detects a preferred-source change, not every network or receiver failure.
Same-source route changes and arbitrary policy routing are outside this check;
recovery may have an audible gap. VM timing bounds are not hardware audibility
or gapless-playback guarantees.

Future server-controlled protocol adapters use this same admission contract
and reusable tests, with their own reachability/auth/format checks. HTTP pull
streams retain their existing decision/preflight boundary. Prepared/connected
status and synthetic receiver tests do not establish sound on a real speaker.

## Structured logging

Application, RAOP and supported dependency diagnostics use one core-owned
raw-event → normalization/redaction → logfmt boundary. Each record is one
physical UTF-8 line with full UTC milliseconds and fixed leading fields:

```text
time=2026-10-07T21:34:56.789Z level=warn component=airplay event=session_failed message="Output session failed" output=123 generation=12 reason=helper_event
```

Debug/info/notice/warning records use stdout; errors/fatals use stderr. Journal
priorities are respectively 7/6/5/4/3/2. Under systemd, use
`StandardOutput=journal`, `StandardError=inherit`, `SyslogLevelPrefix=yes`.
The logger validates each destination's device/inode against `JOURNAL_STREAM`
before emitting a priority prefix; redirected pipes get plain logfmt. Separate
stderr journal sockets/output overrides require review because that environment
variable does not identify them. Melofon does not manage diagnostic log files.

The server never waits for whoever reads its log. If that reader is stuck, such
as a container's log driver on a hanging disk, up to 4096 lines or 1 MiB for each
stream wait for it. Beyond that new lines are dropped, ordinary ones before
warnings; errors have a stream of their own. Once the reader goes on, one
`log_lines_lost` line tells how many are missing. The log inside Melofon has them
as far as `log.ringRecords` allows. A stop waits two seconds for the reader.

Request/header and query tracing retain their existing opt-in controls:
`MELOFON_DEBUG_LOG_REQUEST=1`, `MELOFON_DEBUG_LOG_HEADERS=1`. HTTP credential
queries/headers and nested password/PIN/key/token fields are redacted centrally.
Request bodies and SQL bind values are not logged; SQL tracing emits only safe
operation/identifier facts. Command attribution remains distinct from login
credentials. Config events name the key, never the value.
Public command identities (`kind`, `via`, peer, username and client) keep their
attribution meaning even when their spelling overlaps an authentication value;
opaque User-Agent/error/dependency text remains subject to known-value masking.

Bootstrap registers configured password/server-secret values before application
or dependency evaluation, scrubbing them from opaque messages and Error stacks.
Normalization snapshots bounded data without custom getters, inspection or
`toJSON`. Ordinary Error stacks use guarded intrinsic projection; custom unsafe
stack paths carry explicit `stack_unavailable`. Loss, truncation and normalization
failures have diagnostic metadata. Quotes/controls use JSON-compatible escaping
following go-logfmt 0.6.0 conventions, not every informal logfmt dialect.

RAOP diagnostics have capture timestamps and native sequence/drop/truncation
facts, separate from control events and audio pacing. `nativeDevice` is the
native identity, not invented core request/output attribution. node-av supplies
only asynchronously observed `(level,message)` payloads (`time_basis=observed`),
with a 4096-byte native formatting limit and no flush acknowledgement. Metadata
`debug` payloads may already be formatted. Arbitrary opaque third-party text is
not provably secret-free. Sequence fields aid diagnosis; separate destinations
and asynchronous delivery do not imply a total event ordering.

Unavoidable Deno diagnostics before bootstrap/internal runtime failures, native
assertion/loader/allocator failures, and unsupported DuckDB/libgcrypt diagnostics
remain raw. They are preserved, not suppressed or represented as redacted logfmt.
Standalone native probes also retain their diagnostic transport.

For diagnosis, correlate `event`, `output`, `generation`, `command`, provenance
and native sequence/loss facts; inspect the original error and preceding events.
`tests/logging-boundary.test.ts` enforces owned TypeScript output boundaries;
ordinary integration consumers also check the compiled native writer inventory.
Journald priority prefixes are covered by `tests/logging.test.ts` and
`tests/logging-integration.test.ts`.

## License

AGPL-3.0-or-later. See LICENSE.
