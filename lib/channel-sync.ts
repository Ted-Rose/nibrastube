import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  channels,
  channelSyncExclusions,
  channelVideoExclusions,
  profiles,
  whitelistedChannels,
  whitelistedVideos,
} from "@/lib/db/schema";
import {
  captureYouTubeException,
  getUploadsPage,
  getVideosBatch,
  isYouTubeQuotaError,
  searchChannelUploads,
  YouTubeNotFoundError,
  type UploadsPage,
} from "@/lib/youtube";
import {
  invalidateProfileFeed,
  invalidateProfilesWhitelisting,
} from "@/lib/feed-cache";
import { upsertVideoRows } from "@/lib/video-cache";
import { captureProviderException } from "@/lib/report";

const MAX_CHANNELS_PER_RUN = 50;
// ~2000 videos per run; resume via backfillPageToken
const MAX_BACKFILL_PAGES_PER_RUN = 40;
const MAX_POLL_PAGES_PER_RUN = 5; // ~250 newest uploads checked per poll
// search.list costs ~100 units/page vs ~1 for playlistItems — the
// consented fallback for channels with no listable uploads (Topic
// channels) is capped far lower: ~750 videos per backfill run,
// ~100 newest uploads checked per daily poll.
const MAX_SEARCH_BACKFILL_PAGES_PER_RUN = 15;
const MAX_SEARCH_POLL_PAGES_PER_RUN = 2;

type ChannelRow = typeof channels.$inferSelect;

export interface ChannelJoin {
  whitelist: typeof whitelistedChannels.$inferSelect;
  channel: ChannelRow;
}

async function getExcludedVideoIds(profileId: string, videoIds: string[]) {
  if (videoIds.length === 0) return new Set<string>();
  const rows = await db.query.channelVideoExclusions.findMany({
    where: and(
      eq(channelVideoExclusions.profileId, profileId),
      inArray(channelVideoExclusions.videoId, videoIds)
    ),
  });
  return new Set(rows.map((r) => r.videoId));
}

// An un-approve or a sync pause can land while a backfill/poll is
// mid-flight; without this check the in-flight sync keeps inserting pins
// unapproveChannel deleted (or keeps fetching a channel the parent muted).
async function isChannelSyncEnabled(profileId: string, channelId: string) {
  const row = await db.query.whitelistedChannels.findFirst({
    where: and(
      eq(whitelistedChannels.profileId, profileId),
      eq(whitelistedChannels.channelId, channelId)
    ),
  });
  if (!row) return false;
  const profile = await db.query.profiles.findFirst({
    where: eq(profiles.id, profileId),
  });
  if (!profile) return false;
  const exclusion = await db.query.channelSyncExclusions.findFirst({
    where: and(
      eq(channelSyncExclusions.parentId, profile.parentId),
      eq(channelSyncExclusions.channelId, channelId)
    ),
  });
  return !exclusion;
}

// Fetch full metadata, upsert into `videos`, then insert whitelist rows
// (skipping tombstoned exclusions). Returns number of videos added.
async function upsertVideosAndWhitelist(
  profileId: string,
  channelId: string,
  videoIds: string[]
) {
  if (videoIds.length === 0) return 0;

  const details = await getVideosBatch(videoIds);
  if (details.length === 0) return 0;

  await upsertVideoRows(details);

  // `videos` rows are global: a metadata flip (e.g. ageRestricted →
  // true hides the row via suitableVideo) lands on every profile that
  // whitelists the id, not just the one being synced. triggerPinned
  // below only covers this profile and only when new pins were added,
  // so bust the feed tag of every other whitelisting profile here.
  await invalidateProfilesWhitelisting(details.map((v) => v.id));

  const excluded = await getExcludedVideoIds(
    profileId,
    details.map((v) => v.id)
  );
  const toInsert = details.filter((v) => !excluded.has(v.id));
  if (toInsert.length === 0) return 0;

  // Re-check approval right before pinning so a concurrent un-approve or
  // sync pause can't be overwritten by this batch.
  if (!(await isChannelSyncEnabled(profileId, channelId))) return 0;

  await db
    .insert(whitelistedVideos)
    .values(
      toInsert.map((v) => ({
        profileId,
        videoId: v.id,
        viaChannelId: channelId,
      }))
    )
    .onConflictDoNothing();

  return toInsert.length;
}

