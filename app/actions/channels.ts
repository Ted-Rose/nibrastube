"use server";

import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { db } from "@/lib/db";
import {
  channels,
  channelSyncExclusions,
  channelVideoExclusions,
  profiles,
  videos,
  whitelistedChannels,
  whitelistedVideos,
} from "@/lib/db/schema";
import { getSession, requireParentUnlocked } from "@/lib/auth";
import {
  assertCanManageProfile,
  getManageableProfiles,
} from "@/lib/profiles";
import {
  captureYouTubeException,
  channelRowValues,
  getChannelDetails,
  getUploadsPage,
  isYouTubeQuotaError,
  YouTubeNotFoundError,
} from "@/lib/youtube";
import {
  backfillChannel,
  pollChannel,
  retireDeadUploadsPlaylist,
} from "@/lib/channel-sync";
import { invalidateProfileFeed } from "@/lib/feed-cache";
import { captureProviderException, flushSentryEvents } from "@/lib/report";

export async function approveChannel(
  profileId: string,
  channelId: string,
  opts?: { allowSearchSync?: boolean }
): Promise<{ needsSearchSync: boolean }> {
  const session = await getSession();
  if (!session) return { needsSearchSync: false };
  await requireParentUnlocked();
  await assertCanManageProfile(session, profileId);

  // 1. Ensure the channel exists in our registry
  const details = await getChannelDetails(channelId);
  if (!details) throw new Error("Channel not found on YouTube");

  await db
    .insert(channels)
    .values(channelRowValues(details))
    .onConflictDoUpdate({
      target: channels.id,
      set: {
        title: sql`excluded.title`,
        thumbnail: sql`excluded.thumbnail`,
        uploadsPlaylistId: sql`excluded.uploads_playlist_id`,
        description: sql`excluded.description`,
        country: sql`excluded.country`,
        publishedAt: sql`excluded.published_at`,
        subscriberCount: sql`excluded.subscriber_count`,
        videoCount: sql`excluded.video_count`,
        fetchedAt: sql`excluded.fetched_at`,
        raw: sql`excluded.raw`,
      },
    });

  // 2. Approve the channel for the profile
  await db
    .insert(whitelistedChannels)
    .values({ profileId, channelId })
    .onConflictDoNothing();

  // 3. A channel whose uploads playlist can't be listed at all
  //    (auto-generated "Topic" channels advertise a dead one) can only
  //    sync via search.list — ~100 quota units/page vs ~1 — so it
  //    needs explicit parent consent first. Until allowSearchSync
  //    comes back true the approval stays saved but retired.
  const channel = await db.query.channels.findFirst({
    where: eq(channels.id, channelId),
  });
  let needsSearchSync = false;
  if (channel && !channel.syncViaSearch) {
    let listable = !!channel.uploadsPlaylistId;
    if (channel.uploadsPlaylistId) {
      try {
        await getUploadsPage(channel.uploadsPlaylistId);
      } catch (err) {
        // Only a 404 proves the playlist is dead; quota/network
        // errors leave it "unknown" — fall through to the normal
        // playlist path and let the sync retry it as before.
        if (err instanceof YouTubeNotFoundError) listable = false;
      }
    }
    if (!listable) {
      if (opts?.allowSearchSync) {
        await db
          .update(channels)
          .set({ syncViaSearch: true, uploadsPlaylistId: null })
          .where(eq(channels.id, channelId));
      } else {
        needsSearchSync = true;
        await retireDeadUploadsPlaylist(channelId);
      }
    }
  }

  // 4. Backfill existing uploads in the background; the daily sync resumes
  //    via backfillPageToken if this doesn't finish. Skipped entirely when
  //    the profile's owner has paused sync for this channel — approving a
  //    paused channel contributes no videos until resumed.
  if (!needsSearchSync) {
    after(async () => {
      try {
        const channel = await db.query.channels.findFirst({
          where: eq(channels.id, channelId),
        });
        const whitelist = await db.query.whitelistedChannels.findFirst({
          where: and(
            eq(whitelistedChannels.profileId, profileId),
            eq(whitelistedChannels.channelId, channelId)
          ),
        });
        const profile = await db.query.profiles.findFirst({
          where: eq(profiles.id, profileId),
        });
        const exclusion = profile
          ? await db.query.channelSyncExclusions.findFirst({
              where: and(
                eq(channelSyncExclusions.parentId, profile.parentId),
                eq(channelSyncExclusions.channelId, channelId)
              ),
            })
          : undefined;
        if (channel && whitelist && profile && !exclusion) {
          await backfillChannel(profileId, { whitelist, channel });
        }
      } catch (err) {
        console.error(`Backfill failed for channel ${channelId}:`, err);
        // Quota/outage → warning; anything else (e.g. a DB write)
        // is a real bug → error.
        captureYouTubeException(err);
      } finally {
        // The SDK flushes when the action returns, which races this
        // post-response work — drain again so captures above send.
        await flushSentryEvents();
      }
    });
  }

  // The approved-channel tile appears on the kids Channels tab now;
  // backfill's own inserts invalidate again as videos land.
  invalidateProfileFeed(profileId);
  revalidatePath(`/parent/dashboard`);
  return { needsSearchSync };
}

