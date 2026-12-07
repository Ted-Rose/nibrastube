# Channel Sync Specification

## Purpose

Defines how approving a YouTube channel turns into pins in a kid's
whitelist and stays current: the approval-time backfill, the daily
incremental poll behind `/api/sync-channels`, resumability and
pause semantics, quota-abort behavior, and the real-time
notifications sync emits.

## Requirements

### Requirement: Approving a channel backfills its uploads

`approveChannel` SHALL upsert the channel into `channels` (with
`uploadsPlaylistId`), insert the `whitelisted_channels` approval
row, and kick off `backfillChannel` in a background `after()`
task. When the profile's owner has a `channel_sync_exclusions` row
for the channel, the approval SHALL be recorded but the backfill
skipped entirely.

#### Scenario: Approval triggers a background backfill

- **WHEN** an unlocked parent approves a channel for a managed
  profile
- **THEN** the approval row is written immediately and uploads are
  pinned in the background

#### Scenario: Approving a paused channel adds no videos

- **WHEN** the profile owner has muted sync for that channel
- **THEN** the approval is saved but no backfill runs until the
  mute is lifted

### Requirement: Backfill is resumable and re-checks enablement

`backfillChannel` SHALL page the channel's uploads playlist (≤40
pages/run, ~2000 videos), persisting `backfillPageToken` and
`backfillComplete` so an interrupted run resumes where it left off.
It SHALL re-check approval/unmute before each page and after each
page's inserts; when the check fails mid-page the cursor SHALL NOT
advance — no fetched page is skipped or marked complete. Synced
videos SHALL be inserted as `viaChannelId` pins skipping tombstoned
exclusions.

#### Scenario: Interrupted backfill resumes via token

- **WHEN** a backfill stops before finishing the uploads playlist
- **THEN** the next run continues from `backfillPageToken` instead
  of restarting

#### Scenario: Un-approve during backfill stops inserts

- **WHEN** the approval row is deleted while a backfill is
  mid-flight
- **THEN** the enablement re-check stops further pins for that
  channel

#### Scenario: Tombstoned videos are skipped

- **WHEN** a video in the fetched page has a
  `channel_video_exclusions` row for the profile
- **THEN** it is not re-pinned

#### Scenario: Pause during a page keeps the cursor

- **WHEN** a mute or un-approve lands after a page was fetched but
  before its pins were written
- **THEN** the run stops without persisting that page's
  `nextPageToken`, so resume refetches the page instead of skipping
  it

### Requirement: A dead uploads playlist retires the channel

`getUploadsPage` SHALL translate a `playlistNotFound` response into
`YouTubeNotFoundError`, and the sync SHALL retire the channel: NULL
the shared `channels.uploadsPlaylistId` and mark every
`whitelisted_channels` row for it `backfillComplete` with a cleared
`backfillPageToken`.

#### Scenario: Topic channel approval completes instantly

- **WHEN** a parent approves a channel whose uploads playlist 404s
  with `playlistNotFound`
- **THEN** its approvals are marked `backfillComplete` instead of
  retrying the dead playlist on every daily sync

#### Scenario: Playlist dies after the backfill completed

- **WHEN** a poll hits `playlistNotFound` on an already-synced
  channel
- **THEN** the channel is retired the same way and no longer polled

### Requirement: Search sync is consent-gated at approve time

When the uploads playlist is absent or `playlistNotFound` at
approve time, `approveChannel` SHALL keep the approval unsynced
(retired) and answer `needsSearchSync` — no `search.list` call
runs. Only an explicit `allowSearchSync` re-invocation SHALL set
`channels.syncViaSearch`; backfill and poll then page
`search.list?channelId=&order=date` (≤15 / ≤2 pages per run,
resumable via `backfillPageToken`).

#### Scenario: Topic channel prompts before search sync

- **WHEN** a parent approves a channel whose uploads playlist is
  dead or absent and has not consented
- **THEN** the approval is saved unsynced and `needsSearchSync` is
  returned so the UI can warn about search-sync quota cost

#### Scenario: Consented search sync backfills via search

- **WHEN** the parent confirms the quota warning
- **THEN** `syncViaSearch` is set and uploads are paged via
  search.list, resumable via `backfillPageToken`

#### Scenario: Consent persists per channel

- **WHEN** a `syncViaSearch` channel is approved for another
  profile
- **THEN** its backfill pages search.list without re-prompting

### Requirement: Daily sync polls newest uploads