// Single chokepoint for "sync added pins" — backfill and poll both
// call it only when added > 0. New whitelist rows must bust the
// profile's cached feed or they stay invisible for the cache TTL.
async function triggerPinned(profileId: string, channelId: string) {
  // Bust the tag BEFORE the ping so a client's router.refresh() can't
  // re-read the stale cache entry.
  invalidateProfileFeed(profileId);
  const { triggerProfileEvent } = await import("@/lib/pusher");
  await triggerProfileEvent(profileId, "video-pinned", { channelId });
}

/**
 * Backfill a channel's full uploads playlist into whitelisted_videos.
 * Resumable via whitelisted_channels.backfillPageToken.
 * Returns number of videos added this call.
 */
export async function backfillChannel(
  profileId: string,
  row: ChannelJoin
): Promise<number> {
  const { whitelist, channel } = row;
  // Search-synced channels (parent-consented — their uploads
  // playlist is missing/dead) page search.list instead of
  // playlistItems at ~100x the quota cost, hence a lower page cap.
  const viaSearch = channel.syncViaSearch;
  if (!viaSearch && !channel.uploadsPlaylistId) {
    await db
      .update(whitelistedChannels)
      .set({ backfillComplete: true })
      .where(
        and(
          eq(whitelistedChannels.profileId, profileId),
          eq(whitelistedChannels.channelId, channel.id)
        )
      );
    return 0;
  }

  const maxPages = viaSearch
    ? MAX_SEARCH_BACKFILL_PAGES_PER_RUN
    : MAX_BACKFILL_PAGES_PER_RUN;
  const fetchPage = viaSearch
    ? (token?: string) => searchChannelUploads(channel.id, token)
    : (token?: string) =>
        getUploadsPage(channel.uploadsPlaylistId!, token);

  let pageToken = whitelist.backfillPageToken ?? undefined;
  let added = 0;

  for (let page = 0; page < maxPages; page++) {
    if (!(await isChannelSyncEnabled(profileId, channel.id))) break;
    let result: UploadsPage;
    try {
      result = await fetchPage(pageToken);
    } catch (err) {
      // A dead uploads playlist can never be backfilled — retire it
      // instead of leaving the approval "Syncing…" forever.
      if (err instanceof YouTubeNotFoundError) {
        await retireDeadUploadsPlaylist(channel.id);
        break;
      }
      throw err;
    }
    added += await upsertVideosAndWhitelist(
      profileId,
      channel.id,
      result.videoIds
    );

    // A pause or un-approve landing during the fetch makes the
    // upsert's own re-check skip the whole page; advancing the cursor
    // anyway would skip those videos forever — and a skipped final
    // page would even get marked complete. Stop first so the next
    // run refetches the page.
    if (!(await isChannelSyncEnabled(profileId, channel.id))) break;

    pageToken = result.nextPageToken;
    const complete = !pageToken;
    await db
      .update(whitelistedChannels)
      .set({
        backfillPageToken: pageToken ?? null,
        backfillComplete: complete,
        lastSyncAt: new Date(),
      })
      .where(
        and(
          eq(whitelistedChannels.profileId, profileId),
          eq(whitelistedChannels.channelId, channel.id)
        )
      );

    if (complete) break;
  }

  if (added > 0) await triggerPinned(profileId, channel.id);
  return added;
}

// Auto-generated "Topic" channels advertise an uploads playlist that
// playlistItems 404s on — nothing to sync, now or later. Mark every
// approval complete (the dead playlist is equally un-fetchable for all
// profiles) and drop the id so polls stop spending quota on it.
export async function retireDeadUploadsPlaylist(channelId: string) {
  await db
    .update(channels)
    .set({ uploadsPlaylistId: null })
    .where(eq(channels.id, channelId));
  await db
    .update(whitelistedChannels)
    .set({
      backfillComplete: true,
      backfillPageToken: null,
      lastSyncAt: new Date(),
    })
    .where(eq(whitelistedChannels.channelId, channelId));
}

/**
 * Incremental poll: fetch newest uploads until hitting a videoId already
 * whitelisted for the profile, then insert the new batch.
 */
