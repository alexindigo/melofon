# Manual household driver

This session is a manual tool, never a CI or commit-hook job.
`session.ts`, `server.ts`, `world.ts` and the other process entries do not
declare tests and must not be imported by a test.
Only the top-level `tests/household-*.test.ts` files are tests: pure,
quick checking/replay logic, with no server, browser or endurance loop.
The normal test runner discovers top-level files, not this directory.

From a prepared checkout on the approved project container host:

```sh
tests/household/run --qualify --minutes=2 --seed=2810
tests/household/run --minutes=30 --seed=2811
tests/household/run --podcasts --place --minutes=30 --seed=2811
```

The independent probe records process CPU throughout the session. A
`busy-loop` alarm means at least 30 seconds near one core (>=90 percent)
during an explicit no-media/scan/download-demand window. Existing quiet
measurements keep their 25-second settling period, then observe a 31-second
window when no scan, local playback or queued/downloading episode is active.
Health and event observers continue. Active decoding is not labeled idle.

`unanswered-without-write-hold` means the server stays silent through the
existing five-second health request guard while the neighboring control
still answers and no entered write hold or intentional restart explains it.
Hold detection requires both `SLOW_FLAG` and the native `SLOW_HELD` marker;
arming a hold alone is not proof that a native write entered it. Both alarms
are serious session findings. Sampling gaps, host stalls and PID changes
reset the consecutive-condition trackers rather than becoming idle CPU time.

From the same approved container, qualify these alarms with real process
faults before relying on a session result:

```sh
deno run --allow-all tests/household/qualify-busy.ts \
  --out=/app/.test-tmp/household-busy-qualification
```

The worker fault burns CPU while health still answers; the main-thread fault
stops HTTP progress. The unchanged monitor thresholds must detect their
respective alarms. Qualification is manual, not CI or a hook. Its parent
owns deadlines and terminates/joins every fixture process afterward.

The wrapper builds the native helper and web assets in a container, then
runs one session in an isolated internal network. It defaults to the project
browser image, 1 CPU, 2 GiB memory with no extra swap, and 512 PIDs.
`HOUSEHOLD_CPUS`, `HOUSEHOLD_MEMORY`, `MELOFON_TEST_IMAGE`, `HOUSEHOLD_NAME`
and `HOUSEHOLD_WORK` override these task-local settings. `HOUSEHOLD_WORK`
is mounted at `/household`; pass `--out=/household/<run>` to save evidence there.
Run only one session at a time.

Qualification injects missing receiver observations, a held API position
and a ten-second API position jump, the jump once more with crossfade on.
These are intentional observation faults, not product corruption. It must emit
`calibration-passed` with all three.
It uses a long marked song, takes approximately two minutes after setup,
and does not start the random household session.

Normal sessions supplement seeded actions with deterministic scenarios.
Queue comparisons retain occurrence IDs and typed references, including
downloaded episodes. Named-entry playback uses the advertised
`POST /players/{id}/play {entryId}` contract, which calls core `playEntry`;
plain Play is still resume, not a queue jump. Resource observations count
the timers that actually exist; they assume no fixed idle polling cadence.
HTTP readiness is distinct from startup scan completion.

Defaults keep each scheduled server process for 20 minutes and take quiet
resource samples every 5 minutes (first due at 2 minutes, plus a final sample).
Existing quiet measurements use Pause, not Stop, before their unchanged
settling/quiet windows, so saved-place comparisons observe actual pause saves.
The documented 30-minute run can collect at least three samples in one process.
`growthPerHour` reports one result per sampled process, with its PID and sample
count; fewer than three samples, or changed PID, prints `"not measured"`.
Recovery restarts can prevent a result; short runs or overriding
`--restart-minutes` / `--quiet-minutes` can too. Processes are never mixed.
Unexpected action checks and unknown API refusals are session problems;
known moving-queue/unavailable-output refusals remain recorded attempts only.

Receivers use sampled decoded presentation on measured wire clocks, not
packet arrival. Browsers are separate headless Chromium processes and have
muted physical output. Persistent-silence checks cannot rule out every short
glitch. Trace and summary files retain alarms and intentional faults;
never describe a nonzero run as a silent pass.

While two copies overlap in a crossfade, the sample blends their marks and
names no second. Such readings are not compared; `positionReadings` in the
summary counts them beside the compared ones. A short looped song with a long
crossfade overlaps all the time: there only the shown position's own course is
checked, also where each loop goes on.

`driverStandstills` counts the times when the driver itself did not run, for
example in a blocking write of its trace. They are taken off answer times and
are no finding about the server.

`--podcasts` adds four offline, marked FLAC enclosures to the local RSS host.
The deterministic pass subscribes and deletes a temporary subscription while
songs play, downloads two episodes, and refreshes the feed to discover two
more. It explicitly plays an episode occurrence in a mixed queue, kills and
restarts the server, removes the playing copy without interrupting its lease,
and observes natural advancement before a graceful restart. Each restart
compares subscriptions, episode IDs, copy availability and mixed queue
occurrence/reference identities, as well as the existing song ledgers.

In a real browser, an episode plays alone while the saved song queue remains
unchanged. Natural episode end must restore that queue's song and paused
position; Play must then resume it. Seeded actions also mix, download, delete
and refresh episodes during the remaining session. No per-person podcast
progress API is assumed by the original scenarios.

Add `--podcasts --place` to observe both people's saved episode places once a second.
`--place` alone has no episode source, so it is refused like every other
combination in which nobody would watch: with `--qualify`, or a place fault
without `--place`. A person who cannot sign in, or a first reading which fails,
ends the setup. A session without one place comparison reports
`place-not-compared` and fails.
Its active rules and skipped comparisons are counted in `summary.json`;
alarms retain the preceding actions in the trace and stop nothing.
For manual qualification only, `--place-fault=drop`, `other` or `old` injects one server-side save fault
only at the target speaker's paused position; a receipt proves that its effect
is there, and a missed injection fails the qualification.
`--place-fault=historical` changes a previously played episode, without a person
acting on it, once the watch has read that the player left, and has read once
more after that. The late save of the player itself is not observed. Should it
still come after the fault, it undoes that. If that happens before the watch has
read the fault, the run fails with a missing alarm. Later it may go unnoticed:
the next `play` skips the comparison. Each fault has to raise its own alarms,
each once: they are `fault-alarm` in the trace. Any other one is a problem, so
only a run which exits 0 qualifies.
`--place-fault=again` restarts the server twice while the admin hears a finished
episode once more, before its new place is saved. The first restart is as it should be and has to stay silent;
at the second one the place is set back to 0, which has to raise the alarm.

A restart has to keep the saved place. If a person has started or moved an
episode to before it, or a finished one has its turn again, it has to keep what
the player had reached instead, until a new place has been saved.

A request which ran out of time only because the driver itself stood still is
`driver-stood-still` in the trace and no problem. `driver-standstill` tells how
long the driver needed for a write of its own trace, `ownWriteMs`.
Seeded mixed queues start with their downloaded episode so existing random
pauses can exercise saved episode places; there are no extra pause scenes.
The backwards-only rule was withdrawn after two false alarms (natural replay
and a delayed Previous save), per the small-observer brief. Avoiding those
would require tracking pending playback saves. `placeWatchDisabled` reports
this explicitly; unrelated-person, restart and pause rules remain active.
Pause comparisons skip players sharing one person's saved episode row: two
different paused positions cannot both equal the last acknowledged save.
