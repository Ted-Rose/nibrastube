# NibrasTube — Agent Guide

Guidance for AI agents working in this repository. Read before
editing; **trust the code over any doc that disagrees**. Known-stale
docs:

- `README.md` still shows `npx drizzle-kit push` and port 3000 — the
  real flow is migration files (`npm run db:generate` + `db:migrate`)
  and the dev server on port 3100.
- `prd.md` is the product spec — unchecked boxes are roadmap, not
  bugs.
- `docs/plans/*-plan.md` are frozen legacy docs — each carries a
  status header; check it before treating a plan as pending work.
  Nothing new is added there (see "OpenSpec" / rule 11).

## What this is

Single repo (not a workspace). Parent-curated, whitelist-only YouTube
player for kids: parents approve specific videos or entire channels;
kids can only watch approved content.

- Next.js 16 App Router (Turbopack), React 19, TypeScript, ESM
  (`"type": "module"`)
- PostgreSQL via Drizzle ORM (`drizzle-orm/node-postgres` + `pg`
  Pool) — hosted on Neon (production DB; local `.env` points at it,
  see "Known gaps & sharp edges")
- Auth: JWT (`jose`) in an httpOnly `session` cookie, bcryptjs
  passwords
- Real-time: Pusher (server: `pusher`, client: `pusher-js`)
- UI: Tailwind CSS 4 + shadcn/ui (`components.json` style `base-mira`,
  baseColor `olive`), Phosphor icons, `next-themes`
- Validation: zod. HTTP client: axios (YouTube Data API only)

