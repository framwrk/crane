import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ConnectionAttempt } from "@/store/pane.store";
import { ProtocolBadge } from "./ProtocolBadge";
import { ROW_HEIGHTS } from "@shared/prefs/prefs.constants";
import { cancelConnection } from "@/store/sftp.store";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/store/preferences.store";

const NAME_WIDTHS = [72, 54, 88, 63, 79, 45, 95, 58, 70, 84, 50, 67, 91, 61, 77, 56];

/**
 * The right pane's slot while a remote session is opening, before any listing
 * exists (plans/05). Rows fill the measured viewport rather than a fixed count
 * so the real listing settles in without a visible count jump. When the
 * listing arrives, `leaving` fades the placeholder out over the real pane so
 * the handoff is a reveal, not a swap.
 */
export function PendingPane({
  attempt,
  isActive,
  leaving,
}: {
  attempt: ConnectionAttempt;
  isActive: boolean;
  leaving: boolean;
}): React.JSX.Element {
  const { rowDensity } = usePreferences();
  const rowHeight = ROW_HEIGHTS[rowDensity];
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState(0);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const measure = (): void => setBodyHeight(body.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  const rowCount = Math.max(1, Math.ceil(bodyHeight / rowHeight));

  return (
    <section
      className={cn(
        "bg-background @container absolute inset-0 z-10 flex flex-col overflow-hidden transition-opacity duration-[190ms] ease-[var(--ease-entrance)]",
        leaving ? "pointer-events-none opacity-0" : "opacity-100",
      )}
      role="status"
      aria-label={`Connecting to ${attempt.label}`}
      aria-hidden={leaving ? true : undefined}
    >
      <span className="sr-only">Connecting to {attempt.label}…</span>
      <div
        className={cn(
          "border-border flex shrink-0 flex-col gap-[3px] border-b py-[6px]",
          isActive &&
            "[html[data-window-inactive]_&]:border-b-border border-b-[color:color-mix(in_srgb,var(--primary)_45%,transparent)]",
        )}
      >
        <div className="flex h-[22px] items-center gap-1.5 pr-2 pl-3">
          <span
            aria-hidden="true"
            className="bg-caution size-2 shrink-0 rounded-full"
          />
          <ProtocolBadge protocol={attempt.protocol} />
          <span className="max-w-[220px] truncate text-[13px] leading-[18px] font-semibold">{attempt.host}</span>
          <span className="text-muted-foreground hidden truncate text-[12px] @min-[360px]:inline">Connecting…</span>
          <div className="flex-1" />
          <Button
            size="xs"
            variant="outline"
            aria-label={`Cancel connecting to ${attempt.label}`}
            onClick={cancelConnection}
          >
            Cancel
          </Button>
        </div>
        <div
          aria-hidden="true"
          className="flex h-[22px] items-center px-2"
        >
          <span className="bg-muted h-2.5 w-40 rounded-[5px] opacity-60" />
        </div>
      </div>

      <div
        className="text-muted-foreground grid h-[26px] grid-cols-1 items-center gap-4 border-b px-3 text-[11px] font-medium @min-[240px]:grid-cols-[minmax(0,1fr)_4rem] @min-[440px]:grid-cols-[minmax(0,1fr)_4rem_10.5rem]"
        aria-hidden="true"
      >
        <span className="px-1">Name</span>
        <span className="hidden px-1 text-right @min-[240px]:block">Size</span>
        <span className="hidden px-1 text-right @min-[440px]:block">Date Modified</span>
      </div>

      <div
        ref={bodyRef}
        className="min-h-0 flex-1 overflow-hidden"
        aria-hidden="true"
      >
        {Array.from({ length: rowCount }, (_, index) => (
          <div
            key={index}
            className="grid grid-cols-1 items-center gap-4 px-3 @min-[240px]:grid-cols-[minmax(0,1fr)_4rem] @min-[440px]:grid-cols-[minmax(0,1fr)_4rem_10.5rem]"
            style={{ height: rowHeight }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="bg-muted size-4 shrink-0 rounded-[5px] opacity-60" />
              <span
                className="bg-muted h-3 max-w-full rounded-[5px] opacity-60"
                style={{ width: `${NAME_WIDTHS[index % NAME_WIDTHS.length]}%` }}
              />
            </span>
            <span className="bg-muted ml-auto hidden h-2.5 w-10 rounded-[5px] opacity-60 @min-[240px]:block" />
            <span className="bg-muted ml-auto hidden h-2.5 w-24 rounded-[5px] opacity-60 @min-[440px]:block" />
          </div>
        ))}
      </div>

      <div
        className="border-t px-3"
        aria-hidden="true"
        style={{ height: 24 }}
      >
        <span className="bg-muted mt-2 block h-2.5 w-24 rounded-[5px] opacity-60" />
      </div>
    </section>
  );
}
