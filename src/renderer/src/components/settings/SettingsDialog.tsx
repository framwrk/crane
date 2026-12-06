import type { Appearance, Preferences, RowDensity, TransferPanelSide } from "@shared/prefs/prefs.types";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  Cog,
  Contrast,
  CornerDownRight,
  Database,
  FileArchive,
  FileBraces,
  FileText,
  Folder,
  FolderTree,
  Globe2,
  GripVertical,
  HardDrive,
  Info,
  Keyboard,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows3,
  Rows4,
  Search,
  Server,
  Settings2,
  Star,
  Trash2,
  XIcon,
} from "lucide-react";
import type { CommandId, KeybindingCommand } from "@shared/keybindings/keybinding.types";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { KEYBINDING_COMMANDS, KEYBINDING_GROUPS, LOCKED_KEYBINDINGS } from "@shared/keybindings/keybinding.constants";
import {
  MAX_CONCURRENCY,
  MAX_EDITOR_POLL_INTERVAL_MS,
  MAX_EDITOR_SAVE_DEBOUNCE_MS,
  MAX_EDITOR_UPLOAD_TIMEOUT_MS,
  MAX_KEEPALIVE_SECONDS,
  MAX_TRANSFER_RETRIES,
  MAX_TRANSFER_TIMEOUT_SECONDS,
  MIN_CONCURRENCY,
  MIN_EDITOR_POLL_INTERVAL_MS,
  MIN_EDITOR_SAVE_DEBOUNCE_MS,
  MIN_EDITOR_UPLOAD_TIMEOUT_MS,
  MIN_KEEPALIVE_SECONDS,
  MIN_TRANSFER_RETRIES,
  MIN_TRANSFER_TIMEOUT_SECONDS,
  PREVIEW_SIZE_OPTIONS,
  SPEED_STATS_WINDOW_OPTIONS,
} from "@shared/prefs/prefs.constants";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@renderer/components/ui/select";
import type { SortDir, SortKey } from "@shared/fs/fs.types";
import type { UpdateDownloadState, UpdateInfo } from "@shared/update/update.types";
import { displayParts, eventToKey, findConflict, validateKey } from "@shared/keybindings/keybinding.utils";
import { pushToast, setAddingFavorite, setEditingFavorite, setSettingsOpen, useAppState } from "@/store/pane.store";
import { removeFavorite, reorderFavorites, requestFavoriteConnection } from "@/store/favorite.store";
import { setKeybindingRecording, useKeybindings } from "@/store/keybinding.store";
import type { AppInfo } from "@shared/app/app.types";
import { Button } from "@renderer/components/ui/button";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { Favorite } from "@shared/favorite/favorite.types";
import { FavoriteDialog } from "@renderer/components/connection/FavoriteDialog";
import { Input } from "@renderer/components/ui/input";
import { LABEL_COLOR_CLASSES } from "@shared/favorite/favorite.constants";
import type { LucideIcon } from "lucide-react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { Switch as SettingsSwitchPrimitive } from "@base-ui/react/switch";
import appIcon from "@renderer/assets/crane-icon.png";
import { cn } from "@renderer/lib/utils";
import { formatBytes } from "@renderer/lib/format.utils";

type TabId = "general" | "appearance" | "favorites" | "transfers" | "keybindings" | "updates" | "advanced" | "about";

const TABS: { id: TabId; label: string; icon: LucideIcon }[] = [
  { id: "general", label: "General", icon: Settings2 },
  { id: "appearance", label: "Appearance", icon: Contrast },
  { id: "favorites", label: "Favorites", icon: Star },
  { id: "transfers", label: "Transfers", icon: ArrowUpDown },
  { id: "keybindings", label: "Keybindings", icon: Keyboard },
  { id: "updates", label: "Updates", icon: RefreshCw },
  { id: "advanced", label: "Advanced", icon: Cog },
  { id: "about", label: "About", icon: Info },
];

const SETTINGS_NAV_GROUPS: { heading: string | null; tabs: TabId[] }[] = [
  { heading: null, tabs: ["general", "appearance", "favorites", "transfers", "keybindings"] },
  { heading: "Maintenance", tabs: ["updates", "advanced"] },
  { heading: null, tabs: ["about"] },
];

function navRow(active: boolean): string {
  return cn(
    "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset [&>svg]:text-sidebar-icon [&>svg]:shrink-0",
    active
      ? "bg-sidebar-row-selected text-sidebar-foreground [&>svg]:text-sidebar-foreground"
      : "text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground hover:[&>svg]:text-sidebar-foreground",
  );
}

const REPO_URL = "https://github.com/framwrk/crane";
const RELEASES_URL = `${REPO_URL}/releases`;
const ISSUES_URL = `${REPO_URL}/issues`;
const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;
const AUTHOR_URL = "https://github.com/framwrk";

type UpdateCheck =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "current" }
  | { status: "available"; info: UpdateInfo }
  | { status: "failed" };

const APPEARANCES: Record<Appearance, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

const TRANSFER_PANEL_SIDES: Record<TransferPanelSide, string> = {
  left: "Bottom left",
  right: "Bottom right",
};

const ROW_DENSITIES: Record<RowDensity, string> = {
  compact: "Compact",
  comfortable: "Comfortable",
};

const SORT_OPTIONS: Record<string, string> = {
  "name:asc": "Name, A–Z",
  "name:desc": "Name, Z–A",
  "mtime:desc": "Date Modified, Newest First",
  "mtime:asc": "Date Modified, Oldest First",
  "size:asc": "Size, Smallest First",
  "size:desc": "Size, Largest First",
};

const PREVIEW_LABELS = ["256 KB", "1 MB", "4 MB", "8 MB"];
const PREVIEW_OPTIONS: Record<string, string> = Object.fromEntries(
  PREVIEW_SIZE_OPTIONS.map((bytes, index) => [String(bytes), PREVIEW_LABELS[index]]),
);

const SPEED_WINDOW_OPTIONS: Record<string, string> = Object.fromEntries(
  SPEED_STATS_WINDOW_OPTIONS.map((seconds) => [String(seconds), `Last ${seconds} seconds`]),
);

function Section({
  title,
  action,
  footnote,
  footnoteId,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  footnote?: React.ReactNode;
  footnoteId?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section className="mt-6 first:mt-1">
      <div className="mb-2 flex min-h-5 items-center justify-between pl-3">
        <h2 className="text-foreground text-[13px] leading-4 font-semibold">{title}</h2>
        {action}
      </div>
      <div className="bg-[var(--settings-card)] overflow-hidden rounded-[10px] shadow-[var(--settings-card-edge)]">
        {children}
      </div>
      {footnote && (
        <p
          id={footnoteId}
          className="text-text-secondary flex items-start gap-2 px-3 py-2 text-[12px] leading-4 text-pretty"
        >
          <Info
            className="mt-0.5 size-3 shrink-0"
            strokeWidth={1.75}
          />
          <span>{footnote}</span>
        </p>
      )}
    </section>
  );
}

function Group({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div>{children}</div>;
}

function Row({
  label,
  description,
  descriptionId,
  indent,
  separated,
  htmlFor,
  children,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  descriptionId?: string;
  indent?: boolean;
  separated?: boolean;
  htmlFor?: string;
  children?: React.ReactNode;
}): React.JSX.Element {
  const id = descriptionId ?? (htmlFor ? `${htmlFor}-desc` : undefined);
  const two = description !== undefined;
  return (
    <div
      className={cn(
        "relative flex items-center gap-4 px-3",
        two ? "min-h-[52px] py-[9px]" : "min-h-10 py-2",
        indent && "pl-8",
      )}
    >
      {separated && (
        <span
          aria-hidden="true"
          className="bg-[var(--hairline)] absolute inset-x-3 top-0 h-[0.5px]"
        />
      )}
      <div className="min-w-0 flex-1">
        {indent && (
          <CornerDownRight
            aria-hidden="true"
            className="text-text-tertiary absolute top-[15px] left-3 size-3"
            strokeWidth={1.75}
          />
        )}
        {htmlFor ? (
          <label
            htmlFor={htmlFor}
            className="text-foreground block text-[13px] leading-[18px]"
          >
            {label}
          </label>
        ) : (
          <span className="text-foreground block text-[13px] leading-[18px]">{label}</span>
        )}
        {description !== undefined && (
          <p
            id={id}
            className="text-text-secondary mt-0.5 max-w-[400px] text-[12px] leading-4 text-pretty"
          >
            {description}
          </p>
        )}
      </div>
      {children != null && <div className="flex shrink-0 items-center justify-end gap-1.5">{children}</div>}
    </div>
  );
}

function LinkRow({
  label,
  description,
  href,
  separated,
}: {
  label: string;
  description?: string;
  href: string;
  separated?: boolean;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={cn(
        "hover:bg-[var(--fill-hover)] focus-visible:ring-ring/55 relative flex min-h-10 w-full items-center gap-4 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset",
        separated && "before:bg-[var(--hairline)] before:absolute before:inset-x-3 before:top-0 before:h-[0.5px]",
      )}
      onClick={() => void window.crane.app.openExternal(href)}
    >
      <span className="min-w-0 flex-1">
        <span className="text-foreground block text-[13px] leading-[18px]">{label}</span>
        {description && <span className="text-text-secondary mt-0.5 block text-[12px] leading-4">{description}</span>}
      </span>
      <ArrowUpRight
        className="text-text-tertiary size-3 shrink-0"
        strokeWidth={1.75}
      />
    </button>
  );
}

function Stepper({
  onStep,
  canDecrement,
  canIncrement,
  subject,
}: {
  onStep: (delta: number) => void;
  canDecrement: boolean;
  canIncrement: boolean;
  subject: string;
}): React.JSX.Element {
  const half =
    "text-text-secondary hover:text-foreground flex flex-1 items-center justify-center disabled:pointer-events-none disabled:opacity-40";
  return (
    <div className="bg-[var(--fill)] flex h-6 w-3.5 flex-col overflow-hidden rounded-[5px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]">
      <button
        type="button"
        className={half}
        disabled={!canIncrement}
        onClick={() => onStep(1)}
        aria-label={`Increase ${subject}`}
      >
        <ChevronUp
          className="size-2"
          strokeWidth={2.5}
        />
      </button>
      <span className="bg-[var(--hairline-strong)] h-[0.5px]" />
      <button
        type="button"
        className={half}
        disabled={!canDecrement}
        onClick={() => onStep(-1)}
        aria-label={`Decrease ${subject}`}
      >
        <ChevronDown
          className="size-2"
          strokeWidth={2.5}
        />
      </button>
    </div>
  );
}

function NumberField({
  id,
  value,
  min,
  max,
  step = 1,
  subject,
  describedBy,
  unit,
  onChange,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  subject: string;
  describedBy?: string;
  unit?: string;
  onChange: (value: number) => void;
}): React.JSX.Element {
  const [text, setText] = useState(String(value));
  const [lastValue, setLastValue] = useState(value);
  if (value !== lastValue) {
    setLastValue(value);
    setText(String(value));
  }

  function clamp(next: number): number {
    return Math.min(max, Math.max(min, next));
  }

  return (
    <div className="flex items-center gap-1">
      <input
        id={id}
        inputMode="numeric"
        role="spinbutton"
        aria-describedby={describedBy}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        className="bg-[var(--fill)] text-foreground h-6 w-16 rounded-[6px] px-2 text-center text-[13px] tabular-nums shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] outline-none focus-visible:ring-2 focus-visible:ring-ring/55"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const parsed = Number.parseInt(e.target.value, 10);
          if (Number.isInteger(parsed) && parsed >= min && parsed <= max) onChange(parsed);
        }}
        onBlur={() => setText(String(value))}
      />
      <Stepper
        subject={subject}
        onStep={(delta) => onChange(clamp(value + delta * step))}
        canDecrement={value > min}
        canIncrement={value < max}
      />
      {unit && <span className="text-text-secondary min-w-11 text-[12px]">{unit}</span>}
    </div>
  );
}

