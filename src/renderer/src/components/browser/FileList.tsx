import { CornerUpRight, File as FileIcon, Folder } from "lucide-react";
import { type FocusPoint, resolveFocus } from "@/lib/live-refresh.utils";
import {
  type PaneId,
  type PaneState,
  clearSelection,
  extendTo,
  pushToast,
  selectOnly,
  setActive,
  toggleSelect,
} from "@/store/pane.store";
import { cancelRename, commitRename, openEntry, showBackgroundContextMenu, showRowContextMenu } from "@/store/ops.store";
import { enqueueLocalPaths, enqueuePaneCopy } from "@/store/transfer.store";
import { formatBytes, formatModified } from "@/lib/format.utils";
import { hasPrimaryModifier, isWindows, platform } from "@shared/platform/platform.utils";
import { isSizeable, useFolderSizes } from "@renderer/hooks/folder-size.hook";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Entry } from "@shared/fs/fs.types";
import { ROW_HEIGHTS } from "@shared/prefs/prefs.constants";
import { canAcceptFinderDrop } from "@/lib/drop-paths.utils";
import { cn } from "@/lib/utils";
import { isDirLike } from "@/lib/entry.utils";
import { usePreferences } from "@/store/preferences.store";
import { useVirtualizer } from "@tanstack/react-virtual";

const DND_MIME = "application/x-crane-items";

interface DragPayload {
  pane: PaneId;
  names: string[];
}

// dataTransfer.getData() is blocked during dragover, so the origin of an
// in-flight drag is tracked here to reject same-directory drops while
// hovering; drop still reads the real payload from dataTransfer.
let activeDrag: DragPayload | null = null;

function readDragPayload(e: React.DragEvent): DragPayload | null {
  try {
    const raw = e.dataTransfer.getData(DND_MIME);
    return raw ? (JSON.parse(raw) as DragPayload) : null;
  } catch {
    return null;
  }
}

