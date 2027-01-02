# Melofon native API

## TLDR

- Use `/api/v1` under the server's configured serving prefix, if any.
- Sign in with `POST /api/v1/session`, then send the session cookie or a Bearer key.
- Most operations take or return JSON; media routes return bytes or playlists.
- Use the authenticated `/api/v1/events` WebSocket to know when to refetch.

## Contents

- [Conventions](#conventions) and [errors](#errors)
- [Compatibility](#compatibility)
- [Events](#events)
- [Endpoint reference](#endpoint-reference): [session and me](#session-and-me), [server](#server), [catalog and media](#catalog-and-media), [players and speakers](#players-and-speakers), [admin](#admin)
- [Settings](#settings)
- [Workflows](#workflows)
- [Other APIs](#other-apis)

## Conventions

### Address, authentication and bodies

Paths below are relative to your server. If `server.baseUrl` is `/music`
or `https://example.com/music`, use `/music/api/v1/...`, not `/api/v1/...`.
Use returned artwork URLs and resolve relative video links against the
URL of the response containing the link. Encode each path parameter as a
path segment.

Sign-in is the only public route in this reference. **Signed in** means
either role (`user` or `admin`); **Admin** means `admin` only. A login is a
device session, not an API key shared by the account. The session ID is
not its credential. Send `Cookie: melofon_session=<key>` or
`Authorization: Bearer <key>`. If any Authorization header is present,
the server will not fall back to the cookie. The cookie is `HttpOnly`,
`SameSite=Strict`, scoped to the serving prefix (or `/`), and `Secure`
when the request is HTTPS or the configured HTTPS URL matches its host.
Its default maximum lifetime is 400 days; independently,
`auth.sessionIdleDays` defaults to 0 (no server-side idle expiration).

For requests other than GET, HEAD and OPTIONS, send an `Origin` matching
the request URL's origin or the configured absolute `server.baseUrl`'s
origin. A syntactically valid Bearer header permits omitting `Origin`;
it does not excuse a mismatched `Origin`. Cookie requests and ordinary
sign-ins need the origin header for writes. Requesting `use: "bearer"`
does not remove the sign-in origin requirement. The WebSocket applies
the same origin rule even though the upgrade uses GET.

Where specified, send a UTF-8 JSON object with
`Content-Type: application/json`. Zero-argument commands also accept no
body and no `Content-Type`, equivalent to sending `{}` as JSON. Invalid
JSON, arrays, primitives and zero-byte bodies sent as JSON give `not_json`.
Undeclared keys in fixed-field bodies and query strings give `unknown_field`;
invalid, missing or incorrectly typed fields can give `invalid_field`.
Native resource flags use `isX` names. Enum values use lowercase camelCase
and are case-sensitive where enumerated: old spellings such as `AirPlay`,
`AudioCodec`, `Equals` and `HTTP` are rejected on input, not aliases.
HTTP error codes retain their documented snake_case spellings.
JSON writes default to a 64 KiB cap; the saved-queue PUT uses
2 MiB. Caps apply even without `Content-Length`. Raw artwork and library file uploads
have a separate limit. Server player queues default to at most 8192
entries each (`playback.queueLimit`). Sign-in rate limits are keyed by
case-insensitive username and the transport peer address. A rate-limit
response includes `Retry-After` in seconds when the retry interval is known.

### Successful responses

- `DELETE` returns 204 with no body.
- `PUT` and `PATCH` return 200 with the updated resource.
- Creates return 201 with the created resource or batch.
- Commands that continue after the response, such as pairing, PIN submission
  and library scans, return 202. Transport commands return 204 with no body;
  read player detail and follow events for state.

Single JSON resources are wrapped under their name, such as `{player}`,
`{user}` or `{server}`. Sign-in returns `{me, key}`; `key` is non-null only
for bearer sign-in.

TypeScript clients can import the type of every JSON response from
`web/src/protocol/responses.ts` in the server's repository, keyed by route.
The server is type-checked against the same definitions.

Missing response values are `null`; flags are booleans. The speaker ignore
marker is a separate identity-only variant, not a full speaker with empty
fields. Optional fields on requests are unchanged: profile and admin user
patches, preference revisions, saved queue and playback capability inputs,
queue edits and transfers, library edits, and setting change revisions.

### Errors

Native JSON errors use `{code, message, details?}`. Branch on `code`, not
the human-readable `message`. Each code has one HTTP status. Validation
errors identify the input in `details.field`; for `unknown_field`, this
is the unrecognized key. Other structured error data, including `limit`,
`version`, `key`, `reason` and `revisions`, also belongs under `details`. Malformed
resource IDs in paths return 404 `not_found`, like IDs that do not exist.
A method miss can include an `Allow` header. Media HTTP responses and
embedded status diagnostics are not always API error envelopes.

| Code                                                                                                                                                          | HTTP status | Meaning or extra fields                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `invalid_field`, `unknown_field`, `not_json`                                                                                                                  | 400         | Invalid input, unexpected field, or body not a JSON object.                                                                 |
| `invalid_name`, `same_player`, `invalid_reference`                                                                                                            | 400         | Invalid player name, queue copy to self, or invalid media reference.                                                        |
| `invalid_image`, `unsupported_protocol`, `pairing_unavailable`                                                                                                | 400         | Invalid artwork, unsupported speaker protocol, or unavailable pairing.                                                      |
| `password_too_short`, `host_not_requested`                                                                                                                    | 400         | Password below policy, or plugin host not requested by its manifest.                                                        |
| `path_not_absolute`, `path_not_found`, `path_not_directory`, `path_unreadable`, `path_overlaps`, `path_duplicate`, `path_in_data_dir`, `path_outside_library` | 400         | Invalid library or scan scope path.                                                                                         |
| `unknown_preference`                                                                                                                                          | 400         | Unknown preference; includes `details.key`.                                                                                 |
| `unauthenticated`, `invalid_credentials`                                                                                                                      | 401         | No valid session or incorrect sign-in credentials.                                                                          |
| `forbidden`, `origin`                                                                                                                                         | 403         | Role or ownership failure, admin self-reset or self-delete, or origin check failed.                                         |
| `wrong_password`                                                                                                                                              | 403         | Incorrect current password on a password change.                                                                            |
| `sharing_disabled`                                                                                                                                            | 403         | Share management is disabled by `sharing.enabled`.                                                                          |
| `not_found`, `missing_reference`, `missing_entry`                                                                                                             | 404         | Missing or invisible resource, referenced media, or queue occurrence.                                                       |
| `unknown_setting`                                                                                                                                             | 404         | Undeclared setting in a read or write; includes `details.key`.                                                              |
| `method_not_allowed`                                                                                                                                          | 405         | Method not available at this path.                                                                                          |
| `name_conflict`                                                                                                                                               | 409         | Username or player name already in use.                                                                                     |
| `file_exists`, `library_unavailable`, `library_read_only`                                                                                                     | 409         | Different bytes at the upload path, unavailable library/exclusive publication, or an unwritable library/destination folder. |
| `upload_incomplete`                                                                                                                                           | 400         | Interrupted, empty or length/digest-mismatched library upload or song to clean.                                             |
| `last_admin`, `last_player`, `default_player`                                                                                                                 | 409         | Attempt to remove the last admin or delete the last or default player.                                                      |
| `queue_limit`, `queue_conflict`                                                                                                                               | 409         | Queue capacity exceeded (`details.limit`) or stale edit (`details.version` is the current version).                         |
| `playlist_conflict`                                                                                                                                           | 409         | Stale playlist edit (`details.version` is the current version); no change was applied.                                      |
| `revision_conflict`                                                                                                                                           | 409         | Optimistic settings/preferences write failed; may include `details.key` or `details.revisions`.                             |
| `no_target`, `target_unavailable`, `playback_cancelled`, `playback_conflict`                                                                                  | 409         | No usable speaker target, cancelled playback, or stale client playback report.                                              |
| `not_adopted`, `already_adopted`, `speaker_in_use`, `speaker_busy`, `pairing_required`                                                                        | 409         | Speaker state prevents the requested operation.                                                                             |
| `speaker_owner_conflict`                                                                                                                                      | 409         | The speaker's owner differs from `expectedOwner`; `details.owner` is its current player ID or null.                         |
| `file_refused`                                                                                                                                                | 409         | The song's file can't take this change without losing other tags; nothing was queued.                                       |
| `folder_access`                                                                                                                                               | 409         | New folders can't get the owner, group and permissions of the old ones; needs `isOtherAccessAllowed`.                       |
| `episode_not_downloaded`                                                                                                                                      | 409         | The podcast episode has no downloaded copy.                                                                                 |
| `pairing_completed`                                                                                                                                           | 409         | The credential committed before pairing could be cancelled; `details.state` is `"complete"`.                                |
| `hat_failed`, `hat_reserved`, `hat_self`, `activation_failed`                                                                                                 | 409         | Hat in failed state, reserved setup hat, self-deactivation, or listener activation failure.                                 |
| `too_large`                                                                                                                                                   | 413         | Per-user preference quota or request, capability, artwork or upload size limit exceeded.                                    |
| `unsupported_media_type`                                                                                                                                      | 415         | Expected `application/json`, or unsupported uploaded media.                                                                 |
| `incompatible_media`                                                                                                                                          | 422         | No compatible stream, including an unavailable requested encoder.                                                           |
| `cleanup_refused`                                                                                                                                             | 422         | The song cannot be cleaned safely; `details.reason` says why.                                                               |
| `upgrade_required`                                                                                                                                            | 426         | The events route requires a WebSocket upgrade.                                                                              |
| `too_many_attempts`                                                                                                                                           | 429         | Sign-in temporarily locked out; observe `Retry-After` when present.                                                         |
| `too_many_streams`                                                                                                                                            | 429         | The session or server has reached its radio relay limit.                                                                    |
| `too_many_uploads`                                                                                                                                            | 429         | The concurrent library upload limit has been reached.                                                                       |
| `too_many_cleanup_files`                                                                                                                                      | 429         | The limit of songs being cleaned at the same time has been reached.                                                         |
| `storage_full`                                                                                                                                                | 507         | The library, or the storage for songs being cleaned, has no space left for the file.                                        |
| `internal_error`                                                                                                                                              | 500         | Unexpected error or media preparation failed.                                                                               |
| `persistence_failed`                                                                                                                                          | 500         | Could not save speaker configuration.                                                                                       |
| `secret_missing`, `secret_unavailable`, `invalid_ciphertext`, `unsupported_ciphertext`, `authentication_failed`                                               | 500         | Saved speaker credential configuration, encryption or recovery error.                                                       |
| `source_unavailable`                                                                                                                                          | 502         | Station audio could not be opened for relay.                                                                                |
| `closed`                                                                                                                                                      | 503         | Player registry or file cleanup closed.                                                                                     |
| `cleanup_unavailable`                                                                                                                                         | 503         | Storage for songs being cleaned is unsafe or cannot be used.                                                                |

### IDs, units and conditional requests

- Treat all IDs as opaque strings, including player, speaker, app-player,
  queue entry and event IDs. Use the returned IDs without parsing them.
  Song IDs survive tag edits and moves that the scanner links to the same
  identity; not every external move can be linked. Artist routes also
  accept the reserved browse groups `various` and `unknown` where noted.
  Two occurrences of the same song have different entry IDs; positions are zero-based and
  can change. Client saved queues use song IDs and an occurrence index,
  not player queue entry IDs. Native user references are `UserRef`
  (`{id: string, username: string}`); use `id` for identity because usernames
  can change. Saved queues belong to the account ID and survive a rename.
- Instants are Unix milliseconds in fields ending in `AtMs` (for example,
  `createdAtMs`). Durations and positions ending in `Ms` are relative.
  Calendar metadata such as `releaseDate` is not an instant. Stream offsets
  use `startMs` in milliseconds with one-second precision.
- Native JSON responses default to `Cache-Control: private, no-store`
  unless an endpoint sets a more specific policy.
- **Catalog cache** below means a weak `ETag` and
  `Cache-Control: private, no-cache`. Save the tag with the exact listing
  or detail and send `If-None-Match` on a later read. After auth, query
  validation and resource lookup, a match gives 304 with no body. Weak
  comparison supports tag lists and `*`; malformed validators are ignored.
  Representations containing personal catalog facts vary by account and
  annotation revision and include `Vary: Cookie, Authorization`.
  Artwork bytes and audio use their own HTTP cache behavior.
- `expectedVersion` is an optional optimistic queue edit precondition on
  the routes that accept it, not an HTTP ETag. A stale edit is rejected
  with 409 `queue_conflict` and the current queue version in `details.version`.

Read routes take no request body. Where a route has no parameters listed,
it defines none. Reads do not issue change
notifications; writes that issue them are marked with the event names.

## Compatibility

The published `/api/v1` contract grows additively. New response fields,
enum values, WebSocket frame types, event names and aspects, endpoints,
and error codes are non-breaking additions. Clients should ignore fields,
frame types, event names, and aspects they do not recognize. Handle an
unknown enum value as "other"; for an unknown error code, use the HTTP
status to decide how to handle the failure.

`GET /api/v1/server` includes `server.api` and the WebSocket `hello` frame
includes `api`, both shaped as `{version: 1, features: string[]}`.
The integer `api.version` is the API major version, not the server release
string. An empty `features`
list means only the baseline contract is advertised. Requests are still
validated strictly: check that the server advertises a feature before
sending its new options. Ignore feature names you do not recognize.
`podcasts-write` advertises channel management and episode download commands.
`shares` advertises share management routes. `sharing.enabled` controls whether
those routes are available at runtime.

`playlists-write` advertises playlist mutations and M3U export.
`playlists-versioned` advertises playlist versions and conditional edits.
`radio-write` advertises creation, updates and deletion of radio stations.
`radio-stream` advertises the signed-in station audio relay.
`library-upload` advertises admin-only raw media uploads to library paths.
`podcast-episode-stream` advertises `Episode.streamUrl` and the episode stream
route.
`cleanup-files` advertises tag cleanup for songs outside a library.
`queue-episodes` advertises downloaded podcast episodes in player queues.
`podcast-progress` advertises per-person episode progress and its PUT endpoint.

`"admin-users-delete"` advertises account deletion.
`"proposals"` advertises lookup proposal review.
`"proposal-publication-status"` advertises durable proposal publication status.
`"tag-fixes"` advertises selected-field tag publication, exact undo and batch acceptance.
`proposal-refusals` advertises `refusal` in proposals and the `refused` filter.
`file-names` advertises tidy names for files: the naming routes of libraries,
`path` proposals, the `decidedFromMs` and `decidedToMs` filters, and the routes
under `/admin/moves`.
`songs-batch` advertises batch lookup by song ID; `server.songsBatchMaxIds`
in `GET /api/v1/server` gives the current request cap.
`queue-move-relative` advertises relative queue moves and the current-entry
precondition for positional moves.
`queue-remove-guarded` advertises the current-entry precondition for removing
an entry from a queue.
`queue-play-entry` advertises playing a named queue entry and clearing only
what comes after the current one.

## Events

### `GET /api/v1/events`

**Signed in.** Upgrade to a WebSocket (101), not SSE. Send the cookie
(e.g. browser WebSocket on the same origin) or a Bearer header if your
WebSocket client supports it. Apply the origin rule above. There is no
query credential, subscription filter, or client message protocol. A
regular signed-in GET gives 426 `upgrade_required`; a missing login or
bad origin is rejected as above. Not a cacheable read.

| JSON frame                                                                           | When it arrives                                                                                                           |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `{type: "hello", version: 1, api: ApiIdentity, heartbeatMs: number, bootId: string}` | First frame. `api` is described in [Compatibility](#compatibility). `bootId` identifies the process boot.                 |
| `{type: "ping"}`                                                                     | Application heartbeat when the socket is not backlogged. Default interval is 25000 ms. No application reply is requested. |
| `{type: "changed", events: Record<string, Invalidation>}`                            | One or more resource invalidations, coalesced while waiting to send. No resource bodies are included.                     |

Each key in `events` is a collection name from the native API's allow-list
below. Each `Invalidation` is `{ids: string[] | '*', aspects: string[]}`:
affected IDs or keys as strings, and the
parts of the collection that changed (`[]` if none are named). For example:

```json
{
  "type": "changed",
  "events": { "players": { "ids": ["1"], "aspects": ["volume", "options"] } }
}
```

`ids: "*"` means refetch the collection. It is sent for broad changes or
when the ID cap is exceeded (default 100). Coalesced IDs and aspects are
unions: they do not say which aspect changed for which ID. The server
rechecks the session before sends and at heartbeat time; admin events use its current
role. A revocation, password change, or detected expiry can close a
socket with code 4401 and reason `signed_out`. There are no replay or
resume tokens: reconnect and refetch, even if the new `bootId` matches.

| Name               | Aspect          | Audience            | Payload and trigger                                                                                                           |
| ------------------ | --------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `players`          | `list`          | All signed-in users | Player IDs on create, rename, delete or default change. Refetch the list (a default change affects other rows too).           |
| `players`          | `state`         | All                 | Player IDs on transport, position anchor, current item or default changes.                                                    |
| `players`          | `options`       | All                 | Player IDs on playback mode writes, shuffle method changes on shuffled players, copied modes or default changes.              |
| `players`          | `volume`        | All                 | Player IDs on player/speaker level or default changes.                                                                        |
| `queue`            | None            | All                 | Player IDs on queue edits, changed media facts or queue version, or default changes.                                          |
| `speakers`         | None            | All                 | Broad output invalidation, e.g. discovery, configuration, membership, pairing or preparation changes.                         |
| `now-playing`      | None            | All                 | Broad household view invalidation: client reports, expiry, current item/clock/attribution or displayed speaker changes.       |
| `libraries`        | `catalog`       | Affected readers    | Broad catalog invalidation: committed catalog, library source, order, reference facts, radio, playlist or podcast changes.    |
| `playlists`        | None            | Visible readers     | Playlist IDs after creation, edits, deletion, or when a picture is ready. Public before or after: all. Else: owner, admins.   |
| `radio-stations`   | None            | All                 | Station IDs on creation, edits, deletion or artwork changes.                                                                  |
| `podcasts`         | None            | All                 | Channel IDs on subscription, refresh completion or failure, download status or artwork changes, and removal.                  |
| `podcast-episodes` | None            | All                 | Episode IDs for download or deletion changes; broad invalidation for channel-wide changes.                                    |
| `podcast-progress` | None            | Owner only          | Episode IDs whose personal progress was committed.                                                                            |
| `shares`           | None            | Owner and admins    | Share IDs on creation, update or deletion.                                                                                    |
| `libraries`        | `configuration` | Admins              | Source IDs when library configuration or scan availability changes.                                                           |
| `scans`            | None            | Admins              | Broad scan start, progress and finish invalidations.                                                                          |
| `hats`             | None            | Admins              | Broad installed/active hat registry change.                                                                                   |
| `settings`         | None            | Admins              | Changed setting keys.                                                                                                         |
| `plugins`          | None            | Admins              | Changed plugin IDs, including lifecycle state changes.                                                                        |
| `proposals`        | None            | Admins              | Proposal IDs on lookup results, decisions, failed publication and scans which changed any; broad after a publication success. |
| `users`            | None            | Admins              | Changed account IDs.                                                                                                          |
| `me`               | None            | Affected user       | That user's ID when account facts change.                                                                                     |
| `sessions`         | None            | Affected user       | Session IDs on login, revocation or detected expiry.                                                                          |
| `preferences`      | None            | Affected user       | Changed preference keys after a saved update.                                                                                 |
| `saved-queue`      | None            | Affected user       | `"*"` after a saved client queue write. Refetch `/me/queue`.                                                                  |
| `personal`         | None            | Affected user       | Catalog item IDs after a native star, unstar or rating write. Refetch the affected detail and listings.                       |
| `bookmarks`        | None            | Affected user       | Song IDs after a native bookmark write or deletion. Refetch `/me/bookmarks`.                                                  |

## Endpoint reference

### Session and me

```ts
type SessionLabel = { id: string; deviceName: string };
type MeAuth = { kind: 'session'; sessionId: string }; // Open union
type Me = {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  role: 'user' | 'admin';
  rights: string[];
  lastLoginAtMs: number | null;
  auth: MeAuth;
  session: SessionLabel | null;
};
type SessionList = Page & {
  sessions: (SessionLabel & {
    userAgent: string;
    createdAtMs: number;
    lastUsedAtMs: number;
    isCurrent: boolean;
  })[];
};
```

`Me.auth` is an open union keyed by `kind`. Both Cookie and Bearer logins use
`"session"`: `auth.sessionId` matches `session.id`, and `session` is always
present and non-null for those callers. `"apiKey"` is reserved for future
API-key callers, for whom `session` will be `null`. API keys are not supported
yet. Clients must tolerate unknown `auth.kind` values.

##### Account rights

`Me.rights` and `User.rights` list the depicted account's role-gated
capabilities in the native API. The set is open and unordered. Ignore unknown
rights and gate UI for these capabilities on the presence of the specific
right, not on `role`. The server still checks authorization on each request.

| Right                     | Capability                                        |
| ------------------------- | ------------------------------------------------- |
| `admin.events`            | Receive admin-only changes on `/api/v1/events`.   |
| `admin.hats`              | Inspect, rescan and configure hats.               |
| `admin.libraries`         | Inspect and configure library sources.            |
| `admin.log`               | Read and clear the server log.                    |
| `admin.plugins`           | Inspect and configure plugins.                    |
| `admin.proposals`         | Review and decide lookup proposals.               |
| `admin.privatePlaylists`  | Read other accounts' private playlists.           |
| `admin.scans`             | Start scans and inspect scan status and problems. |
| `admin.serverDiagnostics` | Read the diagnostics fields of `/api/v1/server`.  |
| `admin.settings`          | Inspect and change server settings.               |
| `admin.users`             | Inspect and manage accounts and their sessions.   |

Today admins have all of these rights and ordinary users have `[]`. This does
not remove any access for signed-in users. For example, either role can still
configure players and speakers, including the default player and speaker
passwords, and change radio artwork. Actions available to either role do not
need an entry in `rights`.

#### `POST /api/v1/session`

**Public.** Create a device login. Send JSON:

| Field        | Type                     | Meaning                                                                   |
| ------------ | ------------------------ | ------------------------------------------------------------------------- |
| `username`   | string, required         | Nonblank account name, matched case-insensitively.                        |
| `password`   | string, required         | Current password.                                                         |
| `deviceName` | string                   | Label for this device, default `""`. `User-Agent` is also stored if sent. |
| `use`        | `"cookie"` or `"bearer"` | Defaults to `"cookie"`.                                                   |

201 `{me: Me, key: string | null}`. The device label is in `me.session`.
Cookie mode sets `Set-Cookie` and returns `key: null`; bearer mode returns the key
only on this response and does not set a cookie. Wrong username and
wrong password both return 401 `invalid_credentials`. By default, after ten
failures the next attempt returns `too_many_attempts` with a 60-second
initial lockout. Emits `sessions` to the account's other devices.

Example from `tests/api-signin.test.ts` (test credentials):

```json
{ "username": "admin", "password": "password-admin" }
```

#### `DELETE /api/v1/session`

**Signed in.** Revoke the calling session. 204, no body; clears the cookie
(even when authenticated with a Bearer key). Emits `sessions` and closes
that session's events sockets.

#### `GET /api/v1/me`

**Signed in.** Read the calling account and device label. 200 `{me: Me}`,
with the same `me` as the login response. A concurrently revoked
session can return `unauthenticated`.

#### `PATCH /api/v1/me`

**Signed in.** Update profile fields. JSON `{displayName?: string | null,
email?: string | null}`; omitted fields are unchanged. Use `null` to clear
either field; blank strings are invalid. Clearing the display name restores
the username fallback. 200 `{me: Me}`.
Emits `me` and `users`. A concurrent revocation can return `unauthenticated`.

#### `PUT /api/v1/me/password`

**Signed in.** Change your password; JSON `{current: string, new: string}`.
Wrong proof returns 403 `wrong_password`; a new password below
`auth.passwordMinLength` (default 8 Unicode code points) returns
`password_too_short`. 200 `{user: User}`, clears the cookie and revokes every
session including this one. Emits `sessions`, `me` and `users`. Sign in
again with the new password.

Example from `tests/api-sessions.test.ts`:

```json
{ "current": "password-admin", "new": "password-next" }
```

#### `GET /api/v1/me/sessions`

**Signed in.** List this account's devices, without credentials. 200
`SessionList`; `isCurrent` is true only for the calling session.

#### `DELETE /api/v1/me/sessions/{id}`

**Signed in.** Revoke one of the caller's sessions by string ID. Unknown
IDs and sessions belonging to another account return 404 `not_found`,
even for admins. Admins revoke other accounts' sessions through
`DELETE /api/v1/admin/users/{id}/sessions`. 204, no body; clears the cookie
only when revoking the calling session. Emits `sessions` to the owner.

#### `DELETE /api/v1/me/sessions`

**Signed in.** Revoke all sessions for the calling account. 204, no body;
clears the cookie. Emits `sessions`.

#### `GET /api/v1/me/preferences`

**Signed in.** Read the account's preferences across devices. 200
`{preferences: Record<string, JSONValue>, revisions: Record<string, number>, defaults: Record<string, JSONValue>}`.
`JSONValue` includes null, boolean, number, string, array and object.
Built-ins have revision 0 until first written. Reset custom keys can
still appear in `revisions` without a value in `preferences`.

| Preference       | Accepted value (or `null` to reset)                                          | Default    |
| ---------------- | ---------------------------------------------------------------------------- | ---------- |
| `theme`          | `"system"`, `"light"`, `"dark"`                                              | `"system"` |
| `language`       | String up to 35 characters, matching `^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$` | `null`     |
| `viewMode`       | `"list"` or `"grid"`                                                         | `"grid"`   |
| `defaultView`    | String up to 64 characters                                                   | `null`     |
| `replayGainMode` | `"off"`, `"track"`, `"album"`                                                | `"off"`    |
| `volume`         | Integer 0-100                                                                | `null`     |
| `ui.*`           | JSON value; suffix is 1-64 characters from `[A-Za-z0-9_.-]`                  | Absent     |

#### `PATCH /api/v1/me/preferences`

**Signed in.** Atomically change preferences. JSON
`{preferences: Record<string, JSONValue>, revisions?: Record<string, number>}`.
Pass `null` for a key to reset it. `revisions` may contain a nonnegative
safe integer for any changed key; omitted keys are unconditional. 200
same snapshot as GET. Returns `unknown_preference` for unknown keys,
`invalid_field` for invalid shapes or values, `revision_conflict` if
an expected revision differs, or 413 `too_large` if serialized `ui.*`
preferences exceed `preferences.uiMaxBytes` (default 65536). Emits
`preferences` for the changed keys.

#### `GET /api/v1/me/bookmarks`

**Signed in.** The `bookmarks` feature lists the caller's saved song positions
with `offset` and `limit`. 200 `{bookmarks: Bookmark[], offset, limit, total}`.
Most recently updated first; removed songs do not appear or count toward `total`.

```ts
type Bookmark = {
  songId: string;
  positionMs: number;
  comment: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  song: Song;
};
```

#### `PUT /api/v1/me/bookmarks/{songId}`

**Signed in.** Save or update the caller's bookmark. JSON
`{positionMs: number, comment?: string | null}`. Position must be a
nonnegative safe integer in milliseconds. Omit `comment` or pass `null` to
clear it. 200 `{bookmark: Bookmark}`; an update preserves `createdAtMs`.
An unknown song returns `not_found`. Emits `bookmarks`.

#### `DELETE /api/v1/me/bookmarks/{songId}`

**Signed in.** Remove the caller's bookmark. 204 on deletion; returns
`not_found` when the caller has no bookmark for the song. Emits `bookmarks`.

#### `GET /api/v1/me/queue`

**Signed in.** Read the account's saved client queue (not a household
player queue). 200 `{queue: SavedQueue | null, version: number}`.

```ts
type SavedQueue = {
  songIds: string[];
  currentIndex: number;
  positionAtMs: number;
  positionMs: number;
  updatedAtMs: number;
  changedBy: string | null;
};
```

`positionAtMs` is the saved bookmark's update time (`updatedAtMs`); the
bookmark does not advance. Missing media are filtered on read. If the current occurrence disappears,
the next surviving one (or the last survivor) becomes current at position
0. Nothing saved or no survivors returns `queue: null`. The version is 0
before the first save and increases on each successful write, even if the
queue is cleared and stays empty.
`updatedAtMs` changes only on a saved-queue save; catalog visibility changes advance the version without changing that timestamp.

#### `PUT /api/v1/me/queue`

**Signed in.** Replace that saved queue. JSON
`{songIds: string[], currentIndex?: number, positionMs?: number, expectedVersion?: number}`.
Duplicates are kept; an empty array clears the queue. Index and position
are nonnegative safe integers, defaulting to 0. For a nonempty array the
index must select a supplied occurrence. `changedBy` is the session's
device name. 200 same shape as GET, including its read-side filtering.
Uses the separate saved-queue JSON byte cap. If `expectedVersion` is supplied
and no longer matches, returns 409 `queue_conflict` with `details.version`
and leaves the queue unchanged. A successful save (including a clear or an
OpenSubsonic save) advances the version and emits `saved-queue` only to the
owner's sockets.

#### `GET /api/v1/me/playback-capabilities`

**Signed in.** Read the calling device's audio declaration. 200
`{capabilities: Capabilities | null}`. A new login starts with `null`.

#### `PUT /api/v1/me/playback-capabilities`

**Signed in.** Replace the current session's audio declaration. Send the
object below directly, without a `capabilities` wrapper. 200
`{capabilities: Capabilities}` with normalized values. `Capabilities` has
the same fields as `CapabilitiesInput` below, but all fields are present:
missing bitrate and channel limits return as `null`, and omitted profile
lists and `limitations` return as `[]`. No event. This affects audio
negotiation, not household players or video HLS.

```ts
type StreamProtocol = 'http' | 'hls';
type CapabilitiesInput = {
  name: string;
  platform: string;
  maxAudioBitrateKbps?: number;
  maxTranscodingAudioBitrateKbps?: number;
  directPlayProfiles?: {
    containers: string[];
    audioCodecs: string[];
    protocols: StreamProtocol[];
    maxAudioChannels?: number;
  }[];
  transcodingProfiles?: {
    container: string;
    audioCodec: string;
    protocol: StreamProtocol;
    maxAudioChannels?: number;
  }[];
  codecProfiles?: {
    type: 'audioCodec';
    name: string;
    limitations?: Limitation[];
  }[];
};
type Limitation = {
  name:
    | 'audioChannels'
    | 'audioBitrateKbps'
    | 'audioProfile'
    | 'audioSamplerate'
    | 'audioBitdepth';
  comparison: 'equals' | 'notEquals' | 'lessThanEqual' | 'greaterThanEqual';
  values: string[];
  isRequired: boolean;
};
```

`name` and `platform` at the root must be nonblank. The `protocol` and
`protocols` fields are open enums for readers; the only accepted stream
protocols for writes today are `http` and `hls`. Codec profile types and
limitation comparisons must also use the exact values above. Other tokens are trimmed,
lowercased and checked against `^[a-z0-9][a-z0-9._+-]*$`; token lists
deduplicate. All numeric limits are positive safe integers. The bitrate ceilings
and `audioBitrateKbps` limitation values use kbps (at most 9007199254740).
Limitation values are nonempty lists of integer strings, except
`audioProfile`, which takes tokens and only equality comparisons. Invalid
values give `invalid_field`; unknown keys give `unknown_field`.
Both input and normalized storage JSON must fit `stream.capabilitiesMaxBytes`
(default 65536), or the route returns `too_large` (413).

Example from `tests/api-stream-capabilities.test.ts`:

```json
{ "name": "Other", "platform": "App" }
```

### Server

#### `GET /api/v1/server`

**Signed in.** Read server identity, uptime and API features. 200
`{server: Server}`, with the inner resource passed through from core:

```ts
type ApiIdentity = { version: 1; features: string[] };
type Server = {
  version: string;
  api: ApiIdentity;
  startedAtMs: number;
  uptimeMs: number;
  // Null for non-admins:
  listens: {
    hostname: string;
    port: number;
    kind: 'default' | 'extra';
    hats: string[];
  }[] | null;
  hats:
    | { active: string[]; failed: string[]; isRestartRequired: boolean }
    | null;
  warnings: { code: string; message: string }[] | null;
};
```

Warning codes are `noLibrary`,
`libraryUnavailable`, `scanning`, `scanFailed`, `hatFailed`,
`restartRequired` and `logDropped`. These are diagnostics in a 200
response, not HTTP errors.

### Catalog and media

Catalog list routes use offset paging where noted. `total` counts matches
before paging; `offset` and `limit` echo the effective values. An offset
beyond the end returns an empty list, not an error.
An explicit `limit` above the configured maximum returns 400
`invalid_field`; the server does not cap it.

| Query parameter | Meaning where supported                                                                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `libraryId`     | One source ID from `/api/v1/libraries` or a comma-separated list of IDs. Omit to search all sources. Unknown source IDs return `not_found`.                                    |
| `offset`        | Nonnegative safe integer, default 0.                                                                                                                                           |
| `limit`         | Integer 1 through `melofon.browseMaxPageRecords` (default 500). The default page size is `melofon.browsePageRecords` (default 50), capped at the maximum.                      |
| `natural`       | `true` sorts digit runs by numeric value in name comparisons (e.g. `Track 2` before `Track 10`). Default `false`.                                                              |
| `sortTags`      | `true` uses available sort tags for name comparisons rather than display names. Default `false`; does not change returned labels.                                              |
| `index`         | `true` on a name sort returns `ignoredArticles` and `index` for the entire filtered collection, not just the current page. With `false` (the default), both fields are `null`. |

Browse parameters use decimal digits for integers and literal `true` or
`false` for booleans. Unknown query keys return `unknown_field`; repeated
or invalid parameters return `invalid_field`. For `libraryId`, use one
parameter with no empty list elements; duplicate IDs are ignored. The
same paging defaults and validation apply to
prefixed parameters such as `songOffset` and `songLimit`.

Collection reads return `{<plural>, offset, limit, total}`. For paged
collections, `total` counts all matching rows before paging. An offset at or
past the end returns an empty array with the requested window and unchanged
`total`. Small collections return everything in one page: `offset` is 0 and
`limit` and `total` both equal the returned count (including 0 when empty).
Generated song lists (catalog mixes and artist top songs) take `limit` but no
`offset`: they return `offset: 0` and `total` equal to the number of songs
returned, not the number of candidates. The capped scan problem list has its
own limit. The log uses a cursor and the player queue uses its own window.

```ts
type Page = { total: number; offset: number; limit: number };
type IndexEntry = { key: string; label: string; offset: number; count: number };
type Personal = {
  isStarred: boolean;
  starredAtMs: number | null;
  rating: number | null;
  playCount: number;
  lastPlayedAtMs: number | null;
};
type Artwork = {
  url: string;
  version: string;
  width: number | null;
  height: number | null;
  thumbHash: string | null;
  dominantColor: string | null;
};
type Song = {
  id: string;
  libraryId: string | null;
  path: string | null;
  title: string | null;
  fileName: string;
  label: string;
  albumId: string | null;
  albumName: string | null;
  albumFolderName: string | null;
  albumLabel: string | null;
  artistId: string | null;
  artistName: string | null;
  artistLabel: string;
  track: number | null;
  disc: number | null;
  durationMs: number | null;
  sizeBytes: number | null;
  genre: string | null;
  year: number | null;
  firstSeenMs: number | null;
  isVideo: boolean;
  streamUrl: string;
  hlsUrl: string | null;
  suffix: string;
  contentType: string;
  metadata: SongMetadata | null;
  artwork: Artwork | null;
  personal: Personal;
};
type SongMetadata = {
  bitRateKbps: number | null;
  bitDepth: number | null;
  sampleRate: number | null;
  channels: number | null;
  trackGain: number | null;
  trackPeak: number | null;
  albumGain: number | null;
  albumPeak: number | null;
  baseGain: number | null;
  recordingMusicBrainzId: string | null;
  artistMusicBrainzId: string | null;
  albumArtistMusicBrainzId: string | null;
  isrc: string[];
  genres: string[];
  moods: string[];
  comment: string | null;
  sortTitle: string | null;
  artistSortName: string | null;
  albumArtistSortName: string | null;
  bpm: number | null;
  explicit: 'explicit' | 'clean' | null;
  discSubtitle: string | null;
  albumMusicBrainzId: string | null;
  recordLabels: string[];
  releaseTypes: string[];
  releaseDate: string | null;
  originalReleaseDate: string | null;
  isCompilation: boolean;
  version: string | null;
  albumSortName: string | null;
};
type Album = {
  id: string;
  name: string | null;
  label: string;
  folderName: string;
  artistId: string | null;
  artistName: string | null;
  artistLabel: string;
  artistKind: 'tagged' | 'shared' | 'various' | 'unknown';
  songCount: number;
  durationMs: number;
  year: number | null;
  createdAtMs: number | null;
  artwork: Artwork | null;
  metadata: {
    musicBrainzId: string | null;
    recordLabels: string[];
    releaseTypes: string[];
    genres: string[];
    moods: string[];
    releaseDate: string | null;
    originalReleaseDate: string | null;
    isCompilation: boolean;
    version: string | null;
    sortName: string | null;
    explicit: 'explicit' | 'clean' | null;
    discTitles: { disc: number; title: string }[];
  } | null;
  personal: Personal;
};
type Artist = {
  id: string;
  kind: 'artist' | 'various' | 'unknown';
  name: string | null;
  label: string;
  musicBrainzId: string | null;
  sortName: string | null;
  albumCount: number;
  artwork: Artwork | null;
  personal: Personal;
};
```

`Song.path` is relative to the library root or `null`; absolute paths
are not exposed. `size` is in bytes. Display `label` when the tagged
name is absent. Song and video payloads (including playback song summaries)
return `streamUrl` and `hlsUrl`; `hlsUrl` is null for audio-only songs.
Treat all returned media URLs as opaque (stream, HLS, captions and artwork).
Resolve them relative to the response URL and use them as returned, including
any path prefix or query. Never construct a media URL from an ID or a route
template. Artwork dimensions are in pixels; `thumbHash` is base64
and `dominantColor` is a hex color. These optional facts may become
available after the image URL first appears. Use the returned `url`.
The pictures of playlists, and of stations without a cover, are drawn by the
server. A list doesn't wait until all of them are drawn: those which are missing
yet have `artwork: null`. As soon as they or their optional facts are ready, a
`playlists` or `radio-stations` event names them. Refetch them then.
`personal` belongs to the calling account. Unstarred items have
`starredAtMs: null`, unrated items have `rating: null`, and unplayed items
have `playCount: 0` and `lastPlayedAtMs: null`. The `personal` feature
advertises the fields, browse filters and mutation routes. The
`various` and `unknown` artist groups have null names and artwork, empty
personal facts, and do not accept star or rating writes.
Index entries use uppercase initials (or `#`) or the keys `various` and
`unknown`; entry offsets are zero-based in the full result order.

#### `GET /api/v1/libraries`

**Signed in.** List configured sources without filesystem paths. 200
`Page & {libraries: {id: string, name: string, isAvailable: boolean}[]}`. Offline
sources can still have indexed catalog entries. Catalog cache.

#### `GET /api/v1/search`

**Signed in.** Search artists, albums and songs together. `query` is a
search string; empty or omitted lists without a search term. Accepts
`libraryId`, `natural`, `sortTags` and independent paging through
`artistOffset`, `artistLimit`, `albumOffset`, `albumLimit`, `songOffset`,
`songLimit`. 200 `{artists: Page & {artists: Artist[]}, albums: Page &
{albums: Album[]}, songs: Page & {songs: Song[]}}`. No matches gives an
empty list for that category. Catalog cache.

#### `GET /api/v1/songs`

**Signed in.** Browse the song catalog. Accepts `libraryId`, `offset`,
`limit`, `natural`, `sortTags`, `index`, and:

| Query parameter      | Meaning                                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sort`               | `name` (default), `artist`, `year`, `newest`, or `random`. Prefix with `-` to reverse the primary sort, except `random`. `index=true` requires `name` or `-name`. |
| `seed`               | Nonempty string required for `sort=random` and rejected for all other sorts. Reuse the seed and filters for subsequent pages of the same random order.            |
| `genre`              | Nonempty genre name to filter by, independent of sort.                                                                                                            |
| `fromYear`, `toYear` | Inclusive lower and upper year bounds, each a nonnegative safe integer. If both are provided, `fromYear` must not exceed `toYear`.                                |
| `isStarred`          | `true` includes only starred items; `false` includes only unstarred items. Omit to include both.                                                                  |
| `minRating`          | Integer 1-5. Includes items the caller rated at or above this value; unrated items are omitted.                                                                   |

200 `Page & {songs: Song[], ignoredArticles: string[] | null, index:
IndexEntry[] | null}`. Catalog cache.
Both personal filters apply before paging and indexing and can be combined.

With `songs-batch` advertised, pass `ids` instead of browse options:
`GET /api/v1/songs?ids=<id>,<id>,...`. Supply 1 through
`songs.batchMaxIds` IDs (default 200, counting duplicates). `ids` is a
single comma-separated parameter and cannot be combined with pagination,
sorting, indexing, `libraryId`, or any other browse option. Empty items
and repeated `ids` parameters give 400 `invalid_field` for `ids`. An
over-cap request also includes the current `details.limit`. A conflicting
browse option gives 400 `invalid_field` naming that option.

200 `{songs: Song[], missingIds: string[]}`. `songs` contains one entry in
request order for each occurrence visible to the caller, using the same
visibility as the song detail route. `missingIds` contains unknown or
invisible IDs in first-occurrence order, without duplicates. Catalog cache.

#### `GET /api/v1/songs/{id}`

**Signed in.** Read the song by ID. 200 `{song: Song}`; unknown ID gives
`not_found`. Catalog cache.

#### `PUT /api/v1/songs/{id}/star`

**Signed in.** Star the song for the caller. No body or JSON `{}`.
200 `{personal: Personal}`. Unknown song gives `not_found`. Emits `personal`.

#### `DELETE /api/v1/songs/{id}/star`

**Signed in.** Unstar the song for the caller. 204, no body; unknown
song gives `not_found`. Emits `personal`.

#### `PUT /api/v1/songs/{id}/rating`

**Signed in.** Set the caller's rating with `{rating: number | null}`.
Use an integer from 1 to 5, or `null` to clear it. 200 `{personal: Personal}`.
An invalid or missing value gives `invalid_field` for `rating`; an unknown
song gives `not_found`. Emits `personal`.

#### `GET /api/v1/songs/{id}/lyrics`

**Signed in.** Read a song's lyrics. 200 `{lyrics: Lyrics[]}`:

```ts
type LyricsCue = {
  startMs: number;
  endMs: number | null;
  text: string;
  byteStart: number;
  byteEnd: number;
};
type Lyrics = {
  language: string;
  isSynced: boolean;
  offsetMs: number | null;
  artist: string | null;
  title: string | null;
  kind: 'main' | 'translation' | 'pronunciation' | null;
  agents: {
    id: string;
    role: 'main' | 'voice' | 'bg' | 'group';
    name: string | null;
  }[] | null;
  lines: {
    startMs: number | null;
    endMs: number | null;
    text: string;
    cues: LyricsCue[] | null;
    vocals: {
      agentId: string;
      startMs: number | null;
      endMs: number | null;
      text: string;
      cues: LyricsCue[];
    }[] | null;
  }[];
};
```

Times and the signed `offsetMs` are in milliseconds; cue byte indexes into
the line's or vocal's UTF-8 text are zero-based and inclusive. Structured
or provider sources can include `kind`, vocal attribution and line end
times. Embedded lyrics take
precedence over live sidecars, which take precedence over provider
fallbacks. A known song without lyrics returns `[]` in `lyrics`; an
unknown song returns `not_found`. `Cache-Control: private, no-store`.

All selected variants are returned, including variants sharing a language or
words but having different timing. When no lyrics are embedded, managed
`<stem>.lyrics-<exact-variant-hash>.lrc`/`.txt` sidecars form one collection;
otherwise loose `.elrc`, `.lrc`, then `.txt` precedence is unchanged. Rich local
lyrics metadata is trusted only when its canonical payload agrees with the
visible fallback text.

Candidate acceptance is currently a core-only contract, not an HTTP endpoint:
`decisions.accept(candidateId, {lyricsEntries: [0, 2]})` selects distinct zero-based
indexes in proposal order. Omitting the selection selects the whole proposal.
Exact duplicate entries are saved once, keeping the first selected occurrence;
language spelling, timing and every rich field remain part of variant identity.
Repeated indexes are invalid even when their entries are identical. A subset or
deduplicated selection gets an immutable candidate with `selectedFrom` provenance;
the original proposal and its multiplicity-sensitive hash remain unchanged.
Publication accepts the selected candidate only after exact native and sidecar
readback. One remaining variant uses the legacy single-sidecar name.

Example from `tests/api-lyrics.test.ts`:

```json
{
  "lyrics": [
    {
      "language": "eng",
      "isSynced": true,
      "offset": 125,
      "lines": [{ "start": 1250, "text": "Synced" }]
    }
  ]
}
```

#### `GET /api/v1/songs/{id}/playlists`

**Signed in.** Page through visible playlists containing this song.
Accepts `offset`, `limit`, and `sort=name` (default and only sort).
200 `Page & {playlists: Playlist[]}`; each matching playlist appears
once even if it contains multiple occurrences. An unknown song gives
`not_found`. Visibility is the same as for `/api/v1/playlists` below.
`Cache-Control: private, no-store`.

Example from `tests/api-song-playlists.test.ts` for a page past the end:

```json
{ "playlists": [], "total": 3, "offset": 999, "limit": 2 }
```

#### `GET /api/v1/songs/{id}/mix`

**Signed in.** Generate a mix from a song seed, excluding the seed song.
Accepts `libraryId` and `limit` (no offset). 200 `Page & {songs: Song[]}`;
a valid seed with no eligible suggestions gives an empty list.
A missing, wrong-kind or out-of-scope seed gives `not_found`. The mix
can depend on the caller's history. `Cache-Control: private, no-store`.
The old `/radio` suffix on song, album and artist routes is not accepted;
internet radio uses `/api/v1/radio-stations`.

#### `GET /api/v1/albums`

**Signed in.** Browse albums. Accepts the song collection's query
parameters and also permits personal sorts: `frequent` (most played), `recent` (recently
played). Personal sorts use the calling account, reject the `-` prefix,
and use `Cache-Control: private, no-store` without an ETag. Other sorts
use the catalog cache. 200 `Page & {albums: Album[], ignoredArticles:
string[] | null, index: IndexEntry[] | null}`.

Example response from `tests/api-albums.test.ts` for an offset past the end:

```json
{ "albums": [], "total": 0, "limit": 50, "offset": 100 }
```

#### `GET /api/v1/albums/{id}`

**Signed in.** Read an album and its ordered track list. Optional `libraryId`
restricts the result to that source. 200 `{album: Album & {songs: Song[]}}`
with no track paging. Absent or out-of-scope album gives `not_found`.
Catalog cache.

#### `PUT /api/v1/albums/{id}/star`

**Signed in.** Star the album for the caller. No body or JSON `{}`.
200 `{personal: Personal}`. Unknown album gives `not_found`. Emits `personal`.

#### `DELETE /api/v1/albums/{id}/star`

**Signed in.** Unstar the album for the caller. 204, no body; unknown
album gives `not_found`. Emits `personal`.

#### `PUT /api/v1/albums/{id}/rating`

**Signed in.** Set or clear the caller's album rating. Same JSON,
validation, response and event as the song rating route. Unknown album
gives `not_found`.

#### `GET /api/v1/albums/{id}/mix`

**Signed in.** Generate a mix from an album seed. Same query parameters,
response, scope errors and cache policy as the song mix. The ID must
identify an album, not a song.

#### `GET /api/v1/artists`

**Signed in.** Browse album artist groups. Accepts `libraryId`, `offset`,
`limit`, `natural`, `sortTags`, `index`, `isStarred`, `minRating`, and `sort=name` (default) or
`sort=-name`. 200 `Page & {artists: Artist[], ignoredArticles:
string[] | null, index: IndexEntry[] | null}`. Catalog cache.

#### `GET /api/v1/artists/{id}`

**Signed in.** Read an artist or a reserved group (`various` or
`unknown`). Accepts `libraryId` for a scoped view. 200 `{artist: Artist}`;
unknown or out-of-scope group gives `not_found`. Catalog cache.

#### `PUT /api/v1/artists/{id}/star`

**Signed in.** Star a catalog artist for the caller. No body or JSON `{}`.
200 `{personal: Personal}`. Unknown IDs and reserved groups give
`not_found`. Emits `personal`.

#### `DELETE /api/v1/artists/{id}/star`

**Signed in.** Unstar a catalog artist for the caller. 204, no body.
Unknown IDs and reserved groups give `not_found`. Emits `personal`.

#### `PUT /api/v1/artists/{id}/rating`

**Signed in.** Set or clear the caller's artist rating. Same JSON,
validation, response and event as the song rating route. Unknown IDs
and reserved groups give `not_found`.

#### `GET /api/v1/artists/{id}/albums`

**Signed in.** List albums for an artist or reserved group. Same query
parameters as `GET /api/v1/artists` except `isStarred` and `minRating`.
200 `Page & {albums: Album[],
ignoredArticles: string[] | null, index: IndexEntry[] | null}`. Unknown or
out-of-scope group gives `not_found`. Catalog cache.

#### `GET /api/v1/artists/{id}/info`

**Signed in.** Read reference metadata and similar artists. Accepts
`libraryId`, `limit` (no offset), and `includeNotPresent` (literal
`true` or `false`, default `false`). Local matches must be present in
the library scope. External matches have no catalog ID.

```ts
type ArtistInfo = {
  biography: { text: string; language: string | null } | null;
  musicBrainzId: string | null;
  url: string | null;
  similarArtists: (
    | (Artist & { present: true })
    | { present: false; name: string; musicBrainzId: string | null }
  )[];
};
```

200 `{info: ArtistInfo}`. Unknown or out-of-scope artist gives
`not_found`. Existing reserved groups have null facts and no similar
artists. `Cache-Control: private, no-store`.

Example for a reserved group from `tests/api-artist-reference.test.ts`:

```json
{
  "info": {
    "biography": null,
    "musicBrainzId": null,
    "url": null,
    "similarArtists": []
  }
}
```

#### `GET /api/v1/artists/{id}/top-songs`

**Signed in.** List top tracks matched to local songs, taking the
caller's listening history into account. Accepts `libraryId` and `limit`
(no offset). 200 `Page & {songs: Song[]}`. Known reserved groups
have no top songs; unknown or out-of-scope group gives `not_found`.
`Cache-Control: private, no-store`.

#### `GET /api/v1/artists/{id}/mix`

**Signed in.** Generate a mix from an artist seed. Same query parameters,
response, scope errors and cache policy as the song mix. Known `various`
and `unknown` groups return empty mixes.

#### `GET /api/v1/genres`

**Signed in.** List primary and secondary genre tags. Each song and album
counts once per genre. Accepts `libraryId`, `offset`,
`limit`, `natural`, and `sort=name` (the only sort, default). 200
`Page & {genres: {name: string, songCount: number, albumCount: number}[]}`.
Catalog cache.

#### `GET /api/v1/folders`

**Signed in.** Browse the indexed file tree. Without `libraryId`, list all
library roots. With several IDs, list just the selected roots. In both
cases, `folder` is `null`, there are no songs, and a nonempty `path` gives
400 `invalid_field` with `details.field: "path"`. With one ID, `path`
defaults to `""` for its root. Use the returned
slash-separated relative path as a URL-encoded query value. Absolute paths,
`.` and `..` segments, empty segments, backslashes and control characters
are invalid. An unknown source or unindexed folder gives `not_found`.

Accepts independent `folderOffset`, `folderLimit`, `songOffset`,
`songLimit`. 200 `{folder: Folder | null, folders: Page & {folders:
Folder[]}, songs: Page & {songs: Song[]}}`, where `Folder` is `{libraryId:
string, path: string, name: string}`. Only direct subfolders and direct
songs are returned. Catalog cache.

Example `songs` page at the roots from `tests/api-folders.test.ts`:

```json
{ "songs": [], "total": 0, "offset": 0, "limit": 50 }
```

#### `GET /api/v1/playlists`

**Signed in.** Page through visible playlists by name, then ID. A user sees
their own and public playlists; an admin can also see private playlists owned
by other users. Accepts `offset` and `limit`. 200 `Page & {playlists: Playlist[]}`.
`Cache-Control: private, no-store`. If the playlist listing is unavailable, returns 404
`not_found`.

```ts
type Playlist = {
  id: string;
  name: string;
  comment: string | null;
  owner: UserRef;
  isPublic: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  songCount: number;
  durationMs: number;
  artwork: Artwork | null;
  version: number;
};
```

#### `GET /api/v1/playlists/{id}`

**Signed in.** Read a visible playlist's metadata. 200 `{playlist: Playlist}`.
Unknown and invisible playlists give `not_found`. `Cache-Control: private,
no-store`. Read its tracks from the songs collection below.

#### `GET /api/v1/playlists/{id}/songs`

**Signed in.** Page through a visible playlist's songs. Accepts `offset` and
`limit`. 200 `Page & {songs: Song[], version: number}`. The version is read
with the song page; use it when submitting an edit based on those positions.
Playlist order and duplicate occurrences
are preserved; missing catalog tracks are omitted before counting and paging.
Unknown and invisible playlists give `not_found`. `Cache-Control: private,
no-store`.

#### `POST /api/v1/playlists`

**Signed in.** Create a playlist owned by the caller. Send
`{name: string, isPublic?: boolean, comment?: string | null, songIds?: string[]}`.
Name must be nonblank. The defaults are private, no comment and no songs.
Song IDs are stored in the supplied order with duplicates kept. Missing
catalog songs are omitted on read. 201 `{playlist: Playlist}` with `version: 0`.
Emits `playlists` and `libraries` (`catalog`), with the playlist audience.

Existing playlists start at `version: 0` on upgrade. Each successful edit
increments the playlist version once, including edits made by OpenSubsonic
clients. A catalog change also advances the version of each affected playlist
if one or more of its tracks become visible or hidden. The following mutations
accept an optional `expectedVersion`, a
nonnegative safe integer. If it does not match the current playlist version,
the server atomically rejects the edit with 409 `playlist_conflict` and the
current `details.version`. Clients should reload rather than replay the edit.
Invalid values return 400 `invalid_field` with `details.field` set to
`expectedVersion`. Omitting `expectedVersion` keeps writes unconditional.

#### `PATCH /api/v1/playlists/{id}`

**Owner or admin.** Send
`{name?: string, isPublic?: boolean, comment?: string | null, expectedVersion?: number}`.
Omitted fields stay unchanged; `comment: null` clears the comment.
200 `{playlist: Playlist}`. A visible playlist owned by another account gives
403 `forbidden` to a non-admin. A missing or invisible playlist gives 404
`not_found`. Emits `playlists` and `libraries` (`catalog`).

#### `DELETE /api/v1/playlists/{id}`

**Owner or admin.** Delete the playlist. Accepts `?expectedVersion=...`.
No request body. 204, no response
body. Same ownership and visibility errors as playlist PATCH.
Emits `playlists` and `libraries` (`catalog`).

#### `POST /api/v1/playlists/{id}/songs`

**Owner or admin.** Send `{songIds: string[], replace?: boolean, expectedVersion?: number}`. Appends
by default; `replace: true` replaces the entire order, as PATCH below does.
Duplicates are kept.
200 `{playlist: Playlist}`. Same ownership and visibility errors as playlist
PATCH. Emits `playlists` and `libraries` (`catalog`).

#### `PATCH /api/v1/playlists/{id}/songs`

**Owner or admin.** Send `{songIds: string[], expectedVersion?: number}` to replace the entire order.
Missing catalog occurrences are kept behind the entry they followed.
An empty array clears the playlist, including hidden occurrences, if any occurrence is visible; when none are visible, an empty save preserves the hidden occurrences. 200 `{playlist: Playlist}`.
Same ownership and visibility errors as playlist PATCH.
Emits `playlists` and `libraries` (`catalog`).

#### `DELETE /api/v1/playlists/{id}/songs`

**Owner or admin.** Send `?indexes=0,2` with no body, optionally adding
`&expectedVersion=...`. Positions are
nonnegative safe integers in the full, unpaged visible song list before any
removal. Repeats remove an occurrence once, out-of-range positions are
ignored, and missing catalog occurrences are kept. 204, no body.
Same ownership and visibility errors as playlist PATCH.
Emits `playlists` and `libraries` (`catalog`).

#### `GET /api/v1/playlists/{id}/m3u`

**Signed in.** Export a visible playlist as `audio/x-mpegurl; charset=utf-8`.
The M3U contains absolute native stream URLs in playlist order, preserves
duplicates and skips missing catalog songs. The URLs include the serving
prefix and no credentials; authenticate each stream request separately.
Missing and invisible playlists give 404 `not_found`.
`Cache-Control: private, no-store`.

#### `GET /api/v1/shares`

**Signed in.** Page through the caller's shares; admins see all shares.
Accepts `offset` and `limit`. Newest shares come first, with ID as the
tie-breaker. 200 `Page & {shares: Share[]}`.

All five share management routes return 403 `sharing_disabled` when
`sharing.enabled` is false. These routes can manage expired shares and do
not record visits. Treat `url` as opaque: it points to the public share page
and anyone with the URL can open an active share without signing in. It uses
`server.publicUrl`, or the default serving address (including any
`server.baseUrl` prefix) when that setting is empty.

```ts
type Share = {
  id: string;
  url: string;
  owner: UserRef;
  kind: 'song' | 'album' | 'playlist' | 'artist';
  ids: string[];
  description: string | null;
  expiresAtMs: number | null;
  isDownloadable: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  lastVisitedAtMs: number | null;
  visitCount: number;
};
```

Existing artist shares can be managed here. Native creation accepts the
three kinds below.

#### `POST /api/v1/shares`

**Signed in.** Create a share owned by the caller. Body:
`{kind: "song" | "album" | "playlist", ids: string[], description?: string | null, expiresAtMs?: number | null, isDownloadable?: boolean}`.
`ids` must be nonempty. All IDs must refer to visible resources of the
specified kind, otherwise the route returns 404 `missing_reference`. Order
and duplicates are preserved.

Omit `expiresAtMs` to use `sharing.defaultExpirationDays`; send `null` for
no expiry. Omit `isDownloadable` to use `sharing.downloadableByDefault`.
An omitted or null description means no description. 201 `{share: Share}`.
Emits `shares` to the owner and admins.

#### `GET /api/v1/shares/{id}`

**Signed in.** 200 `{share: Share}` for the owner or an admin. A missing
share or a share belonging to another user returns 404 `not_found` for a
non-admin.

#### `PATCH /api/v1/shares/{id}`

**Owner or admin.** Body:
`{description?: string | null, expiresAtMs?: number | null, isDownloadable?: boolean}`.
Omitted fields are unchanged; `null` clears the description or expiration.
200 `{share: Share}`. 404 `not_found` if missing, 403 `forbidden` if the
caller is neither the owner nor an admin. Emits `shares` to the owner and admins.

#### `DELETE /api/v1/shares/{id}`

**Owner or admin.** Revoke the public link. 204 with no body. 404 `not_found`
if missing, 403 `forbidden` if the caller is neither the owner nor an admin.
Emits `shares` to the owner and admins.

#### `GET /api/v1/podcasts`

**Signed in.** List podcast channels in one page. 200
`Page & {podcasts: Podcast[]}`. Catalog cache.

```ts
type Podcast = {
  id: string;
  feedUrl: string;
  title: string | null;
  description: string | null;
  status: 'new' | 'completed' | 'error';
  lastRefreshedAtMs: number | null;
  artwork: Artwork | null;
};
type Episode = {
  id: string;
  podcastId: string;
  title: string | null;
  description: string | null;
  publishedAtMs: number | null;
  durationMs: number | null;
  status: 'new' | 'downloading' | 'completed' | 'error' | 'deleted' | 'skipped';
  artwork: Artwork | null;
  streamUrl: string | null;
  progress: {
    positionMs: number;
    isPlayed: boolean;
    changedAtMs: number;
  } | null;
};
```

Episodes use channel artwork. Episode status describes the latest download
attempt. A previously downloaded copy remains playable while its replacement
is downloading or has failed; explicit deletion removes that copy.
`streamUrl` is set while such a copy exists and null otherwise. Use it, not
`status`, to decide whether an episode can be played. Like song media URLs, it
is on the same origin and includes the configured path prefix. Every change to
it issues `podcast-episodes`.

`progress` is private to the authenticated caller, null before their first
save, and absent on older servers without `podcast-progress`. Detail and episode
page responses use private conditional caching and vary by Cookie and
Authorization, including when progress is null. Feed refresh and download removal
retain progress; deleting its user or channel removes it.

#### `POST /api/v1/podcasts`

**Signed in.** Subscribe with `{feedUrl: string}`. The URL must be absolute
HTTP or HTTPS without credentials. The server removes fragments, reuses an
existing subscription to the same feed URL, and attempts a refresh before
responding. 201 `{podcast: Podcast}`; a feed that could not be read is kept
with `status: "error"`. Invalid input gives `invalid_field` for `feedUrl`.
Writes issue `podcasts`, `podcast-episodes` and `libraries` invalidations.

#### `GET /api/v1/podcasts/{id}`

**Signed in.** Read a channel by ID. 200 `{podcast: Podcast}`; unknown
channel gives `not_found`. Catalog cache.

#### `DELETE /api/v1/podcasts/{id}`

**Signed in.** Remove a channel and its episodes, including downloaded files.
204; unknown channel gives `not_found`. Issues `podcasts`, `podcast-episodes`
and `libraries` invalidations.

#### `POST /api/v1/podcasts/refresh`

**Signed in.** Refresh all channels in the background. Send no body or `{}`.
202 `{accepted: true}`. Follow `podcasts`, `podcast-episodes` and `libraries`
invalidations for results.

#### `POST /api/v1/podcasts/{id}/refresh`

**Signed in.** Refresh one channel in the background. Send no body or `{}`.
202 `{accepted: true}`; unknown channel gives `not_found`. Follow the same
events as for refreshing all channels.

#### `GET /api/v1/podcasts/{id}/episodes`

**Signed in.** Page through a channel's episodes, newest publish date first
(undated episodes last, IDs break ties). Accepts `offset` and `limit`. 200
`Page & {episodes: Episode[]}`; unknown channel gives `not_found`. Catalog cache.

#### `GET /api/v1/podcast-episodes/{id}`

**Signed in.** Read an episode by episode ID (not channel ID). 200
`{episode: Episode}`; unknown episode gives `not_found`. Catalog cache.

#### `PUT /api/v1/podcast-episodes/{id}/progress`

**Signed in.** Save the caller's place with exactly one of
`{positionMs: number}` or `{isPlayed: boolean}`. Position must be a safe,
nonnegative integer in milliseconds. Empty, mixed and extra fields are rejected.
200 `{progress: {positionMs, isPlayed, changedAtMs}}`; unknown episode gives
`not_found`. Normal origin checks apply. The body cannot select another user.

A position at or beyond `durationMs - min(60000, durationMs * 0.05)` counts as
played, inclusively. Saving an earlier position clears that flag. With unknown
duration only natural completion or a manual mark counts as played. Manual
true/false marks retain the position (0 on a new row). A played episode resumes
at 0; its stored position is retained. The last accepted write wins across
devices. Writes issue `podcast-progress` only to that person's sessions, after
commit. This endpoint never seeks a currently playing player; use its seek
command to start that current entry over.
Players save only after audible progress or a successful explicit seek/restart
since that occurrence owner's last capture or takeover, except natural completion
always saves played.

#### `POST /api/v1/podcast-episodes/{id}/download`

**Signed in.** Queue an episode download, or return the already queued
episode. Send no body or `{}`. 202 `{episode: Episode}`; unknown episode
gives `not_found`. Follow `podcast-episodes`, `podcasts` and `libraries`
invalidations for download status.

#### `DELETE /api/v1/podcast-episodes/{id}/download`

**Signed in.** Cancel a pending download and remove the local copy, if any,
keeping the episode in the feed with `status: "deleted"`. 204; unknown
episode gives `not_found`. Issues `podcast-episodes`, `podcasts` and
`libraries` invalidations when the status changes. Active streams of the copy
finish before its file is removed.

#### `GET /api/v1/podcast-episodes/{id}/stream`

**Signed in.** Stream the downloaded copy of an episode. Requires the
`podcast-episode-stream` feature. Takes an episode ID; song IDs give
`not_found`. Query parameters, format negotiation, byte ranges on originals,
`startMs` on transcodes, response headers and errors are the same as for
[songs](#get-apiv1songsidstream). An unknown episode gives `not_found`; one
without a downloaded copy gives 409 `episode_not_downloaded`. A stream keeps
the copy it started with when the download is replaced or deleted. Reading the
stream does not report playback or record a listen.

#### `HEAD /api/v1/podcast-episodes/{id}/stream`

**Signed in.** The same validation, negotiation and headers as GET, without a
response body.

#### `GET /api/v1/radio-stations`

**Signed in.** Page through saved internet radio stations, not catalog mixes.
Sorted by case-insensitive name, then exact name, then ID. Accepts `offset`
and `limit`. 200 `Page & {radioStations: RadioStation[]}`. Catalog cache.

```ts
type RadioStation = {
  id: string;
  name: string;
  streamUrl: string;
  homePageUrl: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  artwork: Artwork | null;
};
```

#### `GET /api/v1/radio-stations/{id}`

**Signed in.** Read a saved station. 200 `{radioStation: RadioStation}`;
unknown station gives `not_found`. Catalog cache.

#### `GET /api/v1/radio-stations/{id}/stream`

**Signed in.** Available with the `radio-stream` feature. Relays audio for a
saved station after resolving HTTP redirects and ordinary PLS/M3U playlists.
Only the entered host grants access to private addresses. The live response
preserves the upstream audio `Content-Type` (`audio/*`) and strips ICY metadata.
It sends `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and
`Accept-Ranges: none`, without a content length. Range requests are ignored.
`HEAD` resolves the same source and closes it without returning any bytes.
This route does not change household playback or report listening activity.

Opening and active relays share `radio.relayMaxPerSession` (default 2) and
`radio.relayMaxTotal` (default 8). Excess requests return `too_many_streams`
(429) without contacting the station. Disconnecting, revoking the session, or
editing or deleting the station ends the relay. Unknown station IDs return
`not_found` (404). Resolution or opening failures, including HLS and non-audio
content, return `source_unavailable` (502). There is no transcoding or retry.

#### `POST /api/v1/radio-stations`

**Signed in (either role).** Create a shared station. Send
`{name: string, streamUrl: string, homePageUrl?: string | null}`.
The name is trimmed and must be nonblank. URLs must be absolute HTTP or
HTTPS URLs; a missing home page defaults to `null`. 201
`{radioStation: RadioStation}`. Emits `radio-stations` and `libraries` (`catalog`).

#### `PATCH /api/v1/radio-stations/{id}`

**Signed in (either role).** Send
`{name?: string, streamUrl?: string, homePageUrl?: string | null}`.
Omitted fields are unchanged. `homePageUrl: null` clears the home page.
200 `{radioStation: RadioStation}`. An unknown station gives `not_found`.
Emits `radio-stations` and `libraries` (`catalog`).

#### `DELETE /api/v1/radio-stations/{id}`

**Signed in (either role).** Delete the shared station and its artwork.
No request body. 204, no response body; an unknown station gives
`not_found`. Emits `radio-stations` and `libraries` (`catalog`).

#### `PUT /api/v1/radio-stations/{id}/artwork`

**Signed in (either role).** Replace the station's artwork with raw
image bytes, not JSON or multipart. The server identifies the image from
the bytes. `radio.maxArtworkBytes` defaults to 20971520 bytes and applies
even without `Content-Length`; excess returns `too_large` (413). A
malformed, unsupported or oversized-in-pixels image returns
`invalid_image`; `radio.maxArtworkPixels` defaults to 64000000. Unknown
station gives `not_found`. 200 `{artwork: UploadedArtwork | null}`:

```ts
type UploadedArtwork = Artwork & {
  sourceHash: string;
  sourceKind: string;
  mime: string;
};
```

The uploaded source normally has `sourceKind: "radioUpload"`. Other known
source kinds are `embedded`, `albumFile`, `albumCandidate`, `artistPhoto`,
`playlist`, `podcast`, `radioStream` and `radioName`. This
write returns more descriptor fields than the browse `Artwork` shape.
Emits `radio-stations` and `libraries` (`catalog`).

#### `DELETE /api/v1/radio-stations/{id}/artwork`

**Signed in (either role).** Remove the uploaded image, revealing the
station's fallback artwork. 204, no body, even if there was no upload;
unknown station gives `not_found`. Emits `radio-stations` and `libraries`
(`catalog`) if an upload was removed.

#### `GET /api/v1/artwork/{id}`

**Signed in.** Fetch image bytes. Use the `Artwork.url` from a catalog
response. The path segment is an encoded `kind:id`, where `kind` is
`song`, `album`, `artist`, `playlist`, `podcast` or `radio` and `id` is
the entity ID. Malformed references and unknown or invisible entities give
404 `not_found`.

| Query parameter | Meaning                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `size`          | Nonnegative safe integer, default 0 (original). A positive value fits the image within a square of that side in pixels without upscaling. |
| `v`             | Optional version from the artwork URL. A stale version does not select historical bytes.                                                  |

200 image bytes with their `Content-Type`. A known entity with no image
gets a PNG placeholder, `Cache-Control: no-store`, and no ETag. Real
images and resized renditions have a strong ETag of the served bytes
and `Vary: Cookie, Authorization`. A match on `If-None-Match` gives
304 after auth and visibility checks. The current `v` makes non-fallback
renditions `private, max-age=31536000, immutable`; otherwise they are
`private, no-cache`. If resizing is unavailable, the original may be
served with revalidation instead.

#### `GET /api/v1/statistics`

**Signed in.** Read live catalog totals, optionally scoped by `libraryId`.
200 `{statistics: {songCount: number, videoCount: number, durationMs:
number, albumCount: number, artistCount: number, browseArtistCount:
number}}`. `videoCount` is included in `songCount`. `artistCount`
counts distinct credited artists; `browseArtistCount` counts album
artist groups, including reserved groups when present. These are catalog
totals, not the last scan's counters. Catalog cache.

Example for an empty library from `tests/api-catalog-statistics.test.ts`:

```json
{
  "statistics": {
    "songCount": 0,
    "videoCount": 0,
    "durationMs": 0,
    "albumCount": 0,
    "artistCount": 0,
    "browseArtistCount": 0
  }
}
```

#### `GET /api/v1/songs/{id}/stream`

**Signed in.** Stream a catalog item's audio in the client. Video IDs
return audio only; podcast episode IDs are not song IDs. The server uses
the calling session's `/api/v1/me/playback-capabilities` declaration.
Without one it tries MP3 transcoding, not arbitrary original bytes.

| Query parameter  | Meaning                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`         | `mp3`, `aac`, `opus`, or `ogg`. Forces the selected encoder, replacing the declared play/transcode and codec preferences for this request.                              |
| `maxBitRateKbps` | Integer 1-9007199254740 in kbps. Replaces the session's bitrate ceilings for this request; encoder limits still apply. Does not select a different codec by itself.     |
| `startMs`        | Nonnegative safe integer in milliseconds, default 0. Start precision is 1 second: the server rounds down to whole seconds. Seeks a transcode; original files ignore it. |
| `id3`            | `v2.3` rewrites a leading ID3v2.4 tag on a direct MP3 response without changing its audio bytes. Does not change negotiation or apply to transcodes.                    |

Unknown query keys give `unknown_field`; repeated or malformed parameters
give `invalid_field`.
Any `id3` value other than `v2.3` returns 400 `invalid_field` with
`details.field: "id3"`. When converted, `Content-Length` and byte ranges
describe the rewritten response.
An unknown ID gives `not_found`; no compatible stream or a requested
encoder that is unavailable gives 422 `incompatible_media`. Stream
preparation can fail with `internal_error`. Options do not change the
saved declaration.

200 media bytes with `Content-Type` and, when known,
`X-Content-Duration` in seconds (full source duration). Original files
support HTTP byte ranges (206 or 416) and conditional requests (including
304). `If-Range` on a ranged GET must match the strong ETag or exactly
match `Last-Modified`; otherwise the server ignores the range.
Transcodes ignore ranges, send `Accept-Ranges: none`, and do not supply
an ETag or estimated length. At or beyond a known duration a transcode
returns an empty 200 with `Content-Length: 0`. Reading the stream does
not report playback or record a listen.

Example query from `tests/api-stream.test.ts`: `?format=aac&maxBitRateKbps=64`.

#### `HEAD /api/v1/songs/{id}/stream`

**Signed in.** Run the same validation and negotiation as GET, but
return only status and headers. For originals, read file metadata and
validators; for a transcode, inspect the selected type and range support
without starting an encoder. No response body.

#### `GET /api/v1/songs/{id}/download`

**Signed in.** The `downloads` feature returns the original song file as an
attachment. No transcoding or playback report. Optional `id3=v2.3` rewrites
ID3v2.4 tags on MP3 files without changing audio; other files are unchanged.
Other `id3` values return `invalid_field` with `details.field: "id3"`.
The filename is included in `Content-Disposition`. Byte ranges, validators
and `Content-Length` describe the bytes actually sent. GET returns 200, 206,
304 or 416 as applicable. Missing songs or files return `not_found`.

#### `HEAD /api/v1/songs/{id}/download`

**Signed in.** The same song download metadata and conditional validation as
GET, without a response body. Ignores `Range`.

#### `GET /api/v1/albums/{id}/download`

**Signed in.** Download the album as an `application/zip` attachment. Uses
`id3=v2.3` on MP3 entries if requested, as for song downloads. The ZIP
contains numbered filenames in album order. A missing album returns
`not_found`. Collection ZIP downloads stream files incrementally with bounded
memory for file contents and omit `Content-Length`. A file read error ends
the transfer. ZIP downloads do not support byte ranges or validators.

#### `HEAD /api/v1/albums/{id}/download`

**Signed in.** Returns the album download's attachment headers without reading
the files or building a ZIP. No response body or `Content-Length`.

#### `GET /api/v1/artists/{id}/download`

**Signed in.** Download an artist's albums and tracks credited to that artist
as an `application/zip` attachment. Reserved artist groups contain the tracks
on their albums. Uses the same ZIP and `id3` options as album downloads.
A missing artist returns `not_found`.

#### `HEAD /api/v1/artists/{id}/download`

**Signed in.** Returns the artist download's attachment headers without reading
the files or building a ZIP. No response body or `Content-Length`.

#### `GET /api/v1/playlists/{id}/download`

**Signed in.** Download a visible playlist as an `application/zip` attachment.
Entries follow playlist order, including repeated songs. Uses the same ZIP
and `id3` options as album downloads. A missing or invisible playlist
returns `not_found`.

#### `HEAD /api/v1/playlists/{id}/download`

**Signed in.** Returns the playlist download's attachment headers without
reading the files or building a ZIP. No response body or `Content-Length`.

#### `GET /api/v1/videos`

**Signed in.** Browse catalog videos. Accepts `libraryId`, `offset`,
`limit`, `natural`, and `sort=name` (default and only sort). 200
`Page & {videos: Song[]}`; entries share the IDs of their song records.
Catalog cache.

Example from `tests/api-videos.test.ts`:

```json
{ "videos": [], "total": 0, "offset": 100, "limit": 1 }
```

#### `GET /api/v1/videos/{id}`

**Signed in.** Read an indexed video and its audio, subtitle and caption
facts. Optional `libraryId` restricts the lookup. 200
`{video: Song & {details: VideoDetails | null}}`; a missing, non-video
or out-of-scope ID gives `not_found`. Catalog cache.

```ts
type MediaTrack = {
  index: number;
  codec: string | null;
  language: string | null;
  title: string | null;
  channels: number | null;
};
type Caption = {
  key: string;
  name: string;
  format: 'srt' | 'vtt';
  stream: number | null;
};
type VideoDetails = {
  audio: MediaTrack[];
  subtitles: MediaTrack[];
  captions: Caption[];
};
```

Track indexes are demuxer stream indexes, not positions in these arrays.
Caption keys are opaque; `stream` identifies an embedded stream when
present. The descriptors do not expose file paths.

#### `GET /api/v1/videos/{id}/playback`

**Signed in.** Discover a video's playable resources. 200 `{audioTracks:
MediaTrack[], captions: (Caption & {href: string})[], hls: string}`.
`hls` is `"hls.m3u8"`; caption links request WebVTT. Resolve the links
relative to this response URL, then authenticate each request. An
unknown or non-video ID gives `not_found`. `Cache-Control: private, no-store`.

#### `GET /api/v1/videos/{id}/captions`

**Signed in.** Fetch a video caption by its exact `key` from discovery.
`key` is required and nonempty; `format` is `vtt` (default) or `srt`.
200 UTF-8 text, `text/vtt; charset=utf-8` or
`application/x-subrip; charset=utf-8`, respectively. Missing, repeated
or invalid parameters give `invalid_field`; an unknown video, unknown
key for that video or unavailable caption gives `not_found`.
`Cache-Control: no-store`.

#### `GET /api/v1/videos/{id}/hls.m3u8`

**Signed in.** Get an HLS version 3 playlist for a video. Compatible
sources may be remuxed when no rendition is requested. Video HLS does
not use the session audio declaration.

| Query parameter | Meaning                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bitRateKbps`   | Positive safe integer video kbps, optionally suffixed with exact dimensions as `kbps@WIDTHxHEIGHT`. Repeat for a master playlist. Omit for the server-selected rendition.                 |
| `size`          | Exact `WIDTHxHEIGHT`, as an alternative to attaching dimensions to a bitrate. Both dimensions must be even safe integers of at least 2 and no larger than the source or the server limit. |
| `audioTrack`    | Nonnegative safe integer demuxer stream index from the video audio facts. Omit for the server's default selection. The selected audio is multiplexed into each rendition.                 |

Unknown query keys give `unknown_field`. Repeated parameters (other than
master `bitRateKbps`), unknown audio tracks, conflicting dimensions and requests
outside admission limits give `invalid_field`. Settings `media.hls.maxRenditions`,
`media.hls.maxDimension` and `media.hls.maxKbps` default to 8, 4096
and 100000 respectively. Unknown and non-video IDs give `not_found`;
media preparation failure can give `internal_error`.

200 `application/vnd.apple.mpegurl`, `Cache-Control: no-store`. A master
playlist links to individual media playlists. The first media playlist is
fixed `VOD`, with a constant target duration, every segment and
`#EXT-X-ENDLIST`. The server uses estimated bandwidth until it has measured
output. If the timing cannot be planned reliably, the first playlist waits
for the muxer to finish. Resolve child links relative to their containing
playlist; each child needs its own authentication. Links do not contain
credentials.

Example query from `tests/api-hls.test.ts`:
`?bitRateKbps=100@160x90&bitRateKbps=400@320x180`.

#### `GET /api/v1/videos/{id}/hls/segments/{index}.ts`

**Signed in.** Fetch a zero-based segment by nonnegative safe integer
index. Follow the segment URL from the media playlist, keeping its
rendition query (`bitRateKbps`, `size`, `audioTrack` as above) and its
opaque `layout` query parameter. No query parameter may be repeated.
If the published layout changes, a segment URL from the old layout gives
404 `not_found`; fetch the playlist again to get current URLs. Direct
requests without `layout` use the current layout. A listed segment that is
still being prepared waits for the shared producer for up to 30 seconds.
A disconnect cancels that request's wait. 200 `video/MP2T` bytes,
`Cache-Control: no-store`. Invalid rendition parameters or a malformed
`layout` give `invalid_field`; malformed or out-of-range indexes and
unknown videos give `not_found`. Media preparation failure or timeout can
give `internal_error`.

### Players and speakers

Successful live player controls, volume, speaker membership and linking answers
mean that the change is published, not that its save has been attempted or
completed. Whole changes save in order. Those of players which have to wait are
saved together, and only the last state counts. A new name is saved by itself.
A failed save is retained and retried, and `/_/health` reports the failure until
it is saved. Configuration operations keep their existing save and refusal
behavior.

Pause, Stop and membership-induced pauses finish adopting the native source
cutoff before answering. Player detail reads join the same position receipt;
they never wait for its disk save or the speaker's FLUSH reply.

Players and their queues are shared by the household, unlike the account's
saved client queue (`/api/v1/me/queue`). Malformed or unknown player IDs
return `not_found`. See [Events](#events) for how
to follow these resources; playback writes can also invalidate `now-playing`
when they change the current item, clock or commander.

```ts
type PlaybackState = 'starting' | 'playing' | 'paused' | 'stopped';
type PlayerSummary = {
  id: string;
  name: string;
  isDefault: boolean;
  state: PlaybackState;
};
type PlayerSpeaker = { id: string; name: string; isLinked: boolean };
type PlayerDetails = PlayerSummary & {
  queueVersion: number;
  repeat: 'off' | 'all' | 'single';
  isConsumeEnabled: boolean;
  isShuffleEnabled: boolean;
  shuffleMethod: 'melofon' | 'preshuffle' | 'random';
  crossfadeMs: number;
  volume: number;
  positionMs: number;
  positionAtMs: number;
  durationMs: number;
  capabilities: { isLive: boolean; isSeekable: boolean };
  current: (Omit<ServerNowPlaying, 'state'> & { entryId: string }) | null;
  speakers: PlayerSpeaker[];
};
```

`ServerNowPlaying` is defined under the household now-playing read below.
Playback state is on the player, not repeated inside `current`. `durationMs`
is 0 when unknown or there is no current occurrence. A stopped player can
retain a current occurrence and its resume position. `positionAtMs` is the
Unix millisecond instant when `positionMs` was true. For a paused or stopped
player it is the response time; while playing it is the core sample time
(the last observed progress for a player with a sink). `isShuffleEnabled` is the player's
saved on/off flag (default `false`). `shuffleMethod` is the effective server-wide
method, readable by every signed-in user even when shuffle is off. It is
read-only here; admins change it in [Settings](#settings).

#### `GET /api/v1/players`

**Signed in.** List household players. 200 `Page & {players: PlayerSummary[]}`;
`Cache-Control: private, no-store`.

Example from `tests/api-players.test.ts`:

```json
{
  "players": [
    { "id": "1", "name": "Home", "isDefault": true, "state": "stopped" }
  ],
  "offset": 0,
  "limit": 1,
  "total": 1
}
```

#### `POST /api/v1/players`

**Signed in.** Create a player. JSON `{name: string}`; names are trimmed,
must be nonblank (`invalid_name`), and must be unique case-insensitively
(`name_conflict`). 201 `{player: PlayerSummary}`, `Cache-Control: private, no-store`.
The new player is not the default. Emits `players` (`list`).

#### `GET /api/v1/players/{id}`

**Signed in.** Read playback state, the current occurrence and speaker
membership. 200 `{player: PlayerDetails}`, `Cache-Control: private, no-store`.

#### `PATCH /api/v1/players/{id}`

**Signed in.** Change the name or saved playback modes. Send at least one
of these JSON fields; omitted fields are unchanged.

| Field              | Type                           | Meaning                                                                                                    |
| ------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `name`             | string                         | Same validation and errors as create (excluding this player from the uniqueness check).                    |
| `repeat`           | `"off"`, `"all"` or `"single"` | Repeat nothing, the queue, or the current item on natural advancement.                                     |
| `isConsumeEnabled` | boolean                        | Remove completed occurrences on natural advancement.                                                       |
| `isShuffleEnabled` | boolean                        | Turn shuffle on or off for this player without interrupting the current item.                              |
| `crossfadeMs`      | integer 0-13000                | Saved crossfade duration, default 0 (disabled); applies to eligible natural transitions, not manual skips. |

200 `{player: PlayerDetails}`, `Cache-Control: private, no-store`. An empty
PATCH, invalid mode or out-of-range crossfade returns `invalid_field`.
The whole patch is validated before any field changes. All supplied fields
take effect together and are saved in one batch. If a concurrent command
supersedes a patch that includes `isShuffleEnabled`, it returns `playback_cancelled`
and none of its fields change.

Notifications reflect the complete patch. Renaming emits `players` (`list`)
and `now-playing`. Mode writes emit `players` (`options`) once, including a
successful `isShuffleEnabled` write that repeats the current value. Shuffle also emits
`queue` if the queue version changes, and can emit `now-playing` if the playing
row's commander changes. A crossfade write also emits `players` (`state`).

#### `POST /api/v1/players/{id}/default`

**Signed in.** Make this the one household default player. No body or JSON `{}`.
204, no body. Emits `players` (`list`, `state`, `options`, `volume`) and `queue`
with the new default's ID; refetch the list to see the previous default
lose its flag.

#### `DELETE /api/v1/players/{id}`

**Signed in.** Delete a player and release its speakers. No body. The
last player and the default player cannot be deleted (`last_player`,
`default_player`). 204, no body. Emits `players` (`list`), `speakers` and
`now-playing`.

The transport commands below return 204 with no body. Read player detail
after a command; success does not imply the state changed. Commands that
need to activate playback can return `no_target`, `target_unavailable`
or `playback_cancelled`.

#### `POST /api/v1/players/{id}/play`

**Signed in.** No body or JSON `{}`. Resume at the bookmark or start at the first
queue item. An empty queue does not start playback. Emits `players` (`state`).

With `queue-play-entry` advertised, JSON `{entryId: string}` plays that queue
entry from its beginning, whether the player was playing, paused or stopped,
also if the entry is already current. With `podcast-progress`, a new episode
selection starts at the caller's saved place instead (0 for no place or a played
episode). This includes a known caller explicitly choosing the current episode
when they are not its owner: ownership transfers, and the previous owner's place
is saved only if playback moved. Choosing one's own current entry or choosing it
as an unknown caller still restarts at 0. Ordinary controls do not take over
another person's occurrence. The queue order does not change. With
`melofon` and `random` shuffle, `previous` returns to the entry that was
current; otherwise it follows the queue order as always. With `random` the entry
is also taken out of the picks already drawn, unless the queue has fewer than
three entries.
The ID names the entry wherever other clients have moved it, so there is no
`expectedVersion`. A malformed ID gives `not_found`, an entry that is not in
this queue (any more) `missing_entry`. A refused start changes nothing.
A station that no longer exists is skipped, as with `next`.

#### `POST /api/v1/players/{id}/pause`

**Signed in.** No body or JSON `{}`. Pause, keeping the current item and position.
Emits `players` (`state`).

#### `POST /api/v1/players/{id}/stop`

**Signed in.** No body or JSON `{}`. Release playback while keeping the bookmark
and speaker membership. With a retained current item the player reports `"stopped"`,
so the next play can resume it. Emits `players` (`state`).

#### `POST /api/v1/players/{id}/next`

**Signed in.** No body or JSON `{}`. Advance. Emits `players` (`state`).

- Shuffle off or `preshuffle`: play the next occurrence in queue order
  (the first if none is current). Stop at the end, even with repeat on.
- `melofon`: advance in the same way, but at the end with repeat `all`,
  start a newly shuffled round instead of stopping.
- `random`: play the next random pick. There is no end as long as the queue
  is nonempty, regardless of repeat mode.

#### `POST /api/v1/players/{id}/previous`

**Signed in.** No body or JSON `{}`. Go back and play from the start of the selected
occurrence. Emits `players` (`state`).

- Shuffle off or `preshuffle`: play the preceding occurrence in queue order,
  or the first if there is no preceding occurrence.
- `melofon` follows the current round's playback history; `random` follows
  its random pick history. If there is no earlier visit, restart the current
  occurrence (or start the first if none is current).

#### `POST /api/v1/players/{id}/restart`

**Signed in.** No body or JSON `{}`. Return the current occurrence to its start,
preserving pause. No current item is a no-op. Emits `players` (`state`) on restart.

#### `POST /api/v1/players/{id}/seek`

**Signed in.** Seek in the current item, or the first item if none is
current. Send exactly one of `positionMs` (nonnegative safe integer,
absolute) and `seekMs` (signed safe integer, relative). The resulting
position is clamped to the item bounds and the seek starts playback.
An empty queue or non-seekable source is a no-op. Emits `players` (`state`) on seek.

Examples from `tests/api-players.test.ts`:

```json
{ "positionMs": 100 }
```

```json
{ "seekMs": -50 }
```

#### `PUT /api/v1/players/{id}/volume`

**Signed in.** Set the saved player level. JSON `{volume: number}` with
an integer from 0 to 100. Linked members move by the same delta with
clipping; player zero sets all linked members to zero. Unlinked levels
stay unchanged. 200 `{player: PlayerDetails}`. Emits `players` (`volume`)
and may emit `speakers` for changed speaker levels.

#### `PUT /api/v1/players/{id}/speakers/{speakerId}`

**Signed in.** Attach an existing speaker. Membership is exclusive; a speaker
can transfer from another player. With the `speaker-transfer-precondition`
feature, send JSON `{"expectedOwner": "<playerId>"}` to transfer only from that
player, or `{"expectedOwner": null}` to attach only if unassigned. The owner
is checked atomically with the membership change. A mismatch returns
`speaker_owner_conflict` with `details.owner` (player ID or null), without
changing membership. No body or JSON `{}` still attaches unconditionally.
A new member is linked and keeps its existing volume. 200
`{speaker: PlayerSpeaker}`.
Unknown speaker gives `not_found`; unavailable membership gives
`speaker_busy`. Invalidates
`speakers` and may change the affected players' state and `now-playing`.

#### `PATCH /api/v1/players/{id}/speakers/{speakerId}`

**Signed in.** Set whether a member follows its player's volume changes.
JSON `{isLinked: boolean}`. Does not change the speaker's current volume.
An unknown speaker or one not on this player gives `not_found`. 200
`{speaker: PlayerSpeaker}`. Emits `speakers`.

#### `DELETE /api/v1/players/{id}/speakers/{speakerId}`

**Signed in.** Detach a speaker from this player without forgetting its
configuration. No body. A known speaker that is not a member is not
detached from another player. Unknown speaker gives `not_found`;
unavailable membership gives `speaker_busy`. 204, no body. Invalidates
`speakers` and may change player state and `now-playing`.

Player queue reads use these item shapes. The reference is the leaf
identity after expansion, not the collection used to add it. A `url`
reference contains the original submitted URL; neither the resolved
stream URL nor private source paths are returned.
Song artwork follows the same URL and version rules as catalog `Song.artwork`.

```ts
type PlaybackMedia =
  | {
    kind: 'song';
    song: {
      id: string;
      title: string | null;
      label: string;
      albumId: string | null;
      albumName: string | null;
      albumLabel: string | null;
      artistId: string | null;
      artistName: string | null;
      artistLabel: string;
      durationMs: number | null;
      isVideo: boolean;
      streamUrl: string;
      hlsUrl: string | null;
      artwork: Artwork | null;
    };
  }
  | {
    kind: 'episode'; // requires queue-episodes
    episode: {
      id: string;
      title: string | null;
      podcastId: string;
      podcastTitle: string | null;
      durationMs: number | null;
      artwork: Artwork | null;
    };
  }
  | {
    kind: 'station' | 'url';
    media: {
      title: string | null;
      artistName: string | null;
      durationMs: number | null;
      mode: 'live' | 'finite' | 'unknown';
      isSeekable: boolean;
      streamTitle: string | null;
    };
  };
type QueueItem = PlaybackMedia & {
  entryId: string;
  position: number;
  reference: { kind: 'song' | 'station' | 'episode'; id: string } | {
    kind: 'url';
    url: string;
  };
};
```

#### `GET /api/v1/players/{id}/queue`

**Signed in.** Read a page of one player's current queue snapshot.

| Query    | Type                     | Meaning                                                                                                                                                                                          |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `view`   | `"upNext"` or `"all"`    | Default `"upNext"`, beginning with the current item or the queue head if none. `"all"` begins at the head.                                                                                       |
| `offset` | nonnegative safe integer | Default 0; relative to the chosen view.                                                                                                                                                          |
| `limit`  | positive safe integer    | Default 50. An explicit value above the configured maximum (default 500) returns 400 `invalid_field` rather than being capped. See `melofon.queuePageRecords` and `melofon.queueMaxPageRecords`. |

200 with `Cache-Control: private, no-store`:

```ts
type QueuePage = {
  version: number;
  currentEntryId: string | null;
  startIndex: number;
  total: number;
  view: 'upNext' | 'all';
  offset: number;
  limit: number;
  items: QueueItem[];
};
```

`startIndex` is the view's first whole-queue index; `total` counts all
items in the view before paging. Item positions count from the queue
head. Out-of-range offsets return an empty page. Duplicate query keys and
invalid values give `invalid_field`; unknown keys give `unknown_field`. Discard accumulated
pages when `version` changes, or when `currentEntryId` changes while
paging `upNext`. Navigation can change the current occurrence without
changing the version; edits and media fact changes can change it.

With `melofon` or `preshuffle`, the list is the play order: turning shuffle
on reorders entries after the current one (or the whole queue if none),
and a manual move changes that order. `melofon` tries to spread artists
and albums. Turning it off resumes in original order after the current
entry, skips already played entries and puts any remaining earlier entries
at the end. `preshuffle` leaves its order in place when switched off.
With `random`, the list shows the queue, not the sequence of random picks.

#### `POST /api/v1/players/{id}/queue/items`

**Signed in.** Expand references in supplied order, retaining duplicates,
and insert the resulting occurrences using the requested placement.

| Field             | Type                                                                       | Meaning                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `references`      | nonempty array of references                                               | See below; all references are resolved before committing the batch.                                                                                                                                   |
| `where`           | `"end"`, `"next"`, `"mix"`, `{position: number}` or `{afterEntry: string}` | Defaults to `"end"`. `"next"` inserts after current or at index 0 if none. A position is a nonnegative safe integer clamped to the end. `afterEntry` inserts after that queue occurrence's `entryId`. |
| `clear`           | boolean                                                                    | Defaults to false. When true, clear the destination queue first; placement is then in an empty queue.                                                                                                 |
| `startPlaying`    | boolean                                                                    | Defaults to false. When true, start at the first added occurrence. Otherwise an insertion without clear preserves the current playback.                                                               |
| `expectedVersion` | nonnegative safe integer                                                   | Optional destination queue version. A mismatch at the time of the edit returns 409 `queue_conflict` with the current `details.version`.                                                               |

`"mix"` inserts the batch among entries after the current one (or anywhere
if there is no current item), preserving the relative order of existing
entries. It uses Melofon's mix when shuffle is off; with `random` shuffle
it appends instead. `"end"` reshuffles the upcoming entries and the batch
together if `playback.reshuffleOnAdd` applies. Otherwise it appends,
reordering only the batch with `melofon` shuffle on. Explicit positions
and `"next"` do not trigger a reshuffle on add; neither does `afterEntry`.
If the entry is not in the destination queue (including with `clear: true`),
`afterEntry` returns 404 `not_found` with `details: {field: "where.afterEntry", entryId: string}`.

| Reference object                                    | Expansion                                                                                                               |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `{kind: "song", id: string}`                        | One song.                                                                                                               |
| `{kind: "album", id: string}`                       | The album's songs in track order.                                                                                       |
| `{kind: "artist", id: string}`                      | The artist's albums in catalog order, then each album's songs.                                                          |
| `{kind: "playlist", id: string}`                    | The visible playlist's songs in playlist order; visibility is that of the caller.                                       |
| `{kind: "folder", libraryId: string, path: string}` | Recursively expand a canonical library-relative folder path (`""` for the root); songs before subfolders at each level. |
| `{kind: "station", id: string}`                     | One radio station.                                                                                                      |
| `{kind: "url", url: string}`                        | One absolute HTTP(S) URL without user info.                                                                             |
| `{kind: "episode", id: string}`                     | One downloaded podcast episode. Requires the `queue-episodes` feature.                                                  |

201 `{version: number, count: number, items: QueueItem[]}` with
`Cache-Control: private, no-store`; only the added occurrences are returned, in
expansion order. Use each item's `position` for its index in the queue.
An invalid `where` or `expectedVersion` gives `invalid_field`.
Extra fields in a reference give `unknown_field`; unavailable media or
invisible playlists give `missing_reference`, malformed or unsupported
URLs `invalid_reference`. An episode without a downloaded copy gives 409
`episode_not_downloaded`, and nothing is added.
Capacity errors give `queue_limit` (checked against the replacement
size for `clear`). A requested start can fail with `no_target`,
`target_unavailable` or `playback_cancelled`. A refused `startPlaying`
leaves the queue unchanged, even with `clear: true`. Emits `queue`, and `players` (`state`)
when clearing or starting. Can also emit `now-playing` if household
playback or its commander changes.

Folder reference from `tests/api-players.test.ts` (substitute the library ID):

```json
{
  "references": [
    {
      "kind": "folder",
      "libraryId": "<libraryId>",
      "path": "Fixture Artist/Fixture Album"
    }
  ]
}
```

Use the occurrence's `{entryId}` to edit it. A malformed ID gives
`not_found`; a valid ID absent from
this queue gives `missing_entry`. Optional `expectedVersion` is a
nonnegative safe integer, as described in [Conventions](#conventions).

#### `PATCH /api/v1/players/{id}/queue/items/{entryId}`

**Signed in.** Move an occurrence. Send exactly one of `position` or `where`:

- `{position: number, expectedVersion?: number, expectedCurrentEntryId?: string | null}`.
  `position` is the final zero-based index, a nonnegative safe integer
  clamped to the end. When the server advertises `queue-move-relative`,
  `expectedCurrentEntryId` can be the observed `currentEntryId` from the
  queue page, including `null` for no current entry. Playback can advance
  without changing `version`. If either supplied precondition fails, the
  move changes nothing and returns 409 `queue_conflict` with
  `details.version` and, when `expectedCurrentEntryId` was supplied,
  `details.currentEntryId` (string or null).
- `{where: "next", expectedVersion?: number}` requires `queue-move-relative`.
  Insert immediately after the current occurrence at the time of the move,
  or at the head if none is current. `expectedVersion` is not needed to
  move next. If the entry to move is itself current, its order is unchanged.
  In random shuffle, this changes queue order, not the draw order.

The check and move are atomic. The ID, current item and playback position are
preserved. 200 `{entry: QueueItem}` includes the final position. Emits `queue`.

#### `DELETE /api/v1/players/{id}/queue/items/{entryId}`

**Signed in.** Remove an occurrence. No body; optional query
`expectedVersion`. If removing the current item, select its successor
preserving play or pause, or stop at the end without wrapping. Resuming
play with the successor can fail with the playback start errors above.
204, no body. Emits `queue` and, when removing current, `players` (`state`).

When the server advertises `queue-remove-guarded`, the query
`expectedCurrentEntryId` can be the observed `currentEntryId` from the queue
page, or the word `null` for no current entry. Playback can advance without
changing `version`, so without it an entry that has just started can be
removed while it plays. If either supplied precondition fails, nothing is
removed and the answer is the same 409 `queue_conflict` as for a move, with
`details.version` and, when `expectedCurrentEntryId` was supplied,
`details.currentEntryId` (string or null).

#### `DELETE /api/v1/players/{id}/queue`

**Signed in.** Clear the queue and stop playback, dropping the bookmark.
No body; optional query `expectedVersion`. 204, no body. Emits `queue`
and `players` (`state`).

With `queue-play-entry` advertised, the query `after=current` removes only the
entries after the current one, which stays playing, paused or stopped at its
position. These are the entries `GET .../queue` lists after the current one with
the default `view=upNext`. Emits `queue`. Without a current entry the whole
queue is still to come, so it is cleared as without `after`. Any other value
gives `invalid_field`.

With `random` shuffle, entries that stand before the current one stay in the
queue and can still be drawn, also if they were not played yet; with no other
entry left the current one repeats. With repeat `all`, playback goes on with the
entries that stay.

If the next song was already sent to an AirPlay speaker, in the last seconds of
the current one, it is withdrawn and the current song sent again from its
position. That can be heard as a silence of about 2.5 seconds.

Both copy commands below snapshot the whole queue on source `{id}` and
leave the source's queue and playback alone. JSON `targetPlayerId` is a
required opaque string. `expectedVersion`, if provided, checks
the **destination** queue. `startPlaying` is an optional boolean defaulting
to false. The copy uses new occurrence IDs, not the source IDs. Both
return 204 with no body. Unknown player gives `not_found`, self-copy
`same_player`, oversize `queue_limit`, stale destination `queue_conflict`.
A copy that must start playback can also fail with the start errors above.

#### `POST /api/v1/players/{id}/queue/copy/add`

**Signed in.** JSON `{targetPlayerId: string, where?: QueueDestination,
startPlaying?: boolean, expectedVersion?: number}`, where `QueueDestination`
is `"end"` (default), `"next"` (after current, or at the head if none) or
`{position: number}` (a nonnegative safe integer clamped to the end).
Copy preserves the batch order without reshuffling. `"mix"` is not allowed
(`invalid_field`). Keep destination playback and modes unless asked to
start at the first added item. An empty source adds nothing. Emits `queue`
and, for a start request, `players` (`state`) on the destination.

#### `POST /api/v1/players/{id}/queue/copy/replace`

**Signed in.** JSON `{targetPlayerId: string, startPlaying?: boolean,
expectedVersion?: number}`. Replace the destination queue, current
occurrence, position, repeat and consume. Do not copy volume, crossfade,
shuffle or speaker membership. If the destination was playing, it keeps
playing; `startPlaying: true` also starts it. Start at the copied bookmark,
or at the first item if none. Otherwise pause at the copied bookmark or
stop if it is absent. An empty source clears and stops the destination.
Emits `queue` and `players` (`state`, `options`) on the destination.

#### `GET /api/v1/now-playing`

**Signed in.** Read household playback, not just the caller's devices.
200 `Page & {nowPlaying: (ServerNowPlaying | AppNowPlaying)[], observedAtMs: number}`,
`Cache-Control: private, no-store`.

```ts
type NowPlayingClock = {
  positionMs: number | null;
  positionAtMs: number;
  startedAtMs: number | null;
  reportedAtMs: number;
  state: PlaybackState;
  playbackRate: number;
};
type ServerNowPlaying = PlaybackMedia & NowPlayingClock & {
  playbackSource: 'server';
  label: string;
  playerId: string;
  playerName: string;
  commander: UserRef | null;
  speakers: { id: string; name: string }[];
};
type AppNowPlaying = PlaybackMedia & NowPlayingClock & {
  playbackSource: 'app';
  user: UserRef;
  client: string;
  appPlayerId: string;
};
```

`playbackSource` distinguishes server players from apps; `kind` identifies the media.
Server rows describe household players with current items, including stopped
players with a bookmark; `commander`
identifies the last attributed user when known. App rows use the client label
(session device name for a native report), not a session ID. `appPlayerId`
is the household view's app identity, not a player control ID.
`observedAtMs` is the response time, not a playback anchor. Animate from
each row's `positionAtMs`, not `startedAtMs` or `reportedAtMs`, using
`playbackRate` while playing (0 is possible on server rows). App positions
are projected to their sample time; paused and stopped rows use response
time. Refetch on `now-playing`; paused and starting app rows do not advance locally.

#### `POST /api/v1/me/playback`

**Signed in.** Report local playback for the calling session, separate
from server player control and from fetching media. Send JSON:

| Field          | Type                                                           | Meaning                                                             |
| -------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| `songId`       | nonblank string, required                                      | Catalog song being played.                                          |
| `run`          | positive safe integer, required                                | Increase for each new playback run in this session.                 |
| `sequence`     | nonnegative safe integer, required                             | Increase for each report in the same run. A new run can begin at 0. |
| `state`        | `"starting"`, `"playing"`, `"paused"` or `"stopped"`, required | `"stopped"` ends the active run and removes its row.                |
| `positionMs`   | nonnegative safe integer, required                             | Observed position, in milliseconds.                                 |
| `playbackRate` | finite number greater than 0                                   | Default 1.                                                          |
| `recordListen` | boolean                                                        | Default true. Set false on stop to prevent recording that listen.   |

200 `{"accepted":true}`. Emits `now-playing` to all signed-in users.
Unknown song returns `not_found`; a previously scanned song hidden from the catalog is accepted when this login/run retains its length or the reported position is at least 240 seconds, otherwise it still returns 404 `not_found`.
An older run, duplicate or out-of-order
sequence, song change within a run, or report for a stopped or expired
run returns `playback_conflict`. Stop requires a matching active run;
use a larger `run` to resume reporting after expiry or to change songs.
Playback identity and attribution come from authentication, not JSON.
An accepted stop can record a listen once if eligible. Playing/starting
rows expire after projected end plus `playback.sessionGraceMinutes`;
paused rows expire after `playback.pausedSessionMinutes` since the last
report (both default 30 minutes). Revocation clears the session's row;
expiry does not record a listen.

Example from `tests/api-playback-report.test.ts` (substitute the song ID):

```json
{
  "songId": "<songId>",
  "run": 1,
  "sequence": 0,
  "state": "starting",
  "positionMs": 0
}
```

The standalone speaker routes manage household speaker configuration and
status. Use the player speaker routes above to change membership. For
these routes, `{id}` is the opaque speaker ID, not the player ID.
Unknown speakers normally return `not_found`, as do ignored speakers
except where noted. Speaker snapshots never contain passwords, PINs or
pairing keys. Refetch them on `speakers` invalidations.

```ts
type ConnectionStrategy = 'melofon' | 'owntone' | 'audiostation';
type SpeakerError = { code: string; message: string };
type SpeakerPairing = {
  state:
    | 'preparing'
    | 'awaitingPin'
    | 'pairing'
    | 'complete'
    | 'failed'
    | 'cancelled';
  isSaved: boolean;
  error: SpeakerError | null;
};
type Speaker = {
  id: string;
  name: string;
  protocol: string;
  address: string | null;
  port: number | null;
  model: string | null;
  isSelected: boolean;
  playerId: string | null;
  isLinked: boolean;
  volume: number;
  isAdopted: boolean;
  isDiscovered: boolean;
  isIgnored: boolean;
  abilities: {
    isVolumeSupported: boolean;
    isSeekSupported: boolean;
    isPinSupported: boolean;
    isPasswordSupported: boolean;
    formats: string[];
  } | null;
  state: {
    preparation: {
      state: 'unresolved' | 'preparing' | 'ready' | 'failed';
      targetRevision: number;
      source: string | null;
      expiresAtMs: number | null;
      error: SpeakerError | null;
    };
    connection: 'disconnected' | 'connecting' | 'connected' | 'failed';
    error: SpeakerError | null;
  };
  airplay: {
    connectionStrategy: ConnectionStrategy;
    authentication: 'none' | 'passwordRequired' | 'pinRequired';
    pairing: SpeakerPairing | null;
  } | null;
};
type SpeakerIgnoreMarker = {
  id: string;
  isIgnored: true;
  isAdopted: false;
  isDiscovered: false;
};
type SpeakerEntry = Speaker | SpeakerIgnoreMarker;
```

`protocol` is an open enum: today `airplay` is known, but clients must
accept other strings on read and treat them as unknown protocols.
`isAdopted` means saved configuration; `isDiscovered` means currently
observed by discovery. `playerId: null` means no player owns the speaker.
Selection, preparation and connection are independent: a selected speaker
can be offline, and `ready` does not imply connection or sound. `expiresAtMs`
is a Unix timestamp in milliseconds; `abilities` is `null` without fresh,
supported receiver facts. AirPlay `formats` describes the bridge input
(`"pcm"`), and `abilities.isPasswordSupported` describes the receiver's requirement,
not whether a password is stored. Errors nested in `state` are diagnostics,
not HTTP errors. `airplay` is `null` for other protocols. For AirPlay, explicit
PIN pairing and playback challenges without advertised password protection are
reported as `pinRequired`; playback challenges on receivers advertising password
protection are reported as `passwordRequired`. `none` means no pending challenge.

#### `GET /api/v1/speakers`

**Signed in.** List registered speakers. Optional `includeIgnored` is
`true` or `false` (default `false`); any other value gives `invalid_field`.
With `true`, include ignored speakers as full rows when present and as
identity-only markers otherwise. 200 `Page & {speakers: SpeakerEntry[]}` with
`Cache-Control: private, no-store`. Reads do not refresh discovery or start a
connection.

Example from `tests/speaker-management.test.ts` (substitute the speaker ID):

```json
{
  "speakers": [
    {
      "id": "<speakerId>",
      "isIgnored": true,
      "isAdopted": false,
      "isDiscovered": false
    }
  ],
  "offset": 0,
  "limit": 1,
  "total": 1
}
```

#### `GET /api/v1/speakers/{id}`

**Signed in.** Read one speaker. Same `includeIgnored` query as the list.
200 `{speaker: SpeakerEntry}`, `Cache-Control: private, no-store`; a missing or
hidden speaker gives `not_found`.

#### `POST /api/v1/speakers`

**Signed in.** Register and adopt a speaker by address. Send JSON:

| Field                | Type                  | Meaning                                                                                                                       |
| -------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `protocol`           | `"airplay"`, required | Exact spelling. Noncanonical spellings of `airplay` give `invalid_field`; unsupported protocols give `unsupported_protocol`.  |
| `address`            | string, required      | IPv4 address or DNS hostname, not a URL. Trimmed, lowercased and stripped of a trailing dot.                                  |
| `port`               | integer 1-65535       | Optional endpoint port. Omit when unknown; a matching registered speaker can supply its port.                                 |
| `name`               | string                | Optional nonblank label, trimmed. Existing names are kept if omitted; a new address starts with the hostname as its fallback. |
| `connectionStrategy` | `ConnectionStrategy`  | Defaults to the existing strategy for a known speaker, or `airplay.connectionStrategy.default` (`"melofon"`) for a new one.   |

201 `{speaker: Speaker}`, `Cache-Control: private, no-store`. The command may
return an existing receiver ID and can replace an ignore marker. A newly
registered speaker is not selected. An offline speaker can be saved; check
`state.preparation` before offering playback. An invalid or unsupported
receiver profile can give `not_found` for an unadopted endpoint, as can a
superseded lookup. An in-progress ignore can give `speaker_busy`; a save
failure gives `persistence_failed` or a credential error. Emits `speakers`.

Example from `tests/speaker-management.test.ts`:

```json
{ "protocol": "airplay", "address": "192.0.2.20" }
```

#### `PATCH /api/v1/speakers/{id}`

**Signed in.** Set the transport policy. JSON `{connectionStrategy:
ConnectionStrategy}`; the field is required. `"melofon"` releases on
pause/stop and replaces the connection on seek or track changes;
`"owntone"` can hold an idle connection briefly and flush/reuse it at a
seek or track change (idle hold is at most 10 seconds). `"audiostation"`
currently uses the conservative
Melofon policy. Temporary edits do not adopt the speaker. Other fields,
including `name`, `volume` and `isSelected`, are not accepted. 200
`{speaker: Speaker}`, `Cache-Control: private, no-store`. Saving an adopted edit
can fail with `persistence_failed`. Emits `speakers`.

Example from `tests/speaker-management.test.ts`:

```json
{ "connectionStrategy": "owntone" }
```

#### `POST /api/v1/speakers/{id}/adopt`

**Signed in.** No body or JSON `{}`. Save the speaker's configuration and any
temporary credentials without changing membership. Repeatable for an
already adopted speaker. Can replace an ignore marker if the actual
speaker row is available; a marker alone gives `not_found`. 200
`{speaker: Speaker}`, `Cache-Control: private, no-store`. A concurrent ignore can
give `speaker_busy`; saving can give `persistence_failed` or a credential
error. Emits `speakers`.

#### `DELETE /api/v1/speakers/{id}`

**Signed in.** Forget an adopted speaker, remove its membership and
delete both saved credential kinds. No body. An unadopted speaker gives
`not_adopted`; use ignore to hide it instead. 204, no body, acknowledges
removal from the live registry; a failed durable delete can retry in the
background. `persistence_failed` is possible if the deletion cannot be
accepted. Future discovery can list the speaker again as unadopted.
Emits `speakers`; losing a member can also change player state and
`now-playing`.

#### `POST /api/v1/speakers/{id}/ignore`

**Signed in.** No body or JSON `{}`. Hide an unadopted, unassigned speaker. A
member of any player gives `speaker_in_use`, even if paused or stopped;
an adopted or currently adopting speaker gives `already_adopted`. Only
an identity marker is saved. Repeating ignore succeeds without adding
another marker. 200 `{speaker: SpeakerEntry}`, `Cache-Control: private, no-store`.
Save failure gives `persistence_failed`. Emits `speakers` on change.

#### `DELETE /api/v1/speakers/{id}/ignore`

**Signed in.** Remove the ignore marker, including while the receiver is
offline. No body. Fresh observations are visible again; this does not
adopt or select the speaker. 204, no body. No marker gives `not_found`;
save failure gives `persistence_failed`. Emits `speakers`.

#### `PUT /api/v1/speakers/{id}/volume`

**Signed in.** Set only this speaker's volume. JSON `{volume: number}`,
an integer 0-100. Does not move the player slider or other speakers,
even when linked. Temporary speakers stay temporary. 200 `{speaker: Speaker}`;
acknowledges the live preference, with independent save retries for an
adopted speaker. Emits `speakers` and `players` (`volume`, with its player ID when
assigned).

Example from `tests/api-players.test.ts`:

```json
{ "volume": 22 }
```

#### `POST /api/v1/speakers/{id}/retry`

**Signed in.** No body or JSON `{}`. Refresh AirPlay preparation. Renews the
bounded retry budget only for this speaker's current failed playback
demand; does not undo Pause or Stop, change membership, or adopt the
speaker. 200 `{speaker: Speaker}`, `Cache-Control: private, no-store`. This is a
snapshot, not a promise of successful preparation or connection. Other
protocols give `unsupported_protocol`; active pairing can give
`speaker_busy`. Emits `speakers` as state changes.

Password changes can retire a current connection and retry an existing
play intent, but do not start paused or stopped players. For unadopted
speakers the credentials are temporary; adopted passwords and pairing
keys are stored encrypted. Storage and credential errors are listed
under [Errors](#errors).

#### `PUT /api/v1/speakers/{id}/password`

**Signed in.** Set or replace an AirPlay receiver password. JSON
`{password: string}`, at most 4096 UTF-8 bytes and no NUL. An empty string
sets an empty password; it does not clear it. Core rejects extra body keys
with `unknown_field` and missing or invalid passwords with `invalid_field`.
200 `{"password":{"isSet":true}}`, `Cache-Control: private, no-store`;
this confirms storage, not receiver acceptance.
Other protocols give `unsupported_protocol`. A concurrent loss of speaker
control can give `speaker_busy`. Invalidates `speakers` as state changes.

Example from `tests/speaker-password.test.ts`:

```json
{ "password": "" }
```

#### `DELETE /api/v1/speakers/{id}/password`

**Signed in.** Clear the AirPlay receiver password without deleting the
pairing key. No request body. 204, no response body, `Cache-Control: no-store`.
Clearing does not require decrypting the old password. Possible errors
include `unsupported_protocol`, `speaker_busy` and `persistence_failed`.
Invalidates `speakers` as state changes.

#### `POST /api/v1/speakers/{id}/pair`

**Signed in.** Pair applies to protocols that require pairing (currently AirPlay).
No body or JSON `{}`. Begin a control-only AirPlay PIN pairing
operation without selecting the speaker or starting playback. Core rejects
any body key with `unknown_field`. 202 `{pairing: SpeakerPairing}`,
`Cache-Control: private, no-store`. Refetch the speaker
on `speakers` invalidations and wait for `airplay.pairing.state` to be
`"awaitingPin"` before submitting the PIN. `airplay.pairingSeconds`
bounds the operation (default 120 seconds); Pause, Stop, changes to
membership or endpoint, and forget can cancel it. In-use speakers can give
`speaker_busy`, non-AirPlay speakers `unsupported_protocol`, and speakers
that cannot be prepared for PIN pairing `pairing_unavailable`.

#### `DELETE /api/v1/speakers/{id}/pair`

**Signed in.** Available with `speaker-pair-cancel`. No body. Cancels an
explicit pairing before its credential commit starts, aborts the exchange,
keeps any previously saved key, clears `airplay.pairing` to `null`, and
invalidates `speakers`. 204, no body. Also 204 with no change if there is
no active pairing; a completed pairing is not undone. An unknown speaker
returns `not_found`.

If the credential commit has already started, DELETE waits for its result.
A successful commit returns 409 `pairing_completed` with
`details.state: "complete"`; a failed commit returns the credential write
error. This does not cancel a playback PIN challenge.

#### `POST /api/v1/speakers/{id}/pin`

**Signed in.** PIN submission applies to protocols that prompt for a PIN
(currently AirPlay). Submit the displayed PIN as JSON `{pin: string}` with
exactly four ASCII digits, keeping leading zeroes. Core rejects extra body
keys with `unknown_field` and a missing or invalid PIN with `invalid_field`.
Use an explicit pairing
prompt or a current playback PIN challenge. Without one, the route gives
`pairing_required`; failed submission can give `pairing_unavailable`.
202 `{pairing: SpeakerPairing}`, `Cache-Control: private, no-store`; acceptance is
not confirmation that the PIN worked. Follow `speakers` invalidations
and refetch the state. For explicit pairing, `"complete"` with
`isSaved: true` means the key was stored durably; `"complete"` with
`isSaved: false` means it was kept in memory. A PIN is not stored.

Example from `tests/raop-pairing-export.test.ts` (use the displayed PIN):

```json
{ "pin": "2468" }
```

### Admin

All routes in this group require the `admin` role. See [Conventions](#conventions)
for authentication, JSON and errors.

```ts
type User = {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  role: 'user' | 'admin';
  rights: string[];
  createdAtMs: number;
  lastLoginAtMs: number | null;
  lastAccessAtMs: number | null;
};
```

#### `GET /api/v1/admin/users`

**Admin.** List accounts, ordered by username then ID. 200 `Page & {users: User[]}`.
No passwords, session keys or session objects are included.

#### `POST /api/v1/admin/users`

**Admin.** Create an account. Send JSON:

| Field         | Type                  | Meaning                                                            |
| ------------- | --------------------- | ------------------------------------------------------------------ |
| `username`    | string, required      | Must not be blank; uniqueness is case-insensitive.                 |
| `password`    | string, required      | At least `auth.passwordMinLength` Unicode code points (default 8). |
| `role`        | `"user"` or `"admin"` | Defaults to `"user"`.                                              |
| `displayName` | string or null        | Omit or send `null` to use the username.                           |
| `email`       | string or null        | Omit or send `null` for no email.                                  |

201 `{user: User}` (no session is created). Returns `name_conflict` for a duplicate
username and `password_too_short` for a short password. Emits `users` and `me`.

Example from `tests/api-admin-users.test.ts`:

```json
{
  "username": "Reader",
  "password": "password-reader",
  "displayName": "A reader",
  "email": "reader@example.test"
}
```

#### `GET /api/v1/admin/users/{id}`

**Admin.** Get one account by ID. 200 `{user: User}`; missing account: `not_found`.

#### `PATCH /api/v1/admin/users/{id}`

**Admin.** Update an account by ID. JSON `{username?: string,
displayName?: string | null, email?: string | null, role?: "user" | "admin"}`.
Omitted fields stay unchanged; `null` clears email or restores the username
as the display name. Blank strings are invalid for both fields. Username validation is the same as on
create. 200 `{user: User}`. Returns `not_found`, `name_conflict` or `last_admin` as
applicable. Existing sessions use the new role on subsequent requests.
Emits `users` and `me`.

Example from `tests/api-admin-users.test.ts`:

```json
{ "username": "Renamed", "role": "admin" }
```

#### `DELETE /api/v1/admin/users/{id}`

**Admin** (`admin.users`). Delete an account by ID. No request body.
204, no response body. This ends all of the target's sessions and
removes their preferences, saved queue, bookmarks, annotations, listening
history, playlists, shares, app playback records and hat-private data.
Emits `users`, ends the target's event sockets, and emits `now-playing`
if app playback rows were removed. Missing accounts give `not_found`.
Deleting your own account gives `forbidden`; the last admin is protected
by `last_admin`.

#### `PUT /api/v1/admin/users/{id}/password`

**Admin.** Reset another account's password. JSON `{new: string}`. The
same password policy as on create applies. For your own account, use
`PUT /api/v1/me/password` instead; this route returns 403 `forbidden`
for self-resets. A missing account returns `not_found`. 200 `{user: User}` without
changing the caller's cookie. Revokes the target's sessions and emits
`sessions`, `users` and `me`.

Example from `tests/api-admin-users.test.ts`:

```json
{ "new": "password-reset" }
```

#### `GET /api/v1/admin/users/{id}/sessions`

**Admin.** List the target account's devices. 200 `SessionList` (see
[Session and me](#session-and-me)). All entries have `isCurrent: false`
when the target is another user. Missing account: `not_found`.

#### `DELETE /api/v1/admin/users/{id}/sessions`

**Admin.** Revoke all sessions for the target account. No request body. 204,
no response body; clears the cookie if the target is the caller. Missing account:
`not_found`. Emits `sessions` to the affected account and ends its sockets.

```ts
type Library = { id: string; name: string; path: string; isAvailable: boolean };
type LibraryStats = {
  songCount: number;
  albumCount: number;
  artistCount: number;
  fileCount: number;
  sizeBytes: number;
  durationMs: number;
  problemCount: number;
  lastScanStartedAtMs: number;
  lastScanEndedAtMs: number;
  lastScanMode: 'quick' | 'full';
  isAvailable: boolean;
};
```

#### `GET /api/v1/admin/libraries`

**Admin.** List configured library roots, ordered by name. 200
`Page & {libraries: Library[]}`. Unlike the signed-in catalog listing, this
includes server filesystem paths and scan availability.

#### `POST /api/v1/admin/libraries`

**Admin.** Add a library root. JSON `{name: string, path: string}`.
`name` is trimmed and must not be blank. `path` must be an absolute path
on the server to a directory it can list. The server resolves the path
to its canonical form. Roots cannot duplicate or overlap one another,
or be at or below the data directory. Returns a `path_*` validation
error from [Errors](#errors) if invalid. 201 `{library: Library}`.
Emits `libraries` (`configuration` to admins, `catalog` to all signed-in users)
and schedules a full background scan.

#### `GET /api/v1/admin/libraries/{id}`

**Admin.** Read one library by ID with its last committed scan stats.
200 `{library: Library & {stats: LibraryStats | null}}`. `stats` is `null`
when none are saved;
a missing library returns `not_found`.

#### `PATCH /api/v1/admin/libraries/{id}`

**Admin.** Edit a library in place. JSON `{name?: string, path?: string}`;
same validation as create, omitted fields unchanged. 200 `{library: Library}`
with the same ID; missing library: `not_found`. Emits `libraries` (`configuration`
to admins, `catalog` to all signed-in users). A path change schedules a full background scan; a rename
alone does not.

Example from `tests/api-libraries.test.ts`:

```json
{ "name": "Renamed" }
```

#### `GET /api/v1/admin/libraries/{id}/naming`

**Admin.** With `file-names`. Returns 200
`{naming: {isEnabled: boolean, template: string}}`: whether Melofon suggests tidy
file names for this library, and how they are built. Off by default.

#### `PATCH /api/v1/admin/libraries/{id}/naming`

**Admin.** With `file-names`. Send `isEnabled`, `template`, or both. Returns the
same as `GET`. No file moves because of it. Suggestions are renewed in the
background and announced with `proposals`.

The default template is `{albumArtist}/{album} ({year})/{track} {title}`. Names
are parted by `/`. Folders can have `{albumArtist}`, `{album}` and `{year}`, and
one of them needs `{album}`. The file name can also have `{disc}`, `{track}`,
`{title}` and `{artist}`, and needs `{title}` or `{track}`. Anything else returns
400 `invalid_field` with field `template` and a message to show.

#### `POST /api/v1/admin/libraries/{id}/naming/preview`

**Admin.** With `file-names`. Send `{template: string}`. No music file changes.
Returns 200 `{preview: NamingPreview}`:

```ts
type NamingPreview = {
  albumCount: number;
  renamedCount: number;
  tidyCount: number; // already have these names
  unnamedCount: number;
  examples: { old: string; new: string }[]; // at most 6
  reasons: { albumCount: number; message: string }[];
  unnamed: {
    albumId: string;
    name: string | null;
    artistName: string | null;
    code: string;
    message: string;
  }[]; // at most 200
  problem: { code: string; message: string } | null;
};
```

`unnamed` lists albums that get no names, each with its reason, and `reasons`
counts them ("19 have no year"). `problem` says
why no album of this library can be moved.

#### `GET /api/v1/admin/moves`

**Admin.** With `file-names`. Returns 200 `{moves: FileMoves}`:

```ts
type FileMoves = {
  albumCount: number;
  doneCount: number;
  waitingFor: 'scan' | 'interrupted' | null;
};
```

`doneCount` of `albumCount` albums came to an end since there was last nothing to
move; both are 0 when nothing is left. `scan` means the next album starts by
itself when the scan ends. `interrupted` means an earlier move could not be
finished yet, for example because its disk is away; it is tried again. Every
change is announced with `proposals`.

#### `POST /api/v1/admin/moves/stop`

**Admin.** With `file-names`. Send no body or `{}`. The current album is finished,
all others stay where they are. Returns 200 `{stoppedCount: number}`.

#### `DELETE /api/v1/admin/libraries/{id}`

**Admin.** Remove the source and its catalog entries, not the media files.
No JSON body. 204 with no body, or `not_found` for an unknown ID. Emits
`libraries` (`configuration` to admins, `catalog` to all signed-in users),
and schedules a follow-up if a scan is running.

#### `PUT /api/v1/admin/libraries/{id}/files?path={relativePath}`

**Admin.** Available with `library-upload`. The body is one raw media file,
not JSON or multipart data; `Content-Type: application/octet-stream` is suitable.
Optional `Content-Digest: sha-256=:<base64>:` verifies the complete body.
`Content-Length`, when sent, must match the received byte count.

New file: 201 `{file: {libraryId: string, path: string, sizeBytes: number,
sha256: string}}`, with a lowercase hexadecimal SHA-256. An existing path
with identical bytes returns 200 and the same file facts without writing the
existing file. Different bytes at that path return 409 `file_exists`; this
operation never replaces an existing file.

`path` is relative to the selected library root and uses `/` separators.
Percent-encode it as UTF-8; an unencoded `+` means a space, as in any query.
Unicode spelling is preserved. Empty segments, dot-prefixed segments
(including `.` and `..`), controls, NUL, backslashes, symlinks, invalid UTF-8,
segments over 255 UTF-8 bytes and paths too long for the filesystem are rejected with 400 `invalid_field`,
`details.field: "path"`. The scanner's supported extensions are MP3, FLAC,
M4A, OGG, OPUS, WAV, MP4, MKV, WEBM and M4V (case-insensitive); the received
file must contain audio. Unsupported files return 415 `unsupported_media_type`.

The server streams to a private temporary file, verifies it, and publishes
with an exclusive hard link. It syncs the file and the destination directory
chain before acknowledging publication where the filesystem supports syncing
directories. It never falls back to an overwrite-capable rename. Interrupted
or cancelled requests remove their temporary parts; startup collects leftover
parts after a crash. A refused upload also removes the folders it created.

If library storage becomes inaccessible or read-only, cleanup failures are
logged and deferred until a later cleanup after access recovers. They do
not stop other libraries or replace an upload's original error.

Missing library: 404 `not_found`. Offline or inaccessible library, or storage
without hard links (checked before the body is read): 409
`library_unavailable`. So is a library whose folder is a symlink or was changed
during the upload, and a target folder on another filesystem than the library root.
Unwritable library/destination folder: 409 `library_read_only`. Interrupted,
empty or length/digest-mismatched body: 400 `upload_incomplete`. So is a body
of which no byte arrives for `lookups.bodyIdleSeconds` (default 10); a slow
upload that keeps sending is never cut off. A malformed
digest header gives 400 `invalid_field` with `details.field: "Content-Digest"`.
Exceeding `uploads.maxMegabytes` (default 4096 MiB) gives 413 `too_large`,
including chunked bodies. Exceeding `uploads.maxConcurrent` (default 4)
gives 429 `too_many_uploads`. Full storage gives 507 `storage_full`.

A successful upload requests a quick scan of its destination folder.
Uploads finishing during another scan merge into the queued scan. The
upload response has no song ID: IDs are assigned by the scanner. Find the song
by its `path` in the `songs` of `GET /api/v1/folders` with the returned library
ID and the parent folder as `path`. The scan can finish before this response
arrives, so look first, then again after each `libraries` event.

```ts
type ScanScope = {
  libraries: string[] | null;
  folder: { libraryId: string; path: string } | null;
};
type ScanSelection = ScanScope & { scopes: ScanScope[] | null };
type ScanMode = 'quick' | 'full';
type Scan = {
  isScanning: boolean;
  count: number;
  folderCount: number;
  lastScanEndedAtMs: number | null;
  lastScanStartedAtMs: number | null;
  lastError: string | null;
  queued: { mode: ScanMode; scope: ScanSelection } | null;
  phase: 'walking' | 'reading' | 'publishing' | null;
  mode: ScanMode | null;
  scope: ScanSelection | null;
  librariesDone: number | null;
  librariesTotal: number | null;
  filesSeen: number | null;
  filesRead: number | null;
  problems: number | null;
  startedAtMs: number | null;
  elapsedMs: number | null;
};
```

#### `POST /api/v1/admin/scans`

**Admin.** Start or enqueue a background scan. Send JSON:

| Field       | Type                                | Meaning                                                                          |
| ----------- | ----------------------------------- | -------------------------------------------------------------------------------- |
| `mode`      | `"quick"` or `"full"`               | Defaults to `"quick"`; quick can reuse unchanged file metadata, full rereads it. |
| `libraries` | nonempty string[]                   | Scan the listed library IDs, deduplicated. Cannot be combined with `folder`.     |
| `folder`    | `{libraryId: string, path: string}` | Scan a subdirectory relative to library root; `""` selects the root.             |

With neither scope field, scan all configured roots. Folder paths are
canonicalized within the library, must name a directory, and cannot target
hidden segments. An existing unreadable directory can be accepted and
reported as a problem. Returns `invalid_field`, `not_found` for an unknown
library or missing folder, or `path_outside_library` for an absolute path
or an escape from the root. 202 `{scan: Scan}`, a status snapshot, not a job
receipt. While a scan is running, new requests merge into one pending
scan: scopes are combined and `full` wins over `quick`. Scanning emits
`scans` to admins and, on successful publication, `libraries` (`catalog`)
to all signed-in users.

Example from `tests/api-libraries.test.ts`:

```json
{}
```

#### `GET /api/v1/admin/scans/current`

**Admin.** Read scan progress and the pending selection. 200 `{scan: Scan}`.
Progress fields are `null` before the first scan and can retain their values after a
scan ends; read `isScanning` to tell whether one is running. `count` is the
file count from the last successful scan, `folderCount` the count of
configured roots. `lastScanEndedAtMs` is from the last successful scan;
`lastScanStartedAtMs` is from the latest scan. A background failure is
reported in `lastError`, not as an HTTP error from this endpoint.

#### `GET /api/v1/admin/scans/last/problems`

**Admin.** Read problems from the latest committed scan of each library.
Optional `libraryId` query parameter accepts one ID or a comma-separated list.
Empty elements or repeated query parameters give `invalid_field`, unknown query keys give `unknown_field`,
and an unknown library gives `not_found`. 200 `Page & {problems: ScanProblem[], isTruncated: boolean}`.
Ordered by library ID, path, then kind; capped by `scan.problemListLimit`
(default 1000). `offset` is 0, `limit` is the cap, and `total` counts all
matching problems; `isTruncated` is true when `total` exceeds `limit`.
The HTTP layer passes through the core problem records without type-checking
their shape:

```ts
type ScanProblem = {
  runId: string;
  libraryId: string;
  path: string;
  message: string;
  kind:
    | 'folderUnreadable'
    | 'rootUnavailable'
    | 'tagsUnreadable'
    | 'noStreams'
    | 'fingerprintFailed';
};
```

```ts
type Setting = {
  key: string;
  owner: string;
  category: string;
  schema: Record<string, JSONValue>;
  source: 'stored' | 'default';
  revision: number;
  isWriteOnly: boolean;
  default: JSONValue;
  value: JSONValue;
  isInvalid: boolean;
  isSet: boolean;
};
```

`owner` is `core`, `hat:<name>` or `plugin:<id>`; `category` is the
first part of the key before the dot. The schema gives the accepted
type and constraints. Regular settings include `default` and `value`
(`null` if unset with no default). Invalid stored values are marked
`isInvalid: true` with `source: "stored"`, but the displayed value falls
back to the default. For write-only settings, `default` and `value` are
always `null` (the secret is never returned), `isInvalid` is `false`, and
`isSet` indicates whether a secret is stored. For regular settings `isSet`
is `false`. An unwritten key starts at revision 0.

A scalar string schema with `reference: "user"` stores a stable user ID;
non-null writes must name an existing user. `seed: "firstAdmin"` initializes
an unwritten key once an admin exists, ordered by creation time then ID.
It has no static default. A reset (`null`) disables the selection and is
retained across restarts. A missing selected account grants no account access
and does not select a replacement.

#### `GET /api/v1/admin/settings`

**Admin.** List declared settings, including unset keys. 200
`Page & {settings: Setting[]}`, sorted by owner then key. Includes installed,
loaded owners' declarations even when their routes or workers are inactive.
See [Settings](#settings) for built-in keys.

#### `GET /api/v1/admin/settings/{key}`

**Admin.** Read one declared key (its full dotted name as a path segment).
200 `{setting: Setting}`, or 404 `unknown_setting` with `details.key`.

#### `PATCH /api/v1/admin/settings`

**Admin.** Apply a batch atomically. Send JSON `{changes: Change[]}`:

```ts
type Change = { key: string; value: JSONValue; revision?: number };
```

Keys must be declared and distinct. Each change has a schema-typed
`value`; `null` removes the stored override
without rolling back its revision. Optional `revision` is a nonnegative
safe integer; leaving it out makes the write unconditional for that key.
200 `{settings: Setting[]}` for the changed keys in request order; an
empty batch returns `{settings: []}`. Undeclared setting keys return 404
`unknown_setting`; invalid shapes or values return `invalid_field`, and
extra keys in a change give `unknown_field`.
A stale revision rejects the whole batch with `revision_conflict` and
a `details.revisions` map of conflicting keys to current revisions. Nonempty
commits emit `settings` to admins. Changing `playback.shuffleMethod`
also emits `players` (`options`) for players with shuffle on, plus `queue`
for each whose queue version changes. `playback.reshuffleOnAdd` has no
immediate `players` or `queue` event; it affects future appends.

Example from `tests/api-log.test.ts`:

```json
{ "changes": [{ "key": "melofon.logPageRecords", "value": 2 }] }
```

```ts
type Plugin = {
  id: string;
  name: string;
  version: string | null;
  origin: 'builtin' | 'override';
  state:
    | 'discovered'
    | 'disabled'
    | 'starting'
    | 'ready'
    | 'failed'
    | 'stopping';
  error: string | null;
  capabilities: {
    id: string;
    accepts: string;
    provides: string[];
    requires: string[];
  }[];
  network: {
    requestedHosts: {
      host: string;
      reason: string | null;
      ratePerMinute: number | null;
    }[];
    approvedHosts: string[];
  };
  settingKeys: string[];
  discovery: 'startup';
};
type PluginDetail = Plugin & {
  isEnabled: boolean;
  hosts: string[];
  settings: {
    schema: {
      type: 'object';
      properties: Record<string, Record<string, JSONValue>>;
    };
    values: Record<string, JSONValue>;
    revisions: Record<string, number>;
  };
};
```

#### `GET /api/v1/admin/plugins`

**Admin.** List lookup plugins and their lifecycle state. 200
`Page & {plugins: Plugin[]}`. Discovery happens at startup, not on this read.

Plugins look for missing covers, artist photos and lyrics without being asked:

| After                                                                             | They look at                                                                                 |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A quick scan, or an accepted tag fix                                              | New and changed songs, albums and artists, and those which lost their cover, photo or lyrics |
| A full scan                                                                       | Everything it covered                                                                        |
| A plugin is enabled, gets a host approved or other settings, or has a new version | The whole library, for this plugin and without a scan                                        |

A plugin that is disabled, failed, or has no approved host although it asks for
one gets nothing to do. It looks at the whole library once it can work again.
A lookup that failed is repeated after a day, or earlier when the item or the
plugin's configuration changes.

#### `GET /api/v1/admin/plugins/{id}`

**Admin.** Read a plugin and its configuration. 200 `{plugin: PluginDetail}`;
unknown ID: `not_found`. `hosts` contains the configured host patterns;
`network.approvedHosts` gives the effective approval. Schema properties
and values use short setting names. Write-only properties contain
`writeOnly: true` in the schema and `{isSet: boolean}` in `values`.
`settings.revisions` uses the same short names as `settings.values`, plus
`enabled` (for `isEnabled`) and `hosts` for the top-level fields. If a form setting has one of
those names, it keeps the short name and the corresponding top-level field
uses `plugin.enabled` or `plugin.hosts` instead. `settingKeys` still lists
the full keys used by the general settings API.

#### `PATCH /api/v1/admin/plugins/{id}`

**Admin.** Atomically edit plugin configuration. Send JSON:

| Field       | Type             | Meaning                                                                                                                  |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `isEnabled` | boolean or null  | Enable or disable; `null` resets to the declared default.                                                                |
| `hosts`     | string[] or null | Replace approved host patterns; `null` resets to the default. A requested wildcard can be narrowed to a specific host.   |
| `settings`  | object           | Map short names to schema-typed values, or `null` per key to reset.                                                      |
| `revisions` | object           | Optional expected revisions for changed fields, keyed as in `settings.revisions` and given as nonnegative safe integers. |

Omitted fields are unchanged. 200 `{plugin: PluginDetail}`; a worker may still be
`starting`. Returns `not_found`, `invalid_field`, `unknown_field`, `host_not_requested`
if a host is outside the manifest request, or `revision_conflict` if any
expected revision is stale. `details.revisions` gives current revisions for the
fields in the rejected batch, using the same keys as `settings.revisions`.
Revision tokens are shared with the general settings
API. Emits `settings` for changed keys and `plugins` for configuration
or lifecycle changes.

Example from `tests/api-plugins.test.ts` (fixture plugin setting names):

```json
{
  "isEnabled": null,
  "hosts": null,
  "settings": { "label": null, "count": null }
}
```

Lookup proposal review requires the `admin.proposals` right. Proposals include
lookup results and conflicting local versions.

```ts
type Proposal = {
  id: string;
  entityType: 'album' | 'song' | 'artist';
  entityId: string;
  kind: 'cover' | 'fields' | 'lyrics' | 'path'; // path requires file-names
  state: 'open' | 'accepted' | 'rejected' | 'edited';
  source: string;
  confidence: 'strong' | 'medium' | 'low' | null;
  libraryId: string | null;
  origin: string;
  imageHash: string;
  imageExt: string;
  imageUrl: string | null;
  details: Record<string, JSONValue>;
  foundAtMs: number;
  decidedAtMs: number | null;
  publication: {
    state: 'none' | 'pending' | 'failed';
    error: { code: string; message: string } | null;
    attempts: number;
    updatedAtMs: number | null;
  };
  files: {
    songCount: number;
    changedCount: number;
    refused: { songId: string; title: string; code: string; message: string }[];
    waitingCount: number;
  } | null;
  refusal: { code: string; message: string } | null;
  forecast: {
    songCount: number;
    refused: { songId: string; title: string; code: string; message: string }[];
  } | null;
};
```

`origin` identifies the source URL, a library-relative reference, or a song
ID. `imageHash` and `imageExt` identify the stored payload (the extension is
`lyrics` for lyrics). `imageUrl` is a relative link to a stored cover or artist
photo, or `null` when there is no servable image. Resolve it against the URL of
the response that contains it. `details` contains source-specific evidence and payload
data. For lyrics, index `details.lyrics.entries` in its stored order, or use
index 0 for a single local `details.lyrics.entry`.

Scans propose lyrics when a song's file and the files beside it say different
things. Timing, language labels and line breaks alone make no difference. The
texts of one place, such as several languages in the song, are one proposal with
`details.lyrics.entries`. What only repeats a part of another place is not
proposed, and neither is what was accepted last for this song or was rejected, nor
a part of it. What another program writes later is. `lyrics.maxBytes` limits a
whole proposal; longer texts of one place are proposed one by one.

A scan sends one `proposals` event when it ends, with the IDs of all proposals
which it added, changed or withdrew, and none if there were no such changes.

Local tag cleanup uses `kind: "fields"`, `source: "cleanup"`, and `confidence:
"medium"`. These proposals never change listener labels or files on their own.
`details.ruleVersion` identifies the rules; `details.fields` maps `title`,
`artists`, `album`, `albumArtists`, `genre`, or `trackNumber` to
`{before, after, reason}`. Values are exact ordered string arrays, or `null`
for an absent tag, not catalog fallbacks. Track numbers retain their text form,
including totals. `imageHash` identifies the field/before/after payload, not an
image, and `imageExt` is `fields`.

`cleanup.suggestTagFixes` defaults to `true`. Scans generate local suggestions
without network access, including in read-only libraries. A quick scan checks
new or changed audio files; a full scan also refreshes unchanged ones after
settings or rules change. There is at most one open cleanup proposal per song;
stale, unrequested proposals are withdrawn, also when the song left the library.
Every edit that was rejected, undone, or left out of `fields` on accept stays
rejected, even when the song's other tags change later.
Aliases, music-video policies, inferred releases, spelling corrections, and
transliteration are not cleanup rules.

Only reversible fixes are offered. MP3, WAV, FLAC, Ogg and Opus fields with any
present-empty value are excluded because the current writer cannot restore them;
other fields still get suggestions. M4A retains empty values and is not excluded.
If saving would drop any unrelated tag, publication fails without replacing the
file. Covers and lyrics are refused in the same way. A refusal is not
retried, and its message names what could not be kept, such as
chapters with pictures.

An MP3 can have an APE tag beside ID3. Melofon shows the APE value first, and a
fix starts from it. A save changes the field in every tag that has it and leaves
all other APE items as they are. Where the two tags differ, there is no fix for
that field. A song whose text is only in an APE tag gets no ID3v2 tag. A damaged
APE tag is refused, and so is a song with a second ID3v2 tag or with data beside
its tags that Melofon does not know.

ID3v2.2, the tag of early iTunes, becomes ID3v2.4 when a song is saved. All of
its values are kept, or the song is refused. Undo restores the value of the
field, not the old version of the tag.

FLAC can have an ID3v2 tag in front, from old taggers. A save changes the field
there too when that tag has it. An ID3v1 tag behind FLAC counts as sound for the
fingerprint by which moved songs are recognized, so it is never changed, and a
text field that it has is refused. All other metadata blocks keep their bytes
and their order.

A WAV can have an ID3 tag, an INFO list, or both. ID3 comes first. A save
changes the field in every one of them that has it. INFO holds text alone, so a
cover or lyrics bring in an ID3 tag, which repeats the text. All other chunks
keep their bytes and their order. Data behind the end that its header names
stays too. A WAV is refused when its header or a chunk names more than the file
has, for RF64 and other large kinds, when it has two tags of a kind, or when
INFO is not UTF-8 in that field.

With `proposal-refusals`, `refusal` says so before anyone accepts. While a scan
looks for fixes, a file whose tags are not built in an ordinary way is tried
with the writer itself, on a private copy in the data directory, and the answer
is kept until the file or the writer changes. Accepting such a fix returns 409
`file_refused`. `refusal` is `null` when nothing speaks against the change, and
also when nobody could find out; then the save decides.

Reading one open album cover or lyrics proposal starts the same check for its
files, behind the answer. News is announced with a `proposals` event for its ID.
For lyrics it is in `refusal`. For a cover, `forecast` names the songs that would
keep their own picture; the folder's `cover.*` and the other songs still get the
cover. `forecast` is `null` in lists, and when no such song is known. No change to a field outside the selection is authorized.

Ordinary library titles retain capitalization, quotes, dots, numeric hashes,
full-width punctuation, meaningful joiners and variation selectors. Broader
download cleanup needs an original download-ID, official-video, resolution,
handle or download-service marker. Even then, numeric hashes, leading hashtags,
dotted initialisms and Roman numerals are protected. Filename hints never
replace a present title. An artist is inferred only from an unambiguous
`Artist - Title` pair with both tags missing, or when its title agrees with the
existing title. Placeholders such as `Unknown Artist`, numbers and the album
name are never taken for an artist, and a name with more than two parts is not
split. Plain space-separated numbers need a leading zero before they can become
track numbers, and so do numbers with three digits; a number already starting the
title stays in the title. The artist stays in front of a title that names only a
version (`Black Sabbath - Live`).

When `proposal-publication-status` is advertised, `publication` reports the
durable fields, lyrics, cover art, or artist photo job for this proposal. `pending`
covers queued, active, and retry-scheduled work; `attempts` is the number of
attempts started for the current job and `updatedAtMs` is its last update time.
`failed` is terminal, with error code `publication_failed`; the server logs
contain diagnostic details. With `file-names`, `pending` can have the error
`files_moving`: files of this library are still moving, and the save goes on by
itself after that. With no job or after success, status is `none`
with zero attempts and null error and timestamp. Proposals that do not queue
publication always report `none`.

With `file-names`, a proposal of `kind: "path"` and `source: "naming"` suggests
tidy names for the files of one album. `entityType` is `album`, `imageExt` is
`path`, and `details.names` lists everything that would happen:

```ts
type AlbumNames = {
  albumName: string | null;
  artistName: string | null;
  from: string[]; // folders of its songs now
  to: string;
  songCount: number;
  files: {
    kind: 'song' | 'lyrics' | 'picture';
    songId: string | null;
    old: string;
    new: string;
  }[];
  staying: {
    path: string;
    reason:
      | 'unknown'
      | 'folder'
      | 'names_old_files' // a cue sheet or playlist
      | 'unreadable_song'
      | 'same_name'
      | 'several_songs';
  }[]; // at most 200
  stayingCount: number;
  sharedFolders: string[];
  otherAccess: string | null;
};
```

All paths are library-relative. From `sharedFolders`, which have songs of other
albums, only this album's songs and their lyrics move. `otherAccess` is the first
new folder that can't get the owner, group and permissions of the old one;
accepting then takes `isOtherAccessAllowed`.

Nothing is suggested that would be refused, for example when a name is taken, the
library is read-only, or its disk has no hard links. A rejected suggestion stays
rejected until the new names are others, and can still be accepted, also after an
undo. The files move in the background, one album after the other and never
during a scan; `publication` is `pending` until then. Songs keep their IDs,
plays, ratings and places in playlists. No file is ever replaced. When a move is
refused, the proposal keeps its state, its files are where they were, and
`publication.error` says why. `details.isUndone` is `true` on a proposal whose
files were moved back.

#### `GET /api/v1/admin/proposals`

**Admin.** Returns 200 `Page & {proposals: Proposal[]}`, newest first.
Accepts `offset`, `limit`, and optional exact filters `state`, `kind`,
`entityType`, and `entityId`. Filters combine; `total` counts matching
proposals before pagination. With no `state` filter, includes all states.

With `proposal-refusals`, open tag fixes that their file can't take are left out
of the list and its `total`. `refused=true` returns only those.

With `file-names`, `decidedFromMs` and `decidedToMs` return proposals that were
decided at or after the first and before the second time.

#### `GET /api/v1/admin/proposals/{id}`

**Admin.** Returns 200 `{proposal: Proposal}` or 404 `not_found`.

#### `GET /api/v1/admin/proposals/{id}/image`

**Admin.** Returns the original stored JPEG, PNG, WebP, GIF, or AVIF bytes.
Uses `Cache-Control: private, max-age=31536000, immutable`, a strong `ETag`
equal to the quoted image hash, and 304 for a matching `If-None-Match`.
`HEAD` returns the same metadata without the body. Unknown proposals,
non-cover proposals, and missing or unsupported images return 404 `not_found`.
Deciding a proposal does not by itself remove its image.

#### `POST /api/v1/admin/proposals/{id}/accept`

**Admin.** Send no body, `{}`, for lyrics `{lyricsEntries: number[]}`, or for
tag fixes `{fields: TagField[]}`. `TagField` is `title`, `artists`, `album`,
`albumArtists`, `genre`, or `trackNumber`. Omit `fields` to choose all proposed
fields. A selection is nonempty, distinct, and limited to that proposal's
fields; invalid selections return 400 `invalid_field` with field `fields`.
Field selections cannot be used on lyrics or cover proposals, or combined with
`lyricsEntries`.
Omit `lyricsEntries` to select the whole proposal. A selection must be a
nonempty array of distinct zero-based indexes in range. Publication preserves
proposal order, regardless of the order of the supplied indexes. Invalid
selections, including selection on a non-lyrics proposal, return 400
`invalid_field` with `details.field: "lyricsEntries"`.

For file names, `{isOtherAccessAllowed: true}` is needed when `otherAccess` is
set, otherwise 409 `folder_access`.

Returns 200 `{proposal: Proposal}` with the decision receipt. Cover proposals
become `accepted` when their publication job is queued. A lyrics subset can
have a different proposal ID and includes `details.selectedFrom` with the
original ID. Follow the returned ID: lyrics remain `open` until publication
succeeds, then become `accepted`. Unknown ID: 404 `not_found`. Emits
`proposals` and a catalog invalidation. Accepting while the requested proposal
or the selected subset is still publishing returns 409 `publication_pending`.
After terminal failure, a new accept can queue another job. Terminal failure
emits an admin `proposals` invalidation for the accepted proposal ID (the
returned ID when accepting a subset).

An accepted album cover is saved song by song and as `cover.<extension>` in the
album's folder. A song that can't take it without losing other tags is left as
it was and never stops the others. `files` tells how far this got, `null` before
the first attempt: `changedCount` songs have the cover, `refused` ones keep their
own picture for the reason in `message`, and `waitingCount` could not be read or
saved this time. Only the last are tried again. When all other songs are done the
proposal is finished, with `refused` still listed. The own picture of a refused
song is not offered as another version of the decided cover.

Tag fixes keep their proposal ID and record `details.selectedFields`. They stay
`open` until the verified file write succeeds, then become `accepted`. Each
chosen field must still have its exact `before` values, otherwise 409
`proposal_changed`; unselected edits, including accepted covers or lyrics, do
not invalidate the fix. Read-only libraries return 409 `library_read_only`
before queuing anything. The job resolves the kept song ID, not a saved path,
and requests a quick folder scan after publication. Song/album identity and
personal data survive that scan. A job fails at once, without the usual retries,
when the chosen tags have changed, the song has left the library, its path is now
a link, a folder or outside the library, or saving would alter anything else in
the file; the file then stays as it was. A missing file is
tried again, because the job follows the song after the next scan. If the file
can't be read, accepting returns 409 `library_unavailable`. After a failure another `fields` selection
is allowed unless the file may already have been replaced.

#### `POST /api/v1/admin/proposals/{id}/revert`

**Admin.** With `tag-fixes`, send no body or `{}` to undo a published fields
proposal. Returns 200 `{proposal: Proposal}` with pending publication. There is
no expiry. The chosen fields must still have the accepted values, otherwise
409 `proposal_changed`. Pending publication returns 409 `publication_pending`.
The durable job restores only the selected original values, including absence
and supported empty tags, then marks the proposal `rejected` and requests a
quick scan. A later unrelated edit survives. A failed undo keeps the accepted
state and reports failed publication; retry this same route.

MP3 edits clear only the selected legacy ID3v1 slots so stale fallback cannot
resurrect removed values. Undo restores their exact original bytes and selected
ID3v2 frames into the current file, not a whole-file backup. Unselected legacy
slots, audio, cover, lyrics, totals, other properties and unknown frames are
preserved. In an APE tag, undo restores the exact bytes of the selected items.

With `file-names`, the same route moves the files of an accepted `path` proposal
back. New folders that can't be like the old ones take
`{isOtherAccessAllowed: true}` here too. It is refused as a whole, with the
reason in `publication.error`, when another file has an old name by now or a song
is no longer the file that Melofon knows.

#### `POST /api/v1/admin/proposals/accept`

**Admin.** With `tag-fixes`, send `{ids: string[]}` with 1 to 200 proposal IDs.
Returns 200 `{results: {id, proposal: Proposal | null, error:
{code, message} | null}[]}` in request order. Each ID is independently accepted
with all its fields; one error does not prevent later results. A successful
result is a queue receipt, not proof of completed publication. With `file-names`,
`isOtherAccessAllowed` can be sent beside `ids` and counts for all of them.

#### `POST /api/v1/admin/proposals/{id}/reject`

**Admin.** Send no body or `{}`. Returns 200 `{proposal: Proposal}` with state
`rejected`. Does not queue publication. Unknown ID: 404 `not_found`. Emits
`proposals` and a catalog invalidation.

A fields proposal with pending publication cannot be rejected (409
`publication_pending`). Use `revert` to undo an accepted fields proposal;
`reject` on one returns 409 `proposal_changed` rather than discarding its undo
receipt.

A publication can fail after the file was replaced. The next scan, a rejection
or an undo then looks at the file. If it has the new values, the proposal becomes
`accepted` and can be undone; the rejection is refused with 409
`proposal_applied`. An undo that had worked after all is reported as `rejected`. If it has the earlier values, the proposal is an ordinary
failed one. If it can't be read, a rejection returns 409 `library_unavailable`.
Scans never withdraw a proposal before this is known.

```ts
type Hat = {
  name: string;
  state: 'found' | 'loaded' | 'active' | 'failed';
  isActive: boolean;
  isPendingRestart: boolean;
  isSetup: boolean;
  errors: {
    phase: string;
    code: string;
    message: string;
    file: string | null;
  }[];
  mounts: { folder: string; prefix: string }[];
  ports: { claimed: number[]; actual: number[] };
  settings: string[];
};
type Hats = { hats: Hat[]; isRestartRequired: boolean };
```

#### `GET /api/v1/admin/hats`

**Admin.** List the route extensions (hats) and whether any require restart.
200 `Page & Hats`. `isActive` is the desired persisted flag; `state` is the current
runtime state. `ports.claimed` lists the manifest ports, `ports.actual`
the mapped ports, and `settings` the hat's declared keys. `errors` are
diagnostics, not HTTP failures of this read.

#### `POST /api/v1/admin/hats/rescan`

**Admin.** Rediscover installed hats. No body or JSON `{}`. 200 `Hats`.
Discovers new hats and records detected changes or removals, but does
not load new code or replace existing routes. Emits `hats` when the
registry changes.

#### `PUT /api/v1/admin/hats/{name}/active`

**Admin.** Set a hat's desired activation state. JSON `{isActive: boolean}`.
200 `{hat: Hat}`. Enabling a loaded hat opens necessary listeners and starts
serving immediately. Enabling a newly found hat waits for restart;
disabling a serving hat also waits for restart. Check `isPendingRestart`
and `state`, not just `isActive`. Returns `not_found`, `hat_failed`,
`hat_reserved` for a setup hat, `hat_self` when disabling the calling hat,
or `activation_failed` on listener bind failure. Emits `hats` on change
or a recorded activation failure.

Example from `tests/api-hats.test.ts`:

```json
{ "isActive": true }
```

#### `GET /api/v1/admin/log`

**Admin.** Page through recent redacted records in the in-memory log.

| Query       | Type                                                | Meaning                                                     |
| ----------- | --------------------------------------------------- | ----------------------------------------------------------- |
| `after`     | decimal integer 0-9007199254740991                  | Exclusive sequence cursor; default 0.                       |
| `limit`     | decimal integer 1-1000                              | Page size; default `melofon.logPageRecords` (1000).         |
| `level`     | `debug`, `info`, `notice`, `warn`, `error`, `fatal` | Minimum severity; omitted includes all levels.              |
| `component` | string matching `^[a-zA-Z0-9_.:-]+$`                | Exact case-sensitive component match; omitted includes all. |

Unknown query keys give `unknown_field`; repeated or invalid parameters
give `invalid_field`. 200
`{records: LogRecord[], next: number | null}` in ascending sequence
order. If more matching records are retained, use `next` as `after`;
otherwise `next` is `null`. Old records can be evicted between requests.
The HTTP layer passes through the core log records without type-checking
their shape:

```ts
type LogRecord = {
  sequence: number;
  recordedAtMs: number;
  level: string;
  component: string;
  event: string;
  message: string;
  fields: Record<string, JSONValue>;
};
```

Example from `tests/api-log.test.ts`:
`GET /api/v1/admin/log?level=error&component=logging`.

#### `GET /api/v1/admin/log/text`

**Admin.** Download the whole current in-memory log as logfmt, without
filters or paging. 200 `text/plain; charset=utf-8`, with
`Content-Disposition: attachment; filename="melofon.log"`.

#### `DELETE /api/v1/admin/log`

**Admin.** Clear the in-memory log, leaving already emitted output and
the sequence counter intact. No JSON body. 204 with no body; no event.

### Songs outside a library

Available with `cleanup-files`. Ask for suggestions first, then send only the
songs with accepted changes.

#### `POST /api/v1/cleanup/suggestions`

Any signed-in user can request suggestions without sending audio. JSON body:
`{songs: [{ref, fileName, tags}]}`, with 1 to 500 songs. `tags` supplies all six
keys: `title`, `artists`, `album`, `albumArtists`, `genre`, `trackNumber`.
Each value is `null` (absent) or a nonempty array of strings. Values remain
exact, including empty strings, ordering, duplicates, whitespace and slashes.
Unknown keys are refused. Each string/ref is at most 4096 UTF-8 bytes,
well-formed Unicode without control characters. Refs may be empty or duplicated.
The filename is nonempty, at most 255 UTF-8 bytes, not `.` or `..`, and has
no slash, backslash or controls.

Returns 200 `{suggestions: [{ref, fields}], ruleVersion}`, in request order,
including `fields: {}` when nothing changes. Each field fix is
`{before, after, reason}`. Reasons are `transport_characters`, `title_cleanup`,
`filename`, `youtube_category` or `encoding_roundtrip`. Rules are the same as
library cleanup. Empty-before eligibility uses the advertised filename format;
only M4A/MP4 can restore empty values. The file writer is still authoritative.
`cleanup.suggestTagFixes` does not suppress an explicit request.

The JSON byte cap is `melofon.jsonMaxBytes`, including chunked bodies.
Responses use `Cache-Control: private, no-store`. No files, proposals, events,
catalog entries or saved suggestions are created. Validation uses structural
field paths, never private values. Errors: 400 `invalid_field`/`unknown_field`/
`not_json`, 401 `unauthenticated`, 403 `origin`, 413 `too_large`, 415
`unsupported_media_type`.

#### `POST /api/v1/cleanup/files?name={fileName}`

Any signed-in user can send one song with the changes to make and get the
cleaned file back in the same response. The body is the raw media file, not
JSON or multipart data; `Content-Type: application/octet-stream` is suitable.
`name` follows the filename rules above and needs one of the extensions listed
for library uploads. It only selects the format. Percent-encode it as UTF-8;
invalid UTF-8 is refused.

The required `Melofon-Cleanup` header is unpadded base64url of UTF-8 JSON, at
most 16384 bytes before encoding:

```ts
{ before: {title: [" Artist - Song "]}, after: {title: ["Song"]} }
```

`before` and `after` name the same fields, one or more of the six above, and at
least one value changes. Values follow the same rules as in suggestions. `before`
holds the exact values in the file. `after` can differ from a suggestion.
Optional `Content-Digest: sha-256=:<base64>:` verifies the complete body.
`Content-Length`, when sent, must match the received byte count.

Returns 200 with the complete file and these headers:

| Header                            | Value                                             |
| --------------------------------- | ------------------------------------------------- |
| `Content-Type`                    | `application/octet-stream`                        |
| `Content-Length`                  | Size of the returned file                         |
| `Content-Digest`                  | `sha-256=:<base64>:` of the returned file         |
| `Melofon-Cleanup-Audio-Unchanged` | `true`: the audio is the same as in the sent file |
| `Cache-Control`                   | `private, no-store`                               |

Check the size and digest before replacing the original: a transfer that fails
after the headers can only end early. Changes are written with the same checks
as for library songs: a file whose audio or other tags would change is refused,
never returned.

The song does not enter a library and creates no proposal or event. While it is
being cleaned it is in a private folder below the data directory, under a random
name. It is removed before the first byte is returned, or when the request fails
or the server stops. Startup removes what a killed server left.

Nothing is read from the body before these checks: `name`, the header, a known
size, the number of songs being cleaned and free space for twice the file, or for
twice `cleanup.maxMegabytes` without a `Content-Length`. A song counts towards
`cleanup.maxConcurrent` until its response has ended.

Read the response without long pauses. If the server cannot send any more of it
for 30 times `lookups.bodyIdleSeconds` (5 minutes by default), it gives up the
song and its place. The client then gets fewer bytes than `Content-Length`, and
has to send the song again.

| Status and code              | Cause                                                                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400 `invalid_field`          | Invalid `name`, header or change; `details.field` is `name`, `Melofon-Cleanup`, `before`, `after`, a field such as `after.title`, `Content-Length` or `Content-Digest` |
| 400 `unknown_field`          | Unknown query parameter, or unknown key in the header                                                                                                                  |
| 400 `upload_incomplete`      | Missing, empty, interrupted or length/digest-mismatched body, or no byte of it for `lookups.bodyIdleSeconds` (default 10); slow sending is never cut off               |
| 413 `too_large`              | File, header or value over its limit                                                                                                                                   |
| 415 `unsupported_media_type` | Unsupported extension, or a file without audio                                                                                                                         |
| 422 `cleanup_refused`        | See the reasons below                                                                                                                                                  |
| 429 `too_many_cleanup_files` | `cleanup.maxConcurrent` songs are being cleaned                                                                                                                        |
| 503 `cleanup_unavailable`    | Unsafe or unusable storage, or a temporary file that could not be removed                                                                                              |
| 503 `closed`                 | The server is shutting down                                                                                                                                            |
| 507 `storage_full`           | Not enough free space                                                                                                                                                  |

`details.reason` of `cleanup_refused` is `before_mismatch` (the file has other
values than `before`), `no_audio_fingerprint` (its audio cannot be verified) or
`writer_refused` (the changes cannot be written without losing something; the
message names what).

## Settings

Only admins can change these settings through `PATCH /api/v1/admin/settings`.
Server operators can also set them through the loopback-only core config
API, which takes string values rather than typed JSON. `GET
/api/v1/admin/settings` is the source of truth for the keys and schemas
registered on your server, including installed hats and discovered plugins.
The tables give declaration defaults, not stored overrides. Bounds are
inclusive; `integer` means a safe integer, and `number` means a finite
number. `>=` indicates no additional maximum in the schema. String array
entries cannot contain commas or surrounding whitespace; use `[]` for an
empty array. Reset an override with `value: null`.

### Server, sign-in and native API

| Key                            | Type and limits                                                                       | Default                     | Meaning                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.baseUrl`               | string: empty, serving path, or absolute HTTP(S) URL                                  | `""`                        | Serving prefix and optional public origin on the default listener. A path alone starts with `/`, not `//` or `/_`, and cannot be `/` alone. No query, fragment, credentials or dot segments. A trailing slash is removed. |
| `server.publicUrl`             | string: empty or absolute URL with lowercase `http://` or `https://` and an authority | `""`                        | Base for public share links only. Uses the configured origin and path, ignoring query and fragment; empty falls back to `server.baseUrl` behavior. Does not set the serving prefix.                                       |
| `auth.passwordMinLength`       | integer >= 8                                                                          | 8                           | Minimum Unicode code points in a new account password.                                                                                                                                                                    |
| `auth.accessUpdateSeconds`     | integer >= 60                                                                         | 60                          | Minimum interval between recording account access timestamps.                                                                                                                                                             |
| `auth.sessionIdleDays`         | number >= 0                                                                           | 0                           | Server-side device session idle expiration, in days; 0 disables it.                                                                                                                                                       |
| `auth.sessionUpdateSeconds`    | integer >= 60                                                                         | 60                          | Minimum interval between stored device session activity updates.                                                                                                                                                          |
| `auth.signInFailures`          | integer >= 1                                                                          | 10                          | Failures before native sign-in locks the username and peer address pair.                                                                                                                                                  |
| `auth.signInWaitSeconds`       | integer >= 1                                                                          | 60                          | Initial lockout in seconds, capped by `auth.signInWaitMaxSeconds`.                                                                                                                                                        |
| `auth.signInWaitMaxSeconds`    | integer >= 1                                                                          | 3600                        | Maximum lockout in seconds as repeated lockouts double.                                                                                                                                                                   |
| `stream.capabilitiesMaxBytes`  | integer >= 2                                                                          | 65536                       | Byte cap on both submitted and normalized device capability JSON.                                                                                                                                                         |
| `preferences.uiMaxBytes`       | integer 2-65536                                                                       | 65536                       | Serialized UTF-8 byte quota for one account's `ui.*` preferences.                                                                                                                                                         |
| `melofon.browsePageRecords`    | integer >= 1                                                                          | 50                          | Default native catalog page size, capped by `melofon.browseMaxPageRecords`.                                                                                                                                               |
| `melofon.browseMaxPageRecords` | integer >= 1                                                                          | 500                         | Maximum native catalog page size.                                                                                                                                                                                         |
| `songs.batchMaxIds`            | integer >= 1                                                                          | 200                         | Maximum song IDs (including duplicates) per native batch lookup.                                                                                                                                                          |
| `melofon.queuePageRecords`     | integer >= 1                                                                          | 50                          | Default native player queue page size, capped by `melofon.queueMaxPageRecords`.                                                                                                                                           |
| `melofon.queueMaxPageRecords`  | integer >= 1                                                                          | 500                         | Maximum native player queue page size.                                                                                                                                                                                    |
| `melofon.logPageRecords`       | integer 1-1000                                                                        | 1000                        | Default records per native log page.                                                                                                                                                                                      |
| `melofon.eventsHeartbeatMs`    | integer 1000-25000                                                                    | 25000                       | Events heartbeat and session recheck interval in ms.                                                                                                                                                                      |
| `melofon.eventsMaxIds`         | integer 1-100                                                                         | 100                         | Maximum IDs per event name before sending `"*"`.                                                                                                                                                                          |
| `melofon.eventsDrainMs`        | integer 1-2147483647                                                                  | 25                          | Retry interval in ms while an events socket has pending output.                                                                                                                                                           |
| `melofon.jsonMaxBytes`         | integer 1-65536                                                                       | 65536                       | Standard native JSON request byte cap.                                                                                                                                                                                    |
| `melofon.queueJsonMaxBytes`    | integer >= 1                                                                          | 2097152                     | JSON request byte cap for the saved client queue PUT.                                                                                                                                                                     |
| `melofon.cookieMaxAgeSeconds`  | integer >= 1                                                                          | 34560000                    | Browser session cookie lifetime in seconds (400 days by default).                                                                                                                                                         |
| `setup.jsonMaxBytes`           | integer 1-65536                                                                       | 65536                       | First-run setup JSON request byte cap.                                                                                                                                                                                    |
| `log.ringRecords`              | integer 100-20000                                                                     | 1000                        | Redacted log records retained in memory.                                                                                                                                                                                  |
| `persistence.retryBackoffMs`   | integer[]; each 1-600000                                                              | `[1000, 2000, 5000, 30000]` | Delays in ms when retrying saves; repeats the last delay while running. An empty list uses the defaults.                                                                                                                  |
| `persistence.shutdownRetries`  | integer >= 0                                                                          | 2                           | Extra attempts to save pending data during shutdown.                                                                                                                                                                      |

### Library, scans and artwork

| Key                            | Type and limits                                             | Default                                                                | Meaning                                                                                               |
| ------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `catalog.ignoredArticles`      | string[]; each a nonempty word without whitespace or commas | `["The", "El", "La", "Los", "Las", "Le", "Les", "Os", "As", "O", "A"]` | Leading words ignored in name sorting; `[]` disables stripping. Changes emit `libraries` (`catalog`). |
| `scan.tagParseTimeoutSeconds`  | number 0.001-3600                                           | 30                                                                     | Time limit to parse tags for a file after the worker starts.                                          |
| `scan.tagWorkerStartupSeconds` | number 0.001-3600                                           | 120                                                                    | Time limit for a tag parser worker to start.                                                          |
| `scan.tagParseMaxBytes`        | integer >= 1                                                | 20971520                                                               | Byte budget for tag parsing.                                                                          |
| `scan.problemListLimit`        | integer 1-1000                                              | 1000                                                                   | Maximum scan problems retained in the recent problem list.                                            |
| `uploads.maxMegabytes`         | integer >= 1                                                | 4096                                                                   | Maximum library upload size in MiB, including streaming bodies.                                       |
| `uploads.maxConcurrent`        | integer >= 1                                                | 4                                                                      | Concurrent admitted library uploads.                                                                  |
| `cleanup.maxMegabytes`         | integer >= 1                                                | 1024                                                                   | Maximum size in MiB of a song sent for cleanup, including streaming bodies.                           |
| `cleanup.maxConcurrent`        | integer >= 1                                                | 2                                                                      | Songs being cleaned at the same time, including responses still being sent.                           |
| `scan.progressIntervalMs`      | integer 1000-2147483647                                     | 1000                                                                   | Interval in ms for scan progress reporting.                                                           |
| `artwork.jpegQuality`          | integer 1-100                                               | 75                                                                     | Quality used when encoding artwork renditions.                                                        |
| `artwork.maxSourceMegabytes`   | number >= 0                                                 | 20                                                                     | Source artwork size cap in MiB.                                                                       |
| `artwork.maxPixels`            | integer >= 1                                                | 64000000                                                               | Pixel budget for artwork processing.                                                                  |
| `artwork.maxConcurrentResizes` | integer >= 1                                                | `C` (below)                                                            | Maximum concurrent artwork processing jobs.                                                           |
| `artwork.maxQueuedResizes`     | integer >= 0                                                | `2 * C`                                                                | Maximum waiting artwork jobs when all slots are busy.                                                 |
| `artwork.cacheMegabytes`       | number >= 0                                                 | 100                                                                    | Artwork rendition cache budget in MiB; 0 disables retention.                                          |
| `artwork.playlistTileSize`     | integer >= 1                                                | 300                                                                    | Playlist collage tile edge in pixels (two tiles per side).                                            |
| `artwork.radioTileSize`        | integer 64-2048                                             | 512                                                                    | Generated radio artwork edge in pixels.                                                               |
| `artwork.radioTileCharacters`  | integer >= 1                                                | 512                                                                    | Text limit for generated radio artwork.                                                               |
| `artwork.facts.startupSeconds` | number 0.001-3600                                           | 120                                                                    | Time limit for the artwork scanning worker to start.                                                  |
| `artwork.facts.computeSeconds` | number 0.001-3600                                           | 30                                                                     | Time limit to compute artwork facts per worker request.                                               |
| `hatData.maxImageBytes`        | integer >= 1                                                | 20971520                                                               | Byte limit on an image stored by a hat.                                                               |
| `hatData.maxImagePixels`       | integer >= 1                                                | 64000000                                                               | Pixel limit on an image stored by a hat.                                                              |
| `lyrics.maxBytes`              | integer >= 1                                                | 1048576                                                                | Size cap in bytes for a lyrics source.                                                                |
| `lyrics.legacyCandidates`      | integer 1-10                                                | 10                                                                     | Maximum candidate songs to inspect in a legacy title/artist lyrics lookup.                            |

`C` is half the server runtime's reported hardware concurrency rounded
down, with a minimum of 2.

### Players, speakers and web audio

| Key                                  | Type and limits                                      | Default                     | Meaning                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `playback.queueLimit`                | integer 1-9007199254740990                           | 8192                        | Maximum entries per server player queue; an over-limit addition is rejected in full.                                        |
| `playback.shuffleMethod`             | `"melofon"`, `"preshuffle"` or `"random"`            | `"melofon"`                 | Server-wide shuffle method. A change reapplies shuffle on players that have it on.                                          |
| `playback.reshuffleOnAdd`            | boolean                                              | `false`                     | Reshuffle the upcoming queue with a newly appended batch when `melofon` or `preshuffle` is active. Does not affect `"mix"`. |
| `playback.sessionGraceMinutes`       | number >= 0                                          | 30                          | Grace period after the projected end of a playing or starting client report.                                                |
| `playback.pausedSessionMinutes`      | number >= 0                                          | 30                          | Time after the last paused report before it expires.                                                                        |
| `playback.sessionSweepSeconds`       | number 0.01-3600                                     | 1                           | Maximum seconds late to remove an expired client playback report.                                                           |
| `playback.source.prepareBytes`       | integer 2048-16777216                                | 1048576                     | Byte budget for inspecting a web source before adding it to a queue.                                                        |
| `playback.source.prepareTimeoutMs`   | integer 1-60000                                      | 2000                        | Time budget in ms for that preflight.                                                                                       |
| `playback.source.retryBackoffMs`     | integer[]; each 0-600000                             | `[1000, 2000, 5000]`        | Delay per web-source playback retry in ms; `[]` disables retries.                                                           |
| `playback.source.retryResetAudioMs`  | integer 1-3600000                                    | 30000                       | Audio delivery in ms within one attempt before the retry budget replenishes.                                                |
| `speakers.preparationSeconds`        | number 0.01-60                                       | 5                           | Maximum wait to prepare selected speakers before playback.                                                                  |
| `airplay.mdns`                       | boolean                                              | `true`                      | Discover AirPlay speakers on the local network. Turning discovery off does not disable explicit preparation.                |
| `airplay.retry`                      | number[]; each 0-60                                  | `[0, 2, 5, 10, 20, 30, 60]` | AirPlay retry delays in seconds; `[]` disables retries.                                                                     |
| `airplay.pairingSeconds`             | number 0.01-600                                      | 120                         | Maximum lifetime of an explicit speaker pairing operation.                                                                  |
| `airplay.defaultSpeakerVolume`       | integer 0-100                                        | 25                          | Starting volume for AirPlay speakers without a saved level.                                                                 |
| `airplay.connectionStrategy.default` | string: `"melofon"`, `"owntone"` or `"audiostation"` | `"melofon"`                 | Connection strategy assigned to new AirPlay outputs.                                                                        |
| `radio.resolveTimeoutSeconds`        | number 0.001-600                                     | 10                          | Time budget for one attempt to resolve a radio source.                                                                      |
| `radio.playlistMaxBytes`             | integer 1-1048576                                    | 65536                       | Byte cap per radio playlist document.                                                                                       |
| `radio.playlistMaxDepth`             | integer 1-32                                         | 4                           | Maximum radio playlist nesting depth.                                                                                       |
| `radio.playlistMaxDocuments`         | integer 1-1024                                       | 16                          | Maximum playlist documents in a radio resolution traversal.                                                                 |
| `radio.playlistMaxEntries`           | integer 1-8192                                       | 128                         | Maximum playlist entries in a radio resolution traversal.                                                                   |
| `radio.playlistProbeBytes`           | integer 16-65536                                     | 512                         | Bytes to inspect when distinguishing an unlabelled playlist from audio.                                                     |
| `radio.sourceRequestsPerMinute`      | number 1-600000                                      | 600                         | Per-host radio source request rate.                                                                                         |
| `radio.maxArtworkBytes`              | integer >= 1                                         | 20971520                    | Radio artwork byte cap for uploads and downloads.                                                                           |
| `radio.maxArtworkPixels`             | integer >= 1                                         | 64000000                    | Radio artwork pixel cap.                                                                                                    |
| `radio.artworkTimeoutMs`             | integer >= 1                                         | 10000                       | Timeout for a radio artwork download in ms.                                                                                 |
| `radio.artworkRequestsPerMinute`     | integer >= 1                                         | 60                          | Per-host request rate for radio artwork downloads.                                                                          |

### Audio encoding and video HLS

| Key                                | Type and limits                                                                                                            | Default                                                                              | Meaning                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `media.transcode.mp3.bitRateKbps`  | integer >= 1                                                                                                               | 192                                                                                  | Default MP3 transcoding bitrate in kbps.                                      |
| `media.transcode.aac.bitRateKbps`  | integer >= 1                                                                                                               | 160                                                                                  | Default AAC transcoding bitrate in kbps.                                      |
| `media.transcode.opus.bitRateKbps` | integer >= 1                                                                                                               | 128                                                                                  | Default Opus transcoding bitrate in kbps.                                     |
| `media.transcode.ogg.bitRateKbps`  | integer >= 1                                                                                                               | 192                                                                                  | Default Ogg Vorbis transcoding bitrate in kbps.                               |
| `media.input.probeBytes`           | integer >= 1                                                                                                               | 65536                                                                                | Demuxer input probing byte budget for web audio.                              |
| `media.input.openBytes`            | integer >= 1                                                                                                               | 1048576                                                                              | Maximum bytes read while opening web audio input.                             |
| `media.input.openTimeoutMs`        | integer >= 1                                                                                                               | 10000                                                                                | Time budget in ms for opening web audio input.                                |
| `media.input.bufferBytes`          | integer >= 1                                                                                                               | 1048576                                                                              | Buffer byte budget for web audio input.                                       |
| `media.hlsCacheMegabytes`          | number >= 0                                                                                                                | 2048                                                                                 | HLS cache budget in MiB; 0 prevents retaining unused renditions.              |
| `media.hls.segmentSeconds`         | integer >= 1                                                                                                               | 10                                                                                   | Target HLS segment duration in seconds.                                       |
| `media.hls.audioKbps`              | integer >= 1                                                                                                               | 128                                                                                  | HLS audio bitrate in kbps.                                                    |
| `media.hls.videoKbps`              | integer >= 1                                                                                                               | 2000                                                                                 | Default HLS video bitrate setting when no bitrate was requested.              |
| `media.hls.threads`                | integer >= 1                                                                                                               | 2                                                                                    | Video encoding threads per rendition.                                         |
| `media.hls.preset`                 | string: `"ultrafast"`, `"superfast"`, `"veryfast"`, `"faster"`, `"fast"`, `"medium"`, `"slow"`, `"slower"` or `"veryslow"` | `"veryfast"`                                                                         | H.264 encoder speed preset.                                                   |
| `media.hls.quality`                | integer 0-51                                                                                                               | 23                                                                                   | H.264 constant-rate-factor quality when no bitrate was requested.             |
| `media.hls.ladder`                 | string[]; each `^[1-9][0-9]*@[1-9][0-9]*x[1-9][0-9]*$`                                                                     | `["500@426x240", "1000@640x360", "2000@854x480", "4000@1280x720", "8000@1920x1080"]` | `kbps@widthxheight` bounding boxes for bitrate-only requests; never upscales. |
| `media.hls.maxRenditions`          | integer >= 1                                                                                                               | 8                                                                                    | Maximum renditions in one HLS request.                                        |
| `media.hls.maxDimension`           | integer >= 1                                                                                                               | 4096                                                                                 | Maximum width or height in pixels for an HLS output.                          |
| `media.hls.maxKbps`                | integer >= 1                                                                                                               | 100000                                                                               | Admission cap in kbps, checked separately against video and audio settings.   |

### Lookups, references, podcasts and shares

| Key                              | Type and limits                       | Default                                                                | Meaning                                                                                    |
| -------------------------------- | ------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `net.maxRedirects`               | integer 0-20                          | 5                                                                      | Redirect limit for outbound lookup and media requests.                                     |
| `net.streamOpenTimeoutSeconds`   | number 0.001-600                      | 10                                                                     | Default time to open an outbound response stream.                                          |
| `net.streamBodyIdleSeconds`      | number 0.001-600                      | 10                                                                     | Maximum idle wait for demanded outbound stream body data.                                  |
| `net.streamBufferBytes`          | integer 1-1048576                     | 65536                                                                  | Buffer byte budget for outbound response streams.                                          |
| `lookups.requestTimeoutSeconds`  | number 0.001-600                      | 10                                                                     | Default time limit to get response headers for a bounded fetch.                            |
| `lookups.bodyIdleSeconds`        | number 0.001-600                      | 10                                                                     | Seconds a download, or a song sent to the server, may go without any bytes.                |
| `lookups.requestAttempts`        | integer 1-10                          | 2                                                                      | Attempt limit for a retryable outbound fetch, including the first attempt.                 |
| `lookups.jobTimeoutSeconds`      | integer 5-600                         | 60                                                                     | Lookup job time limit in seconds.                                                          |
| `lookups.maxAttempts`            | integer 1-10                          | 3                                                                      | Attempt limit per lookup job.                                                              |
| `lookups.retryDelaysSeconds`     | integer[]; each >= 1                  | `[60, 600]`                                                            | Lookup job retry delays in seconds.                                                        |
| `lookups.doneRetentionDays`      | integer 1-3650                        | 30                                                                     | Retention period for finished and failed lookup jobs.                                      |
| `lookups.imageMaxMegabytes`      | integer 1-200                         | 20                                                                     | Download size cap in MiB for lookup and podcast images.                                    |
| `reference.order`                | string[]; each `^[a-z0-9][a-z0-9-]*$` | `[]`                                                                   | Priority order of reference plugin IDs; unlisted providers follow the listed ones.         |
| `reference.refreshHours`         | number 0.001-87600                    | 24                                                                     | Age in hours at which reference facts are due for a refresh.                               |
| `reference.maxListItems`         | integer 1-10000                       | 100                                                                    | Maximum items returned per reference list.                                                 |
| `reference.matchThreshold`       | number 0-1                            | 0.85                                                                   | Minimum fuzzy name similarity for matching external reference data to the library.         |
| `reference.ignoredArticles`      | string[]                              | `["The", "El", "La", "Los", "Las", "Le", "Les", "Os", "As", "O", "A"]` | Leading words ignored during reference name matching, independent of catalog sort order.   |
| `reference.radioAlbumSeeds`      | integer 1-10000                       | 5                                                                      | Number of album songs used as seeds when generating an album mix.                          |
| `reference.radioSimilarArtists`  | integer 1-10000                       | 15                                                                     | Number of similar artists requested for the artist mix candidate pool.                     |
| `reference.radioMinTopTracks`    | integer 1-10000                       | 20                                                                     | Minimum number of top-track candidates requested per artist in an artist mix.              |
| `reference.radioArtistWeight`    | number 1-100                          | 3.5                                                                    | Extra weight for the seed artist's tracks in the mix.                                      |
| `podcasts.refreshHours`          | number 0.001-8760                     | 24                                                                     | Automatic podcast feed refresh interval.                                                   |
| `podcasts.maxFeedMegabytes`      | number 0.001-200                      | 10                                                                     | Podcast feed size limit in MiB.                                                            |
| `podcasts.requestTimeoutSeconds` | number 0.001-600                      | 60                                                                     | Seconds allowed for a whole feed or image request, or for an episode download to start.    |
| `podcasts.requestsPerMinute`     | number 1-600000                       | 60                                                                     | Per-host podcast request rate.                                                             |
| `podcasts.autoDownloadNewest`    | integer >= 0                          | 1                                                                      | Number of newest episodes considered for automatic download; 0 disables it.                |
| `podcasts.keepEpisodes`          | integer >= 0                          | 0                                                                      | Number of downloaded episodes to retain per channel; 0 keeps all.                          |
| `podcasts.maxEpisodeMegabytes`   | number >= 0.001                       | 1024                                                                   | Episode download size limit in MiB.                                                        |
| `sharing.enabled`                | boolean                               | `false`                                                                | Enable native share management, creating shares and serving public share media.            |
| `sharing.defaultExpirationDays`  | number >= 0                           | 365                                                                    | Days from creation to expiry when the caller supplies no expiry; 0 means immediate expiry. |
| `sharing.downloadableByDefault`  | boolean                               | `false`                                                                | Whether newly created shares allow downloads.                                              |
| `sharing.maxConcurrentStreams`   | integer >= 1                          | 4                                                                      | Maximum simultaneous media streams per share.                                              |
| `opensubsonic.similarSongsMax`   | integer 1-10000                       | 500                                                                    | OpenSubsonic similar songs count cap.                                                      |
| `opensubsonic.jsonp`             | boolean                               | `false`                                                                | Enable OpenSubsonic JSONP responses.                                                       |

### OwnTone account

`owntone.user` is a scalar string user reference with no static default. Its
first-admin seed is stored only when the key has never been written. Set an
existing user ID to select that account, or reset to `null` to disable access.
Neither a reset nor a stale ID is reseeded on restart.

### Plugin-specific settings

Every discovered plugin declares the two common keys below; `<id>` is the
plugin's ID. Additional properties come from its manifest. The built-in
properties are listed here; an installed override can change the available
properties and their schemas. Prefer `PATCH /api/v1/admin/plugins/{id}` for
host approvals: it rejects patterns outside the manifest request. Effective
approval is always limited to hosts the plugin requested.

| Key                                               | Type and limits                                                                | Default        | Meaning                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------- |
| `lookups.plugin.<id>.enabled`                     | boolean                                                                        | `true`         | Permit the lookup plugin to run.                                          |
| `lookups.plugin.<id>.hosts`                       | string[]; DNS-style labels with optional leading `*.`; no scheme, port or path | `[]`           | Operator-approved host patterns. Empty grants no outbound network access. |
| `lookups.plugin.deezer.settings.language`         | string                                                                         | `"en"`         | Biography language.                                                       |
| `lookups.plugin.deezer.settings.searchLimit`      | integer 1-100                                                                  | 50             | Artist search result limit.                                               |
| `lookups.plugin.deezer.settings.topTrackLimit`    | integer 1-100                                                                  | 100            | Top songs to fetch per artist.                                            |
| `lookups.plugin.deezer.settings.retrySeconds`     | integer 1-86400                                                                | 600            | Quota cooldown in seconds.                                                |
| `lookups.plugin.itunes-covers.settings.countries` | string[]                                                                       | `["us", "ru"]` | iTunes stores to search for covers.                                       |

## Workflows

### Sign in and stay signed in

1. Send username, password and an optional `deviceName` to `POST
   /api/v1/session`, with JSON and a matching `Origin`. The 201 response
   has `{me, key?}`. In a same-origin browser let the cookie jar keep
   the default HttpOnly cookie. In an app
   that supplies its own auth headers, send `use: "bearer"`, store the
   returned `key` securely, and send it in `Authorization: Bearer <key>`.
2. On app startup, call `GET /api/v1/me` with that credential to restore
   account and device state. Reuse the existing session; no token refresh
   endpoint is needed or provided. On 401 or an events close with 4401,
   discard the invalid login and ask the user to sign in again. Honor
   `Retry-After` on 429 instead of immediately retrying the password.
3. To sign out, call `DELETE /api/v1/session`, then discard the local
   credential and close the events connection. Changing a password
   invalidates all of that account's sessions.

### Browse and play an album on a player

1. Browse `GET /api/v1/albums` (optionally scoped with `libraryId`) and
   carry the album's `id` to `GET /api/v1/albums/{id}` to preview its tracks.
2. Call `GET /api/v1/players` and use the selected player's `id` (look
   for `isDefault` if no player was chosen). The player needs a usable
   speaker to start. List available speakers with `GET /api/v1/speakers`;
   to join an eligible speaker, `PUT
   /api/v1/players/{id}/speakers/{speakerId}` with no body or JSON `{}`.
3. `POST /api/v1/players/{id}/queue/items` with the JSON below to replace
   the queue and start from the first track. Omit `clear` to preserve the
   existing entries. The response lists added occurrences; fetch the
   player to read actual transport state. A refused start such as
   `no_target` leaves the queue unchanged.

```json
{
  "references": [{ "kind": "album", "id": "<albumId>" }],
  "clear": true,
  "startPlaying": true
}
```

### Follow a player live

1. Open the authenticated [events WebSocket](#events). After `hello`,
   load `GET /api/v1/players/{id}` and `GET /api/v1/players/{id}/queue`.
   If an invalidation arrives during a read, schedule another read.
2. Refetch player state on `players` with `state`, `options` or `volume`
   in `aspects`, or on `speakers` or `queue`. Refetch the queue on `queue`
   invalidations. For `view=upNext`, also refetch on `players` with the
   `state` aspect: navigation can move the start of this view without
   changing the player's `queueVersion` or emitting a `queue` invalidation.
   Match player IDs as strings, and refetch on `ids: "*"`. Refetch the
   list on `players` with the `list` aspect to track the default or detect
   removals. Frames do not include updated resource bodies.
3. After a disconnect, reopen and refetch your snapshots; there is no
   replay. On a signed-out close, restore the login first.

### Edit a queue safely

1. Read `GET /api/v1/players/{id}/queue?view=all`. Page with `offset`
   and `limit` as needed. Restart a paged read if `version` changes; do
   not combine pages from different versions.
2. Keep the occurrence's `entryId`, not its `songId` or current index.
   To move it, PATCH the item path with the final zero-based `position`
   and the read `expectedVersion`. With `queue-move-relative` advertised,
   also send `expectedCurrentEntryId` from the same page for positional
   moves, or use `{where: "next"}` to move after whichever item is current
   when the edit applies. To jump to an entry, or to clear only what comes
   next, use the single requests of `queue-play-entry`. For DELETE on an item or
   the whole queue, pass `expectedVersion` in the query. With
   `queue-remove-guarded` advertised, also pass `expectedCurrentEntryId` for an
   item, so that one which has just started is not removed. On queue add and
   copy, pass `expectedVersion` in the body to check the destination's version.
3. On 409 `queue_conflict`, refetch and recalculate the edit against the
   latest entries. Do not just substitute the returned version into an
   old edit.

### Stream a song in the client

1. For negotiated playback, `PUT /api/v1/me/playback-capabilities` with
   the current device's audio profiles. Without a declaration the audio
   stream defaults to MP3; an explicit `format` forces that encoder.
2. Play `GET /api/v1/songs/{id}/stream` with the session cookie (for a
   same-origin browser media element) or an HTTP client that can send the
   Bearer header. There is no credential query parameter. `HEAD` can
   check the negotiated response without starting an encoder. Handle
   `incompatible_media` by choosing a format the device can decode and
   the server can encode. Use byte ranges for originals; for transcodes,
   request a new stream with `offset` in seconds to start at a seek point.
3. Report actual local playback separately with `POST /api/v1/me/playback`
   if you want it reflected in now playing and listen history. Send the
   song ID, increasing run/sequence counters, state and position. Fetching,
   finishing or disconnecting a stream does not itself report a play.

## Other APIs

`/setup` serves first-run setup. `/share` serves public share pages and media.
Core operator routes are served at `/_/`; except for the health probe, they
are loopback-only. See [the server documentation](README.md) for these routes.

### Health

`GET /_/health` is public and reads memory without issuing database statements.
An open store returns HTTP 200 `{"ok":true}` even while ordinary saves wait.
If the current database operation has run for more than 10 seconds, it adds
`"database":{"waitingMs":...}` but stays 200. This diagnostic does not mean
the server should be restarted.
A published save that failed and remains pending retry returns HTTP 503
`{"ok":false,"persistence":{"pendingWrites":...}}`; success clears that failure.
A missing, closing, closed or failed store returns HTTP 503 `{"ok":false}`.

### OpenSubsonic

For existing Subsonic clients, use the [OpenSubsonic specification](https://opensubsonic.netlify.app/)
on `/rest` under the default listener's serving prefix. This hat uses
Subsonic credentials, not native cookie or Bearer sign-in. Use the public
`getOpenSubsonicExtensions` operation to discover extensions. See the
README on [form POST](README.md#opensubsonic-capabilities-and-form-post),
[versions, logins and JSONP](README.md#opensubsonic-versions-logins-and-jsonp),
and [catalog sync and selection](README.md#opensubsonic-catalog-sync-and-selection).
`GET`, form `POST`, and `HEAD /rest/download` (also `.view`) accept
`id3v23=true` to rewrite ID3v2.4 tags on MP3 downloads, including MP3 entries
in album, artist, and playlist ZIPs. The default serves the original tags.

### OwnTone

The [OwnTone JSON API](https://owntone.github.io/owntone-server/json-api/)
is separate from `/api/v1` and controls the household default player.
`owntone.user` selects the account for playlist browsing, search and queue
expansion by stable user ID. It initially selects the first admin and resolves
the current username on each use, preserving selection across renames and
restarts. An administrator can change it through the settings API. Listing
remains own-only; lookup keeps existing playlist visibility. Reset or a missing
account gives empty lists and not-found lookups, without falling back.
On the OwnTone listener, use root paths such as `/api/player`; the
default HTTP port is 3689, and `/api/config` reports the mapped notify
WebSocket port (3688 by default). See the README on
[player controls](README.md#player-controls),
[web sources](README.md#core-radio-playlist-resolution), and
[serving in a sub-folder](README.md#serving-in-a-sub-folder).