function SettingsSwitch(props: SettingsSwitchPrimitive.Root.Props): React.JSX.Element {
  return (
    <SettingsSwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "bg-[var(--switch-off,rgba(120,120,128,0.32))] data-checked:bg-primary inline-flex h-5 w-8 shrink-0 items-center rounded-full p-[2px] transition-colors duration-[160ms] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/55 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none",
        props.className,
      )}
      {...props}
    >
      <SettingsSwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="size-4 rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.25)] transition-transform duration-[160ms] data-checked:translate-x-3 motion-reduce:transition-none"
      />
    </SettingsSwitchPrimitive.Root>
  );
}

function SettingsSelect({
  id,
  items,
  value,
  onValueChange,
  describedBy,
  className,
}: {
  id: string;
  items: Record<string, string>;
  value: string;
  onValueChange: (value: string) => void;
  describedBy?: string;
  className?: string;
}): React.JSX.Element {
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next);
      }}
    >
      <SelectTrigger
        id={id}
        aria-describedby={describedBy}
        className={cn(
          "hover:bg-[var(--fill-hover)] h-7 gap-1.5 rounded-[6px] border-0 bg-transparent py-0 pr-1 pl-1.5 text-[13px] shadow-none [&>svg]:hidden",
          className,
        )}
      >
        <SelectValue />
        <span className="bg-[var(--fill)] text-text-secondary grid size-[18px] shrink-0 place-items-center rounded-full">
          <ChevronsUpDown
            className="size-2.5"
            strokeWidth={2}
          />
        </span>
      </SelectTrigger>
      <SelectContent
        align="start"
        alignItemWithTrigger={false}
        className="min-w-0 rounded-[8px] p-1"
      >
        {Object.entries(items).map(([itemValue, label]) => (
          <SelectItem
            key={itemValue}
            value={itemValue}
            className="h-6 rounded-[5px] py-0 text-[13px]"
          >
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Segmented<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: T;
  options: { value: T; label: string; icon?: LucideIcon }[];
  onChange: (value: T) => void;
}): React.JSX.Element {
  function move(delta: number): void {
    const index = options.findIndex((option) => option.value === value);
    const next = options[(index + delta + options.length) % options.length];
    if (next) onChange(next.value);
  }
  return (
    <div
      role="radiogroup"
      id={id}
      aria-label={label}
      className="bg-[var(--fill)] flex h-7 items-center rounded-full p-0.5"
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.value)}
            className={cn(
              "focus-visible:ring-ring/55 flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium transition-colors duration-[120ms] outline-none focus-visible:ring-2",
              checked
                ? "bg-[var(--thumb)] text-foreground shadow-[0_0.5px_1px_rgba(0,0,0,0.2)]"
                : "text-text-secondary hover:text-foreground",
            )}
          >
            {option.icon && (
              <option.icon
                className="size-3.5"
                strokeWidth={1.75}
              />
            )}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}


function sortValue(prefs: Preferences): string {
  return `${prefs.defaultSortKey}:${prefs.defaultSortDir}`;
}

function GeneralPanel({ prefs, save }: { prefs: Preferences; save: (patch: Partial<Preferences>) => void }): React.JSX.Element {
  return (
    <div className="flex flex-col">
      <Section title="File list">
        <Row
          label="Show hidden files"
          description="Also toggled with ⇧⌘. in the file browser."
          htmlFor="pref-show-hidden"
        >
          <SettingsSwitch
            id="pref-show-hidden"
            aria-describedby="pref-show-hidden-desc"
            checked={prefs.showHidden}
            onCheckedChange={(checked) => save({ showHidden: checked })}
          />
        </Row>
        <Row
          label="Folders first"
          description="Keep folders above files regardless of the sort."
          separated
          htmlFor="pref-folders-first"
        >
          <SettingsSwitch
            id="pref-folders-first"
            aria-describedby="pref-folders-first-desc"
            checked={prefs.foldersFirst}
            onCheckedChange={(checked) => save({ foldersFirst: checked })}
          />
        </Row>
      </Section>
      <Section title="Sorting">
        <Row
          label="Sort files by"
          description="A changed sort applies to both panes now."
          htmlFor="pref-sort"
        >
          <SettingsSelect
            id="pref-sort"
            describedBy="pref-sort-desc"
            items={SORT_OPTIONS}
            value={sortValue(prefs)}
            onValueChange={(value) => {
              const [key, dir] = value.split(":");
              save({ defaultSortKey: key as SortKey, defaultSortDir: dir as SortDir });
            }}
            className="w-48"
          />
        </Row>
      </Section>
      <Section
        title="Folder sizes"
        footnote="Total each folder’s contents instead of showing “--”. Local folders only unless you include remote ones."
        footnoteId="note-folder-sizes"
      >
        <Row
          label="Calculate folder sizes"
          htmlFor="pref-folder-sizes"
        >
          <SettingsSwitch
            id="pref-folder-sizes"
            aria-describedby="note-folder-sizes"
            checked={prefs.calculateFolderSizes}
            onCheckedChange={(checked) => save({ calculateFolderSizes: checked })}
          />
        </Row>
        {prefs.calculateFolderSizes && (
          <Row
            label="Include remote folders"
            description="Sizing a remote tree over SSH is far slower than reading it off disk."
            indent
            separated
            htmlFor="pref-remote-folder-sizes"
          >
            <SettingsSwitch
              id="pref-remote-folder-sizes"
              aria-describedby="pref-remote-folder-sizes-desc"
              checked={prefs.calculateRemoteFolderSizes}
              onCheckedChange={(checked) => save({ calculateRemoteFolderSizes: checked })}
            />
          </Row>
        )}
      </Section>
      <Section
        title="Previews"
        footnote="Larger files still show their metadata in the inspector; only the inline text or image body is skipped."
        footnoteId="note-preview-max"
      >
        <Row
          label="Preview files up to"
          htmlFor="pref-preview-max"
        >
          <SettingsSelect
            id="pref-preview-max"
            describedBy="note-preview-max"
            items={PREVIEW_OPTIONS}
            value={String(prefs.previewMaxBytes)}
            onValueChange={(value) => save({ previewMaxBytes: Number(value) })}
            className="w-24"
          />
        </Row>
      </Section>
    </div>
  );
}

type MiniColors = { w: string; p: string; b: string; s: string };

function MiniWindow({ colors, clipPath }: { colors: MiniColors; clipPath?: string }): React.JSX.Element {
  return (
    <div
      className="absolute inset-0"
      style={{ background: colors.w, clipPath }}
    >
      <div
        className="absolute top-1 bottom-1 left-1 w-[22px] rounded-[4px]"
        style={{ background: colors.s, boxShadow: `inset 0 0 0 0.5px ${colors.b}` }}
      />
      <div className="absolute top-1.5 left-1.5 flex gap-0.5">
        <span className="size-[3px] rounded-full bg-[#FF5F57]" />
        <span className="size-[3px] rounded-full bg-[#FEBC2E]" />
        <span className="size-[3px] rounded-full bg-[#28C840]" />
      </div>
      <div
        className="absolute top-3 bottom-1 left-[30px] w-[34px] rounded-[3px]"
        style={{ background: colors.p }}
      >
        {[5, 12, 19].map((top) => (
          <span
            key={top}
            className="absolute right-1 left-1 h-[3px] rounded-full"
            style={{ top, background: colors.b }}
          />
        ))}
      </div>
      <div
        className="absolute top-3 right-1 bottom-1 left-[66px] rounded-[3px]"
        style={{ background: colors.p }}
      >
        <span
          className="absolute top-[5px] right-1 left-1 h-[3px] rounded-full"
          style={{ background: colors.b }}
        />
        <span className="absolute top-[12px] right-1 left-1 h-[5px] rounded-full bg-[#0A84FF]" />
        <span
          className="absolute top-[21px] right-1 left-1 h-[3px] rounded-full"
          style={{ background: colors.b }}
        />
      </div>
    </div>
  );
}

const MINI_LIGHT: MiniColors = { w: "#ECECEF", p: "#FFFFFF", b: "rgba(0,0,0,.12)", s: "rgba(255,255,255,.7)" };
const MINI_DARK: MiniColors = { w: "#0B0C0E", p: "#121316", b: "rgba(255,255,255,.14)", s: "rgba(255,255,255,.07)" };

