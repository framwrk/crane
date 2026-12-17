import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Ellipsis,
  Folder,
  HardDrive,
  RefreshCw,
  SquareTerminal,
  Star,
} from "lucide-react";
import {
  type PaneBackend,
  type PaneId,
  closeLocalPane,
  getState,
  navigate,
  pathLib,
  refresh,
  setActive,
  setGoToOpen,
  setSort,
  useAppState,
} from "@/store/pane.store";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { addPaneToFavorites, focusAfterFavoriteSave, paneAddFavoriteVisible } from "@/store/favorite.store";
import { disconnectPane, reconnectPane } from "@/store/sftp.store";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FileList } from "./FileList";
import { ProtocolBadge } from "./ProtocolBadge";
import type { SortKey } from "@shared/fs/fs.types";
import { TerminalView } from "./TerminalView";
import { cn } from "@/lib/utils";
import { compareFoldersMenuItem } from "@/lib/comparison-review.utils";
import { displayParts } from "@shared/keybindings/keybinding.utils";
import { formatBytes } from "@/lib/format.utils";
import { isSsh } from "@shared/sftp/sftp.utils";
import { localPaneCount } from "@/lib/local-pane.utils";
import { paneHostLabel } from "@/lib/pane-host.utils";
import { requestBookmarkPane } from "@/store/bookmark.store";
import { requestComparePane } from "@/store/comparison.store";
import { resolveGoToPath } from "@/lib/goto.utils";
import { toggleTerminal } from "@/store/terminal.store";
import { useKeybindings } from "@/store/keybinding.store";
import { visibleEntries } from "@/lib/entry.utils";
import { volumeNameFor } from "@/lib/volume.utils";

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

