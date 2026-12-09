import {
  COUNTDOWN_SECONDS,
  type UpdateButtonView,
  ringDashOffset,
  updateButtonView,
  versionLabel,
} from "@/lib/update-state.utils";
import { CircleArrowUp, Download, RefreshCw, Settings } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { activateUpdateButton, useUpdateState } from "@/store/update.store";
import { useEffect, useRef, useState } from "react";
import { TERMINAL_TRANSFER_STATES } from "@shared/transfer/transfer.constants";
import { cn } from "@/lib/utils";
import { displayParts } from "@shared/keybindings/keybinding.utils";
import { rememberSettingsOpener } from "@/lib/settings-focus.utils";
import { setSettingsOpen } from "@/store/pane.store";
import { useKeybindings } from "@/store/keybinding.store";
import { useTransfers } from "@/store/transfer.store";

const UPDATE_ICONS: Record<UpdateButtonView["icon"], React.ComponentType<{ className?: string }>> = {
  refresh: RefreshCw,
  download: Download,
  apply: CircleArrowUp,
};

function FooterIconButton({
  label,
  tooltip,
  icon: Icon,
  onClick,
  ariaDisabled,
  tone = "muted",
}: {
  label: string;
  tooltip: React.ReactNode;
  icon: React.ComponentType<{ className?: string }>;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
  ariaDisabled?: boolean;
  tone?: UpdateButtonView["tone"];
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={label}
        aria-disabled={ariaDisabled ? true : undefined}
        onClick={onClick}
        className={cn(
          "grid size-8 place-items-center rounded-full transition-colors duration-[140ms] outline-none",
          "focus-visible:ring-ring/55 focus-visible:ring-2 focus-visible:ring-inset active:scale-[0.97] motion-reduce:active:scale-100",
          tone === "muted" && "text-muted-foreground hover:bg-accent hover:text-foreground",
          tone === "active" && "text-foreground bg-[var(--fill)] hover:bg-[var(--fill-pressed)]",
          tone === "ready" && "text-foreground bg-[var(--fill-pressed)] hover:bg-[var(--fill)]",
          tone === "countdown" && "text-foreground",
          tone === "disabled" && "text-muted-foreground/40",
          tone === "installing" && "text-muted-foreground",
        )}
      >
        <Icon className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function UpdateFooterButton(): React.JSX.Element {
  const update = useUpdateState();
  const transfers = useTransfers();
  const activeTransfers = transfers.jobs.some((job) => !TERMINAL_TRANSFER_STATES.includes(job.state));
  const view = updateButtonView(update, { activeTransfers });
  const Icon = UPDATE_ICONS[view.icon];
  const radius = 12.25;
  const circumference = 2 * Math.PI * radius;

  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={view.label}
        aria-disabled={view.ariaDisabled ? true : undefined}
        data-update-status={update.status}
        data-spinning={view.spinning ? true : undefined}
        onClick={activateUpdateButton}
        className={cn(
          "group/update relative grid size-8 place-items-center rounded-full outline-hidden transition-colors duration-[140ms]",
          "focus-visible:outline-ring/55 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-solid active:scale-[0.97] motion-reduce:active:scale-100",
          view.tone === "muted" && "text-muted-foreground hover:bg-accent hover:text-foreground",
          view.tone === "active" && "text-foreground",
          view.tone === "downloading" && "text-foreground",
          view.tone === "ready" && "text-foreground",
          view.tone === "countdown" && "text-foreground",
          view.tone === "disabled" && "text-muted-foreground/40",
          view.tone === "installing" && "text-muted-foreground",
          view.spinning && "text-muted-foreground",
        )}
      >
        {(view.tone === "active" || view.tone === "ready") && (
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-[3px] rounded-full transition-colors duration-[140ms]",
              view.tone === "active"
                ? "bg-[var(--fill)] group-hover/update:bg-[var(--fill-pressed)]"
                : "bg-[var(--fill-pressed)] group-hover/update:bg-[var(--fill)]",
            )}
          />
        )}
        {view.ring && (
          <svg
            aria-hidden="true"
            viewBox="0 0 26 26"
            className="pointer-events-none absolute inset-[3px] size-[26px] -rotate-90"
          >
            <circle
              cx="13"
              cy="13"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              opacity="0.2"
            />
            {view.ring.progress !== null && (
              <circle
                cx="13"
                cy="13"
                r={radius}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={ringDashOffset(view.ring.progress, radius)}
                className="transition-[stroke-dashoffset] duration-150 ease-out motion-reduce:transition-none"
              />
            )}
          </svg>
        )}
        {view.countdownText ? (
          <span className="relative text-[12px] font-normal tabular-nums">{view.countdownText}</span>
        ) : (
          <Icon className={cn("relative size-4", view.spinning && "crane-update-spin")} />
        )}
      </TooltipTrigger>
      <TooltipContent side="top">{view.label}</TooltipContent>
    </Tooltip>
  );
}

export function SidebarFooter(): React.JSX.Element {
  const bindings = useKeybindings();
  const settingsKey = bindings.effective["panels.settings"];
  const settingsShortcut = settingsKey ? displayParts(settingsKey).join("") : null;
  const update = useUpdateState();
  const previousStatus = useRef(update.status);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    const previous = previousStatus.current;
    if (update.status === "countdown" && previous !== "countdown") {
      setAnnouncement(`Closing Crane in ${COUNTDOWN_SECONDS} seconds to update. Press the Update button to cancel.`);
    } else if (previous === "countdown" && update.status === "ready") {
      setAnnouncement("Update cancelled.");
    } else if (previous === "checking" && update.status === "idle") {
      setAnnouncement(update.result === "failed" ? "Couldn't check for updates." : "Crane is up to date.");
    } else if (previous === "checking" && update.status === "available") {
      setAnnouncement(`Crane ${versionLabel(update.info)} is available.`);
    }
    previousStatus.current = update.status;
  }, [update]);

  return (
    <div
      role="group"
      aria-label="Sidebar actions"
      className="flex h-12 shrink-0 items-center justify-between px-2.5 pb-1.5"
    >
      <span
        aria-live="polite"
        className="sr-only"
      >
        {announcement}
      </span>
      <div className="flex items-center gap-1">
        <FooterIconButton
          label="Settings"
          tooltip={
            <span className="flex items-center gap-2">
              Settings
              {settingsShortcut && (
                <kbd className="text-muted-foreground text-[11px] tracking-[0.04em]">{settingsShortcut}</kbd>
              )}
            </span>
          }
          icon={Settings}
          onClick={(event) => {
            rememberSettingsOpener(event.currentTarget);
            setSettingsOpen(true);
          }}
        />
      </div>
      <UpdateFooterButton />
    </div>
  );
}