export async function pollChannel(
  profileId: string,
  row: ChannelJoin
): Promise<number> {
  const { channel } = row;
  const viaSearch = channel.syncViaSearch;
  if (!viaSearch && !channel.uploadsPlaylistId) return 0;
  if (!(await isChannelSyncEnabled(profileId, channel.id))) return 0;

  const maxPages = viaSearch
    ? MAX_SEARCH_POLL_PAGES_PER_RUN
    : MAX_POLL_PAGES_PER_RUN;
  const fetchPage = viaSearch
    ? (token?: string) => searchChannelUploads(channel.id, token)
    : (token?: string) =>
        getUploadsPage(channel.uploadsPlaylistId!, token);

  const newIds: string[] = [];
  let pageToken: string | undefined;
  let hitKnown = false;

  for (let page = 0; page < maxPages && !hitKnown; page++) {
    let result: UploadsPage;
    try {
      result = await fetchPage(pageToken);
    } catch (err) {
      // The playlist died since the backfill — retire it the same way.
      if (err instanceof YouTubeNotFoundError) {
        await retireDeadUploadsPlaylist(channel.id);
        return 0;
      }
      throw err;
    }
    if (result.videoIds.length === 0) break;

    const known = await db.query.whitelistedVideos.findMany({
      where: and(
        eq(whitelistedVideos.profileId, profileId),
        inArray(whitelistedVideos.videoId, result.videoIds)
      ),
    });
    const knownIds = new Set(known.map((r) => r.videoId));

    for (const id of result.videoIds) {
      if (knownIds.has(id)) {
        hitKnown = true;
        break;
      }
      newIds.push(id);
    }

    pageToken = result.nextPageToken;
    if (!pageToken) break;
  }

  const added =
    newIds.length > 0
      ? await upsertVideosAndWhitelist(profileId, channel.id, newIds)
      : 0;

  // A pause can land during the API loop; keep lastSyncAt frozen if so.
  if (await isChannelSyncEnabled(profileId, channel.id)) {
    await db
      .update(whitelistedChannels)
      .set({ lastSyncAt: new Date() })
      .where(
        and(
          eq(whitelistedChannels.profileId, profileId),
          eq(whitelistedChannels.channelId, channel.id)
        )
      );
  }

  if (added > 0) await triggerPinned(profileId, channel.id);
  return added;
}

/**
 * Sync every approved channel: resume incomplete backfills first, then poll
 * for new uploads. Capped per run; ordered by lastSyncAt nulls-first.
 * Returns the number of channels synced.
 */
export async function syncAllChannels(): Promise<number> {
  const rows = await db
    .select({ whitelist: whitelistedChannels, channel: channels })
    .from(whitelistedChannels)
    .innerJoin(channels, eq(whitelistedChannels.channelId, channels.id))
    .innerJoin(profiles, eq(whitelistedChannels.profileId, profiles.id))
    .leftJoin(
      channelSyncExclusions,
      and(
        eq(channelSyncExclusions.parentId, profiles.parentId),
        eq(channelSyncExclusions.channelId, whitelistedChannels.channelId)
      )
    )
    .where(isNull(channelSyncExclusions.channelId))
    .orderBy(asc(whitelistedChannels.lastSyncAt))
    .limit(MAX_CHANNELS_PER_RUN);

  // Postgres asc() puts NULLs last; sort in JS so never-synced
  // channels go first.
  rows.sort((a, b) => {
    const at = a.whitelist.lastSyncAt?.getTime() ?? 0;
    const bt = b.whitelist.lastSyncAt?.getTime() ?? 0;
    return at - bt;
  });

  let synced = 0;
  for (const row of rows) {
    try {
      if (!row.whitelist.backfillComplete) {
        await backfillChannel(row.whitelist.profileId, row);
      } else {
        await pollChannel(row.whitelist.profileId, row);
      }
      synced++;
    } catch (err) {
      if (isYouTubeQuotaError(err)) {
        console.error("YouTube quota exceeded — aborting sync run early");
        // Quota aborts are an expected provider state — warning-level
        // trend stream, never the error fix queue.
        captureProviderException(err, "rate_limited");
        break;
      }
      console.error(
        `Channel sync failed for ${row.channel.id} ` +
          `(profile ${row.whitelist.profileId}):`,
        err
      );
      // Classify like every other YouTube-boundary catch: routine
      // misses aren't sent, other API failures → warning
      // provider_error, non-upstream failures (e.g. a DB write) →
      // error internal_error.
      captureYouTubeException(err);
    }
  }

  return synced;
}