Deploy targets: the Next.js app at a public HTTPS URL (the Capacitor
APK just loads `server.url`, so a deploy is required for the Android
app to work) and a signed Android APK built by GitHub Actions (see
"Android APK"). Two web deploys exist: **Vercel is primary**
(`redzi.vercel.app` — also the APK's `APP_URL` target) and **GCP
Cloud Run is a standby/backup** for Vercel outages (`nibrastube`
service, project `nibrastube-app`, `europe-west1`, min 0 / max 1
instances, scales to zero — see `docs/deploy-gcp-cloud-run.md`).
Both build the same `main` against the same Neon DB. On a Vercel
outage, point traffic at the `*.run.app` URL and flip GitHub var
`APP_URL` to move the APK over — do NOT change `APP_URL` in normal
operation. `vercel.json` pins functions to `fra1` (the Neon DB is in
eu-central-1) and registers a daily `0 4 * * *` cron on
`/api/sync-channels`. `output: "standalone"` in `next.config.mjs` is
gated on `DOCKER_BUILD=1` (set in the Dockerfile) so it only applies
to the Cloud Run image.

Remotes: `origin` = my fork (`Ted-Rose/nibrastube`), `upstream` =
source (`shamimhcp1/nibrastube`). **ALL GitHub operations (issues,
PRs, comments, reviews, releases) target the fork** — pass
`--repo Ted-Rose/nibrastube` to every `gh` call; never touch upstream
unless explicitly asked. Repo is configured for **squash-merge only**
PRs (`.github/settings.yml`); `main` is protected (no force pushes or
deletions, enforced for admins).

## Git workflow — trunk-based

`main` is production (`redzi.vercel.app`; the Cloud Run
`nibrastube` standby mirror also deploys on `main` merges);
`main` allows squash merges only. Trunk-based flow: branch
off `origin/main`, open the PR with `--base main`, then
squash-merge once checks are green and the reviewer loop
is clean — agents merge without asking. GitHub
auto-deletes the head branch on merge; expected.
  Preview deploys use a **separate Neon database**,
`nibrastube_staging`, owned by the read/write role
`nibrastube_staging`: `lib/db/index.ts` picks
`STAGING_DATABASE_URL` whenever `VERCEL_ENV=preview`, so
preview deploys can never touch prod data.
`STAGING_DATABASE_URL` / `STAGING_DATABASE_URL_UNPOOLED`
must exist in the Vercel project env (Preview scope) —
preview builds migrate it automatically; `npm run
db:migrate:staging` is only for local/manual runs.

**Deployments**: Vercel deploys every pushed branch —
`main` to production, everything else (including PR head
branches) as a preview, so per-PR UI verification can use
the branch preview URL before merging. `deploy.yml` stays
`main`-only — Cloud Run tracks production. Vercel's build
command is `vercel-build` (`scripts/vercel-build.mjs`):
`drizzle-kit migrate` runs BEFORE `next build` —
production builds against `DATABASE_URL_UNPOOLED`,
preview builds with `DB_TARGET=staging` against
`STAGING_DATABASE_URL_UNPOOLED` (fails loudly if unset or
pooled — never falls back to prod). Merging a migration
to `main` therefore applies it on that deploy; the Cloud
Run standby does NOT migrate (it shares prod's already-
migrated DB). Migrate-before-build leaves a window where
the old deploy serves the new schema — additive
migrations are safe, destructive ones need an
expand→contract two-deploy sequence.

## Layout

Route protection lives in `proxy.ts` (Next 16's middleware
replacement — it always runs on the Node.js runtime, so DB calls in
it are safe). Kid sessions (`session` JWT with `role: "kid"`) are
handled first: every matched path redirects to
`/kids/<session.profileId>` except that profile's own feed/watch
pages, which pass through (and re-pin a stale `activeProfileId`); a
session whose profile was deleted gets both cookies cleared and lands
on `/login`. For parents: `/` redirects to
`/kids/<activeProfileId>` (kid-locked device), `/parent/dashboard`
(session) or `/signup`; `/kids` needs a session; `/kids/:profileId/*`
needs a session OR an `activeProfileId` cookie matching that profile
(other profiles snap back to the locked one); `/parent/*` needs
`session` **and** the `parentUnlocked` cookie — kid-locked devices
bounce to `/kids`, missing/stale unlock redirects to `/kids?gate=1`,
which auto-opens the PIN modal; `/login`/`/signup` redirect
signed-in users to `/parent/dashboard`. `proxy.ts` also
rolling-refreshes `session` (reissues JWTs older than ~1 day, whole
payload so kid claims survive). There is **no** `middleware.ts` — do
not create one; extend `proxy.ts` instead.

All mutations are Server Actions in `app/actions/*.ts`
(`"use server"`). Pages are Server Components that query Drizzle
directly; client components (`"use client"`) exist only where
interactivity requires them.

```
app/
  page.tsx                      Redirect stub — proxy.ts routes `/` to
                                /kids/<activeProfileId>,
                                /parent/dashboard or /signup
  login/ signup/                Unified auth — one identifier+password
                                form serves parents (email) and kids
                                (profiles.username)
  invite/[token]/               Accept shared-access invite
  parent/dashboard/             Search YouTube (paginated), preview
                                videos (?video=), drill into channels
                                (?channel=), pin videos, approve
                                channels, import song compilations
    _components/                Route-private view code: page
                                split-outs (approved-channels-card,
                                pinned-videos-card, song-import-card,
                                search-results, fallbacks, dashboard-
                                url), video-preview (?video= server
                                wrapper) + video-preview-overlay,
                                channel-detail (?channel= drill-in) +
                                channel-uploads-list, dashboard-search,
                                dashboard-video-card (vetting card:
                                duration badge, preview link,
                                pin/Approved/Blocked states),
                                pinned-videos-panel, search-results-
                                grid (token-keyed infinite scroll),
                                approve-channel-button (search-sync
                                consent modal), song-import-form
  parent/profiles/              Manage kids + send invites
  kids/                         "Who's watching?" profile picker;
                                layout adds YouTube preconnect hints
  kids/[profileId]/             Kids portal — 5 feed tabs, sticky
                                header, debounced search; streams via
                                Suspense; mounts YouTubeWarmup
    _components/                Route-private view code: per-view
                                server components, KIDS_VIEWS table
    settings/                   Kid-facing profile settings — name +
                                preset-emoji avatar picker
                                (avatar-picker.tsx) + "Reset cached
                                data" row (reset-cache-row.tsx →
                                resetFeedCache + clearFeedSnapshots)
                                + native-only "Check for updates" row
                                (update-check-row.tsx)
  songs/                        Public song catalog — no sign-in
                                required; a parent session adds the
                                "Yours" tab, "Your imports" shelf,
                                owner-only delete; a kid profile adds
                                the "Liked" tab/shelf + player
                                reactions
    _components/                Route-private view code mirroring the
                                kids feed: SONGS_VIEWS table, per-view
                                server components, catalog-header
  kids/[profileId]/watch/[videoId]/  Watch page → <WatchExperience>
  actions/                      Server actions (auth, profiles,
                                pinning, channels, playlists, songs,
                                invites, safety, refresh, kids-feed —
                                For-You + Shorts infinite-scroll
                                paging, search + channel-videos —
                                dashboard vetting paging)
  api/sync-channels/            Daily channel sync trigger (GET+POST;
                                Vercel cron or once/day client ping,
                                dedup'd by daily_syncs)
  api/watch-progress/           POST upsert for resume position
  api/video-reactions/          POST like/dislike per profile+video
  api/song-reactions/           POST like/dislike per profile+song
                                (silent writes)
  api/video-errors/             POST IFrame onError 100/101/150 →
                                videos.playback_blocked flag
  api/impressions/              POST batched "shown but ignored"
                                feed impressions (silent writes)
  global-error.tsx              Root-layout crash boundary — reports
                                the error to Sentry, own <html>/<body>
components/
  ui/                           shadcn primitives (button, card,
                                input, label)
  watch-experience.tsx          YouTube IFrame player: auto-advance,
                                resume, rogue-video snapback,
                                progress beacons; per-kid
                                autoplayOnOpen/autoplayOnNext gate
                                play-on-open / ENDED advance (cue =
                                load paused; user-initiated nav always
                                plays); Back pops history when the
                                nt:watchFrom marker is set
  watch-from-tracker.tsx        Capture-phase document listener that
                                sets nt:watchFrom on any /watch/ link
                                tap — feed→watch entry marker
  fullscreen-player.tsx         Fullscreen wrapper w/ iOS CSS-overlay
                                fallback
  parental-gate*.tsx            4-digit Parent PIN modal (portals to
                                document.body — header transform/
                                filter would clip an inline overlay)
  kids-footer-gate.tsx          PIN gate trigger — "footer" button on
                                /kids, "icon" lock in the kids header
  kid-logout-button.tsx         Sign-out icon in the kids header,
                                shown only for kid-session devices
  kids-header.tsx               Sticky frosted 2-row kids header;
                                row 1 collapses on phone scroll
                                (transform only)
  kids-view-tabs.tsx            Always-visible tab strip for feeds
                                (kids portal + /songs; per-tab icon)
  kids-sort-chips.tsx           Link-based sort chips (rewrite
                                ?sort/?dir)
  kids-type-filter.tsx          Segmented All/Videos/Shorts link
                                control (rewrites ?type=)
  kids-length-filter.tsx        Dual-thumb 0m–30m+ min/max length
                                slider (rewrites ?min=/?max= on
                                release)
  feed-header.tsx               Feed view title row (h1 + actions)
  back-link.tsx                 "All channels/playlists/…" drill-in
                                exit
  video-shelf.tsx               Horizontal snap-scroll card shelf
  empty-state.tsx               Shared kids empty-state card + CTA
  kids-tile-card.tsx            Channel/playlist/compilation tile
                                ("avatar"/"cover", `noun` for count)
  song-card.tsx                 /songs catalog card — links to the
                                ?song=<uuid> in-app player overlay
  song-card-menu.tsx            Owner-only ⋮ "Delete song" on the card
  song-catalog-grid.tsx         Windowed song grid (sentinel paging)
  song-player-overlay.tsx       Full-screen IFrame player for
                                ?song= — watch-page chrome
                                (FullscreenPlayer); plays the
                                segment then auto-advances through
                                the feed's song queue in place,
                                closing at queue end or on Escape;
                                snaps rogue suggested videos back
                                to the segment
  video-grid-skeleton.tsx       Grid + shelf skeletons (Suspense
                                fallbacks)
  pusher-listener.tsx           Subscribes `profile-<id>`,
                                router.refresh() on events
  daily-sync-ping.tsx           Once/day/device POST to
                                /api/sync-channels
  pwa-register.tsx              Registers public/sw.js
  app-update-banner.tsx         Native-APK update card — mounts in
                                root layout, polls update.json via
                                lib/app-update.ts
  drag-scroll.tsx               Root-layout global: mouse drag-to-scroll
                                on every `[data-drag-scroll]` strip
                                (shelf rows, filter chip rows); window
                                delegation, snap off while dragging,
                                trailing click swallowed
  prefetch-link.tsx             Client Link that router.prefetch()es
                                its href on pointer-down — feed video
                                cards' watch links
  yt-warmup.tsx                 Mounts on the kids feed and calls
                                ensureYouTubeAPI once, so the IFrame
                                API is loaded before the first tap
lib/
  app-update.ts                 Hourly-throttled update.json poll →
                                typed UpdateCheck union; never
                                throws; {force} bypasses the
                                throttle for manual checks;
                                debug-* versionName builds skip
                                auto checks
  auth.ts                       JWT encrypt/decrypt,
                                login/loginKid/logout, getSession,
                                isKidSession/parentSession helpers
  feed-cache.ts                 Kids feed data-cache constants:
                                feed:<profileId> tag + 600s TTL +
                                invalidateProfileFeed() (hard-expire
                                revalidateTag — every feed-content
                                mutation MUST call it)
  feed-impressions.ts           Grid-card impression observer
                                (≥50% visible ≥1s) + per-profile
                                queue flushed to /api/impressions
  feed-memory.ts                sessionStorage feed snapshots (key
                                `nt:feed:<profile>:<query>`): order +
                                depth + scroll restore, row merge
                                helpers (also used to pin the watch
                                queue to the displayed feed order),
                                nt:watchFrom marker
  kid-avatars.ts                KID_AVATARS preset-emoji allow-list —
                                shared by the settings picker and
                                updateKidAvatar validation
  profiles.ts                   assertCanManageProfile,
                                assertCanEditKidData,
                                getManageableProfiles +
                                ProfileAccessError (marks routine
                                auth denials for Sentry filters)
  kids-feed.ts                  Kids feed params/URL builder + row
                                queries — whitelist-driven reads are
                                unstable_cache'd per (profileId,
                                params), unbounded lists in 1500-row
                                chunks (each entry must stay under
                                the 2MB data-cache cap — chunk paging
                                needs a strict total order, final
                                videos.id tiebreaker); watch_progress
                                is a live overlay merged per request
  songs-feed.ts                 /songs catalog params/URL builder +
                                queries
  yt-player.ts                  Shared YouTube IFrame-API types + the
                                ensureYouTubeAPI script loader (the
                                Window.YT global lives here —
                                declaring it per-component collides
                                as TS2717)
  youtube.ts                    YouTube Data API wrappers +
                                ISO-8601 duration parse + error
                                classes/classifier for caught
                                failures (YouTubeNotFoundError,
                                isYouTubeQuotaError,
                                captureYouTubeException)
  song-timestamps.ts            Pure parsers → ParsedSong[]:
                                parseTracklist (comments),
                                parseChapters (description fallback,
                                SERMON_MARKERS cut)
  song-artists.ts               parseSongArtists() — singers credit
                                line ("Slavēšanu vada: A un B") →
                                string[] for songs.artists
  channel-sync.ts               backfillChannel / pollChannel /
                                syncAllChannels
  pusher.ts                     pusherServer + getPusherClient
                                factories + triggerProfileEvent(s)
                                (best-effort ping — Pusher outages
                                report at warning, never throw)
  notify.ts                     notifyAdmin() — Telegram sendMessage;
                                no-ops without TELEGRAM_* env vars;
                                send failures report at Sentry
                                warning (provider_error)
  report.ts                     Sentry chokepoint for CAUGHT failures
                                (captureInternalException /
                                captureProviderException)
  db/schema.ts                  All tables (single file)
  db/index.ts                   pg Pool → drizzle client
  utils.ts                      cn() (clsx + tailwind-merge)
  format.ts                     formatDuration() → "m:ss"/"h:mm:ss"
public/sw.js                    PWA service worker (cache-first
                                static only)
scripts/generate-icons.mjs      Regenerates PWA icons in
                                public/icons/
scripts/test-song-parser.ts     Ad-hoc checks for the song parser
                                (npx tsx …) — see "Testing"
scripts/backfill-song-artists.ts Fills songs.artists from each
                                compilation's description credit line
                                (npm run songs:backfill-artists)
android/                        Capacitor 8 Android project
                                (generated, committed) — WebView loads
                                server.url
capacitor.config.ts             appId + server.url (from
                                CAPACITOR_SERVER_URL)
instrumentation.ts              Sentry server init — register() on
                                NEXT_RUNTIME=nodejs + onRequestError
instrumentation-client.ts       Sentry browser init (DSN-gated,
                                replay + tracing + beforeSend)
capacitor-www/                  Placeholder webDir for `cap sync`
                                (SSR app has no static export; APK
                                loads remote URL)
openspec/                       Spec-driven planning: specs/ = current
                                behavior, changes/ = proposed changes
                                (see "OpenSpec")
.agents/skills/                 OpenSpec-generated workflow skills —
                                upstream-owned, keep verbatim
docs/recommendation-algorithm.md
                                Living doc for the kids ranking
                                formula — MUST stay in sync with
                                lib/kids-feed.ts (rule 10)
docs/plans/                     Frozen legacy implementation plans —
                                historical only, nothing new is added
                                (see "OpenSpec"); deleted once fully
                                implemented (see Conventions)
docs/reviews/                   Committed Oct 2026 code audit —
                                OVERALL.md is the master issue list
                                (#1–#46); point-in-time reference,
                                remaining work tracked via openspec
                                changes (see README.md there)
.devin/skills/                  Agent skills (see "Agent config
                                layout")
```

## Data model (`lib/db/schema.ts`)

- `users` — parents; `parentPin` (default "0000") gates parent areas;
  `songCommenterHandle` = YT handle whose timestamped comments get
  imported as songs
- `profiles` — kids, owned by `parentId`; avatars are emoji strings;
  optional `username` (unique, shares the login-identifier namespace
  with `users.email`) + `passwordHash` enable kid login;
  `swipeEnabled` + `autoplayOnOpen`/`autoplayOnNext` are per-kid
  watch-page prefs toggled on `/parent/profiles` — autoplay off keeps
  plays eligible for YouTube watch history (only plays started by a
  tap on the player's own button count)
- `videos` — global YouTube video cache, PK = YouTube video ID;
  `isShort` marks Shorts (derived at fetch time: ≤60 s or `#shorts`
  in title/description/tags — the API exposes no flag)
- `channels` — global YouTube channel cache, PK = `UC...` ID, stores
  `uploadsPlaylistId` + `syncViaSearch` (consented fallback for
  channels with dead/absent uploads playlists — Topic channels)
- `songs` — global registry of songs parsed from timestamped comments
  or description chapters on compilation videos (title + `videoId` +
  `startSeconds`/`endSeconds`; `endSeconds` NULL = play to video end;
  `mightNotBeSong` hides post-sermon guesses from shared catalog
  surfaces; `artists` text[] = the singers credit line from the
  video's description, NULL = none found). NOT whitelist-tied —
  shared by everyone
- `whitelisted_videos` — (profileId, videoId) pins; `viaChannelId`
  NULL = manual pin, set = added by channel sync
- `whitelisted_channels` — (profileId, channelId) approvals with
  `backfillComplete` / `backfillPageToken` resumable-backfill state
  and `lastSyncAt`
- `channel_video_exclusions` — tombstones so unpinning a
  channel-synced video isn't undone by the next sync
- `channel_sync_exclusions` — (parentId, channelId) mutes: channel
  sync skips the channel for all profiles owned by that parent
- `watch_progress` — (profileId, videoId) resume position +
  `completed`
- `watch_history` — per-profile watch events grouped by day
- `video_reactions` — per-(profile, video) like/dislike
- `song_reactions` — per-(profile, song) like/dislike; `like` feeds
  the /songs Liked tab + shelf, `dislike` is a badge only
- `video_impressions` — per-(profile, video) "shown but ignored"
  counter: `seenDays` (+1 at most once per kid-local `lastSeenOn`,
  capped at 30) feeds the `impressionPenalty` downrank in
  `lib/kids-feed.ts`; rows unseen for 45 days are pruned on write
- `playlists` + `playlist_items` — kid playlists with manual ordering
- `daily_syncs` — one row per UTC date = dedup lock for the daily
  sync
- `shared_access` + `invites` — second-parent access via token links

## Business rules & invariants (the contract)

- **Whitelist is absolute.** Kids never see unapproved content: the
  watch page redirects non-whitelisted videoIds, the player polls
  every 500ms and snaps back if a "More videos" suggestion hijacks
  the embed, and `/api/watch-progress` rejects non-whitelisted
  writes.
- **Age suitability — two tiers.** YouTube gives exactly two
  audience flags, treated differently:
  - `age_restricted=true` (YouTube's own 18+ flag) is a **hard
    floor**: the video can never play for kids, even when a parent
    pinned it. Enforced at query time via the shared
    `suitableVideo` WHERE fragment (`lib/video-suitability.ts`,
    `age_restricted IS DISTINCT FROM true` — NULL flags count as
    suitable — `AND playback_blocked = false`) on every
    display/write surface: all
    `lib/kids-feed.ts` queries (which also cover the watch page),
    `lib/songs-feed.ts`, `searchYouTube` hydration, and the
    `/api/watch-progress` + `/api/video-reactions` whitelist
    checks. There is no ingest drop — a pin on a restricted video
    is an inert row, labeled "Blocked" in the dashboard's
    Approved Videos list so it isn't silently invisible.
    `playback_blocked` is the runtime-observed sibling: the
    players POST a permanent IFrame onError code (100/101/150) to
    `/api/video-errors`, which sets the flag + `blocked_reason` /
    `blocked_at` on the global `videos` row. Unlike
    `age_restricted`/`embeddable` it is NOT API-sourced —
    `videos:refresh` never clears it, and a rogue "More videos"
    suggestion's id is refused by the whitelist check (403) or a
    missing-row 404. Players POST the embed's actually-loaded id
    (`loadedVideoId(playerRef.current)`) — required on the
    dashboard preview, which has no snapback guard: an erroring
    rogue suggestion must not flag the previewed video.
  - `made_for_kids=true` (the only under-13 signal) is filtered
    **on unvetted surfaces only** — YouTube search hydration and
    the public `/songs` catalog/imports. Parent-approved content
    is exempt: `getVideosBatch` must ingest every embeddable
    video (channel sync's backfill/poll depend on it — filtering
    here silently empties kids' channels), manual pins accept
    made-for-kids videos, and `lib/kids-feed.ts` does not filter
    on the flag.
- **Every mutating server action** must call `getSession()` then
  `assertCanManageProfile(session, profileId)` (owner or
  `shared_access` row). Watch-progress also accepts the
  `activeProfileId` cookie matching the profile (a locked kid device
  may lack a manageable session).
- **Three auth cookies:** `session` = JWT (1 year, rolling refresh
  via `proxy.ts`) in one of two scopes — `role: "parent"` carries
  `user` (a `users` row), `role: "kid"` carries `profileId` + `name`
  and pins the device to that profile's pages. Kid sessions are
  minted by the unified login (`loginKid`); they fail closed on every
  parent check (`assertCanManageProfile`, `requireParentUnlocked`,
  `setParentUnlocked`, `verifyParentPin`) since they carry no `user`
  — call sites needing `session.user` must go through
  `parentSession()` or a `role === "parent"` guard. `decrypt`
  normalizes pre-role parent JWTs to `role: "parent"` so old sessions
  survive. `parentUnlocked` = signed JWT (scope `parent-unlock`,
  bound to the session user, 24h exp) inside a browser-session cookie
  set by `verifyParentPin`/login/signup, cleared by "Kids Corner"
  (`lockParentPortal`) — `/parent/*` is unreachable without it, and
  parent-mutating server actions re-verify it via
  `requireParentUnlocked()` (invite acceptance excepted — the token
  is the credential); `activeProfileId` = which kid profile the
  device is locked to (1 year; also read by `/api/watch-progress` &
  `/api/video-reactions`) — set on kid login too as a compat shim,
  with the signed session winning wherever they disagree. The `/kids`
  picker needs a **parent** session and lists owned+shared profiles
  (`getManageableProfiles`); `/kids/<id>` pages allow the matching
  `activeProfileId` lock, a matching kid session, or a managing
  parent session (`canViewProfile`). PIN verification is server-side
  (`verifyParentPin` reads `users.parentPin` from the DB, with a
  500 ms delay on failures to throttle brute force — login failures
  get the same delay) — never pass the PIN to client components. Kid
  credentials are owner-only (`setKidCredentials` requires
  `profiles.parentId === session.user.id`, like `deleteProfile`); kid
  passwords can be 4 chars vs parents' 6.
- **Channel sync:** approving a channel backfills its uploads
  playlist in the background (`after()`), resumable via
  `backfillPageToken`. A `playlistNotFound` on that playlist
  (auto-generated Topic channels advertise a dead one) prompts a
  quota warning at approve time — consent sets
  `channels.syncViaSearch` and backfill/poll page
  `search.list?channelId=` (~100 units/page vs ~1; ≤15 backfill /
  ≤2 poll pages per run); declining retires the channel —
  `uploadsPlaylistId` nulled, approval marked `backfillComplete` —
  instead of 404ing every daily sync behind a permanent
  "Syncing…" badge. Daily sync (`/api/sync-channels`, fired by
  the Vercel cron at 04:00 UTC or a once/day client ping) polls
  newest uploads until it hits a known videoId. Manual unpin of a
  synced video → tombstone; un-approving a
  channel removes its `viaChannelId` pins and clears its tombstones.
  YouTube quota errors abort the run early. `channel_sync_exclusions`
  are keyed by profile owner; paused channels are filtered in
  `syncAllChannels` and abort mid-flight via the approval re-check —
  a fetched-but-unpinned page never advances the cursor — and
  approving a paused channel skips the backfill; resuming one
  schedules an `after()` catch-up (finish the backfill or poll for
  uploads missed while paused).
- **Song imports:** parents paste a compilation-video URL in the
  dashboard; `app/actions/songs.ts` tries the video's comments first —
  the one by `users.songCommenterHandle` parses into `songs` rows via
  `lib/song-timestamps.ts`. When the comment path yields nothing (no
  saved handle, no comment by it, nothing parses), it falls back to
  `parseChapters` on the video's own description: the first chapter
  must start at 0:00, chapter[0] (intro) drops, and the first
  `SERMON_MARKERS`-prefixed chapter onward imports flagged
  `mightNotBeSong` — hidden from every shared `/songs` surface,
  badged on the importer's own views. Re-import identity =
  `sourceCommentId` ("description" sentinel for chapter imports);
  (videoId, startSeconds) is unique. Either path also fills
  `songs.artists` from the description's singers credit line
  (`lib/song-artists.ts`) — one worship team per video, shared by
  all its songs; `scripts/backfill-song-artists.ts` backfills older
  rows.
- **Kids feed memory:** leaving a feed for the watch page and
  returning restores the feed's order, mounted window depth and
  scroll position from a sessionStorage snapshot (`lib/feed-memory.ts`,
  key `nt:feed:<profile>:<feedQuery>` — a sort/filter change is a
  different key → fresh server order). Same-feed `router.refresh()`s
  merge rows in place rather than reordering; the History tab
  restores scroll + expanded day sections only. Snapshot writes are
  bound to the `feedQuery` they were taken under (`useFeedSaver`'s
  `key`) — a param change cancels pending writes and flushes under
  the outgoing key, so one feed's state can never leak into the next
  feed's snapshot. The watch page's Back button is `router.back()`
  when `nt:watchFrom` says the kid arrived via a feed card, else
  `router.push(portalUrl)`.
- **Real-time:** after any whitelist change, trigger Pusher on
  channel `profile-<profileId>` with `video-pinned`/`video-unpinned`;
  `PusherListener` calls `router.refresh()`.
- **Feed data cache:** kids feed/watch-queue reads are served from
  `unstable_cache` — 10-min TTL, tag `feed:<profileId>`
  (`lib/feed-cache.ts`, spec `feed-data-cache`). Unbounded lists
  (videos/liked/playlist-videos) are read via
  `cachedChunkedFeedRows` — 1500-row chunks, each chunk its own cache
  entry, because a single monolithic entry blows the 2MB item cap
  (the "Failed to set Next.js data cache … items over 2MB" log
  warning) and is never stored. `watch_progress` is a
  live per-request overlay merged in code — never cached — and
  `getRecommendedVideos`, `getContinueWatching`/`getWatchHistory` row
  sets (beacon-write-driven), auth and `/parent/*` reads are never
  wrapped either. Any mutation that changes what a profile's feed or
  watch queue may contain MUST call `invalidateProfileFeed(profileId)`
  beside its `revalidatePath` — pin/unpin, channel
  approve/un-approve, playlist writes, reactions, profile edits,
  playback-block flags, video deletes, and sync inserts (the
  `triggerPinned` chokepoint). Writes to the SHARED `videos` table
  (refresh deletes that FK-cascade pins, sync metadata upserts, the
  watch-progress duration repair, pin/song-import self-heal
  overwrites) land on every profile whitelisting the id — those
  paths select the whitelisting profileIds and bust each tag, not
  just the acting profile's. `revalidatePath` alone does NOT bust
  `unstable_cache` entries — a missing tag call leaves removed
  content servable for the TTL (whitelist-safety regression).
  Client-side, `experimental.staleTimes.dynamic = 300` in
  next.config reuses visited RSC payloads for 5 min;
  `router.refresh()` always bypasses it. Import `pusherServer`
  dynamically inside actions.
- **Watch progress:** client flushes on pause/end/pagehide
  (sendBeacon) and every ~10s while playing; server upserts guarded
  by `sentAt` so late beacons can't overwrite newer positions.
  `completed` ≥95%.
- **Feed impressions:** `KidsVideoGrid` cards held ≥50% visible for
  ≥1s queue per profile (tapped cards too — the penalty is masked
  once the video has watch progress) (`lib/feed-impressions.ts`,
  sessionStorage seen-set `nt:imp:<profileId>`) and flush every ~15s
  / on hidden / pagehide / unmount to `/api/impressions` — auth gated
  exactly like watch-progress (kid session → own profile, else
  `activeProfileId` match, else `assertCanManageProfile`), ids
  filtered to whitelisted + `suitableVideo`, one counted impression
  per day. Writes are **silent** — no `revalidatePath`, no Pusher
  (a refresh per flush would reshuffle the grid under the kid). The
  penalty (cap 12, 14-day half-life, masked once watched) only
  reorders For You/Shorts and the default `sort=status` of
  All-videos/channel drill-in; it never lifts or hides rows.
  For You/Shorts rank "as of" a feed **epoch**: the server time page
  1 was rendered (`epoch` prop on `KidsVideoGrid`, persisted in the
  feed-memory snapshot — a paged snapshot without one is rejected),
  passed back to `loadMoreForYou`/`loadMoreShorts` and validated by
  `clampFeedEpoch` (finite, ≤ now, ≤ 24h old, else now). Rows with
  server `lastSeenAt` > epoch get `seenDays − 1`, so the kid's own
  in-session impressions never reshuffle the open feed — OFFSET
  paging would otherwise dupe/skip rows. `lastSeenAt` is server
  time (never the client clock); `day` is clamped to server UTC
  date ±1. Accepted drift: the decay factor keys off `lastSeenOn`,
  so a row re-seen on a new day mid-session nudges slightly. Keep
  the epoch plumbing if you touch the formula. Shelf cards don't
  record impressions. The epoch echoes into watch links as `?fe=`
  (paged grids + the two ranked home shelves) so the watch queue
  ranks against the same impression state the kid saw; the
  mounted WatchExperience further pins the queue to the
  feed-memory snapshot's id order and freezes it against mid-watch
  prop refreshes.
- **Kids portal chrome:** the feed page has no footer — the parent
  gate is the lock icon in `KidsHeader` (`KidsFooterGate` with
  `variant="icon"`); the `/kids` picker keeps the labelled "footer"
  variant. The header avatar links to `/kids/<id>/settings` (gear
  badge — kid self-service avatar picker; same link for kid
  sessions, locked devices and parents), not the `/kids` picker.
  The PIN modal and its verifying spinner portal to
  `document.body` — rendered inline inside the header, its
  backdrop-filter and collapse transform would clip the fixed
  overlay.
- **Kids search is type-ahead:** `KidsSearch` debounces input 300 ms,
  then `router.replace`s inside `startTransition` (`scroll: false`)
  — a native GET form would be a full navigation with no pending
  state. Only `q` changes; the URL is rebuilt from the live
  `searchParams`, so view/channel/list/date/sort/dir/type survive
  untouched.
- **Dashboard vetting params:** `/parent/dashboard` accepts `q`,
  `profileId`, `type` (videos|channels) plus `video` (in-app IFrame
  preview overlay — pin without leaving the page) and `channel`
  (drill-in: header stats + paginated uploads, pin videos or approve
  the channel). `searchYouTube`/`searchChannels` return
  `SearchPage` (maxResults 25 + opaque nextPageToken; search.list is
  100 quota units/call, video search pre-filters with
  `videoEmbeddable`); `loadMoreSearchVideos`/`loadMoreSearchChannels`
  and `loadChannelUploads` (~3 units/page for unapproved
  channels — channels.list fallback + playlistItems + videos.list;
  2/page once the channel row is cached) are read
  actions gated by parentSession + isParentUnlockedCookie +
  assertCanManageProfile. Grids accumulate token-keyed like the kids
  feed — exhaustion = null token, never empty page. Channel uploads
  deliberately show made-for-kids rows (vetted surface) and badge
  age-restricted rows "Blocked" with the pin disabled.
- **Home shelves:** the plain Videos tab (no `q`, no `channel`)
  renders "Continue watching", "Picked for you", "Shorts", "New for
  you", "Your playlists" and "Liked" shelves above the All-videos
  grid, streaming in their own Suspense boundary; empty shelves don't
  render. Watch-page autoplay rebuilds its queue from the card href's
  feed params, so shelf cards carry the params that reproduce the
  right queue — the home feed for the video shelves, `view=foryou`
  for the Picked-for-you shelf, `view=shorts` for the Shorts shelf,
  `view=liked` for the Liked shelf (playlist tiles deep-link to
  their drill-in). The two ranked shelves also append `?fe=` —
  their own render epoch — so the rebuilt queue matches the shelf
  the kid saw.
- **Kids feed code is route-private:**
  `app/kids/[profileId]/_components/` holds the per-view server
  components (`videos-view`, `channels-view`, `liked-view`,
  `playlists-view` + `playlist-detail-view`, `history-feed-view`,
  `foryou-view`, `shorts-view`), `home-shelves` and the `KIDS_VIEWS`
  config table
  (labels, icons, titles, placeholders). `feed-header` and
  `back-link` live in `components/` — the public `/songs` catalog
  shares them and the rest of the kids chrome (`KidsHeader`,
  `KidsViewTabs`, `KidsSortChips`, `KidsSearch`, `EmptyState`,
  skeletons). `feed-content.tsx` picks the view; everything below
  the header streams under Suspense. `foryou` and `shorts` are feeds
  with NO tab — each is reached via its home shelf's see-all link
  ("Picked for you", "Shorts"; `?view=foryou`/`?view=shorts` also
  carry the autoplay context); a 6th phone tab was rejected for
  cramped tap targets. `shorts` runs the same For-You ranking with
  type "shorts" and pages via `loadMoreShorts`. Every video-listing
  view also carries an `?type=` segmented filter (All/Videos/Shorts,
  default all): `KidsTypeFilter` in the FeedHeader rewrites `type`,
  each feed query applies it via `typeFilter()` on
  `videos.is_short`, the Channels tab narrows tiles to channels that
  have matching videos, home shelves filter too ("Picked for you"
  collapses into "Shorts" under type=shorts, the Shorts shelf hides
  under type=videos), and the watch page rebuilds its autoplay queue
  with the same type. Beside it, `KidsLengthFilter` is a dual-thumb
  Radix slider (`ui/slider.tsx`) rewriting `?min=`/`?max=` —
  duration_seconds bounds in whole minutes; the left "0m" and
  right "30m+" end positions omit their param = unbounded, NULL
  durations drop out of a bounded band via `lenFilter(minLen,
  maxLen)`), applied everywhere `type` is — shelves, channels,
  playlists, history, For-You paging and the watch-page queue
  included.
- **The `/songs` catalog is public** — `proxy.ts`'s matcher doesn't
  cover it. Anonymous visitors and kid-locked devices (no session)
  get the read-only catalog plus signup chrome; a parent session
  adds the "Yours" tab (`songs.importedBy`), the "Your imports"
  shelf, a ⋮ delete menu on their own rows and a Parent portal link.
  `deleteSong` re-verifies `importedBy === session.user.id`
  server-side. Kid-locked devices also get a Videos pill back to
  `/kids/<activeProfileId>` — the kids header links here via its
  MusicNotes button (the parent dashboard has a "Song catalog"
  button too). Song cards open the `?song=<uuid>` overlay player
  in-app — a watch-page-style full-screen IFrame player that plays
  each song's `start`/`end` segment, then auto-advances through the
  feed's song queue in place (the ?song= URL follows via
  replaceState; last song or Escape → close; rogue suggested-video
  loads snap back to the segment); `?song=` is not a feed param, so
  tab/sort/search navigation closes the overlay. Song reactions are
  per-profile kid data like `video_reactions`: the reacting profile
  resolves to the kid session's `profileId` or the `activeProfileId`
  lock cookie (a parent without a lock and anonymous visitors get no
  reaction UI). With a profile, the overlay shows like/dislike
  buttons inside `FullscreenPlayer` (native fullscreen paints only
  descendants), cards carry a corner badge, and the "Liked" tab +
  home shelf list liked songs newest-first via `getLikedSongs`.
  Writes go through `/api/song-reactions` — same zod envelope and
  auth gate as `/api/video-reactions`, but gated on the song being
  catalog-visible (`visibleVideo` + `suitableVideo`) instead of
  whitelisted, and silent: no feed-cache tag covers /songs and no
  PusherListener mounts there, so no invalidate/trigger — just
  `revalidatePath("/songs")`.

## Commands

```bash
npm run dev         # dev server (Turbopack), runs on port 3100 via
                    # .vscode/launch.json (npm run dev -p 3100)
npm run typecheck   # tsc --noEmit — run before finishing any change
npm run lint        # eslint (eslint-config-next)
npm run build       # full production build check
npm run format      # prettier --write (uses
                    # prettier-plugin-tailwindcss)
npm run db:generate # drizzle-kit generate → new migration in
                    # drizzle/ — safe, touches files only
npm run db:migrate  # drizzle-kit migrate — runs against
                    # DATABASE_URL_UNPOOLED (Neon's direct endpoint)
npm run db:migrate:staging  # same, but targets
                    # STAGING_DATABASE_URL_UNPOOLED (the
                    # nibrastube_staging Neon DB) — safe for agents
                    # via drizzle.config.ts; the pooled URL breaks
                    # migrate's session behavior
npm run songs:backfill-artists -- --dry-run  # fills songs.artists
                    # from each compilation's description credit
                    # line (--ids to target videos; writes prod —
                    # see "Dangerous commands")
npm run videos:refresh -- --dry-run   # re-fetch videos rows missing
                    # YouTube fields (filters: --stale --missing cols
                    # --ids --channel --whitelisted --all --where;
                    # --prune deletes YT-dead videos — destructive,
                    # dry-run first)
npx tsx scripts/test-song-parser.ts   # ad-hoc checks for the song
                                      # parser — see "Testing"
```

DB schema changes: edit `lib/db/schema.ts`, then `npm run
db:generate` (commit the generated `drizzle/` files).
**Merging to `main` IS the apply step** — Vercel builds run
`drizzle-kit migrate` before `next build` (`vercel-build` —
see "Deployments"), and preview builds migrate the staging DB
the same way, so do not edit a migration `.sql` after it has
merged and never tell the user to run `db:migrate` just to
deploy a schema change. Running `npm run db:migrate` manually
is user-run only (a prod write — see "Dangerous commands");
`npm run db:migrate:staging` stays agent-safe for local
checks against the staging DB.

Vercel env vars are managed individually via the authed
`vercel` CLI (account `industry-analyser`; repo is linked at
`.vercel/` — there is NO single bundled dotenv var; that
`ENV_FILE` pattern is Cloud Run only). Useful:
`vercel env ls`, `vercel env add <NAME> production` (reads
the value from stdin — pipe it from `.env`, never paste
secrets into chat/logs),
`vercel inspect <deployment-url> --logs` (build logs),
`vercel ls` (recent deploys).

## Android APK

Capacitor wrapper — see `docs/ANDROID_APK.md`. Requires the app to be
deployed at a public HTTPS URL (set `CAPACITOR_SERVER_URL` locally /
`APP_URL` repo variable in CI). `.github/workflows/android-release.yml`
builds a debug APK on the `android` branch / dispatch, a signed
release APK on `v*` tags (attached to that tag's release), and —
on every push to `main` — a signed APK + `update.json` gated by an
emulator install test, then published on the rolling `continuous`
prerelease as `nibrastube-<run>.apk` (versioned, never re-uploaded)
+ fixed `nibrastube.apk` (installed APKs poll the manifest and
self-update via `AppUpdateBanner`; the `releases/latest` URL
stays on `v*` milestones). Do not push `v*` tags or commits to
`android` casually; each push spends CI and signed releases go
straight to GitHub Releases. Capacitor plugins: `@capacitor/app`,
`@capacitor/keyboard` — after adding/removing plugins run
`npx cap sync android` and commit the `android/` changes
(`app/src/main/assets/` is gitignored; the workflow fails on other
cap-sync drift).

## Sentry event streams

Project `nibrastube-app` in org `nibrastube-a2` (EU, de.sentry.io)
covers BOTH the browser and the Node.js server runtime in a single
project. Init is DSN-gated: `instrumentation-client.ts` (browser)
and `instrumentation.ts` (`register()` on `NEXT_RUNTIME ===
'nodejs'`) only call `Sentry.init` when `NEXT_PUBLIC_SENTRY_DSN` is
set — no DSN, no traffic. `app/global-error.tsx` reports
root-layout render crashes; `lib/report.ts` is the chokepoint for
caught failures.

Credential hygiene at send time: the server init scrubs the
YOUTUBE_API_KEY and TELEGRAM_BOT_TOKEN values — plus any
`bot<id>:<token>` URL path segment — out of every serialized
event, span and breadcrumb (`beforeSend`/`beforeSendSpan`/
`beforeBreadcrumb` in `instrumentation.ts`), covering the
uncaught paths that bypass `lib/report.ts`'s sanitizer. And
every `after()` callback ends in `flushSentryEvents()` —
the SDK's own flush fires when the handler/action returns and
races post-response work, so `after()` captures need an
explicit drain or they can freeze unsent on Vercel.

**INERT until activated**: `NEXT_PUBLIC_SENTRY_DSN` is not yet set
on the `redzi` Vercel project (Production scope, then redeploy —
env vars bake in at build time; pending user action), so prod
sends nothing today. The server-side transport was verified E2E
locally with a real DSN. Org config worth knowing: project
inbound filters (browser-extensions, web-crawlers,
legacy-browsers, localhost), org-level dataScrubber +
sensitiveFields, and a "New issues and regressions (production)"
email workflow matching `environment:production` +
`level:error`. REST `rateLimit` PUTs silently no-op — the
rate-limits feature is not enabled on these orgs.

`is:unresolved level:error environment:production` = agent-fixable
bugs only:

- Client exceptions — `captureException` / `global-error`, level
  error.
- Server/RSC crashes — `onRequestError` + runtime init, level
  error.
- Caught server bugs — `captureInternalException`, level error,
  tag `error_code:internal_error`.
- YouTube quota/outages — `captureProviderException`, level
  warning, tag `error_code:rate_limited` / `provider_error`.

Caught-failure coverage (see `lib/report.ts`):

- `captureYouTubeException` (`lib/youtube.ts`) classifies catches
  at YouTube-API boundaries: routine upstream misses
  (`YouTubeNotFoundError` from `getVideoDetails`; API reasons
  `commentsDisabled`/`videoNotFound`/`playlistNotFound`/
  `channelNotFound`) are handled outcomes — never sent; quota →
  warning `rate_limited`; other API failures → warning
  `provider_error`; a non-upstream error caught in the same block
  (e.g. a DB write) → error `internal_error`.
- `ProfileAccessError` (`lib/profiles.ts`) marks deliberate
  auth-guard denials; catch sites map those to 403/redirect/error
  results and report only non-`ProfileAccessError` failures, so
  a DB outage masked as a denial still reaches the queue.
- `triggerProfileEvent`/`triggerProfileEvents` (`lib/pusher.ts`)
  are the only server-side trigger paths — a Pusher outage is
  caught, reported at warning `provider_error`, and never fails
  the committed mutation. The plural helper fans out to a list of
  profile channels in one batched trigger call (an outage reports
  once per call site, not once per profile).
  `PusherListener` binds connection `error` to the same stream,
  once per mount — pusher-js re-fires it per failed reconnect.
- `notifyAdmin` (Telegram) failures → warning `provider_error`.

Events carry `environment` and `release` through a precedence
chain — `NEXT_PUBLIC_SENTRY_ENVIRONMENT` /
`NEXT_PUBLIC_SENTRY_RELEASE` (Docker build args on the Cloud Run
image; `""` when unset, hence `||` fallthrough in both
instrumentation files) → `NEXT_PUBLIC_VERCEL_ENV` / `VERCEL_ENV`
(`production`/`preview`/`development`) and the Vercel git SHA — so
previews and dev stay out of the prod queue and
`resolvedInNextRelease` resolves at the next deploy.
Logs stay console/Vercel logs — no logging integration events.

REST ops (the agent fix queue) — `source
~/.config/devin/sentry.env` (exports `SENTRY_API_TOKEN`), then:

```bash
curl -sS -H "Authorization: Bearer $SENTRY_API_TOKEN" \
  "https://de.sentry.io/api/0/projects/<org>/<proj>/issues/"\
"?query=is:unresolved+level:error+environment:production"
```

That issue list IS the fix queue; `GET
/issues/<id>/events/latest/` for event detail; `PUT
/issues/<id>/` with `{"status":"resolvedInNextRelease"}` — only
after the fix merges.

Scripting quirk: `import * as Sentry from "@sentry/nextjs"` under
plain `tsx`/ESM loses the named exports (CJS interop) — write
one-off Sentry test scripts as `.cts` + `require()` or import
`@sentry/node` instead.

## Conventions / rules

Repo-local style:

- Style: 2 spaces, double quotes, 80-col width. **Prettier config
  says `semi: false` but all code uses semicolons** — match
  surrounding code; be aware `npm run format` will strip semicolons
  repo-wide (fix the config or the code, don't mix). Tailwind class
  order is enforced by `prettier-plugin-tailwindcss` (`cn`/`cva`
  aware).
- Icons: `@phosphor-icons/react` in client components,
  `@phosphor-icons/react/dist/ssr` in server components.
- Kids UI style: big rounded cards (`rounded-[32px]`/`rounded-3xl`),
  heavy fonts (`font-black`), playful emoji avatars, slate/primary
  palette.
- Forms use server actions via `<form action={...}>`; validation with
  zod `safeParse` on FormData.
- Branch names must use a prefix: `feature/` for new functionality,
  `fix/` for bug fixes, `chore/` for maintenance/tooling, `docs/` for
  documentation, `refactor/` for restructuring without behavior
  change (e.g. `feature/kids-profile-switcher`,
  `fix/dark-mode-titles`).
- Path alias `@/*` → repo root (`tsconfig.json`).
- Env vars needed: `DATABASE_URL` (Neon pooled endpoint),
  `DATABASE_URL_UNPOOLED` (direct endpoint — used by drizzle-kit
  migrate; must exist at **Production** scope in the Vercel
  project env because the build itself migrates),
  `STAGING_DATABASE_URL` +
  `STAGING_DATABASE_URL_UNPOOLED` (the `nibrastube_staging`
  Neon DB — used by every `VERCEL_ENV=preview` deploy and by
  `npm run db:migrate:staging`; the unpooled one must exist at
  **Preview** scope or preview builds fail at migrate),
  `JWT_SECRET`, `YOUTUBE_API_KEY`,
  `PUSHER_APP_ID`,
  `PUSHER_KEY`, `PUSHER_SECRET`, `PUSHER_CLUSTER` (see `.env`,
  never commit it). Sentry: `NEXT_PUBLIC_SENTRY_DSN` enables
  monitoring (reaches the browser bundle AND the Node runtime —
  unset = SDK never initializes); optional build-time
  `SENTRY_AUTH_TOKEN` + `SENTRY_ORG=nibrastube-a2` +
  `SENTRY_PROJECT=nibrastube-app` enable sourcemap upload and
  release creation (skipped silently when unset), and EU-region
  uploads also need `SENTRY_URL=https://de.sentry.io` or they 401.
  `CRON_SECRET` (Vercel dashboard env var) is sent as a bearer token
  on cron calls to `/api/sync-channels`; unset = every call is a
  client ping. `DOCKER_BUILD=1` is set by the Dockerfile only — it
  switches `output` to `standalone` for the Cloud Run image.
- **All implementation work happens in a git worktree** — never
  edit or commit in the main checkout (it often holds the user's
  uncommitted work or another agent's session; do NOT switch
  branches in it). For every task: `git fetch origin`, then
  `git worktree add ../nibrastube-wt/<name> -b <type>/<slug>
  origin/main` and do all work — commits, push, PR — inside it.
  Finishing a task means a green, reviewed PR — never ask the
  user whether to open one. After pushing: open the PR ready
  for review (NEVER a draft) per `.devin/skills/create-pr/`,
  then run a review loop — spawn a FRESH reviewer subagent on
  the diff, fix everything useful it reports, push, and repeat
  with a new reviewer until a round finds nothing meaningful.
  Once the loop is clean and the PR's checks are green, clean
  up IMMEDIATELY — don't wait for the merge (the PR lives on
  the remote branch; removing the local worktree/branch does not
  touch it, and the remote branch is deleted at merge time).
  From the main checkout: `git worktree remove --force
  ../nibrastube-wt/<name>` + `git branch -D <type>/<slug>`
  (`-D`, not `-d` — squash-merges leave the branch
  "unmerged"). Abandoned/rejected work gets the same cleanup,
  and follow-up requests get a FRESH worktree — never reuse an
  old one. Goal state: `git worktree list` shows only the main
  checkout when the task ends. Each worktree needs its own
  `npm install` + `.env` copy (both gitignored).

Universal rules — follow exactly:

1. **Max 79 chars per line, every file type.** Verify:
   `awk 'length > 79 {print FILENAME":"NR}' <file>`. Fix
   violations you introduce plus long lines in files already
   being modified. Exempt: formatter output (e.g. Prettier at
   printWidth 80 may emit 80-char lines) and vendored upstream
   skill files under `.agents/skills/` and `.devin/skills/`
   (`openspec-*`, `vercel-react-best-practices/`) — refresh
   tools own them.
2. **Commit format** `Type: Capitalized message` —
   `Feat:`/`Fix:`/`Docs:`/`Refactor:`/`Test:`/`Chore:`.
3. **Commit on feature branches only, never `main`.**
   Name branches `<type>/<slug>` with the commit types
   (`feature/`, `fix/`, `docs/`, `refactor/`, `test/`,
   `chore/`).
   Stage only files changed this session, by path — never
   `git add -A`, `git add .` or `git commit -a`; confirm the
   staged set with `git status` first; leave the user's own
   dirty files alone; never commit plan/scratch markdown.
4. **Dangerous commands — never run** the destructive/deploy
   commands listed under "Repo-specific rules" below; write
   the change and tell the user the command to run instead.
5. **Scoped verification** — run only the tests/checks for
   what you changed, not the whole suite.
6. **PR bodies go to a temp file** + `gh pr create
   --body-file`, never inline `--body`; delete the temp file
   after. See `.devin/skills/create-pr/`.
7. **Every PR body includes a UI verification / QC section** —
   concrete steps (pages, clicks, expected result) exercising
   the change end-to-end through the UI. Omit only when
   genuinely unreachable from the UI — then give an
   equivalent (curl command, log line, file to inspect).
8. **GitHub remote targeting**: when `origin` is the user's
   fork (an `upstream` remote exists), ALL GitHub operations
   — issues, PRs, comments, releases — target the fork via
   `--repo <owner>/<fork>`; never upstream unless asked.
   Otherwise `origin` is the target.
9. **No secrets in code.** Secrets live in gitignored local
   files / env vars / GCP Secret Manager. Never create new
   Secret Manager secrets — append KEY=VALUE lines to the
   shared `env-file` secret (each extra secret adds cost).
10. **Update docs after functionality changes** — this file
    and the repo's other contract docs (README /
    DEVELOPER_GUIDE / docs/*) — in the same change.
    `docs/recommendation-algorithm.md` is a living doc, not a
    plan — never delete it; update it in the same change that
    touches the For-You ranking (`getRecommendedVideos`), the
    statusRank sort, autoplay (`lib/autoplay.ts`), feed-memory
    snapshots, or any new ranking signal.
11. **`docs/plans/` is frozen** — existing files stay as
    history with their status headers (implemented / partial /
    in progress / not implemented / reverted); nothing new is
    added there or anywhere else — all new planning goes
    through OpenSpec (`openspec-propose` for changes,
    `openspec-explore`/change artifacts for investigations).
12. **This file is self-updating.** Missing tool → tell the
    user what to install instead of grinding through failing
    alternatives. Discovered flow/local quirk → write it into
    the relevant AGENTS.md and commit that doc update
    alongside the work that discovered it.

### Repo-specific rules

- **Dangerous commands — never run**:
  - `npm run db:migrate` — agents never run it (a production
    Neon write), and normally don't need to: merged
    migrations apply automatically on the Vercel build
    (`vercel-build`). Reserve manual runs for local/dev DBs
    or emergencies; tell the user the command instead. For
    the user: `drizzle.config.ts` prefers
    `DATABASE_URL_UNPOOLED`,
    so the plain command is the right one — never run it
    against the pooled `DATABASE_URL` (PgBouncer breaks
    migrate's session behavior). `npm run db:migrate:staging`
    is agent-safe — it targets the `nibrastube_staging`
    database. Generating migration files
    (`npm run db:generate`) is always safe.
  - `npx drizzle-kit push` — bypasses migration files; README's
    mention is stale.
  - `npm run videos:refresh -- --prune` — deletes rows; dry-run
    first.
  - Pushing `v*` tags or commits to the `android` branch —
    triggers signed release builds.
  - `git push --force`, deleting branches, rewriting history.
  - Anything writing to the production Neon DB — if a task
    genuinely needs it, write the change and tell the user
    the command to run.
- **Branch prefixes**: `feature/` for new functionality (not
  `feat/`), `fix/` for bug fixes, `chore/` for
  maintenance/tooling, `docs/` for documentation, `refactor/`
  for restructuring (e.g. `feature/kids-profile-switcher`,
  `fix/dark-mode-titles`).
- **Remote/deploy layout**: `origin` = the user's fork
  (`Ted-Rose/nibrastube`); `upstream` = `shamimhcp1/nibrastube`.
  Squash-merge only (`.github/settings.yml`); `main` is
  protected — no force pushes or deletions, enforced for
  admins.
- **GitHub secrets/vars** (no GCP Secret Manager here): CI
  secrets `ANDROID_KEYSTORE_BASE64`, `KEY_ALIAS`,
  `KEYSTORE_PASSWORD`, `KEY_PASSWORD` and the `APP_URL` repo
  variable back Android signing/deploys — never print or
  commit keystore material; `*.p12`/`*.keystore`/`*.jks` are
  gitignored.
- **No test suite** — scoped verification = `npm run typecheck`
  + `npm run lint` (+ `npm run build` for infra-level changes)
  and a manual run; `npx tsx scripts/test-song-parser.ts` when
  touching the song parser.
- **Test login for UI verification**: parent account
  `tester@example.com` / `password`, parent PIN `0000`. If it
  fails where you're testing, ask the user rather than hunting
  for credentials.
- **Implemented plans are deleted, not archived**: in the
  implementing PR, commit the `docs/plans/*-plan.md` file first
  (reviewers need the context), then delete it in a follow-up
  commit on the same branch before merge so the done plan never
  lands in `main`. Only `partial` / `in progress` / `reverted`
  plans stay, with the header updated.

## Agent config layout

- `AGENTS.md` (this file) — the contract doc every agent reads;
  `CLAUDE.md` just `@`-imports it.
- `.devin/skills/fix-good-first-issue/` — pick up a "good first
  issue", fix it, open a PR, run the reviewer loop, watch
  checks.
- `.devin/skills/fix-sentry-issue-frontend/` — triage the
  Sentry queue, fix events on a worktree branch, open a PR,
  resolve the issue only after merge.
- `.devin/skills/implement-plan/` — execute a legacy
  `docs/plans/*-plan.md` file with implementer → reviewer → fixer
  subagents (no new plan files — see "OpenSpec").
- `.devin/skills/vercel-react-best-practices/` — vendored React/Next
  performance rules (SKILL.md index + per-rule files).
- `.devin/skills/openspec-*/` — OpenSpec workflow skills: copies of
  `.agents/skills/openspec-*/` with frontmatter stripped to
  `name:`/`description:` (see "OpenSpec") — EXCEPT
  `openspec-apply-delegated`, which is repo-maintained (no
  `.agents` counterpart; don't re-copy it on `openspec update`).
- `.devin/skills/create-pr/` — PR body via `--body-file`.
- `.devin/config.local.json` — permission allowlist, user-local and
  untracked (gitignored).

Skill frontmatter must be plain `name:` + `description:` only —
extra fields silently break discovery.

## OpenSpec

`openspec/` at the repo root is the spec-driven planning layer (npm
`@fission-ai/openspec`). `openspec/specs/` holds capability specs —
the source of truth for how the system behaves NOW —
`action-api-contract`, `app-update`, `auth-session`,
`channel-sync`, `kid-profile-settings` and `whitelist-content`
(run `openspec list --specs` for the current set); grow them as real
changes touch new areas.
`openspec/changes/` holds proposed changes (`proposal.md`,
`design.md`, `tasks.md` + delta specs that merge into `specs/` on
archive).

- **Run `openspec` commands from the repo root.** The CLI is a
  global npm install under `/opt/homebrew/bin` — not on
  agent-shell PATH (see the machine-environment notes in
  `~/.config/devin/AGENTS.md`).
- **Always run `openspec validate --all --strict` after
  touching `openspec/`** — proposing, spec edits, sync,
  archive. It must pass before committing; strict mode catches
  >500-char requirement bodies and spec/delta drift.
- Workflow: `openspec-propose` → implement via
  `openspec-apply-change` → `openspec-archive-change`. **Archive
  in the implementing PR when feasible** (sync the delta specs +
  move the change dir to `changes/archive/`) so specs, code, and
  history land atomically; otherwise archive immediately after
  merge in a follow-up PR — never leave a merged change
  unarchived, since unsynced deltas leave `specs/` stale. The
  skills live twice: `.agents/skills/openspec-*/` are the
  upstream-owned
  originals `openspec update` refreshes (keep verbatim);
  `.devin/skills/openspec-*/` are the Devin discovery copies with
  frontmatter stripped to `name:`/`description:`. After
  `openspec update`, re-copy each SKILL.md into `.devin/skills/`
  and re-strip the frontmatter.
- **Update specs in the same PR as the code.** Any change that
  alters behavior covered by `openspec/specs/` MUST update the
  affected spec in the same PR — whether it came through
  `openspec changes` (that update is the archive) or not (edit
  the spec directly). A spec that no longer matches shipped
  behavior is a bug, not documentation drift.
- Specs describe CURRENT behavior — write them by verifying claims
  against the code, not stale docs (code wins).
- **`docs/plans/` is fully frozen** — nothing new is added there.
  New feature work goes through `openspec changes`
  (`openspec-propose`); investigations and design explorations use
  `openspec-explore` or live inside a change's
  `design.md`/`tasks.md` — never a new `*-plan.md` anywhere in the
  repo. Existing `docs/plans/*` files stay as history; rule 11
  still governs their lifecycle.

## Known gaps & sharp edges (do NOT "fix" without asking)

- `lib/auth.ts` falls back to `JWT_SECRET="secret"` — dev only,
  always set the env var.
- Parent PIN is stored/compared in plaintext — acceptable for a
  family app, but don't build security-critical features on it.
- `getPusherClient` has a hardcoded fallback Pusher key.
- `capacitor-www/` is an intentional placeholder — the app is SSR and
  has no static export; the APK loads the remote URL. Don't try to
  make `next build` produce an export.
- The dev machine's TLS-intercepting proxy (see the global
  machine-environment notes) breaks Node-side calls (axios →
  YouTube) without `NODE_EXTRA_CA_CERTS` (set
  in `~/.zshrc`); Turbopack ignores that var — `.env` carries
  `NEXT_TURBOPACK_EXPERIMENTAL_USE_SYSTEM_TLS_CERTS=1` so
  `next/font`'s Google Fonts downloads validate. Without it every
  render retries the font fetch and stalls for seconds. Do NOT move
  it to `experimental.turbopackUseSystemTlsCerts` in next.config —
  the config key broke tailwindcss module resolution (env var does
  not).
- `/kids/<uuid>` is effectively a capability URL: `activeProfileId`
  is the profile UUID, so anyone who learns a UUID can self-set the
  cookie and view that feed without a session. Unguessable UUIDs keep
  the risk low — this is the accepted model. Kid-session JWTs close
  the forgeable-cookie hole for logged-in kids (signed, server-bound),
  but the lock cookie stays for picker flow and backwards compat.
- YouTube Data API quota is finite (10k units/day); searches are 100
  units each — prefer `videos`/`playlistItems` endpoints in sync
  code.
- Dev server runs on **port 3100** (`.vscode/launch.json` frees the
  port then runs `npm run dev -- -p 3100`) — VSCode stop leaves
  orphaned `next-server` processes holding the port +
  `.next/dev/lock`, so re-launching without the kill prefix caused
  EADDRINUSE. A stray `p_projects/yarn.lock` (parent dir, no
  package.json) once made Turbopack infer that 3.8 GB dir as
  workspace root → slow boots; it was deleted — do NOT set
  `turbopack.root` in next.config to fix this, it breaks tailwindcss
  resolution. If weird resolution errors appear, `rm -rf .next`
  (cache poisoning persists across restarts).
- **`.env` connects to the production Neon Postgres** — every local
  `npm run dev`, script, or DB command touches live data. Two URLs:
  `DATABASE_URL` is the pooled (PgBouncer) endpoint the app uses,
  `DATABASE_URL_UNPOOLED` is the direct endpoint for
  `drizzle-kit migrate` (`drizzle.config.ts` prefers it) and DB
  inspection/`pg_dump`. Both are full-access **production** — treat
  every write as live.
- The pooled `DATABASE_URL` runs through Neon's PgBouncer in
  transaction mode — session-level features (`SET`, `LISTEN`,
  advisory locks) don't survive between statements. The app uses
  none of them, which is why `drizzle-kit migrate`/`pg_dump` must go
  through `DATABASE_URL_UNPOOLED`.
- **DB ops runbook** (from the Aiven→Neon connection-exhaustion
  incident): if `53300`-style exhaustion ever recurs, kill stale
  idlers — `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE datname = current_database() AND state = 'idle'
  AND now() - state_change > interval '90 seconds';` — pools
  reconnect on demand. If traffic outgrows the pooler: Neon plan
  bump or a serverless-native driver. Corollary lesson: never edit
  a migration `.sql` file after it has been applied —
  `drizzle-kit migrate` hash-checks applied entries and a mismatch
  makes it try to re-apply them; fixes belong in a NEW migration.
- `npm`/`gh` are not on agent-shell PATH — see the global
  machine-environment notes for the required PATH prefix.

## Testing

No test suite exists. Verify with:

1. `npm run typecheck` and `npm run lint` — required before finishing
   any change.
2. `npm run build` — for infra/config-level changes.
3. `npx tsx scripts/test-song-parser.ts` — ad-hoc assertions for the
   song timestamp parser (`lib/song-timestamps.ts` +
   `parseYouTubeVideoId`); run it when touching song-import code.
4. Manual run on `http://localhost:3100` for UI changes — log in with
   the test account (Repo-specific rules) and walk the flow end to
   end; that's also what every PR's UI-verification section should
   describe.