function RenameInput({ paneId, entry }: { paneId: PaneId; entry: Entry }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null);
  const committed = useRef(false);

  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    const dot = entry.kind === "file" ? entry.name.lastIndexOf(".") : -1;
    input.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
  }, [entry.kind, entry.name]);

  function commit(): void {
    if (committed.current) return;
    committed.current = true;
    void commitRename(paneId, entry.name, ref.current?.value ?? entry.name);
  }

  return (
    <input
      ref={ref}
      defaultValue={entry.name}
      spellCheck={false}
      className="border-primary bg-background text-foreground font-file w-full min-w-0 rounded-sm border px-1 py-0 text-[13px] outline-none"
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        if (e.key === "Escape") {
          committed.current = true;
          cancelRename(paneId);
        }
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

interface FileListProps {
  paneId: PaneId;
  pane: PaneState;
  visible: Entry[];
  isActive: boolean;
}

export function FileList({ paneId, pane, visible, isActive }: FileListProps): React.JSX.Element {
  const { rowDensity } = usePreferences();
  const rowHeight = ROW_HEIGHTS[rowDensity];
  const scrollRef = useRef<HTMLDivElement>(null);
  const [dropTarget, setDropTarget] = useState<"pane" | string | null>(null);
  const pendingCollapse = useRef<string | null>(null);

  function onRowDragStart(e: React.DragEvent, entry: Entry): void {
    pendingCollapse.current = null;
    const visibleNames = new Set(visible.map((v) => v.name));
    const names = pane.selected.has(entry.name) ? [...pane.selected].filter((n) => visibleNames.has(n)) : [entry.name];
    if (!pane.selected.has(entry.name)) selectOnly(paneId, entry.name);
    activeDrag = { pane: paneId, names };
    e.dataTransfer.setData(DND_MIME, JSON.stringify({ pane: paneId, names } satisfies DragPayload));
    e.dataTransfer.effectAllowed = "copy";
  }

  function isDroppableDir(entry: Entry): boolean {
    return isDirLike(entry) && !(activeDrag?.pane === paneId && activeDrag.names.includes(entry.name));
  }

  function acceptDrop(e: React.DragEvent): boolean {
    const types = [...e.dataTransfer.types];
    const finder = types.includes("Files");
    if (!types.includes(DND_MIME) && !finder) return false;
    if (finder && !canAcceptFinderDrop(pane)) {
      // Not cancelling the event makes the OS show the not-allowed cursor.
      e.dataTransfer.dropEffect = "none";
      return false;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    return true;
  }

  function onDrop(e: React.DragEvent, destDir?: string, destName?: string): void {
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    activeDrag = null;
    const payload = readDragPayload(e);
    if (payload) {
      if (payload.pane === paneId && destDir === undefined) return;
      if (payload.pane === paneId && destName !== undefined && payload.names.includes(destName)) return;
      void enqueuePaneCopy(payload.pane, paneId, payload.names, destDir);
      return;
    }
    // A refused Finder drop stays silent: no toast, no job.
    if (!canAcceptFinderDrop(pane)) return;
    const paths = [...e.dataTransfer.files]
      .map((file) => window.crane.transfer.pathForFile(file))
      .filter((path) => path.length > 0);
    if (paths.length === 0) {
      pushToast(`Only files and folders from ${platform.fileManager} can be dropped here`, "info");
      return;
    }
    void enqueueLocalPaths(paneId, paths, destDir);
  }

  // TanStack Virtual returns methods that read live scroll state, so the React
  // Compiler refuses to memoize this component. That is the behaviour we want
  // here -- the rows must re-render on scroll -- so silence the advisory.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 12,
  });

  // estimateSize reads the latest density, but mounted rows keep their old
  // measurement until the virtualizer remeasures.
  useEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const folderSizes = useFolderSizes(
    virtualItems
      .map((row) => visible[row.index])
      .filter(isSizeable)
      .map((entry) => entry.path),
    pane.backend,
  );

  const focusedIndex = useMemo(() => visible.findIndex((e) => e.name === pane.focused), [visible, pane.focused]);
  const lastFocus = useRef<FocusPoint | null>(null);

  useEffect(() => {
    const next = { cwd: pane.cwd, focused: pane.focused, index: focusedIndex };
    // A move/undo focuses the new name before the listing contains its row.
    // Keep the focus pending only while that listing is loading; once it
    // completes without the row, retire it so a later file of the same name
    // does not scroll the view. A live refresh can also insert a row above the
    // cursor and shift its index; that is not a cursor move, so it must not
    // scroll the list.
    const step = resolveFocus(lastFocus.current, next, pane.loading);
    if (step.pending) return;
    lastFocus.current = step.point;
    if (step.scroll) virtualizer.scrollToIndex(focusedIndex);
  }, [focusedIndex, pane.cwd, pane.focused, pane.loading, virtualizer]);

  // The container, not the row divs, holds DOM focus while the keyboard cursor
  // moves: dialog dismissal then restores here (Base UI returnFocus), and Tab
  // from it swaps panes. Gated on the cursor actually changing so pane
  // activation or remounts never steal focus from a clicked button.
  const lastCursor = useRef<string | null>(null);
  useEffect(() => {
    const changed = pane.focused !== lastCursor.current;
    lastCursor.current = pane.focused;
    if (changed && isActive && pane.focused && !pane.renaming) scrollRef.current?.focus({ preventScroll: true });
  }, [pane.focused, pane.renaming, isActive]);

  function onRowMouseDown(e: React.MouseEvent, entry: Entry): void {
    setActive(paneId);
    // Right-click opens the context menu against the existing selection, so it
    // must not replace that selection with the clicked row. Ctrl-click is the
    // same gesture on macOS and arrives as a left-button press.
    if (e.button !== 0 || (!isWindows && e.ctrlKey)) return;
    if (hasPrimaryModifier(e)) {
      pendingCollapse.current = null;
      toggleSelect(paneId, entry.name);
    } else if (e.shiftKey) {
      pendingCollapse.current = null;
      extendTo(paneId, entry.name, visible);
    } else if (!pane.selected.has(entry.name)) {
      pendingCollapse.current = null;
      selectOnly(paneId, entry.name);
    } else {
      pendingCollapse.current = entry.name;
    }
  }

  function onRowClick(e: React.MouseEvent, entry: Entry): void {
    if (e.button !== 0 || e.ctrlKey || pendingCollapse.current !== entry.name) return;
    pendingCollapse.current = null;
    selectOnly(paneId, entry.name);
  }

  function onRowDoubleClick(entry: Entry): void {
    openEntry(paneId, entry);
  }

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto outline-none"
      tabIndex={0}
      role="grid"
      aria-label={`${pane.backend.kind === "local" ? "Local" : "Remote"} files`}
      aria-multiselectable
      aria-rowcount={visible.length}
      // Grid pattern with the container holding DOM focus: the active row is
      // exposed through aria-activedescendant instead of roving tabindex, so
      // virtualization can mount and unmount rows freely around the cursor.
      aria-activedescendant={focusedIndex >= 0 ? `crane-${paneId}-row-${focusedIndex}` : undefined}
      // The pane holds DOM focus while rows are navigated: dialog dismissal
      // then restores here (Base UI returnFocus), and Tab from it swaps panes.
      onMouseDown={(e) => {
        if (e.target === scrollRef.current || e.target === e.currentTarget) {
          setActive(paneId);
          scrollRef.current?.focus({ preventScroll: true });
          clearSelection(paneId);
        }
      }}
      onContextMenu={(e) => {
        if (e.target === scrollRef.current || e.target === e.currentTarget) {
          e.preventDefault();
          setActive(paneId);
          void showBackgroundContextMenu(paneId);
        }
      }}
      onDragOver={(e) => {
        if (acceptDrop(e)) setDropTarget("pane");
      }}
      onDragLeave={(e) => {
        // relatedTarget is null when the drag is aborted (Escape), and inside
        // the pane when the pointer merely moved between children.
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget(null);
      }}
      onDragEnd={(e) => {
        // Bubbled from the source row: fires whenever the drag ends without a
        // drop, so it is the backstop for any highlight dragleave missed.
        setDropTarget(null);
        activeDrag = null;
        if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      }}
      onDrop={(e) => onDrop(e)}
      data-drop-active={dropTarget === "pane" || undefined}
      style={dropTarget === "pane" ? { boxShadow: "inset 0 0 0 2px var(--primary)" } : undefined}
    >
      <div
        className={cn("relative w-full", visible.length === 0 && "pointer-events-none h-full")}
        style={visible.length === 0 ? undefined : { height: virtualizer.getTotalSize() }}
      >
        {!pane.loading && pane.cwd && visible.length === 0 && (
          <div className="text-muted-foreground absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-sm">
            Empty folder
          </div>
        )}
        {virtualItems.map((row) => {
          const entry = visible[row.index];
          const selected = pane.selected.has(entry.name);
          const dirLike = isDirLike(entry);
          return (
            <div
              key={entry.name}
              id={`crane-${paneId}-row-${row.index}`}
              role="row"
              aria-rowindex={row.index + 1}
              aria-selected={selected}
              className={cn(
                "font-file absolute left-1.5 grid w-[calc(100%-0.75rem)] grid-cols-1 items-center gap-4 rounded-[5px] px-1.5 text-[13px] outline-none @min-[240px]:grid-cols-[minmax(0,1fr)_4rem] @min-[440px]:grid-cols-[minmax(0,1fr)_4rem_10.5rem]",
                selected && (isActive ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"),
              )}
              style={{
                height: rowHeight,
                transform: `translateY(${row.start}px)`,
                ...(dropTarget === entry.name ? { boxShadow: "inset 0 0 0 2px var(--primary)" } : {}),
              }}
              draggable
              onDragStart={(e) => onRowDragStart(e, entry)}
              onDragOver={(e) => {
                if (isDroppableDir(entry) && acceptDrop(e)) {
                  e.stopPropagation();
                  setDropTarget(entry.name);
                }
              }}
              onDragLeave={() => {
                if (dropTarget === entry.name) setDropTarget(null);
              }}
              onDrop={(e) => {
                if (isDroppableDir(entry)) onDrop(e, entry.path, entry.name);
              }}
              onMouseDown={(e) => onRowMouseDown(e, entry)}
              onClick={(e) => onRowClick(e, entry)}
              onDoubleClick={() => onRowDoubleClick(entry)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setActive(paneId);
                void showRowContextMenu(paneId, entry);
              }}
            >
              <span
                role="gridcell"
                className="flex min-w-0 items-center gap-2"
              >
                {dirLike ? (
                  <Folder
                    data-folder-icon=""
                    className={cn(
                      "size-4 shrink-0",
                      selected && isActive ? "text-primary-foreground" : "text-[var(--accent-icon)] opacity-90",
                    )}
                    fill="currentColor"
                    strokeWidth={0}
                  />
                ) : (
                  <FileIcon
                    data-file-icon=""
                    className={cn(
                      "size-4 shrink-0",
                      selected && isActive ? "text-primary-foreground" : "text-muted-foreground",
                    )}
                  />
                )}
                {pane.renaming === entry.name ? (
                  <RenameInput
                    paneId={paneId}
                    entry={entry}
                  />
                ) : (
                  <span className="truncate">{entry.name}</span>
                )}
                {entry.kind === "symlink" && <CornerUpRight className="size-3 shrink-0 opacity-60" />}
              </span>
              <span
                role="gridcell"
                data-row-meta=""
                className={cn(
                  "hidden text-right text-[12px] tabular-nums @min-[240px]:block",
                  !selected && "text-muted-foreground",
                  selected && isActive && "text-primary-foreground/80",
                )}
              >
                {dirLike
                  ? folderSizes.has(entry.path)
                    ? formatBytes(folderSizes.get(entry.path)!)
                    : "--"
                  : formatBytes(entry.size)}
              </span>
              <span
                role="gridcell"
                data-row-meta=""
                className={cn(
                  "hidden truncate text-right text-[12px] tabular-nums @min-[440px]:block",
                  !selected && "text-muted-foreground",
                  selected && isActive && "text-primary-foreground/80",
                )}
              >
                {formatModified(entry.mtimeMs)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
