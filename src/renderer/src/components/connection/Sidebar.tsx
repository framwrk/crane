import {
  CircleArrowDown,
  Dock,
  File,
  Film,
  HardDrive,
  Home,
  Image,
  LoaderCircle,
  Music,
  Plug,
  Server,
  Usb,
  X,
} from "lucide-react";
import { ejectVolume, localPaneId, openLocal, openQuickConnect, setEditingFavorite, useAppState } from "@/store/pane.store";
import { favoriteContextMenu, reorderFavorites, requestFavoriteConnection } from "@/store/favorite.store";
import { useRef, useState } from "react";
import type { Favorite } from "@shared/favorite/favorite.types";
import { LABEL_COLOR_CLASSES } from "@shared/favorite/favorite.constants";
import type { VolumeInfo } from "@shared/fs/fs.types";
import { cancelConnection } from "@/store/sftp.store";
import { cn } from "@/lib/utils";
import { displayParts } from "@shared/keybindings/keybinding.utils";
import { useKeybindings } from "@/store/keybinding.store";

function SectionTitle({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <h2 className="text-muted-foreground px-2 pb-1 text-[11px] font-medium tracking-[0.01em]">{children}</h2>;
}

function SidebarItem({
  icon: Icon,
  label,
  path,
  currentPath,
  disabled = false,
  onContextMenu,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  path: string;
  currentPath: string;
  disabled?: boolean;
  onContextMenu?: (event: React.MouseEvent) => void;
}): React.JSX.Element {
  const isCurrent = currentPath === path;

  return (
    <button
      type="button"
      disabled={disabled}
      aria-current={isCurrent ? "location" : undefined}
      className={cn(
        "group flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] outline-none",
        "text-sidebar-foreground/85 hover:bg-sidebar-accent/70 hover:text-sidebar-foreground",
        "focus-visible:ring-primary/55 focus-visible:ring-2 focus-visible:ring-inset",
        "transition-[background-color,color,box-shadow] duration-[140ms] disabled:pointer-events-none disabled:opacity-40",
        isCurrent && "bg-sidebar-accent text-sidebar-accent-foreground shadow-[inset_0_0_0_1px_var(--sidebar-border)]",
      )}
      onClick={() => openLocal(path)}
      onContextMenu={onContextMenu}
    >
      <Icon
        className={cn(
          "text-muted-foreground group-hover:text-sidebar-foreground size-4 shrink-0 transition-colors duration-[140ms]",
          isCurrent && "text-primary group-hover:text-primary",
        )}
      />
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

async function volumeContextMenu(volume: VolumeInfo): Promise<void> {
  const choice = await window.crane.ui.contextMenu([{ id: "eject", label: "Eject" }]);
  if (choice === "eject") await ejectVolume(volume);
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
  disabled,
}: {
  favorite: Favorite;
  onDragStart: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: () => void;
  onDragEnd: () => void;
  dragTarget: boolean;
  connecting: boolean;
  disabled: boolean;
}): React.JSX.Element {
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
        "group relative flex h-8 w-full cursor-default items-center gap-2 rounded-[6px] px-2 text-left text-[13px] outline-none",
        "text-sidebar-foreground/85 hover:bg-sidebar-accent/70 hover:text-sidebar-foreground",
        "focus-visible:ring-primary/55 focus-visible:ring-2 focus-visible:ring-inset",
        "transition-[background-color,color,box-shadow] duration-[140ms]",
        dragTarget && "crane-sidebar-drop-target",
        connecting && "bg-sidebar-accent/60",
        disabled && !connecting && "cursor-not-allowed",
        disabled && !connecting && "opacity-55",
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
          ? `Connecting to ${favorite.name}… Click to cancel`
          : disabled
            ? "A connection is already opening"
            : favoriteTooltip(favorite)
      }
    >
      {connecting ? (
        <>
          <LoaderCircle
            aria-hidden="true"
            className="text-primary size-4 shrink-0 animate-spin group-hover:hidden"
          />
          <X
            aria-hidden="true"
            className="text-sidebar-foreground hidden size-4 shrink-0 group-hover:block"
          />
        </>
      ) : (
        <Server className="text-muted-foreground group-hover:text-sidebar-foreground size-4 shrink-0 transition-colors duration-[140ms]" />
      )}
      <span className="truncate">{favorite.name}</span>
      {favorite.colorLabel !== "none" && (
        <span
          aria-hidden="true"
          className={cn(
            "ml-auto size-2.5 shrink-0 rounded-full shadow-[inset_0_0_0_1px_rgba(0,0,0,0.18)]",
            LABEL_COLOR_CLASSES[favorite.colorLabel],
          )}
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
  const localId = localPaneId();
  const common = {
    currentPath: localId ? app.panes[localId].cwd : "",
    disabled: localId === null && app.panes.right.backend.kind === "sftp",
  };
  const kf = app.knownFolders;
  const dragIndex = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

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
      className="crane-sidebar m-2 flex w-64 shrink-0 flex-col overflow-hidden rounded-[14px] pt-9"
    >
      <nav
        className="crane-sidebar-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-2"
        onKeyDown={(e) => {
          if (e.key !== "Tab" || e.target === e.currentTarget) return;
          e.preventDefault();
          e.stopPropagation();
          cycleSidebarFocus(e.currentTarget, e.shiftKey);
        }}
      >
        <button
          type="button"
          disabled={connecting !== null}
          className={cn(
            "group text-sidebar-foreground flex h-8 w-full items-center gap-2 rounded-full px-2.5 text-left text-[13px] outline-none",
            "bg-background/30 hover:bg-background/45 focus-visible:ring-primary/55 focus-visible:ring-2 focus-visible:ring-inset",
            "transition-[background-color,box-shadow] duration-[140ms]",
            "disabled:hover:bg-background/30 disabled:cursor-not-allowed disabled:opacity-50",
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
          <Plug className="text-muted-foreground group-hover:text-sidebar-foreground size-4 shrink-0 transition-colors duration-[140ms]" />
          <span className="truncate font-medium">Connect to Server</span>
          {connectHint && (
            <kbd
              aria-hidden="true"
              className="text-muted-foreground/75 ml-auto font-mono text-[10px] leading-none"
            >
              {connectHint}
            </kbd>
          )}
        </button>

        <section aria-labelledby="sidebar-devices-title">
          <div id="sidebar-devices-title">
            <SectionTitle>Devices</SectionTitle>
          </div>
          <div className="space-y-0.5">
            {app.volumes.map((v) => (
              <SidebarItem
                key={v.path}
                icon={v.isRoot ? HardDrive : Usb}
                label={v.name}
                path={v.path}
                {...common}
                onContextMenu={
                  v.isRoot
                    ? undefined
                    : (e) => {
                        e.preventDefault();
                        void volumeContextMenu(v);
                      }
                }
              />
            ))}
          </div>
        </section>

        {kf && (
          <section aria-labelledby="sidebar-folders-title">
            <div id="sidebar-folders-title">
              <SectionTitle>Folders</SectionTitle>
            </div>
            <div className="space-y-0.5">
              <SidebarItem
                icon={Home}
                label="Home"
                path={kf.home}
                {...common}
              />
              <SidebarItem
                icon={Dock}
                label="Desktop"
                path={kf.desktop}
                {...common}
              />
              <SidebarItem
                icon={File}
                label="Documents"
                path={kf.documents}
                {...common}
              />
              <SidebarItem
                icon={CircleArrowDown}
                label="Downloads"
                path={kf.downloads}
                {...common}
              />
              <SidebarItem
                icon={Film}
                label="Movies"
                path={kf.movies}
                {...common}
              />
              <SidebarItem
                icon={Music}
                label="Music"
                path={kf.music}
                {...common}
              />
              <SidebarItem
                icon={Image}
                label="Pictures"
                path={kf.pictures}
                {...common}
              />
            </div>
          </section>
        )}

        {app.favorites.length > 0 && (
          <section
            aria-labelledby="sidebar-favorites-title"
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropIndex(null);
            }}
          >
            <div id="sidebar-favorites-title">
              <SectionTitle>Favorites</SectionTitle>
            </div>
            <div className="space-y-0.5">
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
                  disabled={connecting !== null}
                />
              ))}
            </div>
          </section>
        )}
      </nav>
    </aside>
  );
}
