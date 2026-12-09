import { db } from "@/lib/db";
import { profiles } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { getSession } from "@/lib/auth";
import { canViewProfile } from "@/lib/profiles";
import { WatchExperience } from "@/components/watch-experience";
import {
  clampFeedEpoch,
  FOR_YOU_PAGE_SIZE,
  getKidsVideos,
  getLikedVideos,
  getPlaylistVideos,
  getRecommendedVideos,
  getWatchHistory,
  kidsFeedQuery,
  parseKidsFeedParams,
  watchStatus,
  type KidsType,
} from "@/lib/kids-feed";

interface WatchPageProps {
  params: Promise<{ profileId: string; videoId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function WatchPage({
  params,
  searchParams,
}: WatchPageProps) {
  const { profileId, videoId } = await params;

  // 1. Access check first — kid-locked to this profile or a parent who
  //    owns/shares it — so 404-vs-redirect can't be used to probe whether
  //    a profile UUID exists.
  const session = await getSession();
  const activeProfileId = (await cookies()).get("activeProfileId")?.value;
  if (!(await canViewProfile(session, profileId, activeProfileId))) {
    redirect("/kids");
  }

  // 2. Verify profile and video approval
  const profile = await db.query.profiles.findFirst({
    where: eq(profiles.id, profileId),
  });

  if (!profile) notFound();

  // Autoplay playlist mirrors the grid the kid came from: same channel
  // filter, search, sort, shorts/videos type, length cap — or the
  // kid-ordered playlist queue. The Shorts feed is intrinsically type
  // "shorts".
  const rawParams = await searchParams;
  const feed = parseKidsFeedParams(rawParams);
  // ?fe= echoes the feed's ranking epoch into the watch link — the
  // queue's impression penalty then ranks "as of" the same instant
  // the kid saw, so browsed-to impressions can't reshuffle the
  // neighbors out from under the tapped card. Absent or junk → the
  // penalty ranks at "now" (clampFeedEpoch falls back itself, but
  // skip the param entirely when there is no epoch to honor).
  const feRaw = Array.isArray(rawParams.fe)
    ? rawParams.fe[0]
    : rawParams.fe;
  const asOf =
    feRaw && /^\d+$/.test(feRaw)
      ? clampFeedEpoch(Number(feRaw))
      : undefined;
  const type = feed.view === "shorts" ? ("shorts" as const) : feed.type;
  const minLen = feed.minLen;
  const maxLen = feed.maxLen;
  const playlistId = feed.view === "playlists" ? feed.list : null;
  const history = feed.view === "history";
  // getWatchHistory returns one row per (video, watched-on day), so a
  // video watched on several days appears several times and sequential
  // autoplay would replay it — keep only the first (most recent) row
  // per video.
  const uniqueByVideo = <T extends { video: { id: string } }>(list: T[]) => {
    const seen = new Set<string>();
    return list.filter((r) => {
      if (seen.has(r.video.id)) return false;
      seen.add(r.video.id);
      return true;
    });
  };
  // Playlist queues advance in playlist order, history in most-recent-first
  // order — not unwatched-first.
  let sequential = playlistId !== null || history;
  // For-You/Shorts queue: page the epoch-pinned ranking until the
  // tapped video shows up. Only the first page used to be fetched, so
  // a card deep in the feed fell through to the differently-ordered
  // fallbacks below — autoplay then played whatever ranked next, not
  // the video the kid saw next. Dedup guards a new pin shifting a
  // page boundary mid-walk; the cap hands unfindable videos back to
  // the fallbacks. ~10 pages covers realistic scroll depth.
  const rankedQueue = async (params: {
    q?: string;
    type?: KidsType;
    minLen?: number | null;
    maxLen?: number | null;
  }) => {
    const rows: Awaited<ReturnType<typeof getRecommendedVideos>> = [];
    const seen = new Set<string>();
    for (
      let offset = 0;
      offset < FOR_YOU_PAGE_SIZE * 10 && !seen.has(videoId);
      offset += FOR_YOU_PAGE_SIZE
    ) {
      const page = await getRecommendedVideos(profileId, {
        ...params,
        offset,
        asOf,
      });
      if (page.length === 0) break;
      for (const row of page) {
        if (!seen.has(row.video.id)) {
          seen.add(row.video.id);
          rows.push(row);
        }
      }
      if (page.length < FOR_YOU_PAGE_SIZE) break;
    }
    return rows;
  };
  let rows = playlistId
    ? await getPlaylistVideos(profileId, playlistId, {
        q: feed.q,
        type,
        minLen,
        maxLen,
      })
    : history
      ? uniqueByVideo(
          await getWatchHistory(profileId, {
            q: feed.q,
            date: feed.date ?? undefined,
            type,
            minLen,
            maxLen,
          })
        )
      : feed.view === "foryou" || feed.view === "shorts"
        ? await rankedQueue({ q: feed.q, type, minLen, maxLen })
        : feed.view === "liked"
          ? await getLikedVideos(profileId, {
              q: feed.q,
              type,
              minLen,
              maxLen,
            })
          : await getKidsVideos(profileId, {
              q: feed.q,
              channelId: feed.channel,
              sort: feed.sort,
              dir: feed.dir,
              type,
              minLen,
              maxLen,
            });
  let currentIndex = rows.findIndex((r) => r.video.id === videoId);
  // Whether `rows` still reflects the feed's q/type/length filters —
  // the stale-link fallback below rebuilds it unfiltered, and the
  // pick tail appended for sequential queues should match whatever
  // scoping the queue itself ended up with.
  const queueScoped = currentIndex !== -1;

  if (currentIndex === -1) {
    // Stale link from a filtered view — fall back to the full list (still
    // sorted) instead of bouncing the kid out.
    rows = playlistId
      ? await getPlaylistVideos(profileId, playlistId)
      : history
        ? uniqueByVideo(await getWatchHistory(profileId))
        : feed.view === "foryou"
          ? await rankedQueue({})
          : feed.view === "shorts"
            ? await rankedQueue({ type: "shorts" })
            : feed.view === "liked"
              ? await getLikedVideos(profileId)
              : await getKidsVideos(profileId, {
                  sort: feed.sort,
                  dir: feed.dir,
                });
    currentIndex = rows.findIndex((r) => r.video.id === videoId);
  }

  if (
    currentIndex === -1 &&
    (playlistId || feed.view === "foryou" || feed.view === "shorts")
  ) {
    // The playlist was deleted or emptied mid-session, or the video
    // re-ranked below the For-You cap — degrade to the full approved
    // list rather than bouncing back to the portal.
    rows = await getKidsVideos(profileId, {
      sort: feed.sort,
      dir: feed.dir,
    });
    currentIndex = rows.findIndex((r) => r.video.id === videoId);
    sequential = false;
  }

  if (currentIndex === -1) {
    // If not approved, redirect back to the portal — keep the feed
    // context so a stale Liked-tab link returns to the Liked tab.
    // The feed queries also apply the `suitableVideo` floor, so an
    // age-restricted or playback-blocked video lands here and stays
    // unwatchable even when a parent pinned it.
    redirect(`/kids/${profileId}${kidsFeedQuery(feed)}`);
  }

  // A sequential queue (playlist drill-in, history) is bounded — it
  // used to wrap back to its first video after the last one played.
  // Extend it with the profile's "Picked for you" picks instead, so
  // the last playlist video rolls into fresh recommendations before
  // the queue ever loops. The picks inherit the queue's own scoping —
  // filtered when the filtered fetch found the video, unfiltered
  // after the stale-link fallback (a ?date= history filter has no
  // pick equivalent and is dropped). Picks already in the queue are
  // dropped — a video can't play twice in one pass.
  if (sequential) {
    const queued = new Set(rows.map((r) => r.video.id));
    const picks = await getRecommendedVideos(
      profileId,
      queueScoped ? { q: feed.q, type, minLen, maxLen } : {}
    );
    for (const row of picks) {
      if (queued.has(row.video.id)) continue;
      queued.add(row.video.id);
      rows.push(row);
    }
  }

  const playlist = rows.map(({ video, progress, reaction }) => {
    const duration = video.durationSeconds ?? 0;
    const startSeconds =
      progress &&
      !progress.completed &&
      duration > 0 &&
      progress.positionSeconds < duration - 10
        ? progress.positionSeconds
        : 0; // completed or nearly-done videos restart at 0, like YouTube
    return {
      id: video.id,
      title: video.title,
      startSeconds,
      status: watchStatus(progress),
      reaction,
      isShort: video.isShort,
    };
  });

  return (
    <WatchExperience
      profileId={profileId}
      profileName={profile.name}
      profileAvatar={profile.avatar}
      playlist={playlist}
      startIndex={currentIndex}
      returnQuery={kidsFeedQuery(feed)}
      feedEpoch={asOf?.getTime()}
      sequential={sequential}
      swipeEnabled={profile.swipeEnabled}
      autoplayOnOpen={profile.autoplayOnOpen}
      autoplayOnNext={profile.autoplayOnNext}
    />
  );
}
