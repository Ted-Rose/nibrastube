import axios from "axios";
import {
  captureInternalException,
  captureProviderException,
} from "@/lib/report";

const API_KEY = process.env.YOUTUBE_API_KEY;
const BASE_URL = "https://www.googleapis.com/youtube/v3";

// --- error classification (Sentry reporting for CAUGHT failures) ---

/** Raised by getVideoDetails when YouTube returns no item for the
 * id — a routine upstream miss (deleted/private video), not an
 * outage. */
export class YouTubeNotFoundError extends Error {}

/** YouTube API 403 whose body carries reason "quotaExceeded" —
 * the daily-quota abort the sync treats as an expected state. */
export function isYouTubeQuotaError(err: unknown): boolean {
  if (
    !axios.isAxiosError(err) ||
    err.response?.status !== 403 ||
    err.response.data == null
  ) {
    return false;
  }
  return JSON.stringify(err.response.data).includes("quotaExceeded");
}

// Upstream "reason" strings meaning the resource simply does not
// exist or a feature is off — handled outcomes a caller degrades
// around, not outages worth a Sentry event.
const ROUTINE_REASONS = [
  "commentsDisabled",
  "videoNotFound",
  "playlistNotFound",
  "channelNotFound",
];

/** Axios failure whose upstream reason is a routine miss. */
function isRoutineYouTubeMiss(err: unknown): boolean {
  if (!axios.isAxiosError(err) || err.response?.data == null) {
    return false;
  }
  const body = JSON.stringify(err.response.data);
  return ROUTINE_REASONS.some((reason) => body.includes(reason));
}

/**
 * Report a CAUGHT failure at a YouTube-API boundary at the right
 * stream (see lib/report.ts and AGENTS.md "Sentry event streams"):
 *
 * - routine upstream misses (`YouTubeNotFoundError`, deleted
 *   video/playlist/channel, disabled comments) — never sent;
 * - quota aborts — level warning, `error_code:rate_limited`;
 * - any other upstream API failure — level warning,
 *   `error_code:provider_error`;
 * - anything that is not an upstream API failure at all (a DB
 *   write or bug caught in the same block) — level error,
 *   `error_code:internal_error`.
 */
export function captureYouTubeException(exc: unknown): void {
  if (exc instanceof YouTubeNotFoundError || isRoutineYouTubeMiss(exc)) {
    return;
  }
  if (isYouTubeQuotaError(exc)) {
    captureProviderException(exc, "rate_limited");
    return;
  }
  if (axios.isAxiosError(exc)) {
    captureProviderException(exc, "provider_error");
    return;
  }
  captureInternalException(exc);
}

export interface YouTubeVideo {
  id: string;
  title: string;
  thumbnail: string;
  channelTitle: string;
  channelId?: string;
  publishedAt: Date | null;
  durationSeconds: number | null;
}

export interface YouTubeChannel {
  id: string;
  title: string;
  thumbnail: string;
}

export interface ChannelDetails extends YouTubeChannel {
  uploadsPlaylistId: string | null;
  description: string | null;
  country: string | null;
  publishedAt: Date | null;
  subscriberCount: number | null;
  videoCount: number | null;
  raw: unknown;
}

export interface UploadsPage {
  videoIds: string[];
  nextPageToken?: string;
}

// One page of a paginated YouTube listing (search.list). null token =
// no more pages — NOT the same as an empty page (a page can hydrate to
// zero usable items while a token remains).
export interface SearchPage<T> {
  items: T[];
  nextPageToken: string | null;
}

// Trimmed serializable video shape for the parent dashboard's vetting
// surfaces (search results, channel uploads, preview overlay) — drops
// FullVideoDetails' `raw` payload and the flags the UI never renders.
export interface DashboardVideo {
  id: string;
  title: string;
  thumbnail: string;
  channelTitle: string;
  channelId?: string;
  publishedAt: Date | null;
  durationSeconds: number | null;
  isShort: boolean;
  viewCount: number | null;
  ageRestricted: boolean | null;
}

export function toDashboardVideo(v: FullVideoDetails): DashboardVideo {
  return {
    id: v.id,
    title: v.title,
    thumbnail: v.thumbnail,
    channelTitle: v.channelTitle,
    channelId: v.channelId,
    publishedAt: v.publishedAt,
    durationSeconds: v.durationSeconds,
    isShort: v.isShort,
    viewCount: v.viewCount,
    ageRestricted: v.ageRestricted,
  };
}

