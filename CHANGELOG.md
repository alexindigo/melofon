# Changelog

## [0.5.13] - 2027-01-02

**Upgrade if your data folder is on a disk that is sometimes slow or asleep.** While Melofon waited for such a disk to save something, everything else waited with it. New: Melofon can suggest tidy names for your music files. Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

After the update from v0.5.12, no cover or preview is computed again.

### A slow data disk holds up much less (#196)

- While a save waits for the disk, browsing, search, covers, starting a song and adding to a queue go on. In a test with a disk that hung for 30 seconds, 44 of 45 requests got through (v0.5.12: 6), and 136 songs could be added to a queue (v0.5.12: 2).
- Many quick changes to a queue are saved together, and Melofon still stops quickly after that.
- The start of a scan no longer holds others up: 0.13 s instead of 1.2 s with 50,000 songs.

### Tidy file names (#179, #203)

- Melofon can suggest tidy file and folder names made from the tags of your songs. It is off until you turn it on for a library: Settings, Libraries & Scans, "File names". You choose the template and see examples first.
- You find the suggestions under Suggestions, with the old and the new path of every file. Nothing moves before you accept it, and you can undo it.
- Songs keep their plays, ratings, bookmarks and places in playlists. No file is ever replaced. If Melofon is stopped in the middle of a move, it goes on at the next start.
- A song that is playing or being downloaded goes on while it moves.
- Other programs that use the same files find them under their new names.
- There are no suggestions for albums with a missing tag, and none for a library that is read-only or on a disk without hard links. If only one folder is read-only, Melofon tells you when you accept.

### Lookups (#199)

- If a lyrics file, a cover or an artist photo disappears at a bad moment, Melofon looks for a replacement at once. Before, that could wait until the next scan.

### Log (#193, #194, #197, #200)

- If the next song can't be opened for 5 seconds, the log says which song waits, for what, and how it ended.
- Stopping Melofon during a scan, and an app that no longer waits for its answer, are no longer logged as errors.

### Going back to an older version

- You can go back to v0.5.12 with the same data. Files that were moved keep their new names, and their songs keep everything. Suggestions for file names show an error there when you accept them; nothing is moved.
- If Melofon was killed in the middle of a move, v0.5.12 lists that song twice until you upgrade again.

### Known limits