/**
 * Pause/resume automatic sync for a channel, scoped to the owner(s) of
 * the profiles this parent manages that whitelist it. One exclusion row
 * per owner mutes the channel for every kid under that owner; a shared-
 * access parent writes the owner's row — exactly the profiles they see.
 */
export async function setChannelSyncExcluded(
  channelId: string,
  excluded: boolean
) {
  const session = await getSession();
  if (!session || session.role !== "parent") return;
  await requireParentUnlocked();

  const manageable = await getManageableProfiles(session.user.id);
  const manageableIds = new Set(manageable.map((p) => p.id));
  const rows = await db
    .select({
      profileId: whitelistedChannels.profileId,
      ownerId: profiles.parentId,
    })
    .from(whitelistedChannels)
    .innerJoin(profiles, eq(whitelistedChannels.profileId, profiles.id))
    .where(eq(whitelistedChannels.channelId, channelId));
  const ownerIds = [
    ...new Set(
      rows
        .filter((r) => manageableIds.has(r.profileId))
        .map((r) => r.ownerId)
    ),
  ];
  if (ownerIds.length === 0) return; // channel not approved under us

  if (excluded) {
    await db
      .insert(channelSyncExclusions)
      .values(ownerIds.map((parentId) => ({ parentId, channelId })))
      .onConflictDoNothing();
  } else {
    const deleted = await db
      .delete(channelSyncExclusions)
      .where(
        and(
          inArray(channelSyncExclusions.parentId, ownerIds),
          eq(channelSyncExclusions.channelId, channelId)
        )
      )
      .returning({ parentId: channelSyncExclusions.parentId });

    // Resume is otherwise passive — an interrupted backfill would
    // sit until the next daily sync. Catch up in the background:
    // finish any incomplete backfill, poll the rest for uploads
    // missed while paused. Skipped when nothing was actually muted
    // — no reason to burn YouTube quota on a no-op resume.
    if (deleted.length > 0) {
      after(async () => {
        try {
          const channel = await db.query.channels.findFirst({
            where: eq(channels.id, channelId),
          });
          if (!channel) return;
          const targets = await db
            .select({ whitelist: whitelistedChannels })
            .from(whitelistedChannels)
            .innerJoin(
              profiles,
              eq(whitelistedChannels.profileId, profiles.id)
            )
            .where(
              and(
                eq(whitelistedChannels.channelId, channelId),
                inArray(
                  profiles.parentId,
                  deleted.map((d) => d.parentId)
                )
              )
            );
          for (const target of targets) {
            try {
              const join = { whitelist: target.whitelist, channel };
              if (target.whitelist.backfillComplete) {
                await pollChannel(target.whitelist.profileId, join);
              } else {
                await backfillChannel(target.whitelist.profileId, join);
              }
            } catch (err) {
              if (isYouTubeQuotaError(err)) {
                console.error(
                  "YouTube quota exceeded — aborting resume catch-up"
                );
                captureProviderException(err, "rate_limited");
                break;
              }
              console.error(
                `Resume sync failed for ${channelId} ` +
                  `(profile ${target.whitelist.profileId}):`,
                err
              );
              captureYouTubeException(err);
            }
          }
        } catch (err) {
          console.error(`Resume sync failed for ${channelId}:`, err);
          captureYouTubeException(err);
        } finally {
          // The SDK flushes when the action returns, which races
          // this post-response work — drain again so captures send.
          await flushSentryEvents();
        }
      });
    }
  }

  revalidatePath(`/parent/dashboard`);
}

export async function unapproveChannel(profileId: string, channelId: string) {
  const session = await getSession();
  if (!session) return;
  await requireParentUnlocked();
  await assertCanManageProfile(session, profileId);

  // 1. Remove the approval
  await db
    .delete(whitelistedChannels)
    .where(
      and(
        eq(whitelistedChannels.profileId, profileId),
        eq(whitelistedChannels.channelId, channelId)
      )
    );

  // 2. Remove channel-auto-added pins; manual pins survive
  await db
    .delete(whitelistedVideos)
    .where(
      and(
        eq(whitelistedVideos.profileId, profileId),
        eq(whitelistedVideos.viaChannelId, channelId)
      )
    );

  // 3. Drop the channel's exclusion tombstones (re-approving restores all)
  await db
    .delete(channelVideoExclusions)
    .where(
      and(
        eq(channelVideoExclusions.profileId, profileId),
        inArray(
          channelVideoExclusions.videoId,
          db
            .select({ id: videos.id })
            .from(videos)
            .where(eq(videos.channelId, channelId))
        )
      )
    );

  // Bust the feed tag BEFORE the ping so a client's router.refresh()
  // can't re-read the stale cache entry.
  invalidateProfileFeed(profileId);
  const { triggerProfileEvent } = await import("@/lib/pusher");
  await triggerProfileEvent(profileId, "video-unpinned", { channelId });

  revalidatePath(`/parent/dashboard`);
  revalidatePath(`/kids/${profileId}`);
}