// Everything we persist into the `videos` table from one videos.list item.
// Fields are null when the API didn't return them.
export interface FullVideoDetails extends YouTubeVideo {
  embeddable: boolean;
  description: string | null;
  tags: string[] | null;
  categoryId: number | null;
  defaultLanguage: string | null;
  defaultAudioLanguage: string | null;
  liveBroadcastContent: string | null;
  madeForKids: boolean | null;
  ageRestricted: boolean | null;
  privacyStatus: string | null;
  hasCaptions: boolean | null;
  definition: string | null;
  viewCount: number | null;
  likeCount: number | null;
  isShort: boolean;
  raw: unknown;
}

// Minimal shapes of the YouTube Data API responses we consume
interface YTThumbnails {
  maxres?: { url: string };
  standard?: { url: string };
  high?: { url: string };
  medium?: { url: string };
  default?: { url: string };
}

interface YTSnippet {
  title: string;
  description?: string;
  channelTitle?: string;
  channelId?: string;
  publishedAt?: string;
  thumbnails?: YTThumbnails;
  resourceId?: { videoId?: string };
  tags?: string[];
  categoryId?: string;
  defaultLanguage?: string;
  defaultAudioLanguage?: string;
  liveBroadcastContent?: string;
  country?: string;
}

interface YTSearchItem {
  id: { videoId?: string; channelId?: string };
  snippet: YTSnippet;
}

interface YTPlaylistItem {
  contentDetails?: { videoId?: string };
  snippet?: YTSnippet;
}

interface YTVideoItem {
  id: string;
  snippet: YTSnippet;
  contentDetails?: {
    duration?: string;
    definition?: string;
    caption?: string; // "true" | "false"
    licensedContent?: boolean;
    regionRestriction?: { allowed?: string[]; blocked?: string[] };
    contentRating?: { ytRating?: string };
    projection?: string;
  };
  status?: {
    uploadStatus?: string;
    privacyStatus?: string;
    embeddable?: boolean;
    madeForKids?: boolean;
    license?: string;
    publicStatsViewable?: boolean;
  };
  statistics?: {
    viewCount?: string;
    likeCount?: string;
    commentCount?: string;
  };
}

interface YTChannelItem {
  id: string;
  snippet: YTSnippet;
  contentDetails?: { relatedPlaylists?: { uploads?: string } };
  statistics?: { subscriberCount?: string; videoCount?: string };
}

// YouTube returns ISO 8601 durations: PT1H2M3S / PT10M / PT45S
export function parseIsoDuration(iso?: string): number | null {
  const m = iso ? /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso) : null;
  if (!m) return null;
  return +(m[1] ?? 0) * 3600 + +(m[2] ?? 0) * 60 + +(m[3] ?? 0);
}

// The Data API exposes no "is a Short" flag, so derive it: <=60s or the
// "#shorts" hashtag in title/description/uploader tags. (3-minute Shorts
// that aren't tagged slip through — we can't see the vertical aspect
// ratio that defines them.)
function looksLikeShort(
  durationSeconds: number | null,
  ...text: (string | string[] | null | undefined)[]
): boolean {
  if (durationSeconds !== null && durationSeconds <= 60) return true;
  return text
    .flatMap((t) => (Array.isArray(t) ? t : [t]))
    .some((t) => t?.toLowerCase().includes("#shorts"));
}

// Prefer the largest thumbnail the API actually returned
function pickThumbnail(t?: YTThumbnails): string {
  return (
    t?.maxres?.url ??
    t?.standard?.url ??
    t?.high?.url ??
    t?.medium?.url ??
    t?.default?.url ??
    ""
  );
}