- If Melofon is killed while its data disk hangs, changes that it had already confirmed meanwhile are lost. A normal stop saves them.
- While a disk holds up a save, these still wait for it: ratings, new playlists, bookmarks, a new sign-in, and the overview of all players.
- A music folder that hangs, for example on a network drive, can still hold up other requests, the start and the stop. We are working on that.
- File names: for a moment during a move, an album shows the placeholder instead of its cover. If two albums share a folder and its cover file, the cover stays behind when the first one moves; Undo brings it back. If two old names differed only in capital letters, that move can't be undone. Lyrics files with a language in their name (`song.en.lrc`) stay where they are. After Undo for several albums of one artist, an empty artist folder can stay.
- During a refresh, a line "Loading ..." moves some lists down for a moment, so a click or a dragged song can land in the wrong place. Moves in playlists and the queue can be lost while the page saves or the next song starts.
- If you limit processes or threads (`--pids-limit`), allow at least 512. If the system refuses a thread, the audio library ends the server without a message.
- Memory grows with use, in a library below Melofon. A test household with constant activity went from 380 MB to 1 GB in 3 hours with v0.5.8. A restart frees it.
- FLAC files with an embedded cover, or with comments such as `TOTALTRACKS`, can't get a tag fix or lyrics yet. The fix is offered, refused after Accept, and the file stays as it is. Setting a cover works. Earlier versions do the same.
- FLAC files with an APE tag behind the sound can't be changed any more, and a fix made there with v0.5.10 or older can't be undone.
- Saving a FLAC of about 1 GB can take longer than the 60 seconds a job may take, if the machine is very busy. The save then fails and the file stays as it is.
- Undo of a tag fix brings all values back, but not always the same bytes.
- In a library that is mounted read-only, a tag fix is accepted at first and then can't be saved. Earlier versions do the same.
- After a hard crash while a song is being changed, a copy of it (`.tags-...`) can stay in its folder. The song itself is always whole.
- If a damaged music file makes the tag reader loop forever, the scan skips it after 30 seconds, but one processor core stays busy until the next restart. We don't know of such a file.
- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- If a drive is away and a scan finds a copy of one of its songs elsewhere, the copy can take over the plays and ratings. The original starts from nothing once the drive is back.
- An app that loaded a playlist while a song was missing, and replaces it after the song is back, still removes that song. This affects OpenSubsonic apps.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.12](https://github.com/alexindigo/melofon/compare/v0.5.12...v0.5.13)

## [0.5.12] - 2026-12-31

**Upgrade if your song titles have accents, or if your library is large.** After every start, Melofon stood still for several seconds, and the speakers could fall silent. Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

After the update from v0.5.11, no cover or preview is computed again.

### No more standstill (#188, #190, #189, #191)

- After each start, Melofon checks the tags of all songs. Nothing else got a turn meanwhile: about 6 s with 5,000 songs whose titles have accents, and 3 to 6 s with 50,000 songs. Now requests are answered and music plays on.
- That check is also much faster for titles with accents, with the same suggestions.
- Melofon never waits for its log any more. If whoever reads it was stuck, for example the log of a container on a hanging disk, the whole server stood still and couldn't be stopped. Now lines without room are left out, and the log says how many. The log inside Melofon keeps them.

### Your library (#187, #186)

- A song that another program moved or renamed keeps its plays, ratings, bookmarks and places in playlists, also when only its new folder is scanned.
- After you choose a new cover or artist photo, the small previews are there right away, also in playlists. Before, they came with the next scan.
- After you decide about lyrics, the song is done at once.

### Suggestions (#185)

- Lyrics you already chose no longer come back as a suggestion after a scan, neither whole nor in part. Wrong suggestions of earlier versions go away after the update.
- Apps hear of new suggestions for covers, photos and lyrics when a scan ends.

### Going back to an older version

- You can go back to v0.5.11 with the same data. Lyrics you already chose are suggested again there after a scan; that goes away when you upgrade again.
- For v0.5.10 and older, the notes of [0.5.11](https://github.com/alexindigo/melofon/releases/tag/v0.5.11) and [0.5.10](https://github.com/alexindigo/melofon/releases/tag/v0.5.10) apply.

### Known limits

- While a disk holds up a write, these still wait for it: adding to a queue, browsing and searching, starting a stream in an app or in the browser, a new sign-in, and the overview of all players.
- During a refresh, a line "Loading ..." moves some lists down for a moment, so a click or a dragged song can land in the wrong place. Moves in playlists and the queue can be lost while the page saves or the next song starts.
- If you limit processes or threads (`--pids-limit`), allow at least 512. If the system refuses a thread, the audio library ends the server without a message.
- Memory grows with use, in a library below Melofon. A test household with constant activity went from 380 MB to 1 GB in 3 hours with v0.5.8. A restart frees it.
- FLAC files with an embedded cover, or with comments such as `TOTALTRACKS`, can't get a tag fix or lyrics yet. The fix is offered, refused after Accept, and the file stays as it is. Setting a cover works. Earlier versions do the same.
- FLAC files with an APE tag behind the sound can't be changed any more, and a fix made there with v0.5.10 or older can't be undone.
- Saving a FLAC of about 1 GB can take longer than the 60 seconds a job may take, if the machine is very busy. The save then fails and the file stays as it is.
- Undo of a tag fix brings all values back, but not always the same bytes if the file had an ID3 tag.
- After a hard crash while a song is being changed, a copy of it (`.tags-...`) can stay in its folder. The song itself is always whole.
- If a damaged music file makes the tag reader loop forever, the scan skips it after 30 seconds, but one processor core stays busy until the next restart. We don't know of such a file.
- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- If a drive is away and a scan finds a copy of one of its songs elsewhere, the copy can take over the plays and ratings. The original starts from nothing once the drive is back. v0.5.11 did this only with a scan of everything.
- At the start of a scan of a very large library, everything waits for a moment: about 2 s with 50,000 songs, 0.2 s with 5,000.
- An app that loaded a playlist while a song was missing, and replaces it after the song is back, still removes that song. This affects OpenSubsonic apps.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.11](https://github.com/alexindigo/melofon/compare/v0.5.11...v0.5.12)

## [0.5.11] - 2026-12-30

**Upgrade if you have many playlists, radio stations or podcasts, or FLAC files with old tags.** Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

After the update from v0.5.10, Melofon checks once more which open or refused tag fixes it can save. Covers and lookups are not checked again. Coming from an older version, all covers, photos and lyrics are checked once in the background.

### Playlists, radio stations and podcasts (#181, #182, #183)

- The lists open much faster. With 5,000 songs and 20 playlists, one request takes about 0.1 s instead of 0.4 s, and eight at once 0.4 s instead of 3 s. The first load of 40 playlists takes about 1 s instead of 3 to 5 s.
- Playlist covers that are not drawn yet no longer hold up the list. They appear by themselves when they are ready.
- The songs of a private playlist are no longer read before the right to see it is checked. Nobody saw anything they shouldn't have.

### Tag cleanup (#175, #180)

- FLAC files with old ID3 tags around them can be changed now.
- Every FLAC is compared before and after a save. Only if the sound and everything else in it are the same does the new file replace the old one. v0.5.10 could drop or move unusual parts of a FLAC without a word, for example data of the original WAV.
- After going back to v0.5.9 and upgrading again, a suggestion no longer says "2 of 3 songs have this cover" if all have it.

### Playback and web app (#180)

- FLAC in Ogg starts at the exact place near its end. It could start up to 26 s too early.
- Your newest place in an episode is kept even if an older save of the same page arrives late.

### For app developers (#181, #183)

- A playlist or station whose picture is not drawn yet has `artwork: null`. A `playlists` or `radio-stations` event names it when the picture is ready. See `API.md`.

### Going back to an older version

- You can go back to v0.5.10 with the same data. It refuses some FLAC files with old tags that v0.5.11 can save, and Undo for a few of them has to wait until you upgrade again.
- For v0.5.9 and older, the [0.5.10 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.10) apply.

### Known limits

- While a disk holds up a write, these still wait for it: adding to a queue, browsing and searching, starting a stream in an app or in the browser, a new sign-in, and the overview of all players.
- During a refresh, a line "Loading ..." moves some lists down for a moment, so a click or a dragged song can land in the wrong place. Moves in playlists and the queue can be lost while the page saves or the next song starts.
- If you limit processes or threads (`--pids-limit`), allow at least 512. If the system refuses a thread, the audio library ends the server without a message.
- Memory grows with use, in a library below Melofon. A test household with constant activity went from 380 MB to 1 GB in 3 hours with v0.5.8. A restart frees it.
- FLAC files with an embedded cover, or with comments such as `TOTALTRACKS`, can't get a tag fix or lyrics yet. The fix is offered, refused after Accept, and the file stays as it is. Setting a cover works. Earlier versions do the same.
- FLAC files with an APE tag behind the sound can't be changed any more, and a fix made there with v0.5.10 or older can't be undone.
- Saving a FLAC of about 1 GB can take longer than the 60 seconds a job may take, if the machine is very busy. The save then fails and the file stays as it is.
- Undo of a tag fix brings all values back, but not always the same bytes if the file had an ID3 tag.
- After a hard crash while a song is being changed, a copy of it (`.tags-...`) can stay in its folder. The song itself is always whole.
- If a damaged music file makes the tag reader loop forever, the scan skips it after 30 seconds, but one processor core stays busy until the next restart. We don't know of such a file.
- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- An app that loaded a playlist while a song was missing, and replaces it after the song is back, still removes that song. This affects OpenSubsonic apps.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.10](https://github.com/alexindigo/melofon/compare/v0.5.10...v0.5.11)

## [0.5.10] - 2026-12-29

**Upgrade if your library is large, if you listen in the web app, or if you tidy up tags.** Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

After the update, Melofon checks all covers, photos and lyrics once in the background. With 5,000 songs that took about 2 minutes, and music played on without a gap.

### Much less work after a scan (#160, #168, #170, #174, #177)

- After a scan, covers, photos and lyrics are looked for only where something changed. With 5,000 songs, the check of covers after a scan without changes needs 4 instead of 1,801 database queries, and one accepted tag fix 340 instead of 59,827.
- What could not be read, or belongs to a drive that is away, is tried again later. A stop or a crash loses nothing.
- The list of playlists opens much faster: about 0.8 s instead of 7 to 11 s with 20 playlists of 50 songs.
- An installation without sources for lookups no longer collects failed jobs.

### Tag cleanup (#156, #166, #173)

- MP3 files with APE, ID3v2.2 and other old tags can be changed now, and WAV files too. The sound stays bit for bit the same.
- v0.5.7 to v0.5.9 refused such files and left them unchanged. The first scan after the update asks about them again and looks at every WAV file once.
- Only fixes that can be saved are offered. If a file can't be changed without loss, it stays as it is, in most cases with the reason.
- An album's cover is saved song by song, so one refused file no longer stops the others.

### Playback (#176)

- Seeking to the very end of a song or episode no longer leaves the player stuck on pause: the rest is played, then the queue goes on. FLAC files were affected most.

### Web app (#169, #172)

- If a call, another app or unplugged headphones pause the music in the browser, the bar shows it, your place is saved, and Play goes on from there. Tested in Chromium, not on a phone yet.
- Your newest place in an episode is saved whenever you hide or leave the page, or sign out. A seek while loading is kept if you pause right after it.
- A click on something in a list is no longer lost because the list draws its rows again.

### Video (#165)

- Converting a video takes 22 or 23 threads instead of up to 66, at the same speed.

### Going back to an older version

- You can go back to v0.5.9 with the same data. What was changed there is noticed after upgrading again. Open fixes for WAV files are not shown there.
- v0.5.8 doesn't show or save places in podcasts; after upgrading again they are as they were before.
- v0.5.7 and older can't read a saved queue that contains podcast episodes. Remove the episodes from all queues before you go back.

### Known limits

- While a disk holds up a write, these still wait for it: adding to a queue, browsing and searching, starting a stream in an app or in the browser, a new sign-in, and the overview of all players.
- During a refresh, a line "Loading ..." moves some lists down for a moment, so a click or a dragged song can land in the wrong place. Moves in playlists and the queue can be lost while the page saves or the next song starts.
- If you limit processes or threads (`--pids-limit`), allow at least 512. If the system refuses a thread, the audio library ends the server without a message.
- Memory grows with use, in a library below Melofon. A test household with constant activity went from 380 MB to 1 GB in 3 hours with v0.5.8. A restart frees it.
- Undo of a tag fix brings all values back, but not always the same bytes if the file had an ID3 tag.
- After a hard crash while a song is being changed, a copy of it (`.tags-...`) can stay in its folder. The song itself is always whole.
- After going back to v0.5.9 and upgrading again, a suggestion can say "2 of 3 songs have this cover" although all have it.
- If a damaged music file makes the tag reader loop forever, the scan skips it after 30 seconds, but one processor core stays busy until the next restart. We don't know of such a file.
- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- An app that loaded a playlist while a song was missing, and replaces it after the song is back, still removes that song. This affects OpenSubsonic apps.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.9](https://github.com/alexindigo/melofon/compare/v0.5.9...v0.5.10)

## [0.5.9] - 2026-12-29

**Upgrade if you listen to podcasts, or if Melofon stops reacting while a disk is asleep or busy.** Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

### Your place in podcasts (#143, #145, #157, #158, #161, #162)

- Melofon remembers for each person where they stopped in an episode and what they have played: on speakers, in the web app and in apps that speak OpenSubsonic. Play continues there, on every device.
- The episode list shows how much is left. The menu of an episode has "Start over", "Mark as played" and "Mark as not played".
- When the queue goes on by itself, or somebody else presses Next, the place stays with the person who started the episode. Whoever chooses the episode themselves starts at their own place.
- For OpenSubsonic apps, places travel through bookmarks and playback reports. Removing a bookmark marks the episode as played. The calls of Tempus, DSub and Ultrasonic are tested after their source code, not on a phone yet.
- For apps: advertised as `podcast-progress`.

### The buttons work while a disk is stuck (#144, #147, #148, #151)

- A sleeping or busy disk can hold up a write for many seconds. Pause, Play, Next, seeking, volume, speakers, the player page and the queue no longer wait for it.
- Play was refused with "The selected output is not available" if the disk needed more than 5 seconds. Melofon now uses the speaker at once and saves afterwards.
- The health address always answers. A slow disk no longer counts as an error, so Docker doesn't restart a server that is still playing. A save that has failed still does.
- After Pause or Stop, the position shown is exactly the one that is saved.

### Reliability (#155, #163)

- The server could end without a message when a song started and the system limits threads, for example in a container. A song, app or browser stream, or cover now takes one thread instead of up to 41.
- If a speaker refused the connection, for example because it was switched off, the AirPlay library read memory it had already freed.
- If the AirPlay library ends the server, the server log now says why.
- An expired sign-in that could not be deleted is deleted later. Before, it could work again after a restart with idle expiry switched off.

### Web app (#145, #148, #158, #159)

- Next, Previous and seeking are no longer lost while a song or episode is still loading.
- Clicks on a speaker or a podcast are no longer lost while the list loads.
- A replaced cover, and a podcast's new cover, reach open pages by themselves.

### Faster artist lists (#152)

- A page of 24 artists needs 30 instead of 377 database queries. In our test it took 62 instead of 494 ms.

### Going back to an older version

- You can go back to v0.5.8 with the same data. It doesn't show or save places in podcasts; after upgrading again they are as they were before.
- v0.5.7 and older can't read a saved queue that contains podcast episodes. Remove the episodes from all queues before you go back.

### Known limits

- While a disk holds up a write, these still wait for it: adding to a queue, browsing and searching, starting a stream in an app or in the browser, a new sign-in, and the overview of all players.
- If you limit processes or threads (`--pids-limit`), allow at least 512. If the system refuses a thread, the audio library still ends the server without a message.
- Memory grows with use, in a library below Melofon, no faster than in v0.5.8. A test household with constant activity went from 380 MB to 1 GB in 3 hours. A restart frees it.
- If a damaged music file makes the tag reader loop forever, the scan skips it after 30 seconds, but one processor core stays busy until the next restart. We don't know of such a file.
- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- An app that loaded a playlist while a song was missing, and replaces it after the song is back, still removes that song. This affects OpenSubsonic apps.
- After a library change, the collage of a playlist can lack its blurred preview until the next scan. The cover itself is always shown.
- MP3 files with APEv2 or ID3v2.2 tags can't be changed yet. Suggested fixes for them are refused and the files stay as they are.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.8](https://github.com/alexindigo/melofon/compare/v0.5.8...v0.5.9)

## [0.5.8] - 2026-12-27

**Upgrade if Melofon is slow to come back after a restart, or stops answering during a library scan.** Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

All times below were measured with 6,000 songs on a busy machine.

### Answers right after a start (#135, #138, #141)

- Melofon answers 3 to 6 seconds after a restart, instead of 3 to 5 minutes. It shows the library of the last run and scans in the background. In one of the test runs it took 27 seconds.
- Songs that disappear for one scan, for example because a drive was missing, keep their places in saved queues and playlists. Melofon gives up a song in a queue only after a scan that could read every library. Plays and favorites that apps send for such songs are kept too.
- When several devices use "This browser", the one that saved last decides what plays.
- A failed scan at startup no longer stops the server. Admins see it in the app.

### Fast during scans (#129, #130)

- While a scan runs, the longest wait for an answer is 0.5 to 2.6 seconds, instead of up to 2 minutes. A scan now writes only what has changed.
- An unreadable cover, lyrics file or artist picture is skipped and logged. Before, it could end the scan or lose the choices you had made for it.

### Faster lists and covers (#131, #133, #134)

- With 5,000 cached images, a list of 24 songs opens in 0.2 seconds instead of 6.9, and a screen of 20 covers in under 2 seconds instead of 11.
- Creating a playlist no longer makes the server check every cover: 1 second of CPU time instead of 15 minutes.

### Podcasts (#122, #137, #140)

- Podcast episodes play in the web app, in the browser and on speakers. Melofon doesn't remember your place in an episode yet. Play downloads the episode first if needed. "Play next" and "Add to queue" are offered for downloaded episodes.
- Speakers and OwnTone apps show the podcast's name and cover.
- For apps: `GET /api/v1/podcast-episodes/{id}/stream` streams a downloaded episode, and `Episode.streamUrl` says when. Advertised as `podcast-episode-stream`. Player queues take episodes, advertised as `queue-episodes`.

### Queue (#132)

- For apps: play a certain queue entry (`POST /api/v1/players/{id}/play` with `entryId`) and clear only what comes next (`DELETE /api/v1/players/{id}/queue?after=current`). Advertised as `queue-play-entry`.

### Less work when idle (#139)

- An idle server no longer queries its database at all. Before, it made about 360 queries a minute. CPU time fell from 0.86 to 0.17 seconds a minute.

### Uploads and tag cleanup (#127, #130)

- An upload whose device goes silent, such as a laptop put to sleep, ends after 10 seconds without data. Before, it kept its place until the server restarted.
- A song file that was replaced by a link or a folder is refused with that reason, and a dismissed fix that failed twice can be dismissed again.

### Going back to an older version

- v0.5.7 and older can't read a saved queue that contains podcast episodes. Remove the episodes from all queues before you go back.

### Known limits

- While a slow or sleeping disk holds a write, the app and its buttons don't answer until the disk is done, usually 5 to 30 seconds. Music plays on. Earlier versions do the same.
- Memory grows with use, in a library below Melofon. A test household with constant activity went from 380 MB to 1 GB in 3 hours. A restart frees it.
- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- An app that loaded a playlist while a song was missing, and replaces it after the song is back, still removes that song. This affects OpenSubsonic apps.
- After a library change, the collage of a playlist can lack its blurred preview until the next scan. The cover itself is always shown.
- MP3 files with APEv2 or ID3v2.2 tags can't be changed yet. Suggested fixes for them are refused and the files stay as they are.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

## [0.5.7] - 2026-12-26

**Upgrade if music stops by itself, or if an idle server keeps a CPU core busy.** Coming from v0.3.0 to v0.5.5, also read the [0.5.6 notes](https://github.com/alexindigo/melofon/releases/tag/v0.5.6) first.

### Playback and speakers (#118, #121, #125)

- Changing what plays next in the last seconds of a song could silence the speakers while the app still said "playing". The music now goes on with the changed queue. This affects v0.3.0 and later.
- A speaker that joins, drops out or comes back during a song no longer moves the shown position back, and Pause and restarts keep the right place.
- Moving the music to another room during a song no longer disturbs the end of that song.
- Playback goes on when the only speaker comes back at another network address.
- Pause saves the position of the moment it was pressed, also on a busy server.

### Less work when idle (#119)

- An idle server with 6,000 songs used 17% of a CPU core and now uses 2%. Its memory grew by about 40 MB an hour and now grows by about 1.4 MB.
- Lists and queues open with far fewer database queries: 32 instead of 359 for a list of 24 songs.

### Tag cleanup (#110, #124)

- Scans suggest fixes for titles from video downloads, repeated artist names, broken encodings and similar. Admins review them in Settings > Suggestions, for single fields or in batches. Files change only when a fix is accepted, and every accepted fix can be undone. `cleanup.suggestTagFixes` turns the suggestions off. Advertised as `tag-fixes`.
- ID3v2.3 files with a slash in the artist or genre, such as AC/DC, can be written now. Before, they refused every change, including covers and lyrics.

### Cleaning songs outside a library (#114)

- Apps can send a song to the server and get it back with clean tags: `POST /api/v1/cleanup/suggestions` and `POST /api/v1/cleanup/files`. Nothing enters a library or stays on the server. For MP3, FLAC, M4A, OGG and OPUS, up to `cleanup.maxMegabytes`. Advertised as `cleanup-files`. The WebUI does not use this yet.

### Faster stop (#126)

- A stop no longer waits for radio stations and podcast hosts that don't answer, and it cancels a running library scan. Changes that are being saved are finished first, and an interrupted tag fix is completed at the next start.
- A song or station that is still being added to a queue when the stop comes is not added, and the app gets an error.
- A stop during startup ends it at once.

### Library and display (#120, #123)

- Uploads to storage without hard links are refused before the file is sent.
- The buttons at the end of a song row are no longer cut off.

### Known limits

- Changing what plays next in the last 4 to 6 seconds of a song can cause about 2.5 seconds of silence, because the next song was already sent to the speakers.
- After every start the server reads the whole library before it answers, which took 2 to 5 minutes with 6,000 songs on a busy machine. During a library scan the app can stop answering for a while. Checking artwork then keeps about half a CPU core busy for 10 to 25 minutes.
- While a library scan saves its results, a stop still has to wait, for more than a minute with 6,000 songs. Use `docker stop -t 120 melofon`.
- MP3 files with APEv2 or ID3v2.2 tags can't be changed yet. Suggested fixes for them are refused and the files stay as they are.
- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.6](https://github.com/alexindigo/melofon/compare/v0.5.6...v0.5.7)

## [0.5.6] - 2026-12-26

**Upgrade now if you run v0.3.0 to v0.5.5.** If Melofon already fails to start with "Failure while replaying WAL file" after a kill or power cut, stop it, copy the whole data directory somewhere safe, then upgrade. Leave `melofon.duckdb` and `melofon.duckdb.wal` where they are: the new version opens them with everything that was saved. A write-ahead log that is really damaged can show the same message; upgrading does not repair that, so keep the copy.

### Database lockout after a kill or power cut (#113)

- If Melofon was killed or lost power after a new install or an upgrade, and before its first clean stop, it could not open its database and never started again. A kill at any point, including during the first start or an upgrade, no longer stops the next start.
- Database setup and upgrades are written to the main file at once instead of waiting next to later changes.
- If the write-ahead log is damaged and cannot be read, the server logs `database_unreadable` with both file names and exits with status 1. Melofon never deletes, renames or replaces either file.

### Adding songs over the API (#108, #115)

- Admins can upload audio files into a library with `PUT /api/v1/admin/libraries/{id}/files?path=...`. Existing files are never replaced, and repeating an identical upload is safe. The WebUI does not offer this yet.

### Test reliability (#111, #112)

- Playback tests hold the state they read instead of racing it on a busy machine, and the test speakers no longer lose packets when the test process stalls.

[Full changes since 0.5.5](https://github.com/alexindigo/melofon/compare/v0.5.5...v0.5.6)

## [0.5.5] - 2026-12-25

### Server freeze after a speaker change (#104)

- Selecting, removing or re-addressing a speaker while music played could freeze the whole server when the current track ended, until a restart. This affects v0.3.0 and later. The rest of the queue now keeps playing.
- The next track is prepared again only after something changed. If it cannot be prepared, the current audio plays to its end, playback stops at the start of the next track, and one `successor_unavailable` event is logged.

### Clean shutdown (#102)

- The server finishes admitted database reads and closes the database before it exits after a signal, a restart or a fatal error. Exiting during a read could crash the process.
- After a fatal error the server always exits with status 1 within about 10 seconds, so a service manager can restart it. If something is stuck, `fatal_shutdown_timeout` names it in the log.

### Playback and speakers (#95, #96, #97)

- Crossfade is no longer skipped when the outgoing track has already been read to its end.
- "Move to next" follows the track that is playing when the move is applied. Reordering Up next no longer lands in the wrong place when the track changes meanwhile; the WebUI reloads the queue instead. Advertised as `queue-move-relative`.
- Taking a speaker from another player can name the expected owner. If the owner changed, the server returns 409 `speaker_owner_conflict` and the WebUI asks again. Advertised as `speaker-transfer-precondition`.
- Speaker pairing can be cancelled until its credential is being saved. Advertised as `speaker-pair-cancel`.

### Podcasts (#106)

- Long episodes no longer fail after 60 seconds. For episode downloads, `podcasts.requestTimeoutSeconds` now limits the wait for the download to start, not the whole transfer. A stalled download still ends through the idle limit.

### Proposals (#98, #99)

- Proposals report whether an accepted decision is still being published or failed to publish, and the WebUI lets admins decide again after a failure. Advertised as `proposal-publication-status`.
- `Me.rights` has a separate `admin.proposals` right. Who can review proposals has not changed.

### Songs and artwork (#94, #99)

- `GET /api/v1/songs` accepts `ids` to look up several songs in one request. Advertised as `songs-batch`, with the limit in `server.songsBatchMaxIds`. The WebUI uses it to restore the queue in "This browser".
- Songs in the player and queue include their artwork, so Now Playing and Up next show covers without extra requests.

### API contract and test reliability (#100, #101, #103, #105, #107)

- Every JSON response of `/api/v1` is defined once and type-checked in both the server and the WebUI. Responses did not change.
- Playback tests hold the state they check instead of racing it on a busy machine.

### Upgrade notes

- A migration adds a timestamp to lookup jobs. It runs automatically on first start.

### Known limits

- If a speaker change or queue edit cancels a Next that is still loading, playback stops after the tracks already prepared. Play continues from the next track.
- A podcast host that keeps sending very small amounts of data can hold up other episode downloads until the size limit is reached or the episode is deleted.

[Full changes since 0.5.4](https://github.com/alexindigo/melofon/compare/v0.5.4...v0.5.5)

## [0.5.4] - 2026-12-23

### Radio in "This browser" (#92)

- When a station stops after playback started, the player says the stream stopped and offers Retry, which opens a fresh relay. The "can't play in the browser" message is kept for stations that cannot start.
- While a live station plays, Shuffle and Repeat are disabled alongside Previous and Next.

[Full changes since 0.5.3](https://github.com/alexindigo/melofon/compare/v0.5.3...v0.5.4)

## [0.5.3] - 2026-12-23

### Radio in "This browser" (#89)

- `GET /api/v1/radio-stations/{id}/stream` relays a saved station's audio through Melofon, using the same playlist resolution and private-network rules as household playback, with ICY metadata stripped. It is advertised as the `radio-stream` feature.
- Each session can open 2 relays and the server 8 in total (`radio.relayMaxPerSession`, `radio.relayMaxTotal`); excess requests return 429 `too_many_streams` without contacting the station.
- With "This browser" selected, Play on a station plays it on the current device as a live stream.
- Station actions stay open while the station list refreshes.

### Conditional playlist edits (#90)

- Playlists carry a `version` that every change increases. Playlist writes accept `expectedVersion`; a stale edit returns 409 `playlist_conflict` with the current version and changes nothing. Omitting it keeps the previous behavior. Advertised as `playlists-versioned`.
- The WebUI sends the version with every playlist edit. When another device changed the playlist first, it reloads the playlist, keeps your unsaved draft visible and explains that your change was not applied.

### Upgrade notes

- A migration adds the playlist version (existing playlists start at 0).

### Known limits

- Lyrics proposal decisions cannot yet be restored after a failed publication; the server does not report publication status.

[Full changes since 0.5.2](https://github.com/alexindigo/melofon/compare/v0.5.2...v0.5.3)

## [0.5.2] - 2026-12-23

### Proposal image preview (#86)

- `GET /api/v1/admin/proposals/{id}/image` serves a cover or artist-photo proposal's stored candidate image to admins, and proposals carry `imageUrl` when the image is available.
- The WebUI Proposals page shows the candidate image above Accept and Reject, with a neutral placeholder when the image is missing or cannot load.

### Test reliability (#87)

- Playback timeline and crossfade tests read the test receiver only after it has scheduled every captured packet.

### Known limits

- Radio does not play in "This browser" yet; it needs a server stream route.
- Edits to the same playlist from two devices can still race; preventing this needs a server-side precondition.
- Lyrics proposal decisions cannot yet be restored after a failed publication; the server does not report publication status.

[Full changes since 0.5.1](https://github.com/alexindigo/melofon/compare/v0.5.1...v0.5.2)

## [0.5.1] - 2026-12-22

### WebUI fixes (#80)

- Playlists and radio stations show their Play and Add to queue actions directly, and Playlist, Podcast and Video details share one back link.
- The player picker stays within a bounded width. "This browser" keeps shuffle history in step with the saved queue and scopes its audio claims to the current playback attempt.
- Queue drags stay bound to the pointer that started them, keyboard focus returns to the moved row, and copy results are reported after the menu closes.
- Settings validate typed drafts before saving, player settings stay bound to their player, Theme is shown as Light only, and Language applies like the other preferences.
- Lyrics keep lead lines alongside backing-only layers and highlight complete backing-only lines; the Expanded transport only accents active modes; playback errors appear inside management dialogs; notices stay inside the Expanded focus boundary; unknown durations show elapsed time.

### Test reliability (#83, #84)

- The browser test driver clicks only the intended element and fails fast on unexpected dialogs.
- Lookup pacing, stalled-decoder position and crossfade EOF tests now control the timing they assert.

### Known limits

- Unchanged from 0.5.0. Lyrics proposal decisions cannot yet be restored after a failed publication; the server does not report publication status.

[Full changes since 0.5.0](https://github.com/alexindigo/melofon/compare/v0.5.0...v0.5.1)

## [0.5.0] - 2026-12-22

### Native WebUI and library (#70, #71, #72)

- Melofon serves its own WebUI on the default listener at `/`, or under the `server.baseUrl` path such as `/music/`. A browser setup wizard guides first-run configuration.
- Browse artists, albums, songs, genres and folders, search the library, and star and rate items.

### Household and browser playback (#73, #75, #76, #78)

- Control household players from the browser. Open Now Playing to read lyrics, reorder the queue, and pair or adjust AirPlay speakers.
- Choose "This browser" to listen on the current device with a saved queue, media controls and song bookmarks.

### Playlists, radio and media (#79)

- Create and edit playlists, save the current queue as a playlist, and export playlists as M3U.
- Manage radio stations and play them on household players. Subscribe to podcasts, refresh feeds, and manage episode downloads.
- Watch videos with HLS, download songs and collections, and create and manage share links.

### Account settings and administration (#81)

- Manage your profile, password, sessions and bookmarks from account settings.
- Use the admin console to manage users, libraries, scans, server settings, plugins and protocol hats, review lookup proposals, and read diagnostic logs.

### Native API

- `/api/v1` adds personal stars and ratings with browse filters, song bookmarks, share management, podcast management, playlist edits and M3U export, and radio station edits.
- Download individual songs or stream ZIP archives of albums, artists and playlists without buffering the whole archive in memory.
- Admins can delete user accounts and review, accept or reject lookup proposals.

### Test reliability (#77)

- Stabilized playback timing tests for natural transitions and metadata delivery, and covered both readiness orders for live sources at a crossfade boundary.

### Known limits

- Radio does not play in "This browser" yet; it needs a server stream route.
- Edits to the same playlist from two devices can still race; preventing this needs a server-side precondition.
- Proposal images are linked, not previewed on the page.

[Full changes since 0.4.0](https://github.com/alexindigo/melofon/compare/v0.4.0...v0.5.0)

## [0.4.0] - 2026-12-17

### Shuffle (#46)

- Choose a server-wide shuffle method: `melofon` (the default) spreads artists and albums, `preshuffle` shuffles the queue in advance, and `random` picks each next track at random.
- Set `playback.reshuffleOnAdd` to reshuffle upcoming tracks when appending, or use "Mix into the queue" (`where: "mix"`) to weave new tracks into the upcoming queue.
- Turning off `melofon` shuffle resumes the original order without repeats. Each player keeps its shuffle order and history across restarts, and gapless playback and crossfade prepare the actual next track.

### Native API and documentation (#47, #48, #50, #51, #53, #54)

- `API.md` documents all 122 routes. The published `/api/v1` contract grows additively, with `api: {version, features}` discovery and WebSocket events named for the collections and aspects that changed.
- Errors use `{code, message, details?}` with `details.field` for invalid inputs; HTTP 401 is reserved for missing sessions.
- Writes use opaque string IDs, consistent HTTP statuses and named single-resource responses. Use `null` to reset values and `expectedVersion` for queue edits, including adds and saved queues. `PATCH /players/{id}` applies all changes atomically.
- Collections use `{<plural>, offset, limit, total}` paging. Timestamps end in `AtMs`, and units are explicit in fields like `durationMs`, `sizeBytes`, `...Kbps` and `startMs`. Playback uses one state vocabulary, settings use typed JSON, and defined response fields are always present.
- Clients can read `Me.rights` and `Me.auth`, treat media URLs as opaque, anchor positions with `positionAtMs`, insert with `{afterEntry}`, and read `PlaybackMedia.kind` and `speaker.airplay`.

### Video HLS and streaming (#60, #65)

- Video HLS serves a fixed VOD playlist from the first request. Timed keyframes are forced, segment requests wait on demand, and segment URLs are tied to the playlist layout. This fixes pause and resume in Chromium on a cold cache.
- OpenSubsonic `/rest/stream` honors video `size`, `converted` and `timeOffset` through fragmented MP4 transcoding.

### OpenSubsonic compatibility (#42, #43, #44, #61)

- Songs, albums and artists expose richer credits, display and sort names, and classical metadata. Bookmarks can be read back per user.
- Opt-in enhanced lyrics include translations, pronunciations, vocal agents and exact line end times.
- Added `byYear` album ordering and legacy `search`. Unknown `musicFolderId` returns error 70, radio falls back to local genres when the provider has no matches, `getGenres` counts all genre tags, and both play queue endpoints return the required empty payload.

### Library, artwork and downloads (#56, #62, #63)

- For collaboration albums, artist photos come from a dedicated artist folder, then the shared album folder, then external sources. An external image already claimed by another artist is rejected by hash.
- Opt in to on-the-fly MP3 tag conversion from ID3v2.4 to ID3v2.3 with `id3v23=true` for downloads, including ZIPs, or `id3=v2.3` for direct streams.
- Lookups skip unreachable addresses without spending retry attempts.

### Release hardening and developer workflow (#45, #49, #52, #55, #57, #58, #59, #64)

- Addressed 15 release review findings (R01-R15). Podcast replacement preserves media in use, cover art is distinguished from video, transcodes honor all constraints together, scans recover fingerprints, and catalog updates record publication before committing.
- Redirect handling preserves origin, method and body semantics. OwnTone keeps persistent, collision-safe IDs and a stable acting account. Shutdown aborts HTTP requests before cleaning up bodies and native work, queue copies capture the native playback position at cutoff, and accepting multiple lyric variants rolls back on failure. URL media tracks encoded and decoded sizes separately.
- CI runs `scripts/test-production` against the final image and verifies upgrade and restart from a pinned v0.3.0 image. Test processes keep a runtime heartbeat, the Podman pre-commit hook selects tests from staged paths, and CI timing flakes were fixed.

[Full changes since 0.3.0](https://github.com/alexindigo/melofon/compare/v0.3.0...v0.4.0)

## [0.3.0] - 2026-11-26

### Players (#17, #18, #19)

- Each household player has its own saved queue, speakers and volume. Edit or copy queues between players, and adjust speakers individually or link them to the player volume.

### Playback (#25, #27, #28, #31, #36, #38)

- Songs play on one continuous timeline: gapless transitions by default, with position and now-playing metadata tied to scheduled playback.
- Set crossfade to 0-13 seconds per player. It applies only when songs change naturally, not when you skip, seek or stop.
- Fixed playback freezing partway through long songs, including MP3 and FLAC.

### AirPlay (#29, #30, #33, #35, #41)

- Several players can play at once on separate AirPlay streams, as long as they use different speakers.
- A physical speaker with a known hardware ID keeps one entry across rediscovery and address changes.
- Fixed silent playback when starting on an idle Apple TV.
- New AirPlay speakers start at 25/100 by default. Admins can change `airplay.defaultSpeakerVolume` without changing saved speaker levels.

### Library and artwork (#16, #20, #40)

- Genre filters match all genre tags, not just the first. Album selection and totals respect the selected music folder.
- A background Worker computes artwork placeholders (ThumbHash) and dominant colors.

### Reliability and testing (#21, #22, #23, #24, #26, #32, #34, #37, #39)

- Shutdown retries pending saves and cleans up background work. Playback commands stay tied to the items they target, and native AirPlay diagnostics are retained during polling.
- Local development and GitHub CI share a reproducible dev container. CI runs native tests from clean checkouts and tests media playback in real Chromium.

**Known limits:** Chromium's native HLS player still fails to resume a paused video while its playlist is growing (tracked in `todos/hls-event-chromium-resume.md`).

[Full changes since 0.2.0](https://github.com/alexindigo/melofon/compare/v0.2.0...v0.3.0)

## [0.2.0] - 2026-11-05

- Expanded `/api/v1` library browsing with search totals, seeded random pages, sorting and catalog revisions.
- Added household now playing, explicit listen reports, session-negotiated song streams and authenticated video HLS with audio and caption choices.
- Added versioned artwork, ThumbHash placeholders and dominant colors, plus speaker discovery, management and saved AirPlay pairing.
- Added web radio and URL playback through AirPlay, including live station titles, reconnects and Home Assistant announcements via the OwnTone-compatible API.

## [0.1.0] - 2026-10-25

- First stage of Melofon's `/api/v1`: first-run setup, users and sessions, preferences and live events.
- Added administration for settings, libraries, scans and plugins, plus server status and logs. Core admin routes are loopback-only.