function AppearanceTiles({ value, onChange }: { value: Appearance; onChange: (value: Appearance) => void }): React.JSX.Element {
  const tiles: { value: Appearance; label: string }[] = [
    { value: "system", label: APPEARANCES.system },
    { value: "light", label: APPEARANCES.light },
    { value: "dark", label: APPEARANCES.dark },
  ];
  return (
    <div className="flex items-center gap-3 px-3 pt-3.5 pb-1.5">
      {tiles.map(({ label: tileLabel, value: tileValue }) => {
        const checked = value === tileValue;
        return (
          <button
            key={tileValue}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(tileValue)}
            className="focus-visible:ring-ring/55 flex shrink-0 flex-col items-center gap-1.5 rounded-[12px] outline-none focus-visible:ring-2"
          >
            <span
              className={cn(
                "relative block h-[68px] w-[104px] overflow-hidden rounded-[10px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]",
                checked
                  ? "shadow-[0_0_0_2px_var(--settings-page),0_0_0_4px_var(--accent)] [html[data-window-inactive]_&]:shadow-[0_0_0_2px_var(--settings-page),0_0_0_4px_var(--text-tertiary)]"
                  : "hover:shadow-[inset_0_0_0_0.5px_var(--hairline-strong),0_0_0_1px_var(--hairline-strong)]",
              )}
            >
              <MiniWindow colors={MINI_LIGHT} />
              {(tileValue === "dark" || tileValue === "system") && (
                <MiniWindow
                  colors={MINI_DARK}
                  clipPath={tileValue === "system" ? "polygon(100% 0, 100% 100%, 0 100%)" : undefined}
                />
              )}
            </span>
            <span
              className={cn(
                "text-[12px] leading-4",
                checked ? "text-foreground font-semibold" : "text-text-secondary",
              )}
            >
              {tileLabel}
            </span>
          </button>
        );
      })}
    </div>
  );
}

const PREVIEW_ROWS = [
  { name: "Projects", meta: "--", date: "Today at 9:41 AM", kind: "folder" as const },
  { name: "notes.md", meta: "12 KB", date: "Today at 9:38 AM", kind: "text" as const },
  { name: "backup.tar.gz", meta: "9.0 MB", date: "Yesterday at 6:02 PM", kind: "archive" as const },
];

function DensityPreview({ density }: { density: RowDensity }): React.JSX.Element {
  const comfortable = density === "comfortable";
  return (
    <div
      aria-hidden="true"
      className="bg-[var(--workspace)] mx-3 mb-3.5 overflow-hidden rounded-[8px] shadow-[inset_0_0_0_0.5px_var(--hairline)]"
    >
      {PREVIEW_ROWS.map((row, index) => {
        const Icon = row.kind === "folder" ? Folder : row.kind === "archive" ? FileArchive : FileText;
        const selected = index === 1;
        return (
          <div
            key={row.name}
            className={cn(
              "grid grid-cols-[minmax(0,1fr)_64px_128px] items-center gap-3 px-3 text-[12px] transition-[height] duration-[160ms] motion-reduce:transition-none",
              comfortable ? "h-8" : "h-[26px]",
              selected ? "bg-[var(--accent-selection)] text-white" : "text-foreground",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Icon
                className={cn("size-4 shrink-0", row.kind === "folder" ? "text-primary fill-primary/90" : "text-text-secondary")}
                strokeWidth={1.75}
              />
              <span className="truncate">{row.name}</span>
            </span>
            <span className={cn("text-right tabular-nums", !selected && "text-text-secondary")}>{row.meta}</span>
            <span className={cn("text-right", !selected && "text-text-secondary")}>{row.date}</span>
          </div>
        );
      })}
    </div>
  );
}

function PathPreview({ icons }: { icons: boolean }): React.JSX.Element {
  const segments = ["Macintosh HD", "Users", "johnny", "Projects"];
  return (
    <div
      aria-hidden="true"
      className="bg-[var(--workspace)] mx-3 mb-3.5 flex min-h-8 flex-wrap items-center rounded-[8px] px-2 py-1 shadow-[inset_0_0_0_0.5px_var(--hairline)]"
    >
      {segments.map((segment, index) => (
        <span
          key={segment}
          className="flex items-center gap-1"
        >
          {index > 0 &&
            (icons ? (
              <ChevronRight
                className="text-text-tertiary size-2.5"
                strokeWidth={1.75}
              />
            ) : (
              <span className="text-text-tertiary px-0.5 text-[12px]">/</span>
            ))}
          <span className={cn("flex items-center gap-1 text-[12px]", index === segments.length - 1 ? "text-foreground" : "text-text-secondary")}>
            {icons &&
              (index === 0 ? (
                <HardDrive
                  className="text-text-secondary size-3"
                  strokeWidth={1.75}
                />
              ) : (
                <Folder
                  className="text-primary fill-primary/90 size-3"
                  strokeWidth={1.75}
                />
              ))}
            {segment}
          </span>
        </span>
      ))}
    </div>
  );
}

function AppearancePanel({
  prefs,
  save,
}: {
  prefs: Preferences;
  save: (patch: Partial<Preferences>) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col">
      <Section title="Appearance">
        <div
          role="radiogroup"
          id="pref-appearance"
          aria-label="Appearance"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const order: Appearance[] = ["system", "light", "dark"];
            const index = order.indexOf(prefs.appearance);
            const next = order[(index + (event.key === "ArrowLeft" ? -1 : 1) + order.length) % order.length];
            save({ appearance: next });
          }}
        >
          <AppearanceTiles
            value={prefs.appearance}
            onChange={(appearance) => save({ appearance })}
          />
        </div>
        <p className="text-text-secondary px-3 pb-3 text-[12px] leading-4">System follows the macOS appearance setting.</p>
        <Row
          label="Row density"
          description="Compact matches Finder’s default density; comfortable adds breathing room to every row."
          separated
          htmlFor="pref-row-density"
        >
          <Segmented
            id="pref-row-density"
            label="Row density"
            value={prefs.rowDensity}
            options={[
              { value: "compact", label: "Compact", icon: Rows4 },
              { value: "comfortable", label: "Comfortable", icon: Rows3 },
            ]}
            onChange={(rowDensity) => save({ rowDensity })}
          />
        </Row>
        <DensityPreview density={prefs.rowDensity} />
      </Section>
      <Section title="Path bar">
        <Row
          label="Show folder icons in path"
          description="Adds a folder glyph before each folder and separates folders with ›."
          htmlFor="pref-path-folder-icons"
        >
          <SettingsSwitch
            id="pref-path-folder-icons"
            aria-describedby="pref-path-folder-icons-desc"
            checked={prefs.showFolderIconsInPath}
            onCheckedChange={(checked) => save({ showFolderIconsInPath: checked })}
          />
        </Row>
        <PathPreview icons={prefs.showFolderIconsInPath} />
      </Section>
    </div>
  );
}

const PROTOCOL_LABELS: Record<Favorite["protocol"], string> = {
  sftp: "SFTP",
  scp: "SCP",
  ftp: "FTP",
  ftps: "FTPS",
  "ftps-implicit": "FTPS (Implicit)",
  s3: "S3",
  smb: "SMB",
  webdav: "WebDAV",
  webdavs: "WebDAVS",
};

function favoriteEndpoint(favorite: Favorite): string {
  if (favorite.protocol === "s3") {
    const bucket = favorite.s3Bucket ?? favorite.host;
    return favorite.s3Region ? `${bucket} · ${favorite.s3Region}` : bucket;
  }
  if (favorite.protocol === "smb") return `${favorite.username}@${favorite.host}/${favorite.smbShare ?? ""}`;
  return `${favorite.username}@${favorite.host}:${favorite.port}`;
}