function mapVideoItem(item: YTVideoItem): FullVideoDetails {
  const s = item.snippet;
  const cd = item.contentDetails;
  const st = item.status;
  const stats = item.statistics;
  return {
    id: item.id,
    title: s.title,
    thumbnail: pickThumbnail(s.thumbnails),
    channelTitle: s.channelTitle ?? "",
    channelId: s.channelId,
    publishedAt: s.publishedAt ? new Date(s.publishedAt) : null,
    durationSeconds: parseIsoDuration(cd?.duration),
    description: s.description ?? null,
    tags: s.tags ?? null,
    categoryId: s.categoryId ? Number(s.categoryId) : null,
    defaultLanguage: s.defaultLanguage ?? null,
    defaultAudioLanguage: s.defaultAudioLanguage ?? null,
    liveBroadcastContent: s.liveBroadcastContent ?? null,
    madeForKids: st?.madeForKids ?? null,
    ageRestricted:
      cd?.contentRating == null
        ? null
        : cd.contentRating.ytRating === "ytAgeRestricted",
    embeddable: st?.embeddable ?? false,
    privacyStatus: st?.privacyStatus ?? null,
    hasCaptions:
      cd?.caption == null ? null : cd.caption === "true",
    definition: cd?.definition ?? null,
    viewCount: stats?.viewCount != null ? Number(stats.viewCount) : null,
    likeCount: stats?.likeCount != null ? Number(stats.likeCount) : null,
    isShort: looksLikeShort(
      parseIsoDuration(cd?.duration),
      s.title,
      s.description,
      s.tags
    ),
    raw: item,
  };
}

/** Values for inserting/updating a `videos` row from API details. */
export function videoRowValues(v: FullVideoDetails) {
  return {
    id: v.id,
    title: v.title,
    thumbnail: v.thumbnail,
    channelTitle: v.channelTitle,
    channelId: v.channelId,
    publishedAt: v.publishedAt,
    durationSeconds: v.durationSeconds,
    description: v.description,
    tags: v.tags,
    categoryId: v.categoryId,
    defaultLanguage: v.defaultLanguage,
    defaultAudioLanguage: v.defaultAudioLanguage,
    liveBroadcastContent: v.liveBroadcastContent,
    madeForKids: v.madeForKids,
    ageRestricted: v.ageRestricted,
    embeddable: v.embeddable,
    privacyStatus: v.privacyStatus,
    hasCaptions: v.hasCaptions,
    definition: v.definition,
    viewCount: v.viewCount,
    likeCount: v.likeCount,
    isShort: v.isShort,
    fetchedAt: new Date(),
    raw: v.raw,
  };
}

/** Values for inserting/updating a `channels` row from API details. */
export function channelRowValues(c: ChannelDetails) {
  return {
    id: c.id,
    title: c.title,
    thumbnail: c.thumbnail,
    uploadsPlaylistId: c.uploadsPlaylistId,
    description: c.description,
    country: c.country,
    publishedAt: c.publishedAt,
    subscriberCount: c.subscriberCount,
    videoCount: c.videoCount,
    fetchedAt: new Date(),
    raw: c.raw,
  };
}

// search.list costs 100 quota units per call regardless of page size,
// so maxResults: 25 doubles the yield per unit (cap is 50).
// videoEmbeddable pre-filters the biggest hydration-drop source
// server-side, so fewer raw hits are wasted on unplayable videos.
// `pageToken` is opaque — pass it through untouched.
export async function searchYouTube(
  query: string,
  pageToken?: string | null
): Promise<SearchPage<FullVideoDetails>> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const response = await axios.get(`${BASE_URL}/search`, {
    params: {
      part: "snippet",
      maxResults: 25,
      q: query,
      type: "video",
      videoEmbeddable: "true",
      pageToken: pageToken ?? undefined,
      key: API_KEY,
    },
  });

  // search.list returns no audience/embed flags, so hydrate the hits via
  // videos.list — getVideosBatch drops non-embeddable results; the 13+
  // gate (uploader's made-for-kids flag) and the 18+ floor (YouTube's
  // own age-restriction flag) are applied here since search is an
  // unvetted surface — a restricted video can never play, so offering
  // it to parents would only produce inert pins. Search order is
  // preserved.
  const ids = (response.data.items as YTSearchItem[])
    .map((item) => item.id.videoId)
    .filter((id): id is string => !!id);
  const byId = new Map((await getVideosBatch(ids)).map((v) => [v.id, v]));
  return {
    items: ids.flatMap((id) => {
      const v = byId.get(id);
      return v && v.madeForKids !== true && v.ageRestricted !== true
        ? [v]
        : [];
    }),
    nextPageToken: response.data.nextPageToken ?? null,
  };
}

