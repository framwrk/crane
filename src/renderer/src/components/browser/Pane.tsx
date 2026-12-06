import { AlertTriangle, ChevronDown, ChevronRight, ChevronUp, CircleX, RefreshCw, Server, SquareTerminal } from "lucide-react";
import {
  type PaneBackend,
  type PaneId,
  getState,
  navigate,
  pathLib,
  setActive,
  setSort,
  useAppState,
} from "@/store/pane.store";
import { disconnectPane, reconnectPane } from "@/store/sftp.store";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { FileList } from "./FileList";
import type { SortKey } from "@shared/fs/fs.types";
import { TerminalView } from "./TerminalView";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/format.utils";
import { isSsh } from "@shared/sftp/sftp.utils";
import { toggleTerminal } from "@/store/terminal.store";
import { visibleEntries } from "@/lib/entry.utils";

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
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
        "text-muted-foreground hover:text-foreground flex items-center gap-0.5 px-1 text-xs font-medium",
        isActive && "text-foreground",
        className,
      )}
      aria-label={isActive ? `Sort by ${label}, currently ${dir === "asc" ? "ascending" : "descending"}` : `Sort by ${label}`}
      onClick={() => setSort(paneId, colKey)}
    >
      <span className="truncate">{label}</span>
      {isActive && <Chevron className="size-3 shrink-0" />}
    </button>
  );
}

function Breadcrumbs({ paneId, cwd, backend }: { paneId: PaneId; cwd: string; backend: PaneBackend }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(cwd);
  const [error, setError] = useState<string | null>(null);
  const lib = pathLib(backend);
  const rootLabel = backend.kind === "sftp" ? "/" : "Macintosh HD";

  const segments = useMemo(() => {
    const segs = lib.segments(cwd);
    return segs.length > 4 ? segs.slice(segs.length - 4) : segs;
  }, [cwd, lib]);

  if (editing) {
    return (
      <div className="relative flex-1">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const target = draft.trim();
            if (!target || target === cwd) {
              setEditing(false);
              setError(null);
              return;
            }
            setError(null);
            void navigate(paneId, lib.normalize(target)).then((ok) => {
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
              "border-input bg-background focus:ring-ring font-file w-full rounded-sm border px-1.5 py-0.5 text-xs outline-none focus:ring-1",
              error && "border-destructive focus:ring-destructive",
            )}
            spellCheck={false}
          />
        </form>
        {error && <p className="text-destructive absolute top-full left-0 z-20 mt-0.5 text-xs">{error}</p>}
      </div>
    );
  }

  return (
    <div
      className="font-file flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden"
      onDoubleClick={() => {
        setDraft(cwd);
        setEditing(true);
      }}
      title="Double-click to edit path"
    >
      {segments.map((seg, i) => (
        <span
          key={seg.path}
          className="flex min-w-0 items-center gap-0.5"
        >
          {i > 0 && <ChevronRight className="text-muted-foreground/60 size-3 shrink-0" />}
          <button
            className={cn(
              "hover:bg-accent max-w-40 truncate rounded-sm px-1 py-0.5 text-xs",
              seg.name === "/" && backend.kind === "sftp" && "px-2",
              i === segments.length - 1 ? "font-medium" : "text-muted-foreground",
            )}
            onClick={() => {
              if (seg.path !== cwd) void navigate(paneId, seg.path);
            }}
          >
            {seg.name === "/" ? rootLabel : seg.name}
          </button>
        </span>
      ))}
    </div>
  );
}

