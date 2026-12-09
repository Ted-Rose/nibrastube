"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  ViewTransition,
  type TouchEvent,
} from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  ArrowLeft,
  House,
  ThumbsDown,
  ThumbsUp,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { FullscreenPlayer } from "@/components/fullscreen-player";
import {
  useNavStack,
  useProgressFlush,
  useYouTubePlayer,
  type PlayerEvents,
  type PlayerLoad,
} from "@/components/player-hooks";
import { SwipeConfirmDialog } from "@/components/swipe-confirm-dialog";
import { pickNextIndex } from "@/lib/autoplay";
import { classifySwipe } from "@/lib/gestures";
import type { SwipeDirection } from "@/lib/gestures";
import { cn } from "@/lib/utils";
import {
  feedSnapshotOrder,
  reorderByIds,
  takeWatchFrom,
} from "@/lib/feed-memory";
import type { VideoReaction, WatchStatus } from "@/lib/kids-feed";
import { loadedVideoId } from "@/lib/yt-player";

interface PlaylistVideo {
  id: string;
  title: string;
  startSeconds?: number;
  status: WatchStatus;
  reaction: VideoReaction | null;
  isShort?: boolean;
}

interface WatchExperienceProps {
  profileId: string;
  profileName: string;
  profileAvatar: string | null;
  playlist: PlaylistVideo[];
  startIndex: number;
  // Query string (incl. leading "?", or "") preserving the grid context —
  // view/channel/sort/q — the kid arrived from.
  returnQuery?: string;
  // The ?fe= epoch the link carried (server ms), when the tap came
  // from an epoch-ranked surface — the mount merge only applies a
  // feed snapshot whose epoch matches it exactly; a mismatched
  // snapshot describes an unrelated render while the prop ranking
  // already reproduces the tapped surface's own order.
  feedEpoch?: number;
  // Playlist queues advance strictly in order — (i + 1) % length instead
  // of the unwatched-first pickNextIndex — wrapping to the start at the
  // end, matching the "never exit to portal" behavior.
  sequential?: boolean;
  // Per-profile opt-in: swipe right/up = next video, left/down = previous.
  swipeEnabled: boolean;
  // Per-profile autoplay prefs: start the first video by itself when
  // the watch page opens / start the next video by itself when the
  // current one ends. Off = the transition waits for a tap on the
  // player's own button (only those plays count toward YouTube watch
  // history). User-initiated nav always plays either way.
  autoplayOnOpen: boolean;
  autoplayOnNext: boolean;
}