export async function getVideoDetails(
  videoId: string
): Promise<FullVideoDetails> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const response = await axios.get(`${BASE_URL}/videos`, {
    params: {
      part: "snippet,contentDetails,status,statistics",
      id: videoId,
      key: API_KEY,
    },
  });

  const item: YTVideoItem | undefined = response.data.items?.[0];
  // Deleted/private upstream — a routine miss callers degrade
  // around, typed so catch sites can tell it from a real failure.
  if (!item) throw new YouTubeNotFoundError(videoId);
  return mapVideoItem(item);
}

export async function searchChannels(
  query: string,
  pageToken?: string | null
): Promise<SearchPage<YouTubeChannel>> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const response = await axios.get(`${BASE_URL}/search`, {
    params: {
      part: "snippet",
      maxResults: 25,
      q: query,
      type: "channel",
      pageToken: pageToken ?? undefined,
      key: API_KEY,
    },
  });

  return {
    items: (response.data.items as YTSearchItem[]).flatMap((item) =>
      item.id.channelId
        ? [
            {
              id: item.id.channelId,
              title: item.snippet.title,
              thumbnail: pickThumbnail(item.snippet.thumbnails),
            },
          ]
        : []
    ),
    nextPageToken: response.data.nextPageToken ?? null,
  };
}

export async function getChannelDetails(
  channelId: string
): Promise<ChannelDetails | null> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const response = await axios.get(`${BASE_URL}/channels`, {
    params: {
      part: "snippet,contentDetails,statistics",
      id: channelId,
      key: API_KEY,
    },
  });

  const item: YTChannelItem | undefined = response.data.items?.[0];
  if (!item) return null;

  return {
    id: item.id,
    title: item.snippet.title,
    thumbnail: pickThumbnail(item.snippet.thumbnails),
    uploadsPlaylistId: item.contentDetails?.relatedPlaylists?.uploads ?? null,
    description: item.snippet.description ?? null,
    country: item.snippet.country ?? null,
    publishedAt: item.snippet.publishedAt
      ? new Date(item.snippet.publishedAt)
      : null,
    subscriberCount:
      item.statistics?.subscriberCount != null
        ? Number(item.statistics.subscriberCount)
        : null,
    videoCount:
      item.statistics?.videoCount != null
        ? Number(item.statistics.videoCount)
        : null,
    raw: item,
  };
}

export async function getUploadsPage(
  playlistId: string,
  pageToken?: string
): Promise<UploadsPage> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  let response;
  try {
    response = await axios.get(`${BASE_URL}/playlistItems`, {
      params: {
        part: "snippet,contentDetails",
        playlistId,
        maxResults: 50,
        pageToken,
        key: API_KEY,
      },
    });
  } catch (err) {
    // Auto-generated "Topic" channels advertise an uploads playlist
    // that playlistItems 404s on — a routine upstream miss like a
    // deleted video, typed so sync can retire the dead playlist.
    if (
      axios.isAxiosError(err) &&
      err.response?.data != null &&
      JSON.stringify(err.response.data).includes("playlistNotFound")
    ) {
      throw new YouTubeNotFoundError(playlistId);
    }
    throw err;
  }

  return {
    videoIds: (response.data.items || [])
      .map(
        (item: YTPlaylistItem) =>
          item.contentDetails?.videoId ?? item.snippet?.resourceId?.videoId
      )
      .filter(Boolean),
    nextPageToken: response.data.nextPageToken,
  };
}

// channelId-filtered video search, newest first — the only listing
// that covers auto-generated "Topic" channels, whose uploads
// playlist 404s. ~100 quota units per call vs ~1 for playlistItems,
// so callers must restrict it to channels consented to search sync
// (channels.syncViaSearch) and cap pages accordingly.
export async function searchChannelUploads(
  channelId: string,
  pageToken?: string
): Promise<UploadsPage> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const response = await axios.get(`${BASE_URL}/search`, {
    params: {
      part: "id",
      channelId,
      type: "video",
      order: "date",
      maxResults: 50,
      pageToken,
      key: API_KEY,
    },
  });

  return {
    videoIds: (response.data.items || []).flatMap(
      (item: YTSearchItem) => (item.id.videoId ? [item.id.videoId] : [])
    ),
    nextPageToken: response.data.nextPageToken,
  };
}

