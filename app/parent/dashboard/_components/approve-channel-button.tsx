"use client";

import {
  useEffect,
  useState,
  useSyncExternalStore,
  useTransition,
  type ComponentProps,
} from "react";
import { createPortal } from "react-dom";
import { SpinnerGap, Warning } from "@phosphor-icons/react";
import { approveChannel } from "@/app/actions/channels";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { cn } from "@/lib/utils";

// Portal needs document.body, which doesn't exist on the server —
// same mounted trick as the PIN gate wrapper.
const subscribeMounted = () => () => {};
const getMounted = () => true;
const getUnmounted = () => false;

interface ApproveChannelButtonProps
  extends Omit<ComponentProps<typeof Button>, "onClick" | "type"> {
  profileId: string;
  channelId: string;
  channelTitle: string;
  profileName: string;
}

// Approves a channel, then gates the expensive part: when YouTube
// can't list the channel's uploads (auto-generated Topic channels)
// approveChannel answers needsSearchSync and this asks the parent
// before sync falls back to the ~100x-quota search endpoint.
export function ApproveChannelButton({
  profileId,
  channelId,
  channelTitle,
  profileName,
  children,
  ...props
}: ApproveChannelButtonProps) {
  const [pending, startTransition] = useTransition();
  const [promptOpen, setPromptOpen] = useState(false);
  const mounted = useSyncExternalStore(
    subscribeMounted,
    getMounted,
    getUnmounted
  );

  const approve = (allowSearchSync: boolean) =>
    startTransition(async () => {
      const { needsSearchSync } = await approveChannel(
        profileId,
        channelId,
        { allowSearchSync }
      );
      setPromptOpen(needsSearchSync);
    });

  return (
    <>
      <Button
        type="button"
        {...props}
        disabled={pending || props.disabled}
        onClick={() => approve(false)}
      >
        {pending ? (
          <>
            <SpinnerGap className="animate-spin" />
            Approving…
          </>
        ) : (
          children
        )}
      </Button>
      {mounted &&
        promptOpen &&
        createPortal(
          <SearchSyncPrompt
            channelTitle={channelTitle}
            profileName={profileName}
            pending={pending}
            onConfirm={() => approve(true)}
            onCancel={() => setPromptOpen(false)}
          />,
          document.body
        )}
    </>
  );
}

// Quota-consent modal. "Approve without videos" is the focused safe
// default (Escape/backdrop take it too) — the ~100x-quota choice is
// never the default.
function SearchSyncPrompt({
  channelTitle,
  profileName,
  pending,
  onConfirm,
  onCancel,
}: {
  channelTitle: string;
  profileName: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  return (
    <div
      className={cn(
        "fixed inset-0 z-50 flex items-center justify-center",
        "bg-black/50 backdrop-blur-sm p-4"
      )}
      onClick={(e) => {
        if (e.target === e.currentTarget && !pending) onCancel();
      }}
    >
      <Card
        className={cn(
          "w-full max-w-md rounded-[32px] bg-background shadow-2xl",
          "border-4 border-amber-300/60"
        )}
      >
        <CardHeader className="text-center">
          <CardTitle
            className={cn(
              "flex items-center justify-center gap-2",
              "text-2xl font-black"
            )}
          >
            <Warning size={28} className="text-amber-500" />
            Sync via YouTube search?
          </CardTitle>
          <CardDescription className="text-base">
            YouTube can&apos;t list uploads for {channelTitle} —
            common for auto-generated &quot;Topic&quot; channels. The
            app can sync it via YouTube Search instead, but that uses
            roughly 100× more quota and may exhaust today&apos;s
            24-hour YouTube quota for everyone.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button
            size="touch"
            className="w-full text-base font-bold"
            onClick={onCancel}
            disabled={pending}
            autoFocus
          >
            Approve without videos
          </Button>
          <Button
            variant="outline"
            size="touch"
            className="w-full text-base font-bold"
            onClick={onConfirm}
            disabled={pending}
          >
            {pending ? (
              <>
                <SpinnerGap className="animate-spin" />
                Syncing via search…
              </>
            ) : (
              "Sync via search anyway"
            )}
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Either way {channelTitle} stays approved for {profileName}{" "}
            — skipping just leaves it without videos.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