function favoriteLastUsed(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (timestamp >= startOfToday) {
    return `today ${date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  }
  if (timestamp >= startOfYesterday) return "yesterday";
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

const FAVORITE_ICONS: Record<Favorite["protocol"], LucideIcon> = {
  sftp: Server,
  scp: Server,
  ftp: ArrowUpDown,
  ftps: ArrowUpDown,
  "ftps-implicit": ArrowUpDown,
  smb: FolderTree,
  s3: Database,
  webdav: Globe2,
  webdavs: Globe2,
};

function FavoriteRow({
  favorite,
  index,
  total,
  connecting,
  confirming,
  first,
  reorderDisabled,
  dragging,
  dropBefore,
  dropAfter,
  onConnect,
  onEdit,
  onMove,
  onAskDelete,
  onCancelDelete,
  onDelete,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  favorite: Favorite;
  index: number;
  total: number;
  connecting: boolean;
  confirming: boolean;
  first: boolean;
  reorderDisabled: boolean;
  dragging: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onMove: (delta: number) => void;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
  onDragStart: () => void;
  onDragOver: (position: "before" | "after") => void;
  onDrop: () => void;
  onDragEnd: () => void;
}): React.JSX.Element {
  const Icon = FAVORITE_ICONS[favorite.protocol];

  return (
    <div
      role="listitem"
      tabIndex={0}
      draggable={!confirming && !reorderDisabled}
      data-favorite-id={favorite.id}
      aria-label={`${favorite.name}, ${PROTOCOL_LABELS[favorite.protocol]} ${favoriteEndpoint(favorite)}`}
      className={cn(
        "group/row relative flex h-12 items-center gap-1 pr-3 pl-1 transition-colors duration-[120ms] outline-none",
        "focus-visible:ring-ring/55 focus-visible:ring-2 focus-visible:ring-inset",
        dragging ? "opacity-50" : "hover:bg-fill-selected-inactive",
        dropBefore &&
          "before:bg-accent before:absolute before:inset-x-2 before:top-0 before:z-10 before:h-0.5 before:rounded-full",
        dropAfter && "after:bg-accent after:absolute after:inset-x-2 after:bottom-0 after:z-10 after:h-0.5 after:rounded-full",
      )}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        onEdit();
      }}
      onKeyDown={(event) => {
        if (reorderDisabled || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault();
        onMove(event.key === "ArrowUp" ? -1 : 1);
      }}
      onDragStart={(event) => {
        if (reorderDisabled) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("application/x-crane-favorite", favorite.id);
        onDragStart();
      }}
      onDragOver={(event) => {
        if (reorderDisabled) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const rect = event.currentTarget.getBoundingClientRect();
        onDragOver(event.clientY < rect.top + rect.height / 2 ? "before" : "after");
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDrop();
      }}
      onDragEnd={onDragEnd}
    >
      {!first && (
        <span
          aria-hidden="true"
          className="bg-hairline-strong pointer-events-none absolute top-0 right-3 left-[52px] h-[0.5px]"
        />
      )}
      <span
        aria-hidden="true"
        className={cn(
          "text-text-tertiary grid w-3 shrink-0 place-items-center opacity-0 transition-opacity duration-[120ms] group-focus-within/row:opacity-100 group-hover/row:opacity-100",
          reorderDisabled && "invisible",
        )}
      >
        <GripVertical className="size-3.5" />
      </span>
      <span className="text-text-secondary grid size-7 shrink-0 place-items-center">
        <Icon
          className="size-4"
          strokeWidth={1.5}
        />
      </span>
      <div className="ml-1 min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-foreground truncate text-[13px] leading-[18px] font-medium">{favorite.name}</span>
          {favorite.colorLabel !== "none" && (
            <span
              role="img"
              aria-label={`Label ${favorite.colorLabel}`}
              className={cn(
                "size-2 shrink-0 rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.2)]",
                LABEL_COLOR_CLASSES[favorite.colorLabel],
              )}
            />
          )}
        </div>
        {confirming ? (
          <p className="text-danger-text truncate text-[12px] leading-4">Delete this favorite and its saved credentials?</p>
        ) : (
          <p className="text-text-secondary flex min-w-0 items-center gap-1.5 text-[12px] leading-4">
            <span className="shrink-0">{PROTOCOL_LABELS[favorite.protocol]}</span>
            <span className="text-text-tertiary shrink-0">·</span>
            <span className="truncate font-mono text-[11px]">{favoriteEndpoint(favorite)}</span>
            {favorite.lastUsedAt !== undefined && (
              <>
                <span className="text-text-tertiary shrink-0">·</span>
                <span className="shrink-0">Last used {favoriteLastUsed(favorite.lastUsedAt)}</span>
              </>
            )}
          </p>
        )}
      </div>

      {confirming ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            autoFocus
            onClick={onCancelDelete}
          >
            Cancel
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-danger-text bg-destructive/[0.12] hover:bg-destructive/[0.15]"
            onClick={onDelete}
          >
            Delete
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-0.5">
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-focus-within/row:opacity-100 group-hover/row:opacity-100">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Edit ${favorite.name}`}
              onClick={onEdit}
            >
              <Pencil />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Delete ${favorite.name}`}
              onClick={onAskDelete}
            >
              <Trash2 />
            </Button>
            <MenuPrimitive.Root>
              <MenuPrimitive.Trigger
                type="button"
                aria-label={`More actions for ${favorite.name}`}
                className="text-text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:ring-ring/55 flex size-[22px] items-center justify-center rounded-[5px] transition-colors duration-[120ms] outline-none focus-visible:ring-2"
              >
                <MoreHorizontal className="size-3.5" />
              </MenuPrimitive.Trigger>
              <MenuPrimitive.Portal>
                <MenuPrimitive.Positioner
                  side="bottom"
                  align="end"
                  sideOffset={4}
                  className="z-50"
                >
                  <MenuPrimitive.Popup className="bg-popover text-popover-foreground border-border/70 w-40 rounded-[10px] border p-1 shadow-2xl">
                    <MenuPrimitive.Item
                      disabled={reorderDisabled || index === 0}
                      onClick={() => onMove(-1)}
                      className="data-[highlighted]:bg-fill-hover flex cursor-default items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[13px] outline-none select-none data-disabled:opacity-40"
                    >
                      <ArrowUp className="size-3.5" />
                      Move Up
                    </MenuPrimitive.Item>
                    <MenuPrimitive.Item
                      disabled={reorderDisabled || index === total - 1}
                      onClick={() => onMove(1)}
                      className="data-[highlighted]:bg-fill-hover flex cursor-default items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[13px] outline-none select-none data-disabled:opacity-40"
                    >
                      <ArrowDown className="size-3.5" />
                      Move Down
                    </MenuPrimitive.Item>
                  </MenuPrimitive.Popup>
                </MenuPrimitive.Positioner>
              </MenuPrimitive.Portal>
            </MenuPrimitive.Root>
          </div>
          <Button
            size="xs"
            variant="ghost"
            className="text-text-secondary hover:text-foreground group-hover/row:border-hairline-strong group-hover/row:bg-raised border-[0.5px] text-[12px]"
            disabled={connecting}
            aria-label={`Connect to ${favorite.name}`}
            onClick={onConnect}
          >
            {connecting ? "Connecting…" : "Connect"}
          </Button>
        </div>
      )}
    </div>
  );
}

function FavoritesPanel(): React.JSX.Element {
  const { favorites, connecting } = useAppState();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const query = filter.trim().toLowerCase();
  const reorderDisabled = query.length > 0;
  const visible = favorites
    .map((favorite, index) => ({ favorite, index }))
    .filter(({ favorite }) => {
      if (!query) return true;
      return (
        [favorite.name, favorite.host, favorite.username].some((value) => value.toLowerCase().includes(query)) ||
        PROTOCOL_LABELS[favorite.protocol].toLowerCase().startsWith(query)
      );
    });

  function addFavorite(): void {
    setAddingFavorite(true);
  }

  function connectFavorite(favorite: Favorite): void {
    setSettingsOpen(false);
    void requestFavoriteConnection(favorite.id);
  }

  function editFavorite(favorite: Favorite): void {
    setEditingFavorite(favorite);
  }

  function moveFavorite(index: number, delta: number): void {
    const target = index + delta;
    if (target < 0 || target >= favorites.length) return;
    const ids = favorites.map((f) => f.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    void reorderFavorites(ids).then(() => {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(`[data-favorite-id="${moved}"]`)?.focus();
      });
    });
  }

  function commitDrop(boundary: number): void {
    const from = dragIndex;
    setDragIndex(null);
    setDropIndex(null);
    if (from === null) return;
    const insertAt = from < boundary ? boundary - 1 : boundary;
    if (insertAt === from) return;
    const ids = favorites.map((f) => f.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(insertAt, 0, moved);
    void reorderFavorites(ids);
  }

  function deleteFavorite(favorite: Favorite): void {
    void removeFavorite(favorite.id).then(() => setConfirmingId(null));
  }

  return (
    <div className="flex flex-col">
      <p className="text-text-secondary px-3 pt-1 pb-3 text-[12px] leading-4">
        Saved connections appear in the sidebar. Drag to reorder.
      </p>

      {favorites.length > 0 && (
        <div className="mb-1 flex items-center gap-2 px-3">
          <div className="relative w-[220px]">
            <Search className="text-text-tertiary pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" />
            <Input
              className="bg-[var(--fill)] h-7 rounded-full pl-8 text-[13px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]"
              aria-label="Filter favorites"
              placeholder="Filter favorites"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            className="ml-auto h-7 rounded-[8px] px-3"
            onClick={addFavorite}
          >
            <Plus />
            Add Favorite…
          </Button>
        </div>
      )}

      <Section title="Saved connections">
        {favorites.length === 0 ? (
          <div className="flex flex-col items-center px-8 py-8 text-center">
            <Star
              className="text-text-tertiary size-7"
              strokeWidth={1.25}
            />
            <p className="text-foreground mt-3 text-[15px] leading-5 font-semibold">No favorites yet</p>
            <p className="text-text-secondary mt-1 max-w-[280px] text-[12px] leading-4 text-balance">
              Save servers you connect to often. Crane tests the connection before saving.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="mt-4 h-7 rounded-[8px] px-3"
              onClick={addFavorite}
            >
              Add Favorite…
            </Button>
          </div>
        ) : (
          <div
            role="list"
            className="overflow-hidden"
          >
            {visible.length === 0 ? (
              <p className="text-text-secondary px-3 py-6 text-center text-[12px]">No favorites match “{filter.trim()}”.</p>
            ) : (
              visible.map(({ favorite, index }, visibleIndex) => (
                <FavoriteRow
                  key={favorite.id}
                  favorite={favorite}
                  index={index}
                  total={favorites.length}
                  connecting={connecting?.favoriteId === favorite.id}
                  confirming={confirmingId === favorite.id}
                  first={visibleIndex === 0}
                  reorderDisabled={reorderDisabled}
                  dragging={dragIndex === index}
                  dropBefore={dropIndex === index && dragIndex !== null}
                  dropAfter={dropIndex === index + 1 && dragIndex !== null}
                  onConnect={() => connectFavorite(favorite)}
                  onEdit={() => editFavorite(favorite)}
                  onMove={(delta) => moveFavorite(index, delta)}
                  onAskDelete={() => setConfirmingId(favorite.id)}
                  onCancelDelete={() => setConfirmingId(null)}
                  onDelete={() => deleteFavorite(favorite)}
                  onDragStart={() => setDragIndex(index)}
                  onDragOver={(position) => setDropIndex(position === "before" ? index : index + 1)}
                  onDrop={() => commitDrop(dropIndex ?? index)}
                  onDragEnd={() => {
                    setDragIndex(null);
                    setDropIndex(null);
                  }}
                />
              ))
            )}
          </div>
        )}
      </Section>
    </div>
  );
}

function TransfersPanel({
  prefs,
  save,
  concurrencyText,
  onConcurrencyChange,
  setConcurrencyText,
  stepConcurrency,
}: {
  prefs: Preferences;
  save: (patch: Partial<Preferences>) => void;
  concurrencyText: string;
  onConcurrencyChange: (value: string) => void;
  setConcurrencyText: (value: string) => void;
  stepConcurrency: (delta: number) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <Section title="Connections">
        <Group>
          <Row
            label="Default concurrency"
            description="The number of parallel transfer channels; seeds the field in the connection dialog."
            htmlFor="pref-concurrency"
          >
            <div className="flex items-center gap-1.5">
              <Input
                id="pref-concurrency"
                inputMode="numeric"
                role="spinbutton"
                aria-describedby="pref-concurrency-desc"
                aria-valuemin={MIN_CONCURRENCY}
                aria-valuemax={MAX_CONCURRENCY}
                aria-valuenow={prefs.defaultConcurrency}
                className="h-6 w-12 rounded-sm px-2 text-center text-[13px] tabular-nums"
                value={concurrencyText}
                onChange={(e) => onConcurrencyChange(e.target.value)}
                onBlur={() => setConcurrencyText(String(prefs.defaultConcurrency))}
              />
              <Stepper
                subject="default concurrency"
                onStep={stepConcurrency}
                canDecrement={prefs.defaultConcurrency > MIN_CONCURRENCY}
                canIncrement={prefs.defaultConcurrency < MAX_CONCURRENCY}
              />
            </div>
          </Row>
          <Row
            label="Default keepalive"
            description="Keeps idle sessions alive; 0 disables it. Seeds the connection dialog's field."
            separated
            htmlFor="pref-keepalive"
          >
            <NumberField
              id="pref-keepalive"
              value={prefs.defaultKeepaliveSeconds}
              min={MIN_KEEPALIVE_SECONDS}
              max={MAX_KEEPALIVE_SECONDS}
              step={5}
              subject="default keepalive"
              describedBy="pref-keepalive-desc"
              onChange={(value) => save({ defaultKeepaliveSeconds: value })}
            />
          </Row>
          <Row
            label="Reconnect automatically"
            description="Retries dropped sessions with backoff. Off leaves a dropped pane disconnected until you reconnect."
            separated
            htmlFor="pref-auto-reconnect"
          >
            <SettingsSwitch
              id="pref-auto-reconnect"
              aria-describedby="pref-auto-reconnect-desc"
              checked={prefs.autoReconnect}
              onCheckedChange={(checked) => save({ autoReconnect: checked })}
            />
          </Row>
        </Group>
      </Section>
      <Section title="Reliability">
        <Group>
          <Row
            label="Verify copied files with SHA-256"
            description="Rereads both source and staged copy before replacement. Adds disk and network traffic and requires read permission. Applies to new transfers."
            htmlFor="pref-verify-copied-files"
          >
            <SettingsSwitch
              id="pref-verify-copied-files"
              aria-describedby="pref-verify-copied-files-desc"
              checked={prefs.verifyCopiedFiles}
              onCheckedChange={(checked) => save({ verifyCopiedFiles: checked })}
            />
          </Row>
          <Row
            label="Stall timeout"
            separated
            description="A transfer with no progress for this long is abandoned and retried."
            htmlFor="pref-transfer-timeout"
          >
            <div className="flex items-center gap-1.5">
              <NumberField
                id="pref-transfer-timeout"
                value={prefs.transferTimeoutSeconds}
                min={MIN_TRANSFER_TIMEOUT_SECONDS}
                max={MAX_TRANSFER_TIMEOUT_SECONDS}
                step={5}
                subject="stall timeout"
                describedBy="pref-transfer-timeout-desc"
                onChange={(value) => save({ transferTimeoutSeconds: value })}
              />
              <span className="text-muted-foreground text-[11px]">seconds</span>
            </div>
          </Row>
          <Row
            label="Retries per file"
            description="How many times a stalled or failed transfer is retried when the channel is at fault."
            separated
            htmlFor="pref-transfer-retries"
          >
            <NumberField
              id="pref-transfer-retries"
              value={prefs.transferMaxRetries}
              min={MIN_TRANSFER_RETRIES}
              max={MAX_TRANSFER_RETRIES}
              subject="retries per file"
              describedBy="pref-transfer-retries-desc"
              onChange={(value) => save({ transferMaxRetries: value })}
            />
          </Row>
        </Group>
      </Section>
      <Section title="Speed statistics">
        <Group>
          <Row
            label="Speed window"
            description="Sets the trailing window for the average and median speeds in the transfer panel."
            htmlFor="pref-speed-window"
          >
            <Select
              items={SPEED_WINDOW_OPTIONS}
              value={String(prefs.speedStatsWindowSeconds)}
              onValueChange={(value) => {
                if (value) save({ speedStatsWindowSeconds: Number(value) });
              }}
            >
              <SelectTrigger
                id="pref-speed-window"
                aria-describedby="pref-speed-window-desc"
                className="w-36 rounded-sm py-0 pr-1.5 text-[13px] data-[size=default]:h-6 [&>svg]:hidden"
              >
                <SelectValue />
                <span className="text-muted-foreground flex">
                  <ChevronsUpDown
                    className="size-3.5"
                    strokeWidth={2}
                  />
                </span>
              </SelectTrigger>
              <SelectContent
                align="start"
                alignItemWithTrigger={false}
                className="min-w-0 p-1"
              >
                {Object.entries(SPEED_WINDOW_OPTIONS).map(([value, label]) => (
                  <SelectItem
                    key={value}
                    value={value}
                    className="py-0.5 text-[13px]"
                  >
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
        </Group>
      </Section>
      <Section title="Transfer panel">
        <Group>
          <Row
            label="Position"
            description="Which bottom corner of the workspace the transfer panel floats in."
            htmlFor="pref-transfer-panel-side"
          >
            <Select
              items={TRANSFER_PANEL_SIDES}
              value={prefs.transferPanelSide}
              onValueChange={(value) => save({ transferPanelSide: value as TransferPanelSide })}
            >
              <SelectTrigger
                id="pref-transfer-panel-side"
                aria-describedby="pref-transfer-panel-side-desc"
                className="w-36 rounded-sm py-0 pr-1.5 text-[13px] data-[size=default]:h-6 [&>svg]:hidden"
              >
                <SelectValue />
                <span className="text-muted-foreground flex">
                  <ChevronsUpDown
                    className="size-3.5"
                    strokeWidth={2}
                  />
                </span>
              </SelectTrigger>
              <SelectContent
                align="start"
                alignItemWithTrigger={false}
                className="min-w-0 p-1"
              >
                {Object.entries(TRANSFER_PANEL_SIDES).map(([value, label]) => (
                  <SelectItem
                    key={value}
                    value={value}
                    className="py-0.5 text-[13px]"
                  >
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
        </Group>
      </Section>
    </div>
  );
}

function UpdatesPanel({ prefs, save }: { prefs: Preferences; save: (patch: Partial<Preferences>) => void }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <Section title="Update checks">
        <Group>
          <Row
            label="Check for updates automatically"
            description="Crane checks GitHub Releases on launch and once a day."
            htmlFor="pref-auto-update"
          >
            <SettingsSwitch
              id="pref-auto-update"
              aria-describedby="pref-auto-update-desc"
              checked={prefs.automaticallyCheckForUpdates}
              onCheckedChange={(checked) => save({ automaticallyCheckForUpdates: checked })}
            />
          </Row>
          <Row
            label="Include prerelease versions"
            description="Prereleases are releases GitHub flags as prerelease; version numbers stay MAJOR.MINOR.PATCH."
            separated
            htmlFor="pref-prerelease"
          >
            <SettingsSwitch
              id="pref-prerelease"
              aria-describedby="pref-prerelease-desc"
              checked={prefs.receivePrereleaseUpdates}
              onCheckedChange={(checked) => save({ receivePrereleaseUpdates: checked })}
            />
          </Row>
        </Group>
      </Section>
    </div>
  );
}

function AdvancedPanel({
  prefs,
  save,
  dbPath,
  dbPathFailed,
  copied,
  copyDbPath,
}: {
  prefs: Preferences;
  save: (patch: Partial<Preferences>) => void;
  dbPath: string | null;
  dbPathFailed: boolean;
  copied: boolean;
  copyDbPath: () => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <Section title="External editor">
        <Group>
          <Row
            label="Upload delay"
            description="Applies to files opened with an external editor; lets the writer settle before Crane uploads."
            htmlFor="pref-editor-debounce"
          >
            <div className="flex items-center gap-1.5">
              <NumberField
                id="pref-editor-debounce"
                value={prefs.editorSaveDebounceMs}
                min={MIN_EDITOR_SAVE_DEBOUNCE_MS}
                max={MAX_EDITOR_SAVE_DEBOUNCE_MS}
                step={100}
                subject="upload delay"
                describedBy="pref-editor-debounce-desc"
                onChange={(value) => save({ editorSaveDebounceMs: value })}
              />
              <span className="text-muted-foreground text-[11px]">ms</span>
            </div>
          </Row>
          <Row
            label="Change polling"
            description="How often Crane checks external-editor files for changes."
            separated
            htmlFor="pref-editor-poll"
          >
            <div className="flex items-center gap-1.5">
              <NumberField
                id="pref-editor-poll"
                value={prefs.editorPollIntervalMs}
                min={MIN_EDITOR_POLL_INTERVAL_MS}
                max={MAX_EDITOR_POLL_INTERVAL_MS}
                step={100}
                subject="change polling"
                describedBy="pref-editor-poll-desc"
                onChange={(value) => save({ editorPollIntervalMs: value })}
              />
              <span className="text-muted-foreground text-[11px]">ms</span>
            </div>
          </Row>
          <Row
            label="Upload timeout"
            description="How long an external-editor upload may run before it is abandoned."
            separated
            htmlFor="pref-editor-timeout"
          >
            <div className="flex items-center gap-1.5">
              <NumberField
                id="pref-editor-timeout"
                value={prefs.editorUploadTimeoutMs}
                min={MIN_EDITOR_UPLOAD_TIMEOUT_MS}
                max={MAX_EDITOR_UPLOAD_TIMEOUT_MS}
                step={5000}
                subject="upload timeout"
                describedBy="pref-editor-timeout-desc"
                onChange={(value) => save({ editorUploadTimeoutMs: value })}
              />
              <span className="text-muted-foreground text-[11px]">ms</span>
            </div>
          </Row>
        </Group>
      </Section>
      <Section title="Storage">
        <Group>
          <Row
            label="Database path"
            description="Favorites, known host keys, and a diagnostic transfer history log live in this SQLite file — any SQLite client can open it. Quit Crane before writing to it."
          >
            <div className="flex min-w-0 gap-2">
              {/* CSS truncation keeps the full text in the accessibility tree;
                  the title is only the visual tooltip. */}
              <span
                title={dbPath ?? undefined}
                className="text-muted-foreground max-w-40 min-w-0 truncate font-mono text-[11px] select-text"
              >
                {dbPath ?? (dbPathFailed ? "Unavailable" : "")}
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={dbPath === null}
                onClick={copyDbPath}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={dbPath === null}
                onClick={() => {
                  if (dbPath !== null) void window.crane.fs.reveal(dbPath);
                }}
              >
                Reveal
              </Button>
            </div>
          </Row>
        </Group>
      </Section>
    </div>
  );
}

function AboutPanel({
  appInfo,
  updateNote,
  updateAction,
  updateCheck,
  checkNow,
  startUpdate,
  updateBusy,
  copiedInfo,
  copyVersionInfo,
}: {
  appInfo: AppInfo | null;
  updateNote: string;
  updateAction: string;
  updateCheck: UpdateCheck;
  checkNow: () => Promise<void>;
  startUpdate: (info: UpdateInfo) => void;
  updateBusy: boolean;
  copiedInfo: boolean;
  copyVersionInfo: () => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-1.5 pb-1 text-center">
        <img
          src={appIcon}
          alt=""
          className="size-16 rounded-[18px] shadow-sm"
        />
        <div className="mt-1 flex items-baseline gap-2">
          <span className="text-[17px] font-semibold">Crane</span>
          {appInfo && <span className="text-muted-foreground text-[11px] tabular-nums">{appInfo.version}</span>}
        </div>
        <p className="text-muted-foreground max-w-xs text-[11px] leading-snug">
          A free and open-source macOS SFTP, FTP, and FTPS file manager.
        </p>
      </div>

      <Section title="Links">
        <Group>
          <LinkRow
            label="GitHub Repository"
            description="The source code and its history."
            href={REPO_URL}
          />
          <LinkRow
            label="Release Notes"
            description="What’s new in every version."
            href={RELEASES_URL}
            separated
          />
          <LinkRow
            label="Report an Issue…"
            description="File bugs and feature requests."
            href={ISSUES_URL}
            separated
          />
        </Group>
      </Section>

      <Section title="Update check">
        <Group>
          <Row
            label="Check for updates"
            description={updateNote}
            descriptionId="note-update-check"
          >
            <Button
              size="xs"
              variant="outline"
              aria-describedby="note-update-check"
              disabled={updateCheck.status === "checking" || updateBusy}
              onClick={() => {
                if (updateCheck.status !== "available") {
                  void checkNow();
                } else if (updateCheck.info.dmgUrl === null) {
                  void window.crane.app.openExternal(updateCheck.info.url);
                } else {
                  startUpdate(updateCheck.info);
                }
              }}
            >
              {updateAction}
            </Button>
          </Row>
        </Group>
      </Section>

      <Section title="Privacy">
        <Group>
          <Row
            label="Data collection"
            description="Crane has no accounts and collects no telemetry. The only outbound request is the GitHub Releases update check."
          >
            <span className="text-muted-foreground text-[12px]">None</span>
          </Row>
        </Group>
      </Section>

      <Section title="Diagnostics">
        <Group>
          <Row
            label="Log file"
            description="Reveal the app log; it is scrubbed of credentials."
            descriptionId="note-log-file-desc"
          >
            <Button
              size="xs"
              variant="outline"
              aria-describedby="note-log-file-desc"
              onClick={() => void window.crane.app.revealLog()}
            >
              Reveal in Finder
            </Button>
          </Row>
          <Row
            label="Version info"
            description="Copies Crane, Electron, macOS, and architecture for a bug report."
            separated
            descriptionId="note-version-info-desc"
          >
            <Button
              size="xs"
              variant="outline"
              aria-describedby="note-version-info-desc"
              disabled={appInfo === null}
              onClick={copyVersionInfo}
            >
              {copiedInfo ? "Copied" : "Copy"}
            </Button>
          </Row>
        </Group>
      </Section>

      <Section title="License">
        <Group>
          <Row
            label="License"
            description="Crane is free and open source under the Apache License 2.0."
          >
            <Button
              size="xs"
              variant="outline"
              onClick={() => void window.crane.app.openExternal(LICENSE_URL)}
            >
              Apache 2.0
            </Button>
          </Row>
          <Row
            label="Copyright"
            description="© 2026 Framwrk."
            separated
          />
          <Row
            label="Built with"
            description="Electron · React · Base UI · ssh2 · basic-ftp"
            separated
          />
          <LinkRow
            label="Framwrk on GitHub"
            description="The developer behind Crane."
            href={AUTHOR_URL}
            separated
          />
        </Group>
      </Section>
    </div>
  );
}

function scrollRowIntoView(row: HTMLElement | null): void {
  row?.scrollIntoView({ block: "nearest" });
}

const KEY_CHIP =
  "bg-foreground/[0.075] text-foreground/85 inline-flex h-6 min-w-6 items-center justify-center rounded-md px-1.5 font-mono text-[11px] leading-none";

const KEY_GROUP = "inline-flex items-center gap-1";

function KeyChips({ keys }: { keys: string[] }): React.JSX.Element {
  return (
    <>
      {keys.map((key) => (
        <Fragment key={key}>
          {displayParts(key).map((part) => (
            <kbd
              key={part}
              className={KEY_CHIP}
            >
              {part}
            </kbd>
          ))}
        </Fragment>
      ))}
    </>
  );
}

function modifierPreview(event: KeyboardEvent): string | null {
  const parts: string[] = [];
  if (event.metaKey) parts.push("⌘");
  if (event.ctrlKey) parts.push("⌃");
  if (event.altKey) parts.push("⌥");
  if (event.shiftKey) parts.push("⇧");
  return parts.length > 0 ? parts.join("") : null;
}

function KeybindingsPanel(): React.JSX.Element {
  const bindings = useKeybindings();
  const [query, setQuery] = useState("");
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [recorder, setRecorder] = useState<{ commandId: CommandId } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recorderRowRef = useRef<HTMLDivElement | null>(null);
  const recordingActive = recorder !== null;

  const cancelRecorder = useCallback(() => {
    setRecorder(null);
    setPreview(null);
    setError(null);
    setKeybindingRecording(false);
  }, []);

  function startRecorder(commandId: CommandId): void {
    setRecorder({ commandId });
    setPreview(null);
    setError(null);
    setKeybindingRecording(true);
  }

  useEffect(() => {
    if (!recorder) return;
    const { commandId } = recorder;
    const effective = bindings.effective;

    function onKeyDown(event: KeyboardEvent): void {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === "Escape") {
        cancelRecorder();
        return;
      }
      const key = eventToKey(event);
      if (key === null) {
        setPreview(modifierPreview(event));
        return;
      }
      setPreview(null);

      const issue = validateKey(key, { allowEscape: false });
      if (issue !== null) {
        setError(issue.message);
        return;
      }
      const conflict = findConflict(effective, commandId, key);
      if (conflict !== null) {
        const title = KEYBINDING_COMMANDS.find((command) => command.id === conflict)?.title ?? conflict;
        setError(`${displayParts(key).join("")} is already used by ${title}`);
        return;
      }

      if (effective[commandId] === key) {
        cancelRecorder();
        return;
      }
      void window.crane.keybindings
        .set(commandId, key)
        .then(() => cancelRecorder())
        .catch((err: unknown) => setError((err as Error).message));
    }

    function onPointerDown(event: PointerEvent): void {
      if (recorderRowRef.current?.contains(event.target as Node)) return;
      cancelRecorder();
    }

    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [bindings.effective, cancelRecorder, recorder]);

  useEffect(() => {
    setKeybindingRecording(recordingActive);
    return () => {
      if (recordingActive) setKeybindingRecording(false);
    };
  }, [recordingActive]);

  const term = query.trim().toLowerCase();
  const matches = (command: KeybindingCommand): boolean => {
    if (!term) return true;
    const key = bindings.effective[command.id];
    return (
      command.title.toLowerCase().includes(term) ||
      command.group.toLowerCase().includes(term) ||
      (key !== null && (displayParts(key).join("").toLowerCase().includes(term) || key.toLowerCase().includes(term)))
    );
  };
  const lockedMatches = (title: string, group: string, key: string): boolean => {
    if (!term) return true;
    return (
      title.toLowerCase().includes(term) ||
      group.toLowerCase().includes(term) ||
      displayParts(key).join("").toLowerCase().includes(term) ||
      key.toLowerCase().includes(term)
    );
  };

  const groups = KEYBINDING_GROUPS.map((group) => ({
    group,
    commands: KEYBINDING_COMMANDS.filter((command) => command.group === group && matches(command)),
    locked: LOCKED_KEYBINDINGS.filter(
      (locked) => locked.group === group && lockedMatches(locked.title, locked.group, locked.key),
    ),
  })).filter((entry) => entry.commands.length > 0 || entry.locked.length > 0);

  const customized = Object.keys(bindings.overrides).length > 0;

  function resetAll(): void {
    void window.crane.keybindings
      .resetAll()
      .then(() => setConfirmResetAll(false))
      .catch((err: unknown) => pushToast((err as Error).message));
  }

  function openFile(): void {
    void window.crane.keybindings.open().catch((err: unknown) => {
      pushToast(`Couldn’t open keybindings.json: ${(err as Error).message}`);
    });
  }

  function removeShortcut(commandId: CommandId): void {
    void window.crane.keybindings.set(commandId, null).catch((err: unknown) => pushToast((err as Error).message));
  }

  function errorFor(commandId: CommandId): string | null {
    return recorder?.commandId === commandId ? error : null;
  }

  return (
    <div className="flex flex-col gap-6">
      <Section title="Keybindings">
        <div className="flex items-center gap-2 px-3 py-2.5 sm:px-4">
          <div className="relative min-w-0 flex-1">
            <Search className="text-muted-foreground pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search keybindings"
              aria-label="Search keybindings"
              spellCheck={false}
              className="h-7 rounded-sm ps-7 text-[13px]"
            />
          </div>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Open keybindings.json"
            title="Open keybindings.json"
            onClick={openFile}
          >
            <FileBraces />
          </Button>
        </div>
      </Section>

      {(bindings.syntaxError !== null || bindings.issues.length > 0) && (
        <div className="border-destructive/30 bg-destructive/5 flex flex-col gap-2 rounded-xl border px-3 py-2.5 sm:px-4">
          <p className="text-destructive text-sm font-medium">keybindings.json has problems</p>
          <div className="text-destructive/90 space-y-1 font-mono text-[11px] leading-normal">
            {bindings.syntaxError !== null && <p>{bindings.syntaxError}</p>}
            {bindings.issues.map((issue, index) => (
              <p key={`${issue.code}-${index}`}>{issue.message}</p>
            ))}
          </div>
          <Button
            size="xs"
            variant="link"
            className="w-fit"
            onClick={openFile}
          >
            Open keybindings.json
          </Button>
        </div>
      )}

      {groups.length === 0 ? (
        <p className="text-muted-foreground px-3 text-sm sm:px-4">No keybindings match “{query.trim()}”.</p>
      ) : (
        groups.map(({ group, commands, locked }) => (
          <Section
            key={group}
            title={group}
          >
            {commands.map((command, rowIndex) => {
              const key = bindings.effective[command.id];
              const modified = Object.prototype.hasOwnProperty.call(bindings.overrides, command.id);
              const recording = recorder?.commandId === command.id;
              const rowError = errorFor(command.id);
              return (
                <div
                  key={command.id}
                  ref={recording ? recorderRowRef : undefined}
                  onBlur={(event) => {
                    if (!recording) return;
                    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                    cancelRecorder();
                  }}
                  className={cn("group/row flex items-center gap-8 px-3 py-3 sm:px-4", rowIndex > 0 && "border-t")}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-foreground truncate text-sm font-medium">{command.title}</span>
                      {modified && (
                        <span
                          aria-hidden="true"
                          title="Modified"
                          className="bg-primary size-1.5 shrink-0 rounded-full"
                        />
                      )}
                    </div>
                    {rowError !== null && (
                      <p
                        aria-live="polite"
                        className="text-destructive text-xs leading-normal"
                      >
                        {rowError}
                      </p>
                    )}
                  </div>
                  <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5">
                    {recording ? (
                      <button
                        type="button"
                        aria-label={`Recording a shortcut for ${command.title}`}
                        className="border-primary/60 bg-primary/10 focus-visible:ring-primary/55 inline-flex h-6 items-center rounded-md border px-1.5 leading-none outline-none focus-visible:ring-2"
                      >
                        <span className="text-muted-foreground font-sans text-[11px]">{preview ?? "Press a shortcut…"}</span>
                      </button>
                    ) : key === null ? (
                      <button
                        type="button"
                        aria-label={`Assign shortcut for ${command.title}`}
                        title="Assign shortcut"
                        onClick={() => startRecorder(command.id)}
                        className="border-border/70 text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground inline-flex h-6 items-center gap-1 rounded-md border border-dashed px-2 text-[11px] font-medium"
                      >
                        <Plus className="size-3" />
                        Assign
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <MenuPrimitive.Root>
                          <MenuPrimitive.Trigger
                            type="button"
                            disabled={recordingActive}
                            aria-label={`More options for ${displayParts(key).join(" ")} in ${command.title}`}
                            className={cn(
                              "text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground flex size-6 items-center justify-center rounded-md",
                              recordingActive
                                ? "pointer-events-none opacity-0"
                                : "opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 data-[popup-open]:opacity-100",
                            )}
                          >
                            <MoreHorizontal className="size-3.5" />
                          </MenuPrimitive.Trigger>
                          <MenuPrimitive.Portal>
                            <MenuPrimitive.Positioner
                              side="bottom"
                              align="end"
                              sideOffset={4}
                              className="z-50"
                            >
                              <MenuPrimitive.Popup className="bg-popover text-popover-foreground border-border/70 w-44 rounded-[10px] border p-1 shadow-2xl">
                                <MenuPrimitive.Item
                                  onClick={() => removeShortcut(command.id)}
                                  className="text-destructive data-[highlighted]:bg-destructive/10 flex cursor-default items-center rounded-md px-2.5 py-1.5 text-left text-[13px] font-medium outline-none select-none"
                                >
                                  Unassign
                                </MenuPrimitive.Item>
                              </MenuPrimitive.Popup>
                            </MenuPrimitive.Positioner>
                          </MenuPrimitive.Portal>
                        </MenuPrimitive.Root>
                        <button
                          type="button"
                          aria-label={`Shortcut ${displayParts(key).join(" ")} for ${command.title}, press to change`}
                          onClick={() => startRecorder(command.id)}
                          className={cn(
                            KEY_GROUP,
                            "focus-visible:ring-primary/55 -my-1 rounded-md p-1 outline-none focus-visible:ring-2",
                            "hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06]",
                          )}
                        >
                          <KeyChips keys={[key]} />
                        </button>
                      </div>
                    )}
                    {modified && (
                      <button
                        type="button"
                        aria-label="Reset to default"
                        title="Reset to default"
                        onClick={() => {
                          void window.crane.keybindings
                            .reset(command.id)
                            .catch((err: unknown) => pushToast((err as Error).message));
                        }}
                        className="text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground flex size-6 items-center justify-center rounded"
                      >
                        <RotateCcw className="size-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {locked.map((lockedRow, index) => (
              <div
                key={lockedRow.title}
                className={cn("flex items-center gap-8 px-3 py-3 sm:px-4", commands.length + index > 0 && "border-t")}
              >
                <div className="min-w-0 flex-1">
                  <span className="text-foreground truncate text-sm font-medium">{lockedRow.title}</span>
                </div>
                <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5">
                  <span className={KEY_GROUP}>
                    <KeyChips keys={[lockedRow.key]} />
                  </span>
                  <span
                    aria-label="Built in; can't be changed"
                    title="Built in; can't be changed"
                    className="text-muted-foreground ms-1 flex size-6 items-center justify-center"
                  >
                    <Lock className="size-3" />
                  </span>
                </div>
              </div>
            ))}
          </Section>
        ))
      )}

      <div className="border-border/60 bg-card/40 rounded-xl border px-3 py-3 shadow-xs/5 sm:px-4">
        {confirmResetAll ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-foreground min-w-0 flex-1 text-sm font-medium">Reset all keybindings to defaults?</p>
            <div className="ms-auto flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setConfirmResetAll(false)}
              >
                Cancel
              </Button>
              <Button
                size="xs"
                variant="destructive"
                onClick={resetAll}
              >
                Reset
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-foreground text-sm font-medium">Reset all keybindings</p>
              <p className="text-muted-foreground text-xs leading-normal">
                {customized ? "Restore every shortcut to its default." : "All shortcuts are at their defaults."}
              </p>
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={!customized}
              onClick={() => setConfirmResetAll(true)}
            >
              Reset All to Defaults…
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function SettingsSidebarNav({ tab, onSelect }: { tab: TabId; onSelect: (tab: TabId) => void }): React.JSX.Element {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeResultIndex, setActiveResultIndex] = useState(0);

  const trimmed = query.trim().toLowerCase();
  const searching = trimmed.length > 0;
  const results = searching ? TABS.filter((t) => t.label.toLowerCase().includes(trimmed)) : [];
  const maxResultIndex = Math.max(results.length - 1, 0);
  if (activeResultIndex > maxResultIndex) {
    setActiveResultIndex(maxResultIndex);
  }

  function clearSearch(): void {
    setQuery("");
    setActiveResultIndex(0);
  }

  function chooseResult(result: { id: TabId }): void {
    onSelect(result.id);
    clearSearch();
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.isComposing) return;
      const isFind = event.key.toLowerCase() === "f" && event.metaKey && !event.altKey && !event.shiftKey;
      const isSlash = event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;
      if (!isFind && !isSlash) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest("[role='listbox'], [role='menu']") !== null)
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && searching) {
      // Only clearing the query should happen here; letting the event bubble
      // would close the whole modal (Base UI's Escape handler is above us).
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
      return;
    }
    if (results.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveResultIndex((activeResultIndex + 1) % results.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveResultIndex((activeResultIndex - 1 + results.length) % results.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const result = results[activeResultIndex];
      if (result) chooseResult(result);
    }
  }

  return (
    <nav
      aria-label="Settings sections"
      className="bg-sidebar flex w-60 shrink-0 flex-col border-e"
    >
      <div className="flex flex-col gap-2 overflow-y-auto p-2">
        <div className="group hover:bg-sidebar-row-hover hover:text-sidebar-foreground text-sidebar-muted-foreground flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-sm font-medium">
          <Search
            className="text-sidebar-muted-foreground/80 size-4 shrink-0"
            strokeWidth={2}
          />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveResultIndex(0);
            }}
            onKeyDown={onSearchKeyDown}
            placeholder="Search"
            aria-label="Search settings"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={searching && results.length > 0}
            aria-controls={searching && results.length > 0 ? "settings-search-results" : undefined}
            aria-activedescendant={
              searching && results[activeResultIndex] ? `settings-search-result-${results[activeResultIndex].id}` : undefined
            }
            spellCheck={false}
            className="text-sidebar-foreground placeholder:text-sidebar-muted-foreground min-w-0 flex-1 bg-transparent text-sm font-medium outline-none"
          />
          {searching ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="shrink-0"
              aria-label="Clear settings search"
              onClick={() => {
                clearSearch();
                searchInputRef.current?.focus();
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : (
            <kbd
              aria-hidden="true"
              className="text-muted-foreground bg-foreground/[0.07] pointer-events-none inline-flex h-5 min-w-5 shrink-0 items-center justify-center gap-1 rounded px-1 font-sans text-xs font-medium select-none"
            >
              /
            </kbd>
          )}
        </div>
        {searching && results.length === 0 ? (
          <p
            role="status"
            className="text-sidebar-muted-foreground px-2 py-6 text-center text-xs"
          >
            No settings found
          </p>
        ) : null}
        {searching ? (
          <div
            id={results.length > 0 ? "settings-search-results" : undefined}
            role={results.length > 0 ? "listbox" : undefined}
            aria-label={results.length > 0 ? "Settings search results" : undefined}
            className="flex flex-col gap-1"
          >
            {results.map((t, index) => (
              <button
                key={t.id}
                id={`settings-search-result-${t.id}`}
                type="button"
                role="option"
                aria-selected={index === activeResultIndex}
                tabIndex={-1}
                ref={index === activeResultIndex ? scrollRowIntoView : undefined}
                className={navRow(index === activeResultIndex)}
                onMouseMove={() => setActiveResultIndex(index)}
                onClick={() => chooseResult(t)}
              >
                <t.icon
                  className="size-4 shrink-0"
                  strokeWidth={1.75}
                />
                {t.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {SETTINGS_NAV_GROUPS.map((group, index) => (
              <div
                key={index}
                role="group"
                aria-label={group.heading ?? undefined}
                className="flex flex-col gap-1"
              >
                {group.heading ? (
                  // The group carries this label; a heading is not a valid list child.
                  <h3
                    aria-hidden="true"
                    className="text-sidebar-muted-foreground/80 px-2 text-xs font-medium"
                  >
                    {group.heading}
                  </h3>
                ) : null}
                {group.tabs.map((id) => {
                  const entry = TABS.find((t) => t.id === id)!;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-current={tab === id ? "page" : undefined}
                      className={navRow(tab === id)}
                      onClick={() => onSelect(id)}
                    >
                      <entry.icon
                        className="size-4 shrink-0"
                        strokeWidth={1.75}
                      />
                      {entry.label}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </nav>
  );
}

/**
 * Settings as an in-app modal over the file browser (no separate window): the
 * app behind is dimmed and blurred, and its shortcuts idle while a dialog owns
 * the interaction.
 */
export function SettingsDialog(): React.JSX.Element {
  const { settingsOpen } = useAppState();
  const [tab, setTab] = useState<TabId>("general");
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [concurrencyText, setConcurrencyText] = useState("");
  const [dbPath, setDbPath] = useState<string | null>(null);
  const [dbPathFailed, setDbPathFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheck>({ status: "idle" });
  const [updateDownload, setUpdateDownload] = useState<UpdateDownloadState | null>(null);
  const [copiedInfo, setCopiedInfo] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);

  useEffect(() => {
    function adopt(next: Preferences): void {
      setPrefs(next);
      setConcurrencyText(String(next.defaultConcurrency));
    }
    void window.crane.prefs.get().then(adopt);
    void window.crane.app
      .databasePath()
      .then(setDbPath)
      .catch(() => setDbPathFailed(true));
    void window.crane.app
      .info()
      .then(setAppInfo)
      .catch(() => setAppInfo(null));
    const offPrefs = window.crane.prefs.onChange(adopt);
    const offDownload = window.crane.app.onUpdateDownloadState(setUpdateDownload);
    return () => {
      offPrefs();
      offDownload();
    };
  }, []);

  function requestSettingsClose(): void {
    // Closing unmounts a focused field without a blur, so commit-on-blur rows
    // would drop what was typed. Blur first so they commit.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && popupRef.current?.contains(focused)) focused.blur();
    setSettingsOpen(false);
  }

  function save(patch: Partial<Preferences>): void {
    void window.crane.prefs.set(patch).then(setPrefs);
  }

  function onConcurrencyChange(value: string): void {
    setConcurrencyText(value);
    const n = Number.parseInt(value, 10);
    if (Number.isInteger(n) && n >= MIN_CONCURRENCY && n <= MAX_CONCURRENCY) save({ defaultConcurrency: n });
  }

  function copyDbPath(): void {
    if (dbPath === null) return;
    void navigator.clipboard.writeText(dbPath).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  async function checkNow(): Promise<void> {
    setUpdateCheck({ status: "checking" });
    setUpdateDownload(null);
    try {
      const info = await window.crane.app.checkForUpdate();
      setUpdateCheck(info ? { status: "available", info } : { status: "current" });
    } catch {
      setUpdateCheck({ status: "failed" });
    }
  }

  function startUpdate(info: UpdateInfo): void {
    setUpdateDownload({ status: "downloading", version: info.version, receivedBytes: 0, totalBytes: 0 });
    void window.crane.app.downloadUpdate(info).catch((err: unknown) => {
      setUpdateDownload({
        status: "error",
        version: info.version,
        receivedBytes: 0,
        totalBytes: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  function copyVersionInfo(): void {
    if (appInfo === null) return;
    const text = `Crane ${appInfo.version} · Electron ${appInfo.electron} · macOS ${appInfo.systemVersion} · ${appInfo.arch}`;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedInfo(true);
      setTimeout(() => setCopiedInfo(false), 1500);
    });
  }

  function stepConcurrency(delta: number): void {
    if (prefs === null) return;
    const next = Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, prefs.defaultConcurrency + delta));
    setConcurrencyText(String(next));
    save({ defaultConcurrency: next });
  }

  const downloadState =
    updateCheck.status === "available" && updateDownload?.version === updateCheck.info.version ? updateDownload : null;
  const updateDownloading = downloadState?.status === "downloading";
  const updateDownloaded = downloadState?.status === "done";
  const updateDownloadFailed = downloadState?.status === "error";
  const updateBusy = updateDownloading || updateDownloaded;

  const updateNote =
    updateCheck.status === "checking"
      ? "Checking GitHub Releases…"
      : updateCheck.status === "current"
        ? "You’re running the latest version."
        : updateCheck.status === "available"
          ? updateDownloading && downloadState
            ? downloadState.totalBytes > 0
              ? `Downloading ${formatBytes(downloadState.receivedBytes)} of ${formatBytes(downloadState.totalBytes)}…`
              : `Downloading ${formatBytes(downloadState.receivedBytes)}…`
            : updateDownloaded
              ? "Saved to Downloads and opened — Crane is closing, drag it into Applications."
              : updateDownloadFailed
                ? "Couldn’t download the update. Try again."
                : `Crane ${updateCheck.info.version} is available.`
          : updateCheck.status === "failed"
            ? "Couldn’t reach GitHub Releases. Try again."
            : "Checks GitHub Releases now instead of waiting for the scheduled check.";

  const updateAction =
    updateCheck.status === "checking"
      ? "Checking…"
      : updateCheck.status === "available"
        ? updateBusy
          ? "Updating…"
          : updateCheck.info.dmgUrl
            ? "Update"
            : "View Release"
        : updateCheck.status === "failed"
          ? "Try Again"
          : updateCheck.status === "current"
            ? "Check Again"
            : "Check Now";

  return (
    <DialogPrimitive.Root
      open={settingsOpen}
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) requestSettingsClose();
      }}
    >
      {/* Nested inside the Settings root so Base UI treats it as a child dialog:
          Escape, focus trapping, and stacking all defer from Settings to it. */}
      <FavoriteDialog />
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="dialog-backdrop ease-entrance fixed inset-0 z-50 transition-all duration-200 data-ending-style:opacity-0 data-ending-style:duration-[160ms] data-starting-style:opacity-0" />
        <DialogPrimitive.Viewport
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 lg:p-10"
          onPointerDown={(event) => {
            backdropPressRef.current = event.target === event.currentTarget;
          }}
          onClick={(event) => {
            if (backdropPressRef.current && event.target === event.currentTarget) requestSettingsClose();
            backdropPressRef.current = false;
          }}
        >
          <DialogPrimitive.Popup
            ref={popupRef}
            initialFocus={popupRef}
            finalFocus={false}
            aria-label="Settings"
            className="bg-background text-foreground ease-entrance relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden transition-[opacity,scale] duration-200 outline-none [-webkit-app-region:no-drag] data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-ending-style:duration-[160ms] data-starting-style:scale-[0.985] data-starting-style:opacity-0 sm:max-h-[44rem] sm:max-w-[60rem] sm:rounded-2xl sm:border sm:shadow-2xl/40"
          >
            <header className="flex h-12 shrink-0 items-center border-b ps-5 pe-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium">
                <span className="text-muted-foreground shrink-0">Settings</span>
                <span
                  aria-hidden="true"
                  className="text-muted-foreground/60 shrink-0"
                >
                  /
                </span>
                <span className="truncate">{TABS.find((t) => t.id === tab)!.label}</span>
              </div>
              <DialogPrimitive.Close
                aria-label="Close (Esc)"
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="ms-auto"
                  />
                }
              >
                <XIcon />
              </DialogPrimitive.Close>
            </header>
            <div className="flex min-h-0 flex-1">
              <SettingsSidebarNav
                tab={tab}
                onSelect={setTab}
              />
              <div className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto w-full max-w-2xl px-5 py-5">
                  {tab === "keybindings" ? (
                    <KeybindingsPanel />
                  ) : prefs === null ? null : tab === "general" ? (
                    <GeneralPanel
                      prefs={prefs}
                      save={save}
                    />
                  ) : tab === "appearance" ? (
                    <AppearancePanel
                      prefs={prefs}
                      save={save}
                    />
                  ) : tab === "favorites" ? (
                    <FavoritesPanel />
                  ) : tab === "transfers" ? (
                    <TransfersPanel
                      prefs={prefs}
                      save={save}
                      concurrencyText={concurrencyText}
                      onConcurrencyChange={onConcurrencyChange}
                      setConcurrencyText={setConcurrencyText}
                      stepConcurrency={stepConcurrency}
                    />
                  ) : tab === "updates" ? (
                    <UpdatesPanel
                      prefs={prefs}
                      save={save}
                    />
                  ) : tab === "advanced" ? (
                    <AdvancedPanel
                      prefs={prefs}
                      save={save}
                      dbPath={dbPath}
                      dbPathFailed={dbPathFailed}
                      copied={copied}
                      copyDbPath={copyDbPath}
                    />
                  ) : tab === "about" ? (
                    <AboutPanel
                      appInfo={appInfo}
                      updateNote={updateNote}
                      updateAction={updateAction}
                      updateCheck={updateCheck}
                      checkNow={checkNow}
                      startUpdate={startUpdate}
                      updateBusy={updateBusy}
                      copiedInfo={copiedInfo}
                      copyVersionInfo={copyVersionInfo}
                    />
                  ) : null}
                </div>
              </div>
            </div>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