`syncAllChannels` SHALL process ≤50 channels per run ordered
never-synced-first (lastSyncAt nulls first via JS sort — Postgres
`asc()` puts NULLs last); for each channel, an incomplete backfill
SHALL resume in place of a poll. `pollChannel` SHALL fetch newest
uploads (≤5 pages,
~250 videos) until it hits a videoId already whitelisted, insert
the new batch with the same re-checks as backfill, and update
`lastSyncAt` only while the channel remains enabled.

#### Scenario: New upload becomes a pin

- **WHEN** an approved, unmuted channel publishes a video since the
  last sync
- **THEN** the next poll pins it for the profile and bumps
  `lastSyncAt`

#### Scenario: Never-synced channels go first

- **WHEN** more than 50 channels await sync
- **THEN** channels with NULL `lastSyncAt` are processed before
  recently synced ones

### Requirement: Daily trigger dedupes by UTC date

`/api/sync-channels` (GET and POST) SHALL insert a `daily_syncs`
row keyed by the UTC date; success means the run is exclusive, a
conflict means it already ran and answers
`{ ok: true, alreadyDone: true }`. The actual sync SHALL run inside
`after()` after the response, finally recording `finishedAt` and
`channelsSynced`. The canonical trigger is the daily Vercel cron
(`vercel.json`), identified by `Authorization: Bearer $CRON_SECRET`;
browser pings run the same dedup'd flow.

#### Scenario: First call of the day runs the sync

- **WHEN** the first request for a UTC date arrives
- **THEN** it responds `{ ok: true, alreadyDone: false }` and the
  sync continues in the background

#### Scenario: Same-day repeat is a no-op

- **WHEN** another request arrives the same UTC day
- **THEN** it responds `{ ok: true, alreadyDone: true }` without
  starting a second run

### Requirement: YouTube quota aborts the run early

A `403` + `quotaExceeded` response from the YouTube API SHALL abort
the whole sync run (not just the channel), reported via
`captureProviderException` at warning level tagged
`error_code:rate_limited`. Any other per-channel failure SHALL be
logged and classified via `captureYouTubeException` without
stopping the remaining channels.

#### Scenario: Quota exhaustion stops the run

- **WHEN** a YouTube call returns a quota error mid-run
- **THEN** the run breaks early and reports a rate_limited warning

#### Scenario: Other failure skips only that channel

- **WHEN** one channel's sync throws a non-quota error
- **THEN** it is classified and reported by
  `captureYouTubeException` and the run continues with the next
  channel

### Requirement: Sync pause is owner-scoped and survives re-approval

`channel_sync_exclusions` rows SHALL be keyed by `(parentId,
channelId)` — muting a channel skips it in sync for every profile
owned by that parent — and SHALL survive un-approve/re-approve (a
muted channel stays muted). A shared-access parent SHALL write the
profile owner's exclusion row, covering exactly the profiles they
manage.

#### Scenario: Mute applies to all the owner's kids

- **WHEN** a parent mutes sync for a channel approved on several of
  their profiles
- **THEN** one exclusion row mutes it for all of them

#### Scenario: Re-approving does not unmute

- **WHEN** a muted channel is un-approved and re-approved
- **THEN** the exclusion row persists and the channel still syncs
  nothing

### Requirement: Resuming sync triggers an immediate catch-up

`setChannelSyncExcluded(channelId, false)` SHALL delete the owner
exclusion rows and schedule a background `after()` catch-up for
each `whitelisted_channels` row under the owners actually unmuted —
`backfillChannel` when `backfillComplete` is false, `pollChannel`
otherwise — so resumed channels do not wait for the next daily
sync. No exclusion rows deleted SHALL mean no catch-up scheduled.

#### Scenario: Resume finishes an interrupted backfill

- **WHEN** a parent resumes a channel paused mid-backfill
- **THEN** the backfill continues from its persisted cursor in the
  background, without waiting for the daily sync

#### Scenario: Resume polls for missed uploads

- **WHEN** a parent resumes a channel whose backfill had completed
- **THEN** a poll runs in the background, pinning uploads posted
  while the channel was paused

### Requirement: Sync emits real-time notifications

Whenever backfill or poll attempts at least one insert, the sync
SHALL trigger a `video-pinned` event on Pusher channel
`profile-<profileId>` so open kids' sessions refresh — `added`
counts rows queued for `onConflictDoNothing`, so an all-conflict
batch still fires the event.

#### Scenario: Batch insert notifies the profile

- **WHEN** a sync run queues N > 0 whitelist inserts for a profile
- **THEN** one `video-pinned` event fires on `profile-<id>`
