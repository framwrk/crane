import {
  ArrowUpDown,
  CircleArrowDown,
  Database,
  Dock,
  File,
  Film,
  FolderTree,
  Globe,
  HardDrive,
  Home,
  Image,
  Music,
  Plug,
  Plus,
  Server,
  Usb,
  X,
} from "lucide-react";
import { canOpenLocalPane, localPaneCount, sidebarHighlightPane } from "@/lib/local-pane.utils";
import { ejectVolume, openQuickConnect, setAddingFavorite, setEditingFavorite, useAppState } from "@/store/pane.store";
import { favoriteContextMenu, reorderFavorites, requestFavoriteConnection } from "@/store/favorite.store";
import { openNewLocalPane, openSidebarLocation } from "@/store/local-pane.store";
import { useRef, useState } from "react";
import type { ConnectionProtocol } from "@shared/sftp/sftp.types";
import type { ContextMenuItem } from "@shared/ipc/ipc.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { LABEL_COLOR_CLASSES } from "@shared/favorite/favorite.constants";
import { SidebarFooter } from "./SidebarFooter";
import type { VolumeInfo } from "@shared/fs/fs.types";
import { cancelConnection } from "@/store/sftp.store";
import { cn } from "@/lib/utils";
import { displayParts } from "@shared/keybindings/keybinding.utils";
import { useKeybindings } from "@/store/keybinding.store";

const PROTOCOL_ICONS: Record<ConnectionProtocol, React.ComponentType<{ className?: string }>> = {
  sftp: Server,
  scp: Server,
  smb: FolderTree,
  s3: Database,
  webdav: Globe,
  webdavs: Globe,
  ftp: ArrowUpDown,
  ftps: ArrowUpDown,
  "ftps-implicit": ArrowUpDown,
};

const ROW_CLASSES =
  "group flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] outline-none transition-colors duration-[120ms]";
const FOCUS_CLASSES = "focus-visible:ring-ring/55 focus-visible:ring-2 focus-visible:ring-inset";

function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="group/section mb-1 flex h-4 items-center px-2">
      <h2 className="text-muted-foreground flex-1 text-[11px] font-semibold">{children}</h2>
      {action}
    </div>
  );
}