export function WatchExperience({
  profileId,
  profileName,
  profileAvatar,
  playlist,
  startIndex,
  returnQuery = "",
  feedEpoch,
  sequential = false,
  swipeEnabled,
  autoplayOnOpen,
  autoplayOnNext,
}: WatchExperienceProps) {
  const router = useRouter();
  const portalUrl = `/kids/${profileId}${returnQuery}`;

  // The autoplay queue's order is the feed order the kid actually
  // saw — the feed-memory snapshot taken on the card tap — not this
  // render's re-rank, which browsed-to impressions, a daily reseed or
  // deeper-page position can reshuffle. Snapshot ids supply the
  // order; the server list supplies validated membership (rows the
  // snapshot knew but the server no longer returns stay out — the
  // whitelist check still governs what may play). No snapshot (deep
  // link, expired storage) → the prop order stands as before.
  const signatureOf = (list: PlaylistVideo[]) =>
    list.map((v) => `${v.id}:${v.status}:${v.reaction}`).join("|");
  const signature = signatureOf(playlist);
  const [stable, setStable] = useState(() => {
    const order = feedSnapshotOrder(profileId, returnQuery, feedEpoch);
    const list = order ? reorderByIds(playlist, order) : playlist;
    const tappedId = playlist[startIndex]?.id;
    const start = Math.max(
      0,
      list.findIndex((v) => v.id === tappedId)
    );
    return { signature, list, start };
  });
  if (stable.signature !== signature) {
    // Later prop updates (a router.refresh) keep the established
    // order — fresh rows patch in place, vanished ids drop out, new
    // ids append — instead of reshuffling the queue mid-watch. A
    // merge landing identical content keeps the same array so the
    // player effect (keyed on it) doesn't recreate the iframe. The
    // signature can't see startSeconds/title-only changes — a stale
    // snapshot wins there; accepted per the review
    // (watch-playback-apis #11).
    const merged = reorderByIds(
      playlist,
      stable.list.map((v) => v.id)
    );
    setStable({
      signature,
      start: stable.start,
      list:
        signatureOf(merged) === signatureOf(stable.list)
          ? stable.list
          : merged,
    });
  }
  const stablePlaylist = stable.list;
  const [index, setIndex] = useState(stable.start);
  const indexRef = useRef(stable.start);
  const containerRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const advancingRef = useRef(false);
  // Whether the latest goTo() wanted a paused load (cueVideoById —
  // automatic advance when autoplayOnNext is off). CUED releases the
  // nav guard a cued load never gets from PLAYING, and the onReady
  // catch-up replays the flag when the goTo raced a player recreate.
  const cuePendingRef = useRef(false);
  // Timestamp of the last goTo() load request — the watchdog below
  // treats a load that produces neither PLAYING nor an error event
  // within ~15s as a skip, so advancingRef can't latch forever.
  const loadStartedRef = useRef(0);
  // Latest position sample, kept fresh by the 500ms tick below.
  const latestRef = useRef({ videoId: "", position: 0, duration: 0 });
  // That sample's leave-time position per video id, recorded in goTo —
  // revisiting a video this session resumes from it rather than the
  // page-load startSeconds snapshot, which predates everything the kid
  // watched since.
  const livePositionsRef = useRef(new Map<string, number>());
  // Per-video watch status keyed by id, updated in-session by advance() —
  // the playlist prop is a page-load snapshot, but kids watch many videos
  // without re-navigating.
  const statusRef = useRef(new Map<string, WatchStatus>());
  // Per-video reaction keyed by id — same snapshot-and-merge treatment as
  // statusRef: seeded from the playlist prop, updated optimistically on tap.
  const [reactions, setReactions] = useState(
    () =>
      new Map<string, VideoReaction | null>(
        playlist.map((v) => [v.id, v.reaction])
      )
  );
  const reactionsRef = useRef(reactions);
  // Render-side mirror of latestRef.current.videoId (refs can't be read
  // during render) — the tick below copies it here, so this is the video
  // a reaction tap would actually write to.
  const [activeVideoId, setActiveVideoId] = useState("");
  // Videos finished during this session — their startSeconds prop is a
  // stale page-load resume point, so replays must start at 0.
  const completedRef = useRef(new Set<string>());
  // Videos that failed to play this session (error event or watchdog
  // stall) — folded into statusAt so autoplay and back-nav never land
  // on a dead video again.
  const skippedRef = useRef(new Set<string>());
  // The nav functions live inside the effect (they need its playlist
  // closures); this ref surfaces them to the JSX touch handlers AND to
  // the player events below (ENDED → advance, onError → skip).
  // `next`/`prev` are user-initiated (always play); `advance` is the
  // automatic end-of-video step and honors autoplayOnNext.
  const swipeNavRef = useRef<{
    next: () => void;
    prev: () => void;
    skip: (code?: number) => void;
    advance: () => void;
  } | null>(null);
  // Whether this watch page was entered from a feed link — consumed on
  // mount (see the effect below), read by the Back button.
  const watchFromRef = useRef(false);
  const [pendingSwipe, setPendingSwipe] = useState<{
    dir: SwipeDirection;
    title?: string;
  } | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; t: number } | null>(
    null
  );
  // Player state sampled before the swipe dialog pauses playback, so
  // "Keep watching" doesn't un-pause a video the kid paused themselves.
  const preSwipeStateRef = useRef<number | null>(null);

  // The feed exit route is a dynamic page (session + DB), so an
  // unprefetched Back tap blocks ~1s on the server round trip. Warm the
  // router cache on mount and at natural exit signals (pause, video end,
  // header press) — throttled, since each prefetch is an RSC fetch. The
  // House link's /kids target deliberately is NOT prefetched: it is
  // auth-conditional and can answer with a redirect.
  const lastPrefetchRef = useRef(0);
  const prefetchExits = useCallback(() => {
    const now = Date.now();
    if (now - lastPrefetchRef.current < 15_000) return;
    lastPrefetchRef.current = now;
    // Only warm the feed route — /kids is auth-conditional (proxy.ts
    // redirects it to /login when the device has no session), so an
    // eager prefetch would cache a redirect instead of picker data.
    router.prefetch(portalUrl);
  }, [router, portalUrl]);

  const { flush, lastSentRef, lastSentPositionRef } = useProgressFlush(
    profileId,
    latestRef
  );

  // Resolve a nav-stack id to a landable index — a mid-session unpin
  // leaves dangling entries (-1), entries pointing at the current
  // video are useless, and skipped (unplayable) ids must not be
  // landed on again.
  const findIndexById = useCallback(
    (id: string): number => {
      const idx = stablePlaylist.findIndex((v) => v.id === id);
      return idx !== -1 &&
        idx !== indexRef.current &&
        !skippedRef.current.has(id)
        ? idx
        : -1;
    },
    [stablePlaylist]
  );
  const { pushNavId, popPrevIndex, peekPrevIndex } =
    useNavStack(findIndexById);

  // Disliked videos rank as tier 2 (with watched) — so do skipped
  // (unplayable) ones, which must never be re-picked. Shared by
  // autoplay and the swipe-next target, so the dialog previews what
  // advance() would actually pick and both skip dislikes while any
  // unwatched/started video remains. Memoized on stablePlaylist so
  // the effect below can depend on it without re-running every render.
  const statusAt = useCallback(
    (i: number): WatchStatus => {
      const status = statusRef.current.get(stablePlaylist[i].id) ?? 0;
      return (
        reactionsRef.current.get(stablePlaylist[i].id) === "dislike" ||
        skippedRef.current.has(stablePlaylist[i].id)
          ? Math.max(status, 2)
          : status
      ) as WatchStatus;
    },
    [stablePlaylist]
  );

  // The player events delegate to the effect's nav closures through
  // swipeNavRef — they are created before the effect assigns it, but
  // events only arrive via postMessage once the iframe is up.
  const events = useMemo<PlayerEvents>(
    () => ({
      onStateChange: (event) => {
        if (event.data === window.YT?.PlayerState.PLAYING) {
          advancingRef.current = false;
          cuePendingRef.current = false;
          loadStartedRef.current = 0;
        }
        // A cueVideoById load finishes paused in CUED — never emits
        // the PLAYING that releases the nav guard, so release it here
        // or the watchdog would skip a healthy video 15s later.
        if (
          event.data === window.YT?.PlayerState.CUED &&
          cuePendingRef.current
        ) {
          cuePendingRef.current = false;
          advancingRef.current = false;
          loadStartedRef.current = 0;
        }
        // Pausing often precedes exiting — warm the exit routes.
        if (event.data === window.YT?.PlayerState.PAUSED) {
          flush();
          prefetchExits();
        }
        if (event.data === window.YT?.PlayerState.ENDED) {
          prefetchExits();
          // Position = duration so advance()'s flush marks it
          // completed.
          latestRef.current = {
            ...latestRef.current,
            position: latestRef.current.duration,
          };
          swipeNavRef.current?.advance();
        }
      },
      onError: (event) => {
        // Embedding disabled / region-locked / deleted — skip to
        // the next pick instead of stalling on YouTube's error
        // screen. advancingRef stays latched across the skip
        // chain until a playable video's PLAYING releases it.
        swipeNavRef.current?.skip(event.data);
      },
    }),
    [flush, prefetchExits]
  );

  // Read-and-clear nt:watchFrom on mount — not when Back is tapped:
  // a marker left behind by ctrl/cmd+click or an unconsumed
  // browser/Android back would otherwise be picked up by a later
  // watch page reached without a feed-link tap, and router.back()
  // would pop an unrelated history entry. StrictMode-safe: the
  // second mount's read returns false and must not erase a true.
  useEffect(() => {
    if (takeWatchFrom()) watchFromRef.current = true;
  }, []);

  // Resume point for a video being (re)loaded in-session: a finished
  // video restarts at 0, the currently loaded one takes the tick's
  // live sample, a revisited one takes its recorded leave position —
  // only a never-visited video falls back to the page-load
  // startSeconds snapshot.
  const resumeAt = useCallback(
    (video: PlaylistVideo): number => {
      if (completedRef.current.has(video.id)) return 0;
      if (latestRef.current.videoId === video.id) {
        return latestRef.current.position;
      }
      return (
        livePositionsRef.current.get(video.id) ?? video.startSeconds ?? 0
      );
    },
    []
  );

  const getInitialLoad = useCallback((): PlayerLoad | null => {
    const currentVideo = stablePlaylist[indexRef.current];
    if (!currentVideo) return null;
    return {
      key: currentVideo.id,
      videoId: currentVideo.id,
      // When the player is recreated by a mid-session playlist
      // refresh, resume the live position — not the stale page-load
      // startSeconds snapshot.
      startSeconds: resumeAt(currentVideo),
    };
  }, [stablePlaylist, resumeAt]);

  // A goTo() during init skipped its loadVideoById (the ref was still
  // null) — catch up if the index moved meanwhile. cuePendingRef
  // replays the nav's paused-vs-play intent (a cued ENDED-advance
  // stays paused instead of sneaking a play in).
  const getCatchUpLoad = useCallback(
    (initial: PlayerLoad): PlayerLoad | null => {
      const want = stablePlaylist[indexRef.current];
      if (!want || want.id === initial.key) return null;
      return {
        key: want.id,
        videoId: want.id,
        startSeconds: resumeAt(want),
        cued: cuePendingRef.current,
      };
    },
    [stablePlaylist, resumeAt]
  );

  // The merge must run BEFORE the player effect recreates the player
  // on a playlist change — effects run in declaration order, so this
  // one is declared ahead of useYouTubePlayer.
  useEffect(() => {
    // Status can only rise in-session (watched stays watched), so merge
    // rather than replace — a refresh landing between a video finishing
    // and its flush POST must not downgrade it back to "started".
    for (const v of stablePlaylist) {
      statusRef.current.set(
        v.id,
        Math.max(v.status, statusRef.current.get(v.id) ?? 0) as WatchStatus
      );
    }

    // Reactions, unlike status, can go down (like → cleared), so overwrite
    // per key — the refreshed playlist is a fresh snapshot that already
    // contains any tap we saved, and keeps a second device in sync.
    for (const v of stablePlaylist) {
      reactionsRef.current.set(v.id, v.reaction);
    }
    setReactions(new Map(reactionsRef.current));

    // A Pusher refresh can shrink or reorder the playlist mid-session —
    // follow the still-playing video by id, else clamp the index in
    // bounds. Without this the recreated player would load whichever
    // video now happens to sit at the stale index.
    const playingIdx = stablePlaylist.findIndex(
      (v) => v.id === latestRef.current.videoId
    );
    if (playingIdx !== -1) {
      indexRef.current = playingIdx;
    } else if (indexRef.current >= stablePlaylist.length) {
      indexRef.current = Math.max(0, stablePlaylist.length - 1);
    }
    setIndex(indexRef.current);

    // Playlist changed under an open swipe dialog — the pending target
    // preview may be stale, so drop it. The recreated player autoplays
    // when autoplayOnOpen is on — the "keep watching" outcome anyway.
    setPendingSwipe(null);
  }, [stablePlaylist]);

  const { playerRef, loadFailed } = useYouTubePlayer({
    containerRef,
    mountRef,
    autoplay: autoplayOnOpen,
    events,
    getInitialLoad,
    getCatchUpLoad,
  });

  useEffect(() => {
    let cancelled = false;

    // Playlist emptied mid-session — nothing to play; the watch page
    // redirects when the current video is unpinned, so this is a brief
    // transitional state at most.
    if (stablePlaylist.length === 0) return;

    // Switch to another playlist index by loading it into the SAME player
    // instead of navigating — keeps the element (and fullscreen mode)
    // mounted. Shared by autoplay and swipe gestures. `cue` loads the
    // target paused (cueVideoById) — automatic advance when
    // autoplayOnNext is off; user-initiated nav always plays.
    const goTo = (next: number, cue = false) => {
      // Flush BEFORE loadVideoById — the player is reused, so the old
      // video's position would otherwise be lost.
      flush();
      // Record the outgoing video's status from the latest sample so a
      // video finished this session moves to tier 2 and isn't re-picked
      // ahead of unwatched/started videos.
      const { videoId, position, duration } = latestRef.current;
      const cur = indexRef.current;
      const curId = stablePlaylist[cur]?.id;
      if (curId && videoId === curId) {
        const status: WatchStatus =
          duration > 0 && position >= duration * 0.95
            ? 2
            : position > 0
              ? 1
              : 0;
        statusRef.current.set(
          curId,
          Math.max(statusRef.current.get(curId) ?? 0, status) as WatchStatus
        );
        if (status === 2) completedRef.current.add(curId);
      }
      // Stash the latest sample under its own id — revisiting that
      // video later this session resumes where it actually left off.
      if (videoId) livePositionsRef.current.set(videoId, position);
      if (next !== cur && curId) pushNavId(curId);
      indexRef.current = next;
      setIndex(next);
      cuePendingRef.current = cue;
      if (cue) {
        playerRef.current?.cueVideoById({
          videoId: stablePlaylist[next].id,
          startSeconds: resumeAt(stablePlaylist[next]),
        });
      } else {
        playerRef.current?.loadVideoById({
          videoId: stablePlaylist[next].id,
          startSeconds: resumeAt(stablePlaylist[next]),
        });
      }
      // Watchdog: a load that produces neither PLAYING nor an error
      // event within ~15s is a silent stall — treat it as a skip so
      // advancingRef can't latch forever. PLAYING clears the stamp in
      // onStateChange and a newer goTo supersedes it.
      const loadStamp = Date.now();
      loadStartedRef.current = loadStamp;
      window.setTimeout(() => {
        if (
          !cancelled &&
          advancingRef.current &&
          loadStartedRef.current === loadStamp
        ) {
          skipAndAdvance();
        }
      }, 15_000);
      window.history.replaceState(
        null,
        "",
        `/kids/${profileId}/watch/${stablePlaylist[next].id}${returnQuery}`
      );
    };

    // Index pick shared by ENDED-advance and the user-initiated next.
    const pickNext = () =>
      sequential
        ? (indexRef.current + 1) % stablePlaylist.length
        : pickNextIndex(stablePlaylist.length, indexRef.current, statusAt);

    // ENDED-driven advance — the only nav honoring autoplayOnNext:
    // off → the next video loads paused (cue) instead of starting by
    // itself. Also reached via skipAndAdvance on a dead video.
    const advance = () => {
      if (advancingRef.current) return;
      advancingRef.current = true;
      goTo(pickNext(), !autoplayOnNext);
    };

    // User-initiated next (swipe gesture) — always plays regardless of
    // the autoplay prefs.
    const goNext = () => {
      if (advancingRef.current) return;
      advancingRef.current = true;
      goTo(pickNext());
    };

    // Previous = the video the kid just came from (nav history stack),
    // falling back to index−1 when the stack is empty.
    const goBack = () => {
      if (advancingRef.current) return;
      advancingRef.current = true;
      // Pop until a stacked id still resolves in the playlist —
      // findIndexById already drops dangling unpin entries, entries
      // pointing at the current video, and skipped (unplayable) ids.
      const prev = popPrevIndex();
      goTo(
        prev === -1
          ? (indexRef.current - 1 + stablePlaylist.length) %
              stablePlaylist.length
          : prev
      );
    };

    // Shared by the player's error event and the goTo watchdog: the
    // current video can't play, so it never emitted the PLAYING that
    // releases advancingRef. Mark it skipped (statusAt ranks it with
    // watched), free the guard and move on — but stop instead of
    // spinning once every queue entry has failed.
    const skipAndAdvance = (code?: number) => {
      const cur = stablePlaylist[indexRef.current];
      if (!cur) return;
      skippedRef.current.add(cur.id);
      // A permanent failure (100 removed/private, 101
      // embed-disabled, 150 age-gate) is a platform verdict — flag
      // the video so suitableVideo hides it on every surface. Only
      // the player's onError carries a code: the watchdog's stall
      // skip calls this bare, since a stall is usually the
      // network's fault. Flag the id the embed actually loaded —
      // a rogue "More videos" suggestion that errored would
      // otherwise mark an approved video dead (the server 403s it
      // harmlessly, since it was never whitelisted).
      if (code === 100 || code === 101 || code === 150) {
        const p = playerRef.current;
        fetch("/api/video-errors", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profileId,
            videoId: (p ? loadedVideoId(p) : undefined) ?? cur.id,
            code,
          }),
        }).catch(() => {});
      }
      advancingRef.current = false;
      if (skippedRef.current.size >= stablePlaylist.length) return;
      advance();
    };

    swipeNavRef.current = {
      next: goNext,
      prev: goBack,
      skip: skipAndAdvance,
      advance,
    };

    // Embedded Shorts loop internally and never emit ENDED, so also
    // poll playback position: advance when the video is nearly over or
    // when the playhead wraps back to the start after a loop (a 500ms
    // poll can straddle the 0.4s end-of-video window and miss it).
    // Tapping a "More videos" suggestion loads a different video inside
    // the same embed — never navigates away — so Screen Time can't help.
    // Enforce the whitelist ourselves: snap back to approved content.
    const approvedIds = new Set(stablePlaylist.map((v) => v.id));

    let lastTime = 0;
    let lastLoadedId: string | undefined;
    const tick = window.setInterval(() => {
      const p = playerRef.current;
      if (!p) return;
      const loadedId = loadedVideoId(p);
      const currentId = stablePlaylist[indexRef.current].id;
      if (loadedId !== lastLoadedId) {
        // A different video is cueing — playhead history from the
        // previous video must not feed the wrap check below.
        lastLoadedId = loadedId;
        lastTime = 0;
      }
      if (loadedId && !approvedIds.has(loadedId)) {
        // Rogue video — flush the approved video's last position first,
        // then snap back to where it left off.
        flush();
        const resume = latestRef.current;
        const startSeconds =
          resume.videoId === currentId &&
          resume.duration > 0 &&
          resume.position < resume.duration - 10
            ? resume.position
            : 0;
        p.loadVideoById({ videoId: currentId, startSeconds });
        return;
      }
      const duration = p.getDuration();
      const time = p.getCurrentTime();
      // Only act when the loaded video is the expected playlist entry —
      // a rogue "More videos" embed must not overwrite its position or
      // feed the end-of-video checks.
      const isExpected = loadedId === currentId;
      if (isExpected) {
        latestRef.current = { videoId: currentId, position: time, duration };
        setActiveVideoId(currentId);
      }
      const wrapped =
        duration > 0 && lastTime >= duration - 1 && time < 1;
      lastTime = time;
      if (
        !isExpected ||
        p.getPlayerState() !== window.YT?.PlayerState.PLAYING
      ) {
        return;
      }
      // Periodic flush covers swipe-kill / crash where no lifecycle
      // event fires (common on mobile PWA).
      if (
        Date.now() - lastSentRef.current > 10_000 &&
        Math.abs(time - lastSentPositionRef.current) > 2
      ) {
        flush();
      }
      if (duration > 0 && (time >= duration - 0.4 || wrapped)) {
        advance();
      }
    }, 500);

    prefetchExits();

    return () => {
      cancelled = true;
      window.clearInterval(tick);
    };
  }, [
    autoplayOnNext,
    stablePlaylist,
    statusAt,
    flush,
    lastSentRef,
    lastSentPositionRef,
    pushNavId,
    popPrevIndex,
    prefetchExits,
    profileId,
    returnQuery,
    resumeAt,
    sequential,
    playerRef,
  ]);

  // The index goBack would pick, for the confirm dialog's title preview.
  const peekPrevTarget = () => {
    const prev = peekPrevIndex();
    return prev === -1
      ? (indexRef.current - 1 + stablePlaylist.length) %
          stablePlaylist.length
      : prev;
  };

  // Per-device opt-out from the confirm dialog (kid's own preference,
  // same localStorage precedent as daily-sync-ping).
  const noConfirmKey = `nibrastube:swipe-no-confirm:${profileId}`;

  const handleSwipe = (dir: SwipeDirection) => {
    if (!swipeEnabled || pendingSwipe || stablePlaylist.length <= 1) return;
    if (advancingRef.current) return;
    // localStorage can throw where storage is disabled — a failed read
    // means "not opted out", so the dialog still shows.
    let skipConfirm = false;
    try {
      skipConfirm = localStorage.getItem(noConfirmKey) === "1";
    } catch {
      skipConfirm = false;
    }
    if (skipConfirm) {
      if (dir === "next") swipeNavRef.current?.next();
      else swipeNavRef.current?.prev();
      return;
    }
    // Resolve the target now (event handler — refs are readable here) so
    // the dialog can show which video the swipe would switch to.
    const target =
      dir === "next"
        ? sequential
          ? (indexRef.current + 1) % stablePlaylist.length
          : pickNextIndex(stablePlaylist.length, indexRef.current, statusAt)
        : peekPrevTarget();
    // pauseVideo() is an async postMessage, so hold the in-flight nav
    // guard until confirm/cancel releases it — otherwise the 500ms tick
    // or an ENDED event can advance() under the open dialog.
    advancingRef.current = true;
    preSwipeStateRef.current = playerRef.current?.getPlayerState() ?? null;
    // Pause under the modal so audio doesn't keep playing.
    playerRef.current?.pauseVideo();
    setPendingSwipe({ dir, title: stablePlaylist[target]?.title });
  };

  const confirmSwipe = (dontAskAgain: boolean) => {
    const dir = pendingSwipe?.dir;
    setPendingSwipe(null);
    // Release the nav guard BEFORE the nav function re-acquires it.
    advancingRef.current = false;
    if (!dir) return;
    if (dontAskAgain) {
      try {
        localStorage.setItem(noConfirmKey, "1");
      } catch {
        // Storage disabled — the opt-out just doesn't persist.
      }
    }
    if (dir === "next") swipeNavRef.current?.next();
    else swipeNavRef.current?.prev();
  };

  const cancelSwipe = () => {
    setPendingSwipe(null);
    advancingRef.current = false;
    // Resume only if the video was actually playing when the swipe
    // opened the dialog — don't un-pause a kid-paused video.
    const preSwipe = preSwipeStateRef.current;
    if (
      preSwipe === window.YT?.PlayerState.PLAYING ||
      preSwipe === window.YT?.PlayerState.BUFFERING
    ) {
      playerRef.current?.playVideo();
    }
  };

  // Single-touch tracking shared by every swipe zone — a second finger
  // joining cancels the gesture. Note: touches starting inside the
  // cross-origin YouTube iframe never reach us, which is why the edge
  // strips over the player exist below.
  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const t = e.touches[0];
    touchStartRef.current = { x: t.clientX, y: t.clientY, t: Date.now() };
  };
  const onTouchMove = (e: TouchEvent) => {
    if (e.touches.length !== 1) touchStartRef.current = null;
  };
  const onTouchEnd = (e: TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || pendingSwipe) return;
    const t = e.changedTouches[0];
    const dir = classifySwipe(
      t.clientX - start.x,
      t.clientY - start.y,
      Date.now() - start.t
    );
    if (dir) handleSwipe(dir);
  };
  const onTouchCancel = () => {
    touchStartRef.current = null;
  };

  // Clamp at render too: a Pusher refresh can shrink the playlist while
  // `index` still points past the new end (the effect clamp runs only
  // after this render). Reads the merged queue — its rows are the
  // freshest prop data while its order is the session's, so `index`
  // always lands on the video the kid is actually watching.
  const current =
    stablePlaylist[Math.min(index, stablePlaylist.length - 1)];

  // Toggle a reaction on the video the player actually loaded
  // (latestRef), not playlist[index] — they can briefly diverge.
  const react = (dir: VideoReaction) => {
    const videoId =
      latestRef.current.videoId || stablePlaylist[indexRef.current]?.id;
    if (!videoId) return;
    const prev = reactionsRef.current.get(videoId) ?? null;
    const next = prev === dir ? null : dir;
    reactionsRef.current.set(videoId, next);
    setReactions(new Map(reactionsRef.current));
    // Route handler, not a server action: an action's revalidation
    // re-renders this route, which would destroy and recreate the
    // YouTube player on every tap.
    fetch("/api/video-reactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId, videoId, reaction: next }),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`reaction failed: ${res.status}`);
      })
      .catch(() => {
        reactionsRef.current.set(videoId, prev);
        setReactions(new Map(reactionsRef.current));
      });
  };

  if (!current) return null;
  // Show the reaction for the video a tap would actually write to —
  // what the player loaded (activeVideoId), which can briefly lag
  // `current` in the ~500ms window after auto-advance before the tick
  // catches up.
  const currentReaction =
    reactions.get(activeVideoId || current.id) ?? null;

  return (
    // touch-none when swipe is on so scroll/pull-to-refresh doesn't steal
    // the gesture — the watch page is built to fit the viewport.
    <div
      className={cn(
        "min-h-screen bg-black flex flex-col",
        swipeEnabled && "touch-none select-none"
      )}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      {/* Player Header */}
      <div className="bg-slate-900/80 backdrop-blur px-3 sm:px-6 pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-[max(1rem,env(safe-area-inset-top))] pb-3 sm:pb-4 flex items-center justify-between gap-2 text-white border-b border-slate-800">
        <Link
          href={portalUrl}
          aria-label="Back to videos"
          onPointerDown={prefetchExits}
          onClick={(e) => {
            // Reached the player by tapping a feed card → a real
            // popstate: native scroll restoration, no history-stack
            // growth (in-player advance replaceStates, so feed→watch
            // is one entry), and it fixes the shelf→back→wrong-tab
            // quirk. Deep-linked watch pages have no marker → fall
            // through to the Link's normal push navigation. Depth is
            // required too: ctrl/cmd+click sets the marker AND clones
            // sessionStorage into the new tab, where back() on a
            // one-entry stack is a dead button.
            if (watchFromRef.current && window.history.length > 1) {
              e.preventDefault();
              router.back();
            }
          }}
        >
          <Button
            variant="ghost"
            className="text-white hover:bg-slate-800 gap-2 h-11 sm:h-9 px-3"
          >
            <ArrowLeft size={24} weight="bold" />
            <span className="hidden sm:inline text-lg font-bold">Back to Videos</span>
          </Button>
        </Link>

        <div className="flex-1 min-w-0 text-center px-2">
          <h1 className="text-base sm:text-xl font-bold truncate max-w-full">
            {current.title}
          </h1>
        </div>

        <Link
          href="/kids"
          aria-label="Switch profile"
          prefetch={false}
          onPointerDown={prefetchExits}
        >
          <div className="w-11 h-11 sm:w-12 sm:h-12 bg-white/10 rounded-2xl flex items-center justify-center hover:bg-white/20 transition-colors">
            <House size={24} weight="bold" />
          </div>
        </Link>
      </div>

      {/* Video Player Area — an iframe_api load timeout overlays a
          notice on the still-mounted player (a late API arrival can
          then self-clear via onReady); the header/footer links exit. */}
      <div className="flex-1 flex items-center justify-center p-4 md:p-10">
        {/* Same `video-<id>` name as the grid thumbnail and the loading
            thumbnail, so the tapped card morphs into the player. */}
        <ViewTransition name={`video-${current.id}`}>
          <FullscreenPlayer portrait={current.isShort}>
            <div ref={containerRef} className="w-full h-full">
              <div ref={mountRef} className="w-full h-full" />
            </div>
            {/* Reaction overlay must live inside FullscreenPlayer —
                in native fullscreen only descendants of the
                fullscreen element render. */}
            <div className="absolute top-3 right-3 z-50 flex gap-3">
              <button
                onClick={() => react("like")}
                aria-label="Like video"
                className="w-12 h-12 rounded-full bg-black/60 flex items-center justify-center hover:bg-black/80 transition-colors"
              >
                <ThumbsUp
                  size={24}
                  weight={currentReaction === "like" ? "fill" : "regular"}
                  className={
                    currentReaction === "like"
                      ? "text-primary"
                      : "text-white"
                  }
                />
              </button>
              <button
                onClick={() => react("dislike")}
                aria-label="Dislike video"
                className="w-12 h-12 rounded-full bg-black/60 flex items-center justify-center hover:bg-black/80 transition-colors"
              >
                <ThumbsDown
                  size={24}
                  weight={
                    currentReaction === "dislike" ? "fill" : "regular"
                  }
                  className={
                    currentReaction === "dislike"
                      ? "text-red-500"
                      : "text-white"
                  }
                />
              </button>
            </div>
            {swipeEnabled && (
              <>
                {/* Edge swipe zones: touches starting inside the cross-origin
                    YT iframe never reach our document, so these transparent
                    strips catch swipes that begin at the screen edge. They
                    must live INSIDE FullscreenPlayer — in native fullscreen
                    only descendants of fullscreenElement render. bottom-16
                    leaves the YouTube control bar (incl. corner buttons)
                    reachable; the video center stays fully tappable. */}
                <div
                  className="absolute top-0 bottom-16 left-0 w-7 z-40 touch-none"
                  onTouchStart={onTouchStart}
                  onTouchMove={onTouchMove}
                  onTouchEnd={onTouchEnd}
                  onTouchCancel={onTouchCancel}
                />
                <div
                  className="absolute top-0 bottom-16 right-0 w-7 z-40 touch-none"
                  onTouchStart={onTouchStart}
                  onTouchMove={onTouchMove}
                  onTouchEnd={onTouchEnd}
                  onTouchCancel={onTouchCancel}
                />
              </>
            )}
            {/* Opaque notice OVER the player, not a swap — unmounting
                containerRef would null the ref and make the timeout's
                onReady self-clear unreachable. Rendered below the
                swipe dialog so it can't trap a pending confirm. */}
            {loadFailed && (
              <div
                className={cn(
                  "absolute inset-0 z-50 flex flex-col",
                  "items-center justify-center gap-3",
                  "bg-slate-900 px-6 text-center"
                )}
              >
                <p className="text-xl font-black text-white sm:text-2xl">
                  Can&apos;t reach YouTube
                </p>
                <p
                  className={cn(
                    "max-w-md text-sm font-medium text-slate-400",
                    "sm:text-base"
                  )}
                >
                  Check the connection, then reload to try again.
                </p>
              </div>
            )}
            {pendingSwipe && (
              <SwipeConfirmDialog
                direction={pendingSwipe.dir}
                targetTitle={pendingSwipe.title}
                onConfirm={confirmSwipe}
                onCancel={cancelSwipe}
              />
            )}
          </FullscreenPlayer>
        </ViewTransition>
      </div>

      {/* Kid-Friendly Controls (Optional/Simplified) */}
      <div className="bg-slate-900/50 p-4 sm:p-8 pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-[max(2rem,env(safe-area-inset-bottom))] flex flex-col items-center gap-4">
        <div className="flex items-center gap-4 sm:gap-10">
          <Link
            href="/kids"
            aria-label="Switch profile"
            prefetch={false}
            onPointerDown={prefetchExits}
            className="flex items-center gap-3 hover:opacity-80 transition-opacity"
          >
            <div className="w-12 h-12 sm:w-16 sm:h-16 bg-white rounded-3xl flex items-center justify-center text-3xl sm:text-4xl shadow-lg border-4 border-primary">
              {profileAvatar}
            </div>
            <div className="text-white">
              <p className="text-xs sm:text-sm text-slate-400 font-bold uppercase tracking-widest">
                Watching as
              </p>
              <p className="text-xl sm:text-2xl font-black">{profileName}</p>
            </div>
          </Link>

          <div className="h-10 w-[2px] bg-slate-800 hidden md:block"></div>

          <p className="text-slate-400 text-lg font-medium hidden md:block">
            Approved by Mom & Dad
          </p>
        </div>
      </div>
    </div>
  );
}
