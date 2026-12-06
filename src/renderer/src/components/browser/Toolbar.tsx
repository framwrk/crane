import { ArrowLeft, ArrowRight, FolderPlus, HardDrive, Info, RotateCw, Server, Trash2 } from "lucide-react";
import {
  goBack,
  goForward,
  isUsable,
  openQuickConnect,
  pathLib,
  refresh,
  setInspectorOpen,
  useAppState,
} from "@/store/pane.store";
import { newFolder, trashSelection } from "@/store/ops.store";
import { cn } from "@/lib/utils";
import { disconnectPane } from "@/store/sftp.store";
import { displayParts } from "@shared/keybindings/keybinding.utils";
import { useKeybindings } from "@/store/keybinding.store";

function ToolButton({
  icon: Icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
}): React.JSX.Element {
  return (
    <button
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "text-foreground/80 hover:bg-accent hover:text-accent-foreground rounded-full px-2 py-1.5 disabled:pointer-events-none disabled:opacity-35",
        "[-webkit-app-region:no-drag]",
      )}
    >
      <Icon className="size-4" />
    </button>
  );
}

function ToolButtonGroup({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className="bg-fill flex items-center gap-0 rounded-full">{children}</div>;
}

export function Toolbar(): React.JSX.Element {
  const app = useAppState();
  const bindings = useKeybindings();
  const pane = app.panes[app.active];
  const leftIsLocal = app.panes.left.backend.kind === "local";
  const connecting = app.connecting;
  const terminalView = pane.view === "terminal";
  const inspectorKey = bindings.effective["panels.toggleInspector"];
  const inspectorLabel = inspectorKey ? `Get Info (${displayParts(inspectorKey).join("")})` : "Get Info";
  const folderTitle = terminalView
    ? `Terminal — ${pane.backend.kind === "sftp" ? pane.backend.host : ""}`
    : pane.cwd === "/"
      ? pane.backend.kind === "sftp"
        ? pane.backend.host
        : "Macintosh HD"
      : pathLib(pane.backend).basename(pane.cwd || "");

  return (
    <header className="flex h-11 shrink-0 items-center gap-4 px-2 [-webkit-app-region:drag]">
      <ToolButtonGroup>
        <ToolButton
          icon={ArrowLeft}
          label="Back"
          onClick={() => goBack(app.active)}
          disabled={terminalView || pane.historyIndex <= 0}
        />
        <ToolButton
          icon={ArrowRight}
          label="Forward"
          onClick={() => goForward(app.active)}
          disabled={terminalView || pane.historyIndex >= pane.history.length - 1}
        />
      </ToolButtonGroup>
      <div
        data-toolbar-title=""
        className="flex-1 truncate text-[13px] font-semibold"
      >
        {folderTitle}
      </div>
      <ToolButtonGroup>
        <ToolButton
          icon={leftIsLocal ? Server : HardDrive}
          label={
            leftIsLocal
              ? connecting
                ? "A connection is already opening"
                : "Replace Local Pane with Remote…"
              : "Restore Local Pane"
          }
          onClick={() => {
            if (leftIsLocal) openQuickConnect(null, "left");
            else void disconnectPane("left");
          }}
          disabled={leftIsLocal && connecting !== null}
        />
        <ToolButton
          icon={RotateCw}
          label="Refresh"
          onClick={() => refresh(app.active)}
          disabled={terminalView}
        />
        <ToolButton
          icon={FolderPlus}
          label="New Folder"
          onClick={() => void newFolder(app.active)}
          disabled={!isUsable(pane)}
        />
        <ToolButton
          icon={Trash2}
          label="Move to Trash"
          onClick={() => void trashSelection(app.active)}
          disabled={!isUsable(pane) || pane.selected.size === 0}
        />
        <ToolButton
          icon={Info}
          label={inspectorLabel}
          onClick={() => setInspectorOpen(!app.inspectorOpen)}
        />
      </ToolButtonGroup>
    </header>
  );
}