export function Pane({ paneId }: { paneId: PaneId }): React.JSX.Element {
  const app = useAppState();
  const pane = app.panes[paneId];
  const isActive = app.active === paneId;

  const visible = useMemo(
    () => visibleEntries(pane.entries, pane.sortKey, pane.sortDir, app.showHidden, app.foldersFirst),
    [pane.entries, pane.sortKey, pane.sortDir, app.showHidden, app.foldersFirst],
  );

  const statusLine = useMemo(() => {
    const backend = pane.backend;
    if (pane.view === "terminal" && backend.kind === "sftp") {
      return `Terminal — ${backend.username}@${backend.host}`;
    }
    const items = `${visible.length} item${visible.length === 1 ? "" : "s"}`;
    const sel = pane.selected.size;
    const selPart = sel > 0 ? `${sel} of ${visible.length} selected` : items;
    const avail = pane.availBytes != null ? `, ${formatBytes(pane.availBytes)} available` : "";
    return selPart + avail;
  }, [visible.length, pane.selected.size, pane.availBytes, pane.view, pane.backend]);

  const shell = cn(
    "bg-background @container relative flex min-w-0 flex-1 flex-col overflow-hidden",
    isActive &&
      "after:bg-primary after:pointer-events-none after:absolute after:top-0 after:right-2 after:left-2 after:h-1 after:rounded-full",
  );

  const failed = pane.error;
  const s3 = pane.backend.kind === "sftp" ? pane.backend.s3 : undefined;
  const terminalView = pane.view === "terminal";

  return (
    <section
      className={shell}
      onMouseDownCapture={() => setActive(paneId)}
      data-pane={paneId}
    >
      <div className="mt-1 flex h-8 items-center gap-1 border-b px-2">
        {pane.backend.kind === "sftp" && (
          <span
            className="bg-primary/10 text-primary flex shrink-0 items-center gap-1 rounded-full py-0.5 pr-0.5 pl-2 text-[11px] font-medium"
            title={
              s3
                ? `S3 — ${s3.bucket} — ${s3.endpoint ? endpointHost(s3.endpoint) : "AWS"} — ${s3.region}${s3.prefix ? ` — ${s3.prefix}` : ""} — click × to ${paneId === "left" ? "return to the local disk" : "disconnect"}`
                : `${pane.backend.protocol.toUpperCase()} — ${pane.backend.username}@${pane.backend.host}${pane.backend.smbShare ? `/${pane.backend.smbShare}` : ""} — click × to ${paneId === "left" ? "return to the local disk" : "disconnect"}`
            }
          >
            <Server className="size-3" />
            {s3
              ? `${s3.bucket}${s3.endpoint ? ` — ${endpointHost(s3.endpoint)}` : ""}`
              : `${pane.backend.host}${pane.backend.smbShare ? `/${pane.backend.smbShare}` : ""}`}
            {isSsh(pane.backend.protocol) && !s3 && (
              <button
                className="hover:bg-primary/20 rounded-full p-0.5 disabled:pointer-events-none disabled:opacity-40"
                aria-label={terminalView ? "Show Files" : "Open Terminal"}
                title={terminalView ? "Show Files" : "Open Terminal"}
                aria-pressed={terminalView}
                disabled={pane.backend.status !== "connected" && !pane.terminalId}
                onClick={() => toggleTerminal(paneId)}
              >
                <SquareTerminal className="size-3.5" />
              </button>
            )}
            <button
              className="hover:bg-primary/20 rounded-full p-0.5"
              aria-label="Disconnect"
              onClick={() => void disconnectPane(paneId)}
            >
              <CircleX className="size-3.5" />
            </button>
          </span>
        )}
        {!terminalView && (
          <Breadcrumbs
            paneId={paneId}
            cwd={pane.cwd}
            backend={pane.backend}
          />
        )}
        {pane.loading && (
          <span className="border-muted-foreground/40 border-t-foreground size-3 shrink-0 animate-spin rounded-full border" />
        )}
      </div>

      {!terminalView && (
        <div className="grid grid-cols-1 gap-4 border-b px-3 py-1 @min-[240px]:grid-cols-[minmax(0,1fr)_4rem] @min-[440px]:grid-cols-[minmax(0,1fr)_4rem_10.5rem]">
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
              <>
                <span className="border-muted-foreground/40 border-t-foreground size-5 animate-spin rounded-full border-2" />
                <p className="text-muted-foreground text-sm">
                  {pane.backend.status === "connecting" ? "Connecting…" : "Reconnecting…"}
                </p>
              </>
            )}
          </div>
        )}
      </div>

      {pane.backend.kind === "sftp" && pane.terminalId && (
        <div className={cn("relative flex min-h-0 flex-1 flex-col", !terminalView && "hidden")}>
          <TerminalView
            paneId={paneId}
            terminalId={pane.terminalId}
            sessionId={pane.backend.sessionId}
            visible={terminalView}
          />
        </div>
      )}

      <div className="text-muted-foreground border-t px-3 py-1 text-center text-[11px]">{statusLine}</div>
    </section>
  );
}