// Accepts watch?v=, youtu.be/, /live/, /shorts/, /embed/ URLs,
// music.youtube.com, junk params like si=, and bare 11-char IDs.
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function parseYouTubeVideoId(input: string): string | null {
  const s = input.trim();
  if (VIDEO_ID_RE.test(s)) return s;

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^(www|m|music)\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.split("/")[1] ?? "";
    return VIDEO_ID_RE.test(id) ? id : null;
  }
  if (host === "youtube.com" || host === "youtube-nocookie.com") {
    const v = url.searchParams.get("v");
    if (v && VIDEO_ID_RE.test(v)) return v;
    const m = /^\/(?:live|shorts|embed|v)\/([A-Za-z0-9_-]{11})/.exec(
      url.pathname
    );
    if (m) return m[1];
  }
  return null;
}

// channels.list?part=id&forHandle=<handle> — resolves @name → UC... id.
// Returns null when the handle doesn't exist.
export async function resolveChannelHandle(
  handle: string
): Promise<string | null> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const response = await axios.get(`${BASE_URL}/channels`, {
    params: {
      part: "id",
      forHandle: handle,
      key: API_KEY,
    },
  });
  return response.data.items?.[0]?.id ?? null;
}

export interface VideoComment {
  id: string;
  authorChannelId: string | null;
  authorDisplayName: string;
  text: string; // textFormat=plainText
  publishedAt: string | null;
}

interface YTCommentSnippet {
  textDisplay?: string;
  authorDisplayName?: string;
  authorChannelId?: { value?: string };
  publishedAt?: string;
}

interface YTCommentThread {
  snippet?: {
    topLevelComment?: { id: string; snippet?: YTCommentSnippet };
  };
  replies?: {
    comments?: { id: string; snippet?: YTCommentSnippet }[];
  };
}

// commentThreads.list, paginated and capped at 500 threads to bound
// latency. part=replies yields up to 5 inline replies per thread — the
// target user's tracklist is often a reply. Threads with
// totalReplyCount > 5 whose hidden replies hold the tracklist are a
// known v1 limitation (comments.list?parentId= is the escape hatch).
const COMMENT_PAGE_LIMIT = 5;

export async function listVideoComments(
  videoId: string
): Promise<VideoComment[]> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");

  const comments: VideoComment[] = [];
  const push = (id: string, s?: YTCommentSnippet) => {
    if (!s?.textDisplay) return;
    comments.push({
      id,
      authorChannelId: s.authorChannelId?.value ?? null,
      authorDisplayName: s.authorDisplayName ?? "",
      text: s.textDisplay,
      publishedAt: s.publishedAt ?? null,
    });
  };

  let pageToken: string | undefined;
  for (let page = 0; page < COMMENT_PAGE_LIMIT; page++) {
    const response = await axios.get(`${BASE_URL}/commentThreads`, {
      params: {
        part: "snippet,replies",
        videoId,
        maxResults: 100,
        textFormat: "plainText",
        pageToken,
        key: API_KEY,
      },
    });
    for (const thread of (response.data.items ?? []) as YTCommentThread[]) {
      const top = thread.snippet?.topLevelComment;
      if (top) push(top.id, top.snippet);
      for (const reply of thread.replies?.comments ?? []) {
        push(reply.id, reply.snippet);
      }
    }
    pageToken = response.data.nextPageToken;
    if (!pageToken) break;
  }

  return comments;
}

export async function getVideosBatch(
  ids: string[]
): Promise<FullVideoDetails[]> {
  if (!API_KEY) throw new Error("YOUTUBE_API_KEY is not defined");
  if (ids.length === 0) return [];

  const results: FullVideoDetails[] = [];
  // /videos accepts up to 50 ids per call
  for (let i = 0; i < ids.length; i += 50) {
    const response = await axios.get(`${BASE_URL}/videos`, {
      params: {
        part: "snippet,contentDetails,status,statistics",
        id: ids.slice(i, i + 50).join(","),
        key: API_KEY,
      },
    });

    for (const item of (response.data.items || []) as YTVideoItem[]) {
      // Only embeddable videos can play in the IFrame embed
      if (item.status?.embeddable !== true) continue;
      // Made-for-kids rows are kept: the 13+ gate lives on unvetted
      // surfaces only (search, songs catalog) — parent-approved content
      // is exempt, and this feeds channel sync's whitelist ingestion.
      results.push(mapVideoItem(item));
    }
  }

  return results;
}