function SidebarItem({
  icon: Icon,
  label,
  path,
  currentPath,
  onOpen,
  onContextMenu,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  path: string;
  currentPath: string;
  onOpen: () => void;
  onContextMenu?: (event: React.MouseEvent) => void;
}): React.JSX.Element {
  const isCurrent = currentPath === path;

  return (
    <button
      type="button"
      aria-current={isCurrent ? "location" : undefined}
      className={cn(
        ROW_CLASSES,
        FOCUS_CLASSES,
        "text-foreground hover:bg-accent",
        isCurrent && "bg-muted text-foreground font-medium",
      )}
      onClick={onOpen}
      onContextMenu={onContextMenu}
    >
      <Icon className={cn("text-muted-foreground size-4 shrink-0", isCurrent && "text-primary")} />
      <span className="truncate">{label}</span>
    </button>
  );
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

async function localContextMenu(options: {
  path: string;
  label: string;
  volume?: VolumeInfo;
  canOpenLocal: boolean;
  showOpenLocal: boolean;
}): Promise<void> {
  const items: ContextMenuItem[] = [];
  // Listed while a connection opens (greyed out, like the toolbar and File
  // item); omitted only when a second Local pane has no slot.
  if (options.showOpenLocal) items.push({ id: "open", label: "Open in New Pane", enabled: options.canOpenLocal });
  if (options.volume && !options.volume.isRoot) {
    if (items.length > 0) items.push({ type: "separator" });
    items.push({ id: "eject", label: "Eject" });
  }
  if (items.length === 0) return;
  const choice = await window.crane.ui.contextMenu(items);
  if (choice === "open") await openNewLocalPane(options.path, options.label);
  else if (choice === "eject" && options.volume) await ejectVolume(options.volume);
}

function favoriteTooltip(favorite: Favorite): string {
  if (favorite.protocol === "s3") {
    const parts = [
      "S3",
      favorite.s3Bucket ?? favorite.host,
      favorite.s3Endpoint ? endpointHost(favorite.s3Endpoint) : "AWS",
      favorite.s3Region ?? "",
    ].filter(Boolean);
    if (favorite.remotePath) parts.push(favorite.remotePath);
    if (favorite.note) parts.push(favorite.note);
    return parts.join(" — ");
  }
  const share = favorite.protocol === "smb" && favorite.smbShare ? `/${favorite.smbShare}` : "";
  return `${favorite.protocol.toUpperCase()} — ${favorite.username}@${favorite.host}:${favorite.port}${share}${favorite.note ? ` — ${favorite.note}` : ""}`;
}

function FavoriteItem({
  favorite,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  dragTarget,
  connecting,
  connected,
  disabled,
}: {
  favorite: Favorite;
  onDragStart: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: () => void;
  onDragEnd: () => void;
  dragTarget: boolean;
  connecting: boolean;
  connected: boolean;
  disabled: boolean;
}): React.JSX.Element {
  const ProtocolIcon = PROTOCOL_ICONS[favorite.protocol];

  return (
    <button
      type="button"
      draggable
      disabled={disabled && !connecting}
      aria-busy={connecting}
      aria-label={connecting ? `Cancel connecting to ${favorite.name}` : undefined}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={cn(
        ROW_CLASSES,
        FOCUS_CLASSES,
        "text-foreground hover:bg-accent relative cursor-default",
        dragTarget && "crane-sidebar-drop-target",
        connecting && "bg-muted",
        connected && "font-medium",
        disabled && !connecting && "cursor-not-allowed opacity-55",
      )}
      onClick={() => (connecting ? cancelConnection() : void requestFavoriteConnection(favorite.id))}
      onContextMenu={(e) => {
        e.preventDefault();
        void favoriteContextMenu(favorite).then((action) => {
          if (action === "edit") setEditingFavorite(favorite);
        });
      }}
      title={
        connecting
          ? `Cancel connecting to ${favorite.name}`
          : disabled
            ? "A connection is already opening"
            : favoriteTooltip(favorite)
      }
    >
      {connecting ? (
        <span className="text-primary flex size-4 shrink-0 items-center justify-center font-mono text-[13px] leading-none group-hover:hidden">
          ···
        </span>
      ) : (
        <ProtocolIcon className="text-muted-foreground size-4 shrink-0" />
      )}
      {connecting && <X className="text-foreground hidden size-4 shrink-0 group-hover:block" />}
      <span className="truncate">{favorite.name}</span>
      {connected && (
        <span
          aria-hidden="true"
          className="ml-auto size-1.5 shrink-0 rounded-full bg-[var(--success,#30D158)]"
        />
      )}
      {favorite.colorLabel !== "none" && (
        <span
          aria-hidden="true"
          className={cn(
            "size-2 shrink-0 rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.25)]",
            !connected && "ml-auto",
            LABEL_COLOR_CLASSES[favorite.colorLabel],
          )}
          style={favorite.colorLabel === "custom" ? { backgroundColor: favorite.customColor } : undefined}
        />
      )}
    </button>
  );
}

export function Sidebar(): React.JSX.Element {
  const app = useAppState();
  const bindings = useKeybindings();
  const connecting = app.connecting;
  const connectKey = bindings.effective["panels.connect"];
  const connectHint = connectKey ? displayParts(connectKey).join("") : null;
  const layout = { panes: app.panes, active: app.active, connecting: app.connecting !== null };
  const highlight = sidebarHighlightPane(layout);
  const currentPath = highlight ? app.panes[highlight].cwd : "";
  const canOpenLocal = canOpenLocalPane(layout);
  const showOpenLocal = localPaneCount(app.panes) < 2;
  const openLocation = (path: string, label: string): void => void openSidebarLocation(path, label);
  const locationMenu = (path: string, label: string, volume?: VolumeInfo) => (event: React.MouseEvent) => {
    event.preventDefault();
    void localContextMenu({ path, label, volume, canOpenLocal, showOpenLocal });
  };
  const kf = app.knownFolders;
  const dragIndex = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  function isFavoriteConnected(favorite: Favorite): boolean {
    return (["left", "right"] as const).some((id) => {
      const backend = app.panes[id].backend;
      return backend.kind === "sftp" && backend.status === "connected" && backend.favoriteId === favorite.id;
    });
  }

  function cycleSidebarFocus(nav: HTMLElement, back: boolean): void {
    const items = Array.from(nav.querySelectorAll<HTMLElement>("button:not([disabled])"));
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = back ? items[(index <= 0 ? items.length : index) - 1] : items[(index + 1) % items.length];
    next.focus();
  }

  function commitDrop(target: number): void {
    const from = dragIndex.current;
    dragIndex.current = null;
    setDropIndex(null);
    if (from == null || from === target) return;
    const ids = app.favorites.map((f) => f.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(target > from ? target - 1 : target, 0, moved);
    void reorderFavorites(ids);
  }

  return (
    <aside
      aria-label="Locations and connections"
      className="crane-sidebar m-2 flex w-60 shrink-0 flex-col overflow-hidden rounded-[14px]"
      onKeyDown={(e) => {
        if (e.key !== "Tab" || e.target === e.currentTarget) return;
        e.preventDefault();
        e.stopPropagation();
        cycleSidebarFocus(e.currentTarget, e.shiftKey);
      }}
    >
      <div className="h-11 shrink-0 [-webkit-app-region:drag]" />
      <nav className="crane-sidebar-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2.5 pb-2.5">
        <button
          type="button"
          disabled={connecting !== null}
          className={cn(
            "text-foreground flex h-7 w-full items-center gap-2 rounded-[8px] px-2 text-left text-[13px] font-medium outline-none",
            "bg-[var(--fill)] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] hover:bg-[var(--fill-pressed)]",
            FOCUS_CLASSES,
            "transition-colors duration-[120ms] disabled:cursor-not-allowed disabled:opacity-50",
          )}
          onClick={() => openQuickConnect()}
          title={
            connecting
              ? "A connection is already opening"
              : connectHint
                ? `Connect to Server (${connectHint})`
                : "Connect to Server"
          }
        >
          <Plug className="text-muted-foreground size-4 shrink-0" />
          <span className="truncate">Connect to Server</span>
          {connectHint && (
            <kbd
              aria-hidden="true"
              className="text-muted-foreground/70 ml-auto text-[11px] leading-none"
            >
              {connectHint}
            </kbd>
          )}
        </button>

        <section aria-labelledby="sidebar-devices-title">
          <div id="sidebar-devices-title">
            <SectionTitle>Devices</SectionTitle>
          </div>
          <div className="flex flex-col gap-px">
            {app.volumes.map((v) => (
              <SidebarItem
                key={v.path}
                icon={v.isRoot ? HardDrive : Usb}
                label={v.name}
                path={v.path}
                currentPath={currentPath}
                onOpen={() => openLocation(v.path, v.name)}
                onContextMenu={locationMenu(v.path, v.name, v)}
              />
            ))}
          </div>
        </section>

        {kf && (
          <section aria-labelledby="sidebar-folders-title">
            <div id="sidebar-folders-title">
              <SectionTitle>Folders</SectionTitle>
            </div>
            <div className="flex flex-col gap-px">
              <SidebarItem
                icon={Home}
                label="Home"
                path={kf.home}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.home, "Home")}
                onContextMenu={locationMenu(kf.home, "Home")}
              />
              <SidebarItem
                icon={Dock}
                label="Desktop"
                path={kf.desktop}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.desktop, "Desktop")}
                onContextMenu={locationMenu(kf.desktop, "Desktop")}
              />
              <SidebarItem
                icon={File}
                label="Documents"
                path={kf.documents}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.documents, "Documents")}
                onContextMenu={locationMenu(kf.documents, "Documents")}
              />
              <SidebarItem
                icon={CircleArrowDown}
                label="Downloads"
                path={kf.downloads}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.downloads, "Downloads")}
                onContextMenu={locationMenu(kf.downloads, "Downloads")}
              />
              <SidebarItem
                icon={Film}
                label="Movies"
                path={kf.movies}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.movies, "Movies")}
                onContextMenu={locationMenu(kf.movies, "Movies")}
              />
              <SidebarItem
                icon={Music}
                label="Music"
                path={kf.music}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.music, "Music")}
                onContextMenu={locationMenu(kf.music, "Music")}
              />
              <SidebarItem
                icon={Image}
                label="Pictures"
                path={kf.pictures}
                currentPath={currentPath}
                onOpen={() => openLocation(kf.pictures, "Pictures")}
                onContextMenu={locationMenu(kf.pictures, "Pictures")}
              />
            </div>
          </section>
        )}

        <section
          aria-labelledby="sidebar-favorites-title"
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropIndex(null);
          }}
        >
          <div id="sidebar-favorites-title">
            <SectionTitle
              action={
                app.favorites.length > 0 ? (
                  <button
                    type="button"
                    aria-label="Add Favorite…"
                    title="Add Favorite…"
                    onClick={() => setAddingFavorite(true)}
                    className={cn(
                      "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/55 grid size-[22px] place-items-center rounded-[5px] opacity-0 transition-opacity duration-[120ms] outline-none group-hover/section:opacity-100 focus-visible:opacity-100 focus-visible:ring-2",
                    )}
                  >
                    <Plus className="size-3.5" />
                  </button>
                ) : undefined
              }
            >
              Favorites
            </SectionTitle>
          </div>
          {app.favorites.length === 0 ? (
            <div className="text-muted-foreground flex h-7 items-center gap-1 px-2 text-[13px]">
              <span className="truncate">No favorites yet</span>
              <button
                type="button"
                aria-label="Add Favorite…"
                className="text-primary focus-visible:ring-ring/55 shrink-0 rounded-[5px] px-0.5 outline-none hover:underline focus-visible:ring-2"
                onClick={() => setAddingFavorite(true)}
              >
                Add…
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-px">
              {app.favorites.map((favorite, i) => (
                <FavoriteItem
                  key={favorite.id}
                  favorite={favorite}
                  onDragStart={() => (dragIndex.current = i)}
                  onDragOver={(e) => {
                    if (dragIndex.current != null) {
                      e.preventDefault();
                      setDropIndex(i);
                    }
                  }}
                  onDrop={() => commitDrop(i)}
                  onDragEnd={() => {
                    dragIndex.current = null;
                    setDropIndex(null);
                  }}
                  dragTarget={dropIndex === i}
                  connecting={connecting?.favoriteId === favorite.id}
                  connected={isFavoriteConnected(favorite)}
                  disabled={connecting !== null}
                />
              ))}
            </div>
          )}
        </section>
      </nav>
      <SidebarFooter />
    </aside>
  );
}
