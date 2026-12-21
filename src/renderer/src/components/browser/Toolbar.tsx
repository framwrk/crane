import { ArrowLeft, ArrowRight, Columns2, FolderPlus, Info, RotateCw, Trash2 } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { goBack, goForward, isUsable, pathLib, refresh, setInspectorOpen, useAppState } from "@/store/pane.store";
import { newFolder, trashSelection } from "@/store/ops.store";
import { AgentIndicator } from "@/components/agent/AgentIndicator";
import type { CommandId } from "@shared/keybindings/keybinding.types";
import type { VolumeInfo } from "@shared/fs/fs.types";
import { cn } from "@/lib/utils";
import { displayParts } from "@shared/keybindings/keybinding.utils";
import { openNewLocalPane } from "@/store/local-pane.store";
import { showOpenLocalPaneButton } from "@/lib/local-pane.utils";
import { trashButtonLabel } from "@/lib/toolbar.utils";
import { useKeybindings } from "@/store/keybinding.store";

function volumeNameFor(cwd: string, volumes: VolumeInfo[]): string {
  const match = volumes
    .filter((v) => v.path === "/" || cwd === v.path || cwd.startsWith(`${v.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return match?.name ?? "Macintosh HD";
}

function ToolButton({
  icon: Icon,
  label,
  shortcut,
  onClick,
  disabled,
  wide = false,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
  wide?: boolean;
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "text-muted-foreground grid h-6 place-items-center rounded-full transition-colors duration-[120ms] outline-none",
          "hover:bg-accent hover:text-foreground focus-visible:ring-ring/55 focus-visible:ring-2",
          "disabled:text-muted-foreground/40 disabled:pointer-events-none",
          "[-webkit-app-region:no-drag]",
          wide ? "w-8" : "w-7",
        )}
      >
        <Icon className="size-4" />
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        className="flex items-center gap-2"
      >
        {label}
        {shortcut && <kbd className="text-muted-foreground text-[11px] tracking-[0.04em]">{shortcut}</kbd>}
      </TooltipContent>
    </Tooltip>
  );
}

function SingleButton({
  icon,
  label,
  shortcut,
  onClick,
  disabled,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
}): React.JSX.Element {
  const Icon = icon;
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "text-muted-foreground hover:text-foreground focus-visible:ring-ring/55 grid size-7 place-items-center rounded-full bg-[var(--fill)] shadow-[inset_0_0_0_0.5px_var(--hairline)] transition-colors duration-[120ms] outline-none hover:bg-[var(--fill-pressed)] focus-visible:ring-2",
          "disabled:text-muted-foreground/40 disabled:pointer-events-none",
          "[-webkit-app-region:no-drag]",
        )}
      >
        <Icon className="size-4" />
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        className="flex items-center gap-2"
      >
        {label}
        {shortcut && <kbd className="text-muted-foreground text-[11px] tracking-[0.04em]">{shortcut}</kbd>}
      </TooltipContent>
    </Tooltip>
  );
}

export function Toolbar(): React.JSX.Element {
  const app = useAppState();
  const bindings = useKeybindings();
  const pane = app.panes[app.active];
  const terminalView = pane.view === "terminal";
  const inspectorKey = bindings.effective["panels.toggleInspector"];
  const inspectorLabel = inspectorKey ? `Get Info (${displayParts(inspectorKey).join("")})` : "Get Info";
  const key = (id: CommandId): string | undefined => {
    const binding = bindings.effective[id];
    return binding ? displayParts(binding).join("") : undefined;
  };

  const volumeName = volumeNameFor(pane.cwd, app.volumes);
  const folderTitle = terminalView
    ? "Terminal"
    : pane.cwd === "/" || pane.cwd === ""
      ? pane.backend.kind === "sftp"
        ? "/"
        : volumeName
      : pathLib(pane.backend).basename(pane.cwd);
  const context = terminalView
    ? pane.backend.kind === "sftp"
      ? `${pane.backend.username}@${pane.backend.host}`
      : pane.backend.kind === "local"
        ? "This Mac"
        : ""
    : pane.backend.kind === "sftp"
      ? pane.backend.s3
        ? `${pane.backend.s3.bucket}${pane.backend.s3.endpoint ? ` — ${pane.backend.s3.endpoint}` : ""}`
        : `${pane.backend.host}${pane.backend.smbShare ? `/${pane.backend.smbShare}` : ""}`
      : volumeName;

  return (
    <header className="flex h-[52px] shrink-0 items-center gap-3 pr-3 pl-1 [-webkit-app-region:drag]">
      <div className="flex h-7 items-center rounded-full bg-[var(--fill)] p-0.5 shadow-[inset_0_0_0_0.5px_var(--hairline)] [-webkit-app-region:no-drag]">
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
      </div>
      <div
        data-toolbar-title=""
        className="[html[data-window-inactive]_&]:text-muted-foreground flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden text-[13px] leading-[18px] font-semibold whitespace-nowrap"
      >
        <span className={cn("truncate", terminalView && "shrink-0")}>{folderTitle}</span>
        {context && (
          <span className="text-muted-foreground min-w-0 truncate font-normal">
            {" — "}
            {context}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
        <AgentIndicator />
        {showOpenLocalPaneButton(app.panes) && (
          <SingleButton
            icon={Columns2}
            label="Open New Local Pane"
            shortcut={key("panels.openLocalPane")}
            onClick={() => void openNewLocalPane()}
            disabled={app.connecting !== null}
          />
        )}
        <div className="bg-accent flex h-7 items-center rounded-full p-0.5 shadow-[inset_0_0_0_0.5px_var(--border)]">
          <ToolButton
            icon={RotateCw}
            label="Refresh"
            shortcut={key("navigation.refresh")}
            onClick={() => refresh(app.active)}
            disabled={terminalView}
            wide
          />
          <ToolButton
            icon={FolderPlus}
            label="New Folder"
            shortcut={key("files.newFolder")}
            onClick={() => void newFolder(app.active)}
            disabled={!isUsable(pane)}
            wide
          />
        </div>
        <SingleButton
          icon={Trash2}
          label={trashButtonLabel(pane.backend)}
          shortcut={key("files.trash")}
          onClick={() => void trashSelection(app.active)}
          disabled={!isUsable(pane) || pane.selected.size === 0}
        />
        <SingleButton
          icon={Info}
          label={inspectorLabel}
          onClick={() => setInspectorOpen(!app.inspectorOpen)}
        />
      </div>
    </header>
  );
}