/** Files | Terminal segmented control, shared by local and SSH panes. */
function PaneViewToggle({
  paneId,
  terminalView,
  shortcut,
  disabled = false,
}: {
  paneId: PaneId;
  terminalView: boolean;
  shortcut: string;
  disabled?: boolean;
}): React.JSX.Element {
  return (
    <div
      role="group"
      aria-label="Pane view"
      className={cn("bg-fill flex h-5.5 shrink-0 items-center rounded-full p-0.5", disabled && "opacity-45")}
    >
      <button
        type="button"
        aria-label="Show Files"
        aria-pressed={!terminalView}
        disabled={disabled}
        onClick={() => {
          if (terminalView) toggleTerminal(paneId);
        }}
        className={cn(
          "focus-visible:ring-ring/55 flex h-[18px] items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-colors duration-[120ms] outline-none focus-visible:ring-2",
          !terminalView
            ? "text-foreground bg-[var(--thumb)] shadow-[0_0.5px_1px_rgba(0,0,0,0.2)]"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Folder className="size-3" />
        <span className="hidden @min-[360px]:inline">Files</span>
      </button>
      <Tooltip>
        <TooltipTrigger
          type="button"
          aria-label="Open Terminal"
          aria-pressed={terminalView}
          disabled={disabled}
          onClick={() => {
            if (!terminalView) toggleTerminal(paneId);
          }}
          className={cn(
            "focus-visible:ring-ring/55 flex h-[18px] items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-colors duration-[120ms] outline-none focus-visible:ring-2",
            terminalView
              ? "text-foreground bg-[var(--thumb)] shadow-[0_0.5px_1px_rgba(0,0,0,0.2)]"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <SquareTerminal className="size-3" />
          <span className="hidden @min-[360px]:inline">Terminal</span>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          className="flex items-center gap-2"
        >
          Toggle Terminal
          {shortcut && <kbd className="text-muted-foreground text-[11px] tracking-[0.04em]">{shortcut}</kbd>}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

function SortHeader({
  paneId,
  label,
  colKey,
  activeKey,
  dir,
  className,
}: {
  paneId: PaneId;
  label: string;
  colKey: SortKey;
  activeKey: SortKey;
  dir: "asc" | "desc";
  className?: string;
}): React.JSX.Element {
  const isActive = colKey === activeKey;
  const Chevron = dir === "asc" ? ChevronUp : ChevronDown;
  return (
    <button
      className={cn(
        "text-muted-foreground hover:text-foreground flex items-center gap-1 px-1 text-[11px] font-medium",
        isActive && "text-foreground",
        className,
      )}
      aria-label={isActive ? `Sort by ${label}, currently ${dir === "asc" ? "ascending" : "descending"}` : `Sort by ${label}`}
      onClick={() => setSort(paneId, colKey)}
    >
      <span className="truncate">{label}</span>
      {isActive && <Chevron className="size-2.5 shrink-0" />}
    </button>
  );
}

function PaneIconButton({
  label,
  icon,
  onClick,
  disabled,
  ariaDisabled,
  buttonRef,
  className,
}: {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  onClick?: () => void;
  disabled?: boolean;
  /** Busy state that keeps focus (e.g. a save in flight); the click guard is the caller's. */
  ariaDisabled?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  className?: string;
}): React.JSX.Element {
  const Icon = icon;
  return (
    <Tooltip>
      <TooltipTrigger
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-disabled={ariaDisabled || undefined}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/55 grid size-[22px] shrink-0 place-items-center rounded-[5px] transition-colors duration-[120ms] outline-none focus-visible:ring-2",
          "disabled:pointer-events-none disabled:opacity-40",
          "aria-disabled:hover:text-muted-foreground aria-disabled:opacity-40 aria-disabled:hover:bg-transparent",
          className,
        )}
      >
        <Icon className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

type CrumbItem = { kind: "segment"; name: string; path: string; index: number } | { kind: "more"; count: number; from: number };

/**
 * The pref is read here rather than mirrored into pane.store: only the path
 * row needs it, and the pane store has no preference surface of its own.
 */
function useShowFolderIconsInPath(): boolean {
  const [show, setShow] = useState(false);

  useEffect(() => {
    let active = true;
    void window.crane.prefs.get().then((prefs) => {
      if (active) setShow(prefs.showFolderIconsInPath ?? false);
    });
    const off = window.crane.prefs.onChange((prefs) => setShow(prefs.showFolderIconsInPath ?? false));
    return () => {
      active = false;
      off();
    };
  }, []);

  return show;
}

function useBreadcrumbFit(
  segments: { name: string; path: string }[],
  showIcons: boolean,
  editing: boolean,
): {
  hidden: number;
  items: CrumbItem[];
  ref: React.RefObject<HTMLElement | null>;
  compact: boolean;
  reset: () => void;
} {
  const ref = useRef<HTMLElement | null>(null);
  const widths = useRef<number[]>([]);
  const [hidden, setHidden] = useState(0);
  const [compact, setCompact] = useState(false);

  // Widths are measured once per path while every segment is rendered; the
  // fit below reuses them when the pane or window is resized. `editing`
  // remounts the nav, so both effects must re-attach to the new node when the
  // inline editor closes (Escape or a same-path submit).
  useLayoutEffect(() => {
    const nav = ref.current;
    if (!nav || editing) return;
    widths.current = Array.from(nav.children).map((child) => child.getBoundingClientRect().width);
  }, [segments, showIcons, editing]);

  useLayoutEffect(() => {
    const nav = ref.current;
    if (!nav || editing) return;
    const fit = (available: number): void => {
      const measured = widths.current;
      if (measured.length === 0 || available === 0) return;
      const separator = nav.querySelector<HTMLElement>("[data-crumb-separator]");
      const separatorWidth = separator
        ? separator.getBoundingClientRect().width +
          parseFloat(getComputedStyle(separator).marginLeft) +
          parseFloat(getComputedStyle(separator).marginRight)
        : 0;
      // The overflow control is the 24px button preceded by a separator.
      const moreWidth = 24 + separatorWidth;
      const max = Math.max(0, segments.length - 4);
      const sum = (from: number, to: number): number => measured.slice(from, to).reduce((total, width) => total + width, 0);
      let next = 0;
      for (; next <= max; next++) {
        const total = sum(0, 2) + (next > 0 ? moreWidth : 0) + sum(2 + next, segments.length);
        if (total <= available) break;
      }
      next = Math.min(next, max);
      // At the deepest collapse the fixed set is root, first, parent, current
      // and the overflow button. If those still overflow, the visible labels
      // shrink and ellipsize rather than letting the nav clip the parent.
      const totalAtMax = sum(0, 2) + (max > 0 ? moreWidth : 0) + sum(2 + max, segments.length);
      setHidden(next);
      setCompact(next === max && totalAtMax > available);
    };
    const observer = new ResizeObserver((entries) => fit(entries[0]?.contentRect.width ?? 0));
    observer.observe(nav);
    return () => observer.disconnect();
  }, [segments, showIcons, editing]);

  const items = useMemo(() => {
    const list: CrumbItem[] = [];
    segments.forEach((seg, index) => {
      if (hidden > 0 && index >= 2 && index < 2 + hidden) {
        if (index === 2) list.push({ kind: "more", count: hidden, from: 2 });
        return;
      }
      list.push({ kind: "segment", name: seg.name, path: seg.path, index });
    });
    return list;
  }, [segments, hidden]);

  const reset = (): void => {
    setHidden(0);
    setCompact(false);
  };

  return { hidden, items, ref, compact, reset };
}

function PathRow({
  paneId,
  cwd,
  backend,
  isActive,
  showIcons,
  rootLabel,
}: {
  paneId: PaneId;
  cwd: string;
  backend: PaneBackend;
  isActive: boolean;
  showIcons: boolean;
  rootLabel: string;
}): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(cwd);
  const [error, setError] = useState<string | null>(null);
  const lib = pathLib(backend);

  const segments = useMemo(() => lib.segments(cwd), [cwd, lib]);
  const { items, ref, compact, reset } = useBreadcrumbFit(segments, showIcons, editing);

  function startEditing(): void {
    // Render the full row again while the editor is open so the remounted
    // breadcrumb can measure every segment before it fits itself.
    reset();
    setDraft(cwd);
    setError(null);
    setEditing(true);
  }

  if (editing) {
    return (
      <div className="relative flex h-[22px] items-center px-2">
        <form
          className="flex min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            const target = draft.trim();
            if (!target || target === cwd) {
              setEditing(false);
              setError(null);
              return;
            }
            setError(null);
            const knownHome = getState().knownFolders?.home;
            const getHome = (): Promise<string> => (knownHome ? Promise.resolve(knownHome) : window.crane.fs.homeDir());
            void resolveGoToPath(target, backend.kind, getHome)
              .then((resolved) => navigate(paneId, resolved))
              .then((ok) => {
                if (ok) {
                  setEditing(false);
                  return;
                }
                setError(getState().panes[paneId].error?.message ?? "Couldn’t open that path");
              });
          }}
        >
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setError(null);
                setEditing(false);
              }
              e.stopPropagation();
            }}
            className={cn(
              "border-input focus:ring-ring font-file h-[22px] w-full rounded-[5px] border bg-[var(--fill)] px-1.5 text-[12px] outline-none focus:ring-1",
              error && "border-destructive focus:ring-destructive",
            )}
            spellCheck={false}
          />
        </form>
        {error && <p className="text-destructive absolute top-full left-2 z-20 mt-0.5 text-[11px]">{error}</p>}
      </div>
    );
  }

  return (
    <div
      className="flex h-[22px] min-w-0 items-center px-2"
      onDoubleClick={startEditing}
      title="Double-click to edit path"
    >
      <nav
        ref={ref}
        aria-label="Path"
        className={cn(
          "-m-0.5 flex min-w-0 flex-1 items-center overflow-hidden p-0.5 whitespace-nowrap",
          showIcons ? "gap-0 text-[12px]" : "gap-0 text-[13px]",
        )}
      >
        {items.map((item, index) => {
          const previous = items[index - 1];
          const afterRoot = previous?.kind === "segment" && previous.index === 0;
          const separator = index > 0 && !(afterRoot && !showIcons);
          return (
            <span
              key={item.kind === "more" ? "more" : item.path}
              className={cn("flex min-w-0 items-center", !(compact && item.kind === "segment") && "shrink-0")}
            >
              {separator &&
                (showIcons ? (
                  <ChevronRight
                    data-crumb-separator
                    className="text-muted-foreground/60 mx-[3px] size-2.5 shrink-0"
                  />
                ) : (
                  <span
                    data-crumb-separator
                    className="text-muted-foreground/60 px-[3px]"
                  >
                    /
                  </span>
                ))}
              {item.kind === "more" ? (
                <button
                  type="button"
                  aria-label={`Show ${item.count} hidden folder${item.count === 1 ? "" : "s"}`}
                  className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/55 flex h-[22px] w-6 shrink-0 items-center justify-center rounded-[5px] px-0 outline-none focus-visible:ring-2"
                  onClick={() => {
                    const hiddenSegments = segments.slice(item.from, item.from + item.count);
                    void window.crane.ui
                      .contextMenu(hiddenSegments.map((seg, i) => ({ id: String(i), label: seg.name })))
                      .then((choice) => {
                        if (choice === null) return;
                        const target = hiddenSegments[Number(choice)];
                        if (target) void navigate(paneId, target.path);
                      });
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  …
                </button>
              ) : (
                <button
                  type="button"
                  title={item.path}
                  aria-current={item.index === segments.length - 1 ? "page" : undefined}
                  className={cn(
                    "hover:bg-accent hover:text-foreground focus-visible:ring-ring/55 flex h-[22px] max-w-48 min-w-0 items-center gap-1 rounded-[5px] px-1 outline-none focus-visible:ring-2",
                    item.index === segments.length - 1 && isActive ? "text-foreground font-medium" : "text-muted-foreground",
                    showIcons && "gap-1",
                  )}
                  onClick={() => {
                    if (item.path !== cwd) void navigate(paneId, item.path);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  {showIcons &&
                    (item.index === 0 ? (
                      backend.kind === "local" ? (
                        <HardDrive className="text-muted-foreground size-3 shrink-0" />
                      ) : null
                    ) : (
                      <Folder className="text-primary/90 fill-primary/90 size-3 shrink-0" />
                    ))}
                  <span className="min-w-0 truncate">{item.index === 0 ? (showIcons ? rootLabel : "/") : item.name}</span>
                </button>
              )}
            </span>
          );
        })}
      </nav>
    </div>
  );
}

export function Pane({ paneId }: { paneId: PaneId }): React.JSX.Element {
  const app = useAppState();
  const bindings = useKeybindings();
  const pane = app.panes[paneId];
  const isActive = app.active === paneId;
  const local = pane.backend.kind === "local";
  const volumeName = volumeNameFor(pane.cwd, app.volumes);
  const terminalKey = bindings.effective["panels.toggleTerminal"];
  const terminalShortcut = terminalKey ? displayParts(terminalKey).join("") : "";
  const showFolderIcons = useShowFolderIconsInPath();
  const starRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);

  const visible = useMemo(
    () => visibleEntries(pane.entries, pane.sortKey, pane.sortDir, app.showHidden, app.foldersFirst),
    [pane.entries, pane.sortKey, pane.sortDir, app.showHidden, app.foldersFirst],
  );

  const counts = useMemo(() => {
    const items = `${visible.length} item${visible.length === 1 ? "" : "s"}`;
    let sel = 0;
    for (const entry of visible) {
      if (pane.selected.has(entry.name)) sel++;
    }
    return sel > 0 ? `${sel} of ${visible.length} selected` : items;
  }, [visible, pane.selected]);

  const statusLeft =
    pane.view === "terminal" && pane.backend.kind === "sftp"
      ? `Terminal — ${pane.backend.username}@${pane.backend.host}`
      : pane.view === "terminal" && local
        ? "Terminal — This Mac"
        : pane.loading
          ? "Loading…"
          : counts;

  const failed = pane.error;
  const remote = pane.backend.kind === "sftp" ? pane.backend : null;
  const s3 = remote?.s3;
  const terminalView = pane.view === "terminal";
  const isLeft = paneId === "left";
  const protocolLabel = remote ? remote.protocol.toUpperCase() : "";
  const remoteHost = remote ? paneHostLabel(remote.host, { bucket: s3?.bucket, share: remote.smbShare }) : "";
  const remoteTitle = s3
    ? `S3 — ${s3.bucket} — ${s3.endpoint ? endpointHost(s3.endpoint) : "AWS"} — ${s3.region}${s3.prefix ? ` — ${s3.prefix}` : ""}`
    : remote
      ? `${protocolLabel} — ${remote.username}@${remote.host}${remote.smbShare ? `/${remote.smbShare}` : ""}`
      : "";

  const statusDotClass = remote
    ? remote.status === "connected"
      ? "bg-[var(--success,#30D158)]"
      : remote.status === "disconnected"
        ? "bg-destructive"
        : "bg-caution"
    : "";

  return (
    <section
      className="bg-background @container relative flex min-w-0 flex-1 flex-col overflow-hidden"
      onMouseDownCapture={() => setActive(paneId)}
      data-pane={paneId}
      data-loading={pane.loading ? "true" : undefined}
      aria-busy={pane.loading}
      aria-label={`${isLeft ? "Left" : "Right"} pane, ${remote ? remoteHost : volumeName}`}
    >
      <div
        className={cn(
          "border-border flex shrink-0 flex-col gap-[3px] border-b py-1.5",
          isActive &&
            "[html[data-window-inactive]_&]:border-b-border border-b-[color:color-mix(in_srgb,var(--primary)_45%,transparent)]",
        )}
      >
        {local ? (
          <div className="flex h-[22px] items-center gap-2 pr-2 pl-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <HardDrive className="text-muted-foreground size-4 shrink-0" />
              <span className={cn("truncate text-[13px] leading-[18px] font-semibold", !isActive && "text-muted-foreground")}>
                {volumeName}
              </span>
            </div>
            <div className="flex-1" />
            <PaneViewToggle
              paneId={paneId}
              terminalView={terminalView}
              shortcut={terminalShortcut}
            />
            {localPaneCount(app.panes) === 2 && (
              <PaneIconButton
                label="More"
                icon={Ellipsis}
                onClick={() => {
                  void (async () => {
                    const choice = await window.crane.ui.contextMenu([
                      { id: "refresh", label: "Refresh" },
                      { id: "goto", label: "Go to Folder…" },
                      { id: "copy", label: "Copy Path" },
                      { id: "bookmark", label: "Bookmark This Folder…" },
                      compareFoldersMenuItem(paneId, getState()),
                      { type: "separator" },
                      { id: "close", label: "Close Local Pane" },
                    ]);
                    if (choice === "bookmark") requestBookmarkPane(paneId);
                    if (choice === "compare") requestComparePane(paneId);
                    if (choice === "refresh") refresh(paneId);
                    if (choice === "goto") {
                      setActive(paneId);
                      setGoToOpen(true);
                    }
                    if (choice === "copy") void navigator.clipboard.writeText(pane.cwd);
                    if (choice === "close") closeLocalPane(paneId);
                  })();
                }}
              />
            )}
          </div>
        ) : (
          <div className="flex h-[22px] items-center gap-1 pr-2 pl-2">
            <div
              className="flex h-[22px] min-w-0 items-center gap-1.5 rounded-[5px] px-1"
              title={remoteTitle}
            >
              <span
                aria-hidden="true"
                data-testid="pane-status-dot"
                className={cn("size-2 shrink-0 rounded-full", statusDotClass)}
              />
              {remote && <ProtocolBadge protocol={remote.protocol} />}
              <span
                className={cn(
                  "max-w-[220px] truncate text-[13px] leading-[18px] font-semibold",
                  !isActive && "text-muted-foreground",
                )}
              >
                {remoteHost}
              </span>
            </div>
            <div className="flex-1" />
            {remote && isSsh(remote.protocol) && !s3 && (
              <PaneViewToggle
                paneId={paneId}
                terminalView={terminalView}
                shortcut={terminalShortcut}
                disabled={remote.status !== "connected" && !pane.terminalId}
              />
            )}
            {remote && paneAddFavoriteVisible(remote, app.favorites, app.favoriteSavePanes, paneId) && (
              <PaneIconButton
                label="Add to Favorites"
                icon={Star}
                buttonRef={starRef}
                ariaDisabled={app.savingFavoriteSessions.has(remote.sessionId)}
                onClick={() => {
                  if (app.savingFavoriteSessions.has(remote.sessionId)) return;
                  const starHadFocus = document.activeElement === starRef.current;
                  void addPaneToFavorites(paneId).then((saved) => focusAfterFavoriteSave(saved, starHadFocus, moreRef.current));
                }}
              />
            )}
            <PaneIconButton
              label="More"
              icon={Ellipsis}
              buttonRef={moreRef}
              onClick={() => {
                void (async () => {
                  const choice = await window.crane.ui.contextMenu([
                    { id: "refresh", label: "Refresh" },
                    { id: "goto", label: "Go to Folder…" },
                    { id: "copy", label: "Copy Path" },
                    { id: "bookmark", label: "Bookmark This Folder…" },
                    compareFoldersMenuItem(paneId, getState()),
                    { type: "separator" },
                    { id: "close", label: isLeft ? "Restore Local Pane" : "Disconnect" },
                  ]);
                  if (choice === "bookmark") requestBookmarkPane(paneId);
                  if (choice === "compare") requestComparePane(paneId);
                  if (choice === "refresh") refresh(paneId);
                  if (choice === "goto") {
                    setActive(paneId);
                    setGoToOpen(true);
                  }
                  if (choice === "copy") void navigator.clipboard.writeText(pane.cwd);
                  if (choice === "close") void disconnectPane(paneId);
                })();
              }}
            />
          </div>
        )}
        <PathRow
          key={`${pane.cwd}:${showFolderIcons}`}
          paneId={paneId}
          cwd={pane.cwd}
          backend={pane.backend}
          isActive={isActive}
          showIcons={showFolderIcons}
          rootLabel={local ? volumeNameFor("/", app.volumes) : "/"}
        />
      </div>

      {!terminalView && (
        <div className="grid h-[26px] shrink-0 grid-cols-1 items-center gap-4 border-b px-3 text-[11px] font-medium @min-[240px]:grid-cols-[minmax(0,1fr)_4rem] @min-[440px]:grid-cols-[minmax(0,1fr)_4rem_10.5rem]">
          <SortHeader
            paneId={paneId}
            label="Name"
            colKey="name"
            activeKey={pane.sortKey}
            dir={pane.sortDir}
            className="justify-start"
          />
          <SortHeader
            paneId={paneId}
            label="Size"
            colKey="size"
            activeKey={pane.sortKey}
            dir={pane.sortDir}
            className="hidden justify-end @min-[240px]:flex"
          />
          <SortHeader
            paneId={paneId}
            label="Date Modified"
            colKey="mtime"
            activeKey={pane.sortKey}
            dir={pane.sortDir}
            className="hidden justify-end @min-[440px]:flex"
          />
        </div>
      )}

      <div className={cn("relative flex min-h-0 flex-1 flex-col", terminalView && "hidden")}>
        {failed && !pane.cwd ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <AlertTriangle className="text-caution size-6" />
            <p className="text-muted-foreground text-sm">{failed.message}</p>
          </div>
        ) : (
          <>
            {failed && (
              <div className="bg-caution/10 flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs">
                <AlertTriangle className="text-caution size-3.5 shrink-0" />
                <span className="text-muted-foreground min-w-0 flex-1 truncate">
                  Couldn’t open <span className="text-foreground font-mono">{failed.path}</span>: {failed.message}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void navigate(paneId, failed.path)}
                >
                  Retry
                </Button>
              </div>
            )}
            <FileList
              paneId={paneId}
              pane={pane}
              visible={visible}
              isActive={isActive}
            />
          </>
        )}
        {pane.backend.kind === "sftp" && pane.backend.status !== "connected" && !terminalView && (
          <div className="bg-background/70 absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 backdrop-blur-[1px]">
            {pane.backend.status === "disconnected" ? (
              <>
                <AlertTriangle className="text-destructive size-6" />
                <p className="text-sm font-medium">Connection lost</p>
                {pane.backend.statusDetail && <p className="text-muted-foreground text-xs">{pane.backend.statusDetail}</p>}
                <div className="flex gap-2">
                  <Button
                    size="xs"
                    onClick={() => reconnectPane(paneId)}
                  >
                    <RefreshCw data-icon="inline-start" /> Reconnect
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void disconnectPane(paneId)}
                  >
                    Disconnect
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-muted-foreground text-sm">
                {pane.backend.status === "connecting" ? "Connecting…" : "Reconnecting…"}
              </p>
            )}
          </div>
        )}
      </div>

      {pane.terminalId && (
        <div className={cn("relative flex min-h-0 flex-1 flex-col", !terminalView && "hidden")}>
          <TerminalView
            paneId={paneId}
            terminalId={pane.terminalId}
            sessionId={pane.backend.kind === "sftp" ? pane.backend.sessionId : undefined}
            visible={terminalView}
          />
        </div>
      )}

      <div className="text-muted-foreground flex h-6 shrink-0 items-center justify-between gap-3 border-t px-3 text-[11px] font-medium">
        <span className="truncate">{statusLeft}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          {pane.backend.kind === "sftp" && (
            <>
              <span className={cn("size-1.5 rounded-full", statusDotClass)} />
              <span>
                {terminalView
                  ? "Connected"
                  : `${pane.backend.protocol.toUpperCase()} · ${pane.backend.status === "connected" ? "Connected" : pane.backend.status === "disconnected" ? "Disconnected" : "Connecting…"}`}
              </span>
            </>
          )}
          {pane.backend.kind === "local" && pane.availBytes != null && <span>{formatBytes(pane.availBytes)} available</span>}
        </span>
      </div>
    </section>
  );
}
