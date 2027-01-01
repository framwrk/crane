import type { Appearance, Preferences, RowDensity } from "@shared/prefs/prefs.types";
import {
  ArrowDown,
  ArrowDownLeft,
  ArrowDownRight,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bot,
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
  Sparkles,
  Star,
  Trash2,
  XIcon,
} from "lucide-react";
import { CHANGELOG, releaseDateLabel } from "@/lib/changelog";
import type { CommandId, KeybindingCommand } from "@shared/keybindings/keybinding.types";
import { Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GlassMaterial, GlassTheme } from "@shared/appearance/glass.utils";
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
import {
  type SettingsTabRequest,
  clearSettingsTabRequest,
  invokeOrToast,
  pushToast,
  setAddingFavorite,
  setEditingFavorite,
  setSettingsOpen,
  settingsDialog,
  useAppState,
} from "@/store/pane.store";
import type { SortDir, SortKey } from "@shared/fs/fs.types";
import {
  acknowledgeGlassPreferences,
  beginGlassSave,
  clearGlassSaveDrafts,
  createGlassSaveState,
  setGlassDraftValue,
  settleGlassSave,
} from "@shared/appearance/glass-save.utils";
import { activateUpdateButton, useUpdateState } from "@/store/update.store";
import { clearGlassDraft, setGlassDraft } from "@/lib/theme.utils";
import { displayParts, eventToKey, findConflict, formatKey, validateKey } from "@shared/keybindings/keybinding.utils";
import { findRelease, parseReleaseNotes } from "@shared/changelog/changelog.utils";
import { hasPrimaryModifier, isLinux, isWindows, platform, usesPcKeys } from "@shared/platform/platform.utils";
import { isKeybindingRecorderOpen, setKeybindingRecording, useKeybindings } from "@/store/keybinding.store";
import { loadPreferences, savePreferences, useLoadedPreferences } from "@/store/preferences.store";
import { removeFavorite, reorderFavorites, requestFavoriteConnection } from "@/store/favorite.store";
import {
  speedLimitBounds,
  speedLimitDisplayValue,
  speedLimitFromDisplayValue,
  speedLimitStep,
} from "@/lib/transfer-speed-limit.utils";
import { updateApplyText, versionLabel } from "@/lib/update-state.utils";
import { APPEARANCE_SETTINGS_KEYWORDS } from "@/lib/settings-search.constants";
import type { AgentSetup } from "@shared/agent/agent.types";
import type { AppInfo } from "@shared/app/app.types";
import { Button } from "@renderer/components/ui/button";
import type { ChangelogRelease } from "@shared/changelog/changelog.types";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { Favorite } from "@shared/favorite/favorite.types";
import { FavoriteDialog } from "@renderer/components/connection/FavoriteDialog";
import { Input } from "@renderer/components/ui/input";
import { LABEL_COLOR_CLASSES } from "@shared/favorite/favorite.constants";
import type { LucideIcon } from "lucide-react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { ModalDialog } from "@renderer/components/feedback/ModalDialog";
import { ReleaseSections } from "@renderer/components/feedback/ReleaseNotes";
import { Switch as SettingsSwitchPrimitive } from "@base-ui/react/switch";
import type { UpdateInfo } from "@shared/update/update.types";
import appIcon from "@renderer/assets/crane-icon.png";
import { cn } from "@renderer/lib/utils";
import { compareVersions } from "@shared/version/version.utils";
import { formatBytes } from "@renderer/lib/format.utils";
import { glassMapping } from "@shared/appearance/glass.utils";
import { glassPlateFor } from "@/lib/glass-plates";
import { matchesSettingsSearch } from "@/lib/settings-search.utils";
import { restoreSettingsOpener } from "@/lib/settings-focus.utils";
import { useAgentState } from "@/store/agent.store";

type TabId =
  | "general"
  | "appearance"
  | "favorites"
  | "transfers"
  | "agents"
  | "keybindings"
  | "updates"
  | "advanced"
  | "whats-new"
  | "about";

type EscapeHandler = () => boolean;
const SettingsEscapeContext = createContext<{ current: EscapeHandler[] } | null>(null);

/** Registers an inline layer that consumes Escape before search or close. */
function useSettingsEscape(active: boolean, handler: EscapeHandler): void {
  const layers = useContext(SettingsEscapeContext);
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  }, [handler]);
  useEffect(() => {
    if (!active || !layers) return;
    const registry = layers.current;
    const entry = (): boolean => latest.current();
    registry.push(entry);
    return () => {
      const index = registry.lastIndexOf(entry);
      if (index >= 0) registry.splice(index, 1);
    };
  }, [active, layers]);
}

const TABS: { id: TabId; label: string; icon: LucideIcon; keywords?: string[] }[] = [
  { id: "general", label: "General", icon: Settings2 },
  {
    id: "appearance",
    label: "Appearance",
    icon: Contrast,
    keywords: [...APPEARANCE_SETTINGS_KEYWORDS],
  },
  { id: "favorites", label: "Favorites", icon: Star },
  { id: "transfers", label: "Transfers", icon: ArrowUpDown },
  {
    id: "agents",
    label: "Agent Access",
    icon: Bot,
    keywords: ["agent", "agents", "mcp", "claude", "claude code", "claude desktop", "t3 code", "ai", "automation"],
  },
  { id: "keybindings", label: "Keybindings", icon: Keyboard },
  { id: "updates", label: "Updates", icon: RefreshCw },
  { id: "advanced", label: "Advanced", icon: Cog },
  {
    id: "whats-new",
    label: "What’s New",
    icon: Sparkles,
    keywords: ["changelog", "release notes", "whats new", "what's new", "version history"],
  },
  { id: "about", label: "About", icon: Info },
];

const SETTINGS_NAV_GROUPS: { label?: string; tabs: TabId[] }[] = [
  { tabs: ["general", "appearance"] },
  { tabs: ["favorites", "transfers", "agents"] },
  { tabs: ["keybindings"] },
  { label: "Maintenance", tabs: ["updates", "advanced", "whats-new"] },
];
function navRow(active: boolean): string {
  return cn(
    "focus-visible:ring-ring/55 flex h-7 w-full items-center gap-2 rounded-[8px] px-1.5 text-left text-[13px] outline-none transition-colors duration-[120ms] focus-visible:ring-2",
    active ? "bg-[var(--fill-selected-inactive)] text-foreground font-medium" : "text-foreground hover:bg-[var(--fill-hover)]",
  );
}

function NavTile({ id, icon: Icon }: { id: TabId; icon: LucideIcon }): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      className="grid size-5 shrink-0 place-items-center rounded-[5px] text-white/90 shadow-[var(--settings-tile-edge)]"
      style={{
        background: `linear-gradient(180deg, var(--settings-tile-${id}-top), var(--settings-tile-${id}-bottom))`,
      }}
    >
      <Icon
        className="size-[13px]"
        strokeWidth={1.75}
      />
    </span>
  );
}

const REPO_URL = "https://github.com/framwrk/crane";
const RELEASES_URL = `${REPO_URL}/releases`;
const ROADMAP_URL = `${REPO_URL}/blob/main/ROADMAP.md`;
const ISSUES_URL = `${REPO_URL}/issues`;
const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;
const AUTHOR_URL = "https://github.com/framwrk";

const APPEARANCES: Record<Appearance, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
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
  title?: string;
  action?: React.ReactNode;
  footnote?: React.ReactNode;
  footnoteId?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section className="mt-6 first:mt-1">
      {title !== undefined && title !== "" && (
        <div className="mb-2 flex min-h-5 items-center justify-between pl-3">
          <h2 className="text-foreground text-[13px] leading-4 font-semibold">{title}</h2>
          {action}
        </div>
      )}
      <div className="overflow-hidden rounded-[10px] bg-[var(--settings-card)] shadow-[var(--settings-card-edge)]">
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

function Row({
  label,
  description,
  descriptionId,
  indent,
  separated,
  htmlFor,
  labelId,
  children,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  descriptionId?: string;
  indent?: boolean;
  separated?: boolean;
  htmlFor?: string;
  labelId?: string;
  children?: React.ReactNode;
}): React.JSX.Element {
  const id = descriptionId ?? (htmlFor ? `${htmlFor}-desc` : undefined);
  const two = description !== undefined;
  return (
    <div
      className={cn("relative flex items-center gap-4 px-3", two ? "min-h-[52px] py-[9px]" : "min-h-10 py-2", indent && "pl-8")}
    >
      {separated && (
        <span
          aria-hidden="true"
          className="absolute inset-x-3 top-0 h-[0.5px] bg-[var(--hairline)]"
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
          <span
            id={labelId}
            className="text-foreground block text-[13px] leading-[18px]"
          >
            {label}
          </span>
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
        "focus-visible:ring-ring/55 relative flex min-h-10 w-full items-center gap-4 px-3 py-2 text-left outline-none hover:bg-[var(--fill-hover)] focus-visible:ring-2 focus-visible:ring-inset",
        separated && "before:absolute before:inset-x-3 before:top-0 before:h-[0.5px] before:bg-[var(--hairline)]",
      )}
      onClick={() => void invokeOrToast(window.crane.app.openExternal(href), "Couldn't open link")}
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
    <div className="flex h-6 w-3.5 flex-col overflow-hidden rounded-[5px] bg-[var(--fill)] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]">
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
      <span className="h-[0.5px] bg-[var(--hairline-strong)]" />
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
  stepDown,
  decimals,
  subject,
  describedBy,
  ariaLabel,
  unit,
  onChange,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** Stepper size when decreasing; defaults to `step`. */
  stepDown?: number;
  /** Allow fractional values with this many decimal places; omit for integers. */
  decimals?: number;
  subject: string;
  describedBy?: string;
  ariaLabel?: string;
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

  function round(next: number): number {
    if (decimals === undefined) return next;
    const scale = 10 ** decimals;
    return Math.round(next * scale) / scale;
  }

  return (
    <div className="flex items-center gap-1">
      <input
        id={id}
        inputMode={decimals === undefined ? "numeric" : "decimal"}
        role="spinbutton"
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        className="text-foreground focus-visible:ring-ring/55 h-6 w-16 rounded-[6px] bg-[var(--fill)] px-2 text-center text-[13px] tabular-nums shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] outline-none focus-visible:ring-2"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const parsed = decimals === undefined ? Number.parseInt(e.target.value, 10) : Number.parseFloat(e.target.value);
          if (Number.isFinite(parsed) && parsed >= min && parsed <= max) onChange(round(parsed));
        }}
        onBlur={() => setText(String(value))}
      />
      <Stepper
        subject={subject}
        onStep={(delta) => onChange(clamp(round(value + delta * (delta < 0 ? (stepDown ?? step) : step))))}
        canDecrement={value > min}
        canIncrement={value < max}
      />
      {unit && <span className="text-text-secondary min-w-11 text-[12px]">{unit}</span>}
    </div>
  );
}

function focusCheckedRadio(id: string, value: string): void {
  requestAnimationFrame(() => {
    const target =
      document.querySelector<HTMLElement>(`#${CSS.escape(id)} [role="radio"][data-value="${CSS.escape(value)}"]`) ??
      document.querySelector<HTMLElement>(`#${CSS.escape(id)} [role="radio"][aria-checked="true"]`);
    target?.focus();
  });
}

function SettingsSwitch({ className, ...props }: SettingsSwitchPrimitive.Root.Props): React.JSX.Element {
  return (
    <SettingsSwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "data-checked:bg-primary focus-visible:ring-ring/55 focus-visible:ring-offset-background inline-flex h-5 w-8 shrink-0 items-center rounded-full bg-[var(--switch-off,rgba(120,120,128,0.32))] p-[2px] transition-colors duration-[160ms] outline-none focus-visible:ring-[3px] focus-visible:ring-offset-1 data-disabled:cursor-not-allowed data-disabled:opacity-50 motion-reduce:transition-none",
        className,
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
          "h-7 gap-1.5 rounded-[6px] border-0 bg-transparent py-0 pr-1 pl-1.5 text-[13px] shadow-none hover:bg-[var(--fill-hover)] [&>svg]:hidden",
          className,
        )}
      >
        <SelectValue />
        <span className="text-text-secondary grid size-[18px] shrink-0 place-items-center rounded-full bg-[var(--fill)]">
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
  labelledBy,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  labelledBy?: string;
  value: T;
  options: { value: T; label: string; icon?: LucideIcon }[];
  onChange: (value: T) => void;
}): React.JSX.Element {
  function move(delta: number): void {
    const index = options.findIndex((option) => option.value === value);
    const next = options[(index + delta + options.length) % options.length];
    if (next) {
      onChange(next.value);
      focusCheckedRadio(id, next.value);
    }
  }
  return (
    <div
      role="radiogroup"
      id={id}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      className="flex h-7 items-center rounded-full bg-[var(--fill)] p-0.5"
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          move(event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1);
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
            data-value={option.value}
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              if (!checked) onChange(option.value);
            }}
            className={cn(
              "focus-visible:ring-ring/55 flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium transition-colors duration-[120ms] outline-none focus-visible:ring-2",
              checked
                ? "text-foreground bg-[var(--thumb)] shadow-[0_0.5px_1px_rgba(0,0,0,0.2)]"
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
          description={`Also toggled with ${formatKey("cmd+shift+.")} in the file browser.`}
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
            data-value={tileValue}
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              if (!checked) onChange(tileValue);
            }}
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
            <span className={cn("text-[12px] leading-4", checked ? "text-foreground font-semibold" : "text-text-secondary")}>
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
      className="mx-3 mb-3.5 overflow-hidden rounded-[8px] bg-[var(--workspace)] shadow-[inset_0_0_0_0.5px_var(--hairline)]"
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
                className={cn(
                  "size-4 shrink-0",
                  row.kind === "folder" ? "text-primary fill-primary/90" : "text-text-secondary",
                )}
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
  const segments = [platform.systemDrive, ...(isLinux ? ["home", "shared"] : ["Users", "Shared"]), "Projects"];
  return (
    <div
      aria-hidden="true"
      className="mx-3 mb-3.5 flex min-h-8 flex-wrap items-center rounded-[8px] bg-[var(--workspace)] px-2 py-1 shadow-[inset_0_0_0_0.5px_var(--hairline)]"
    >
      {segments.map((segment, index) => (
        <span
          key={segment}
          className="flex items-center"
        >
          {index > 0 &&
            (icons ? (
              <ChevronRight
                className="text-text-tertiary mx-[3px] size-2.5"
                strokeWidth={1.75}
              />
            ) : (
              <span className="text-text-tertiary px-[3px] text-[13px]">/</span>
            ))}
          <span
            className={cn(
              "flex items-center gap-1 px-1",
              icons ? "text-[12px]" : "text-[13px]",
              index === segments.length - 1 ? "text-foreground" : "text-text-secondary",
            )}
          >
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

function useReducedTransparency(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-transparency: reduce)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-transparency: reduce)");
    const onChange = (): void => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

function useSystemDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (): void => setDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return dark;
}

function SolidCap(): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      className="size-3.5"
    >
      <rect
        x="2"
        y="2"
        width="10"
        height="10"
        rx="3"
        fill="currentColor"
      />
    </svg>
  );
}

function GlassCap(): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      className="size-3.5"
    >
      <rect
        x="2"
        y="2"
        width="10"
        height="10"
        rx="3"
        fill="var(--fill)"
        stroke="currentColor"
        strokeWidth="1"
      />
      <path
        d="M4.5 9 6.5 7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="round"
        opacity="0.65"
      />
      <path
        d="M6.5 10 9 7.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="round"
        opacity="0.4"
      />
    </svg>
  );
}

function ColorCaps({ filled }: { filled: boolean }): React.JSX.Element {
  const centers = [
    [7, 4.6],
    [4.5, 9.2],
    [9.5, 9.2],
  ] as const;
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      className="size-3.5"
    >
      {centers.map(([cx, cy], index) => (
        <circle
          key={`${cx}-${cy}`}
          cx={cx}
          cy={cy}
          r="3.2"
          fill={filled ? ["#FF453A", "#FFD60A", "#0A84FF"][index] : "none"}
          fillOpacity={filled ? 0.85 : 0}
          stroke={filled ? "none" : "currentColor"}
          strokeWidth="1"
        />
      ))}
    </svg>
  );
}

function GlassCapButton({ side, label }: { side: "left" | "right"; label: string }): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      title={label}
      className="text-text-secondary grid size-[18px] place-items-center"
    >
      {side === "left" ? <SolidCap /> : <GlassCap />}
    </span>
  );
}

function ColorCapButton({ side, label }: { side: "left" | "right"; label: string }): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      title={label}
      className="text-text-secondary grid size-[18px] place-items-center"
    >
      <ColorCaps filled={side === "right"} />
    </span>
  );
}

function GlassSlider({
  label,
  id,
  value,
  savedValue,
  defaultValue,
  ticks,
  disabled,
  valueText,
  leftCap,
  rightCap,
  onInput,
  onCommit,
}: {
  label: string;
  id: string;
  value: number;
  savedValue: number;
  defaultValue: number;
  ticks: number[];
  disabled: boolean;
  valueText: (value: number) => string;
  leftCap: React.ReactNode;
  rightCap: React.ReactNode;
  onInput: (value: number) => void;
  onCommit: (value: number) => void;
}): React.JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const valueRef = useRef(value);
  const savedRef = useRef(savedValue);
  const lastCommitted = useRef(savedValue);
  const knobPress = useRef(false);
  const pointerId = useRef<number | null>(null);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);
  useEffect(() => {
    savedRef.current = savedValue;
  }, [savedValue]);
  useEffect(() => {
    if (!disabled) return;
    dragging.current = false;
    const track = trackRef.current;
    const id = pointerId.current;
    if (track && id !== null && track.hasPointerCapture(id)) track.releasePointerCapture(id);
    pointerId.current = null;
    if (track && document.activeElement === track) track.blur();
  }, [disabled]);

  function valueAt(clientX: number): number {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect) return value;
    const usable = rect.width - 26;
    const raw = usable > 0 ? ((clientX - rect.left - 13) / usable) * 100 : value;
    const clamped = Math.max(0, Math.min(100, Math.round(raw)));
    const snapped = ticks.find((tick) => Math.abs(tick - clamped) <= 3);
    return snapped ?? clamped;
  }

  function update(clientX: number): void {
    const next = valueAt(clientX);
    if (next === valueRef.current) return;
    valueRef.current = next;
    onInput(next);
  }

  function commit(): void {
    if (!dragging.current) return;
    dragging.current = false;
    pointerId.current = null;
    lastCommitted.current = valueRef.current;
    onCommit(valueRef.current);
  }

  function reset(): void {
    valueRef.current = defaultValue;
    lastCommitted.current = defaultValue;
    onInput(defaultValue);
    onCommit(defaultValue);
  }

  function pointerOverKnob(clientX: number): boolean {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect) return false;
    const knobX = rect.left + 13 + (rect.width - 26) * (valueRef.current / 100);
    return Math.abs(clientX - knobX) <= 13;
  }

  function resetIfOnKnob(event: React.MouseEvent<HTMLDivElement>): void {
    if (!knobPress.current) return;
    event.stopPropagation();
    reset();
  }

  return (
    <div
      className={cn(
        "grid h-[34px] grid-cols-[56px_18px_1fr_18px] items-center gap-2 select-none",
        disabled && "pointer-events-none opacity-40",
      )}
    >
      <span className="text-text text-[13px]">{label}</span>
      {leftCap}
      <div
        ref={trackRef}
        role="slider"
        id={id}
        tabIndex={disabled ? -1 : 0}
        aria-label={`Liquid Glass ${label.toLowerCase()}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={valueText(value)}
        aria-disabled={disabled}
        className="group relative h-5 outline-none"
        onPointerDown={(event) => {
          if (disabled) return;
          pointerId.current = event.pointerId;
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onMouseDown={(event) => {
          if (disabled || event.detail >= 2) return;
          knobPress.current = pointerOverKnob(event.clientX);
          dragging.current = true;
          update(event.clientX);
        }}
        onPointerMove={(event) => {
          if (disabled) return;
          if (dragging.current) update(event.clientX);
        }}
        onPointerUp={() => {
          if (disabled) return;
          pointerId.current = null;
          commit();
        }}
        onPointerCancel={() => {
          if (disabled) return;
          pointerId.current = null;
          commit();
        }}
        onDoubleClick={resetIfOnKnob}
        onBlur={() => {
          if (disabled) return;
          dragging.current = false;
          if (valueRef.current !== savedRef.current && valueRef.current !== lastCommitted.current) {
            lastCommitted.current = valueRef.current;
            onCommit(valueRef.current);
          }
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          let next = valueRef.current;
          if (event.key === "ArrowLeft" || event.key === "ArrowDown") next -= 5;
          else if (event.key === "ArrowRight" || event.key === "ArrowUp") next += 5;
          else if (event.key === "PageDown") next -= 25;
          else if (event.key === "PageUp") next += 25;
          else if (event.key === "Home") next = 0;
          else if (event.key === "End") next = 100;
          else return;
          event.preventDefault();
          next = Math.max(0, Math.min(100, next));
          valueRef.current = next;
          onInput(next);
        }}
        onKeyUp={(event) => {
          if (disabled) return;
          if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) {
            lastCommitted.current = valueRef.current;
            onCommit(valueRef.current);
          }
        }}
      >
        <span className="absolute inset-x-[13px] top-[8px] h-1 rounded-full bg-[var(--fill-pressed)] shadow-[inset_0_0_0_0.5px_var(--hairline)]" />
        {ticks.map((tick) => (
          <span
            key={tick}
            aria-hidden="true"
            className={cn(
              "bg-text-tertiary absolute top-[21px] size-[3px] -translate-x-1/2 rounded-full",
              tick === defaultValue && "bg-text-secondary top-[20.5px] size-1",
            )}
            style={{ left: `calc(13px + (100% - 26px) * ${tick / 100})` }}
          />
        ))}
        <span
          className="absolute top-px h-[18px] w-[26px] -translate-x-1/2 rounded-full bg-white shadow-[0_0_0_0.5px_rgba(0,0,0,0.18),0_1px_3px_rgba(0,0,0,0.3)] group-focus-visible:shadow-[0_0_0_0.5px_rgba(0,0,0,0.18),0_1px_3px_rgba(0,0,0,0.3),0_0_0_3px_color-mix(in_srgb,var(--accent)_55%,transparent)]"
          style={{ left: `calc(13px + (100% - 26px) * ${value / 100})` }}
        />
      </div>
      {rightCap}
    </div>
  );
}

function GlassPreview({
  theme,
  material,
  systemVersion,
}: {
  theme: GlassTheme;
  material: GlassMaterial;
  systemVersion: string | null;
}): React.JSX.Element {
  const plate = glassPlateFor(systemVersion, theme, material);
  const [previousPlate, setPreviousPlate] = useState<string | null>(null);
  const lastPlate = useRef({ plate, theme, material });
  useLayoutEffect(() => {
    const previous = lastPlate.current;
    if (previous.plate !== plate) {
      setPreviousPlate(previous.theme === theme && previous.material !== material ? previous.plate : null);
    }
    lastPlate.current = { plate, theme, material };
  }, [plate, theme, material]);
  useEffect(() => {
    if (!previousPlate) return;
    const timer = setTimeout(() => setPreviousPlate(null), 170);
    return () => clearTimeout(timer);
  }, [previousPlate]);

  const rows = [
    { name: "assets", icon: Folder, filled: true },
    { name: "config", icon: Folder, filled: true },
    { name: "README.md", icon: FileText, filled: false },
    { name: "backup.tar.gz", icon: FileArchive, filled: false },
  ];
  return (
    <div
      aria-hidden="true"
      className="relative isolate mx-3 mb-1 h-[156px] overflow-hidden rounded-[10px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]"
    >
      <div className="glass-preview-backdrop" />
      <div className="glass-preview-window absolute top-[18px] left-1/2 h-[160px] w-[380px] -translate-x-1/2 overflow-hidden rounded-[9px] shadow-[0_0_0_0.5px_rgba(0,0,0,0.35),0_8px_24px_rgba(0,0,0,0.35)]">
        <div
          className="glass-preview-plate"
          style={{ backgroundImage: `url("${plate}")` }}
        />
        {previousPlate && (
          <div
            key={previousPlate}
            className="glass-preview-plate glass-preview-plate-fade"
            style={{ backgroundImage: `url("${previousPlate}")` }}
          />
        )}
        <div className="glass-preview-inactive-base" />
        <div className="glass-preview-tint" />
        <div className="glass-preview-mute" />
        <div className="glass-preview-sidebar absolute top-[5px] bottom-[5px] left-[5px] w-[122px] rounded-[7px] px-1.5 py-[7px] text-[9px] leading-3 text-[var(--text)] shadow-[inset_0_0_0_0.5px_var(--hairline)]">
          <div className="mb-1.5 ml-0.5 flex gap-1">
            <span className="size-[7px] rounded-full bg-[#FF5F57]" />
            <span className="size-[7px] rounded-full bg-[#FEBC2E]" />
            <span className="size-[7px] rounded-full bg-[#28C840]" />
          </div>
          <div className="mb-1.5 flex h-[17px] items-center gap-1 rounded-[5px] bg-[var(--fill)] px-1.5 text-[var(--text-secondary)]">
            <Server className="size-[9px] shrink-0" />
            Connect to Server
          </div>
          <div className="text-text-secondary mt-1.5 mb-0.5 px-1 text-[8px] font-semibold">Devices</div>
          <div className="flex h-4 items-center gap-1 rounded-[4px] px-1">
            <HardDrive className="size-[9px] shrink-0 text-[var(--text-secondary)]" />
            <span className="truncate">{platform.systemDrive}</span>
          </div>
          <div className="text-text-secondary mt-1.5 mb-0.5 px-1 text-[8px] font-semibold">Favorites</div>
          {["Staging — web-01", "Production site"].map((item, index) => (
            <div
              key={item}
              className={cn(
                "flex h-4 items-center gap-1 rounded-[4px] px-1",
                index === 1 && "bg-[var(--fill-selected-inactive)]",
              )}
            >
              <Server className="size-[9px] shrink-0 text-[var(--text-secondary)]" />
              <span className="truncate">{item}</span>
            </div>
          ))}
        </div>
        <div className="glass-preview-toolbar absolute top-0 right-0 left-[134px] flex h-7 items-center gap-1.5 px-2 text-[10px]">
          <span className="text-[var(--text-secondary)]">‹ ›</span>
          <span className="truncate">
            <span className="font-medium text-[var(--text)]">public</span>
            <span className="text-[var(--text-secondary)]"> — files.example.com</span>
          </span>
        </div>
        <div className="absolute top-7 right-[5px] bottom-[5px] left-[134px] rounded-[7px] bg-[var(--workspace)] px-1.5 py-[5px] text-[9px] text-[var(--text)] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]">
          {rows.map(({ name, icon: Icon, filled }) => (
            <div
              key={name}
              className="flex h-4 items-center gap-1.5 px-1"
            >
              <Icon
                className="size-[9px] shrink-0 text-[var(--accent)]"
                fill={filled ? "currentColor" : "none"}
                strokeWidth={1.5}
              />
              <span className="truncate">{name}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function AppearancePanel({
  prefs,
  save,
  systemVersion,
}: {
  prefs: Preferences;
  save: (patch: Partial<Preferences>) => Promise<Preferences | null>;
  systemVersion: string | null;
}): React.JSX.Element {
  const reducedTransparency = useReducedTransparency();
  const systemDark = useSystemDark();
  const [draftStrength, setDraftStrength] = useState<number | null>(null);
  const [draftColor, setDraftColor] = useState<number | null>(null);
  const saves = useRef(createGlassSaveState({ strength: prefs.glassStrength, color: prefs.glassColor }));
  const mounted = useRef(true);
  const glassDisabled = !prefs.glassEnabled || reducedTransparency;
  const strength = glassDisabled ? prefs.glassStrength : (draftStrength ?? prefs.glassStrength);
  const color = glassDisabled ? prefs.glassColor : (draftColor ?? prefs.glassColor);
  const theme: GlassTheme = prefs.appearance === "dark" || (prefs.appearance === "system" && systemDark) ? "dark" : "light";
  const material: GlassMaterial = glassMapping({
    theme,
    strength: prefs.glassStrength,
    color: prefs.glassColor,
    enabled: prefs.glassEnabled,
    reduceTransparency: reducedTransparency,
  }).material;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setGlassDraft(null);
    };
  }, []);

  useEffect(() => {
    acknowledgeGlassPreferences(saves.current, { strength: prefs.glassStrength, color: prefs.glassColor });
  }, [prefs.glassStrength, prefs.glassColor]);

  useEffect(() => {
    if (!glassDisabled) return;
    clearGlassSaveDrafts(saves.current);
    // Disabling the group must drop an in-progress draft and ignore any save
    // that resolves afterwards. This is a one-shot external reset, not a loop.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraftStrength(null);
    setDraftColor(null);
  }, [glassDisabled]);

  function changeStrength(value: number): void {
    setGlassDraftValue(saves.current, "strength", value);
    setDraftStrength(value);
    setGlassDraft({ strength: value });
  }

  function commitStrength(value: number): void {
    setDraftStrength(value);
    const revision = beginGlassSave(saves.current, "strength", value);
    void save({ glassStrength: value }).then((saved) => {
      if (saved === null) {
        const result = settleGlassSave(saves.current, "strength", revision, value, "failure");
        if (!mounted.current || !result.clearDraft || result.rollback === null) return;
        setDraftStrength(null);
        clearGlassDraft("strength");
        return;
      }
      const result = settleGlassSave(saves.current, "strength", revision, value, "success");
      if (!mounted.current || !result.clearDraft) return;
      setDraftStrength(null);
      clearGlassDraft("strength");
    });
  }

  function changeColor(value: number): void {
    setGlassDraftValue(saves.current, "color", value);
    setDraftColor(value);
    setGlassDraft({ color: value });
  }

  function commitColor(value: number): void {
    setDraftColor(value);
    const revision = beginGlassSave(saves.current, "color", value);
    void save({ glassColor: value }).then((saved) => {
      if (saved === null) {
        const result = settleGlassSave(saves.current, "color", revision, value, "failure");
        if (!mounted.current || !result.clearDraft || result.rollback === null) return;
        setDraftColor(null);
        clearGlassDraft("color");
        return;
      }
      const result = settleGlassSave(saves.current, "color", revision, value, "success");
      if (!mounted.current || !result.clearDraft) return;
      setDraftColor(null);
      clearGlassDraft("color");
    });
  }

  return (
    <div className="flex flex-col">
      <Section title="Appearance">
        <div
          role="radiogroup"
          id="pref-appearance"
          aria-label="Appearance"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowUp" && event.key !== "ArrowRight" && event.key !== "ArrowDown")
              return;
            event.preventDefault();
            const order: Appearance[] = ["system", "light", "dark"];
            const index = order.indexOf(prefs.appearance);
            const delta = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
            const next = order[(index + delta + order.length) % order.length];
            save({ appearance: next });
            focusCheckedRadio("pref-appearance", next);
          }}
        >
          <AppearanceTiles
            value={prefs.appearance}
            onChange={(appearance) => save({ appearance })}
          />
        </div>
        <p className="text-text-secondary px-3 pb-3 text-[12px] leading-4">
          System follows the {platform.os} appearance setting.
        </p>
        <Row
          label="Row density"
          labelId="pref-row-density-label"
          description={`${
            isLinux
              ? "Compact fits more rows"
              : `Compact matches ${platform.fileManager}’s ${isWindows ? "compact view" : "default density"}`
          }; comfortable adds breathing room to every row.`}
          separated
        >
          <Segmented
            id="pref-row-density"
            label="Row density"
            labelledBy="pref-row-density-label"
            value={prefs.rowDensity}
            options={[
              { value: "compact", label: "Compact", icon: Rows4 },
              { value: "comfortable", label: "Comfortable", icon: Rows3 },
            ]}
            onChange={(rowDensity) => save({ rowDensity })}
          />
        </Row>
        <DensityPreview density={prefs.rowDensity} />
        <Row
          label="Notification corner"
          description="Which bottom corner the transfer panel and notifications appear in."
          separated
          htmlFor="pref-transfer-panel-side"
        >
          <Segmented
            id="pref-transfer-panel-side"
            label="Notification corner"
            value={prefs.transferPanelSide}
            options={[
              { value: "left", label: "Bottom left", icon: ArrowDownLeft },
              { value: "right", label: "Bottom right", icon: ArrowDownRight },
            ]}
            onChange={(side) => save({ transferPanelSide: side })}
          />
        </Row>
      </Section>
      {/* Linux has no native glass for these to change. */}
      {!isLinux && (
        <Section
          title="Window"
          footnote="Glass shows while Crane is the front window. Panes, dialogs and the transfer panel stay solid."
        >
          <Row
            label="Liquid Glass"
            description="Lets the desktop show through the sidebar and toolbar."
            htmlFor="pref-liquid-glass"
          >
            <SettingsSwitch
              id="pref-liquid-glass"
              aria-describedby="pref-liquid-glass-desc"
              checked={prefs.glassEnabled}
              disabled={reducedTransparency}
              onCheckedChange={(checked) => save({ glassEnabled: checked })}
            />
          </Row>
          <GlassPreview
            theme={theme}
            material={material}
            systemVersion={systemVersion}
          />
          <div className="px-3 pb-2">
            <GlassSlider
              label="Strength"
              id="pref-liquid-glass-strength"
              value={strength}
              savedValue={prefs.glassStrength}
              defaultValue={50}
              ticks={[0, 25, 50, 75, 100]}
              disabled={glassDisabled}
              valueText={(value) => (value === 50 ? "Default" : value < 50 ? `More solid, ${value}%` : `More glass, ${value}%`)}
              leftCap={
                <GlassCapButton
                  side="left"
                  label="More solid"
                />
              }
              rightCap={
                <GlassCapButton
                  side="right"
                  label="More glass"
                />
              }
              onInput={changeStrength}
              onCommit={commitStrength}
            />
            <GlassSlider
              label="Color"
              id="pref-liquid-glass-color"
              value={color}
              savedValue={prefs.glassColor}
              defaultValue={0}
              ticks={[0, 50, 100]}
              disabled={glassDisabled}
              valueText={(value) => (value === 0 ? "Default" : `More color, ${value}%`)}
              leftCap={
                <ColorCapButton
                  side="left"
                  label="Less color"
                />
              }
              rightCap={
                <ColorCapButton
                  side="right"
                  label="More color"
                />
              }
              onInput={changeColor}
              onCommit={commitColor}
            />
          </div>
          {reducedTransparency && (
            <div className="mx-3 mb-3 flex items-start gap-2 rounded-[8px] bg-[var(--fill)] px-2.5 py-2 text-[12px] leading-4">
              <Info
                className="mt-0.5 size-3 shrink-0"
                strokeWidth={1.75}
              />
              <p className="text-text-secondary">
                <span className="text-text font-medium">Reduce transparency</span> is on in System Settings › Accessibility ›
                Display, so Crane uses solid backgrounds.
              </p>
            </div>
          )}
        </Section>
      )}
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
              aria-label={
                favorite.colorLabel === "custom" && favorite.customColor
                  ? `Label custom ${favorite.customColor}`
                  : `Label ${favorite.colorLabel}`
              }
              className={cn(
                "size-2 shrink-0 rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.2)]",
                LABEL_COLOR_CLASSES[favorite.colorLabel],
              )}
              style={favorite.colorLabel === "custom" ? { backgroundColor: favorite.customColor } : undefined}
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

function FavoritesPanel({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { favorites, connecting } = useAppState();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  useSettingsEscape(confirmingId !== null, () => {
    const id = confirmingId;
    setConfirmingId(null);
    setTimeout(() => {
      (
        document.querySelector<HTMLElement>(`[data-favorite-id="${id}"]`) ??
        document.querySelector<HTMLInputElement>('[role=dialog] input[aria-label="Search settings"]')
      )?.focus();
    }, 50);
    return true;
  });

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
    onClose();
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
              className="h-7 rounded-full bg-[var(--fill)] pl-8 text-[13px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]"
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
}: {
  prefs: Preferences;
  save: (patch: Partial<Preferences>) => void;
}): React.JSX.Element {
  const limitBounds = speedLimitBounds(prefs.speedUnit);
  const limitValue = speedLimitDisplayValue(prefs.speedLimitMBps, prefs.speedUnit);
  return (
    <div className="flex flex-col">
      <Section title="Connections">
        <Row
          label="Default concurrency"
          description="The number of parallel transfer channels; seeds the field in the connection dialog."
          htmlFor="pref-concurrency"
        >
          <NumberField
            id="pref-concurrency"
            value={prefs.defaultConcurrency}
            min={MIN_CONCURRENCY}
            max={MAX_CONCURRENCY}
            subject="default concurrency"
            describedBy="pref-concurrency-desc"
            onChange={(value) => save({ defaultConcurrency: value })}
          />
        </Row>
        <Row
          label="Speed limit"
          description="Caps Crane’s network transfers, uploads and downloads combined. Server-to-server copies run at about half the limit, since each byte is downloaded and uploaded."
          separated
          htmlFor="pref-speed-limit"
        >
          <SettingsSwitch
            id="pref-speed-limit"
            aria-describedby="pref-speed-limit-desc"
            checked={prefs.speedLimitEnabled}
            onCheckedChange={(checked) => save({ speedLimitEnabled: checked })}
          />
          {prefs.speedLimitEnabled && (
            <NumberField
              id="pref-speed-limit-value"
              value={limitValue}
              min={limitBounds.min}
              max={limitBounds.max}
              step={speedLimitStep(limitValue, 1)}
              stepDown={speedLimitStep(limitValue, -1)}
              decimals={1}
              subject="speed limit"
              describedBy="pref-speed-limit-desc"
              ariaLabel={limitBounds.ariaLabel}
              unit={limitBounds.unitLabel}
              onChange={(value) => save({ speedLimitMBps: speedLimitFromDisplayValue(value, prefs.speedUnit) })}
            />
          )}
        </Row>
        <Row
          label="Default keepalive"
          description="Keeps idle sessions alive; 0 disables it. Seeds the connection dialog’s field."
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
            unit="seconds"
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
      </Section>
      <Section
        title="Reliability"
        footnote="Rereads both source and staged copy before replacement. Adds disk and network traffic and requires read permission. Applies to new transfers."
        footnoteId="note-verify-copied-files"
      >
        <Row
          label="Verify copied files with SHA-256"
          htmlFor="pref-verify-copied-files"
        >
          <SettingsSwitch
            id="pref-verify-copied-files"
            aria-describedby="note-verify-copied-files"
            checked={prefs.verifyCopiedFiles}
            onCheckedChange={(checked) => save({ verifyCopiedFiles: checked })}
          />
        </Row>
        <Row
          label="Keep unfinished transfers for next launch"
          description="Quitting saves copies between local folders and saved SFTP, SCP, FTP or FTPS servers so you can review and resume them. Applies to new transfers."
          separated
          htmlFor="pref-keep-unfinished-transfers"
        >
          <SettingsSwitch
            id="pref-keep-unfinished-transfers"
            aria-describedby="pref-keep-unfinished-transfers-desc"
            checked={prefs.keepUnfinishedTransfers}
            onCheckedChange={(checked) => save({ keepUnfinishedTransfers: checked })}
          />
        </Row>
        <Row
          label="Stall timeout"
          description="A transfer with no progress for this long is abandoned and retried."
          separated
          htmlFor="pref-transfer-timeout"
        >
          <NumberField
            id="pref-transfer-timeout"
            value={prefs.transferTimeoutSeconds}
            min={MIN_TRANSFER_TIMEOUT_SECONDS}
            max={MAX_TRANSFER_TIMEOUT_SECONDS}
            step={5}
            subject="stall timeout"
            describedBy="pref-transfer-timeout-desc"
            unit="seconds"
            onChange={(value) => save({ transferTimeoutSeconds: value })}
          />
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
      </Section>
      <Section title="Transfer panel">
        <Row
          label="Speed units"
          labelId="pref-speed-unit-label"
          description="Applies to transfer speeds and the speed limit. File sizes stay in bytes."
        >
          <Segmented
            id="pref-speed-unit"
            label="Speed units"
            labelledBy="pref-speed-unit-label"
            value={prefs.speedUnit}
            options={[
              { value: "bits", label: "Bits (Mbps)" },
              { value: "bytes", label: "Bytes (MB/s)" },
            ]}
            onChange={(speedUnit) => save({ speedUnit })}
          />
        </Row>
        <Row
          label="Speed window"
          description="Sets the trailing window for the average and median speeds in the transfer panel."
          separated
          htmlFor="pref-speed-window"
        >
          <SettingsSelect
            id="pref-speed-window"
            describedBy="pref-speed-window-desc"
            items={SPEED_WINDOW_OPTIONS}
            value={String(prefs.speedStatsWindowSeconds)}
            onValueChange={(value) => save({ speedStatsWindowSeconds: Number(value) })}
            className="w-36"
          />
        </Row>
      </Section>
    </div>
  );
}

function UpdatesPanel({
  prefs,
  save,
  appInfo,
  updateNote,
  updateAction,
  progress,
  updateTone,
  updateDisabled,
  onActivate,
}: {
  prefs: Preferences;
  save: (patch: Partial<Preferences>) => void;
  appInfo: AppInfo | null;
  updateNote: string;
  updateAction: string;
  progress: number | null;
  updateTone: "default" | "accent" | "danger";
  updateDisabled: boolean;
  onActivate: () => void;
}): React.JSX.Element {
  const available = updateTone === "accent";
  return (
    <div className="flex flex-col">
      <Section
        title=""
        // Hero sits directly under the title row, without a visible heading.
      >
        <div className="relative flex items-center gap-3 px-3 py-3.5">
          <img
            src={appIcon}
            alt=""
            className="size-10 shrink-0 rounded-[10px]"
          />
          <div className="min-w-0 flex-1">
            <p className="text-foreground text-[13px] leading-[18px] font-semibold">Crane {appInfo?.version ?? ""}</p>
            <p
              id="note-update-check"
              className={cn(
                "mt-0.5 text-[12px] leading-4",
                updateTone === "accent"
                  ? "text-primary dark:text-[var(--accent-text)]"
                  : updateTone === "danger"
                    ? "text-danger-text"
                    : "text-text-secondary",
              )}
            >
              {updateNote}
            </p>
          </div>
          <Button
            size="sm"
            variant={available ? "default" : "outline"}
            className="h-7 shrink-0 rounded-[8px] px-3"
            aria-describedby="note-update-check"
            disabled={updateDisabled}
            onClick={onActivate}
          >
            {updateAction}
          </Button>
          {progress !== null && (
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
              className="absolute right-3 bottom-1.5 left-3 h-[3px] overflow-hidden rounded-full bg-[var(--fill-selected-inactive)]"
            >
              <span
                className="bg-primary block h-full rounded-full transition-[width] duration-300 dark:bg-[var(--accent-text)]"
                style={{ width: `${progress}%` }}
              />
            </div>
          )}
        </div>
      </Section>
      <Section
        title="Update checks"
        footnote="Prereleases are releases GitHub flags as prerelease; version numbers stay MAJOR.MINOR.PATCH."
        footnoteId="note-prerelease"
      >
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
          separated
          htmlFor="pref-prerelease"
        >
          <SettingsSwitch
            id="pref-prerelease"
            aria-describedby="note-prerelease"
            checked={prefs.receivePrereleaseUpdates}
            onCheckedChange={(checked) => save({ receivePrereleaseUpdates: checked })}
          />
        </Row>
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
    <div className="flex flex-col">
      <Section
        title="External editor"
        footnote="Applies to files opened with an external editor."
      >
        <Row
          label="Upload delay"
          description="Lets the writer settle before Crane uploads."
          htmlFor="pref-editor-debounce"
        >
          <NumberField
            id="pref-editor-debounce"
            value={prefs.editorSaveDebounceMs}
            min={MIN_EDITOR_SAVE_DEBOUNCE_MS}
            max={MAX_EDITOR_SAVE_DEBOUNCE_MS}
            step={100}
            subject="upload delay"
            describedBy="pref-editor-debounce-desc"
            unit="ms"
            onChange={(value) => save({ editorSaveDebounceMs: value })}
          />
        </Row>
        <Row
          label="Change polling"
          description="How often Crane checks external-editor files for changes."
          separated
          htmlFor="pref-editor-poll"
        >
          <NumberField
            id="pref-editor-poll"
            value={prefs.editorPollIntervalMs}
            min={MIN_EDITOR_POLL_INTERVAL_MS}
            max={MAX_EDITOR_POLL_INTERVAL_MS}
            step={100}
            subject="change polling"
            describedBy="pref-editor-poll-desc"
            unit="ms"
            onChange={(value) => save({ editorPollIntervalMs: value })}
          />
        </Row>
        <Row
          label="Upload timeout"
          description="How long an external-editor upload may run before it is abandoned."
          separated
          htmlFor="pref-editor-timeout"
        >
          <NumberField
            id="pref-editor-timeout"
            value={prefs.editorUploadTimeoutMs}
            min={MIN_EDITOR_UPLOAD_TIMEOUT_MS}
            max={MAX_EDITOR_UPLOAD_TIMEOUT_MS}
            step={5000}
            subject="upload timeout"
            describedBy="pref-editor-timeout-desc"
            unit="ms"
            onChange={(value) => save({ editorUploadTimeoutMs: value })}
          />
        </Row>
      </Section>
      <Section
        title="Storage"
        footnote="Favorites, known host keys, and a diagnostic transfer history log live in this SQLite file — any SQLite client can open it. Quit Crane before writing to it."
      >
        <Row
          label="Database path"
          description={
            dbPath ? (
              <span
                title={dbPath}
                className="text-text-secondary flex max-w-[220px] min-w-0 font-mono text-[11px] select-text"
              >
                <span className="truncate">{dbPath.slice(0, dbPath.search(/[^/\\]*$/))}</span>
                <span className="shrink-0">{dbPath.slice(dbPath.search(/[^/\\]*$/))}</span>
              </span>
            ) : (
              <span className="text-text-secondary font-mono text-[11px]">{dbPathFailed ? "Unavailable" : "…"}</span>
            )
          }
        >
          <Button
            size="xs"
            variant="outline"
            className="h-7 rounded-[8px] px-3"
            disabled={dbPath === null}
            onClick={copyDbPath}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button
            size="xs"
            variant="outline"
            className="h-7 rounded-[8px] px-3"
            disabled={dbPath === null}
            onClick={() => {
              if (dbPath !== null) void invokeOrToast(window.crane.fs.reveal(dbPath), "Couldn't reveal database");
            }}
          >
            Reveal
          </Button>
        </Row>
      </Section>
    </div>
  );
}

const AGENT_LEVELS: Record<Preferences["agentAccessLevel"], string> = {
  readOnly: "Read-only",
  ask: "Ask for changes",
  full: "Full access",
};

const AGENT_LEVEL_DESCRIPTIONS: Record<Preferences["agentAccessLevel"], string> = {
  readOnly: "Agents can browse and read files, but not download, upload, or change anything.",
  ask: "Crane asks you before each change an agent makes.",
  full: "Agents can transfer, change, and delete files, and edit favorites and bookmarks, without asking.",
};

function SetupBlock({
  label,
  hint,
  text,
  separated,
}: {
  label: string;
  hint: string;
  text: string;
  separated?: boolean;
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className={cn(
        "relative flex flex-col gap-1.5 px-3 py-2.5",
        separated && "before:absolute before:inset-x-3 before:top-0 before:h-[0.5px] before:bg-[var(--hairline)]",
      )}
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-foreground text-[13px] leading-[18px]">{label}</div>
          <div className="text-text-secondary text-[12px] leading-4">{hint}</div>
        </div>
        <Button
          size="xs"
          variant="outline"
          className="h-7 rounded-[8px] px-3"
          onClick={() =>
            void navigator.clipboard.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="text-text-secondary max-h-32 overflow-auto rounded-[6px] bg-[var(--fill)] px-2 py-1.5 font-mono text-[11px] leading-4 break-all whitespace-pre-wrap select-text">
        {text}
      </pre>
    </div>
  );
}

function AgentsPanel({ prefs, save }: { prefs: Preferences; save: (patch: Partial<Preferences>) => void }): React.JSX.Element {
  const { status } = useAgentState();
  const [setup, setSetup] = useState<AgentSetup | null>(null);
  useEffect(() => {
    let live = true;
    void window.crane.agent
      .setup()
      .then((next) => {
        if (live) setSetup(next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const quoted = (part: string): string => (isWindows && part.includes(" ") ? `"${part}"` : part);
  // Windows has no way to write the variables in front of the command, so they go in the hint.
  const commandLine = setup
    ? [
        ...(isWindows ? [] : Object.entries(setup.env ?? {}).map(([key, value]) => `${key}=${value}`)),
        ...[setup.command, ...setup.args].map(quoted),
      ].join(" ")
    : "";
  const commandEnv = Object.entries(setup?.env ?? {}).map(([key, value]) => `${key}=${value}`);
  const connected = status?.agents.length ?? 0;
  const state = !prefs.agentAccessEnabled
    ? "Off"
    : status?.error
      ? status.error
      : status?.listening
        ? connected > 0
          ? `${connected} agent${connected === 1 ? "" : "s"} connected`
          : "Waiting for agents"
        : "Starting…";

  return (
    <div className="flex flex-col">
      <Section
        footnote={`Agents connect only while Crane is open, through a private connection on ${platform.computer}. Turning Agent access off disconnects every agent; transfers they started keep running as yours.`}
      >
        <Row
          label="Agent access"
          description="Let AI agents such as Claude Code, Claude Desktop, and T3 Code use Crane through its built-in MCP server."
          htmlFor="pref-agent-access"
        >
          <SettingsSwitch
            id="pref-agent-access"
            aria-describedby="pref-agent-access-desc"
            checked={prefs.agentAccessEnabled}
            onCheckedChange={(checked) => save({ agentAccessEnabled: checked })}
          />
        </Row>
        <Row
          label="Status"
          separated
        >
          <span
            className={cn(
              "text-[13px]",
              status?.error && prefs.agentAccessEnabled ? "text-destructive" : "text-text-secondary",
            )}
          >
            {state}
          </span>
        </Row>
      </Section>
      <Section
        title="Permissions"
        footnote="Agents never see passwords or keys, and never see favorites hidden from agents. A change of level applies to the agent's next request."
      >
        <Row
          label="Access level"
          description={AGENT_LEVEL_DESCRIPTIONS[prefs.agentAccessLevel]}
          htmlFor="pref-agent-level"
        >
          <SettingsSelect
            id="pref-agent-level"
            items={AGENT_LEVELS}
            value={prefs.agentAccessLevel}
            describedBy="pref-agent-level-desc"
            onValueChange={(value) => save({ agentAccessLevel: value as Preferences["agentAccessLevel"] })}
          />
        </Row>
      </Section>
      {setup && (
        <Section
          title="Add Crane to an agent"
          footnote="Crane never edits other apps' settings. Paste one of these where your agent app adds MCP servers."
        >
          <SetupBlock
            label="Claude Code"
            hint="Run in Terminal."
            text={setup.claudeCode}
          />
          <SetupBlock
            label="Claude Desktop"
            hint="Add to claude_desktop_config.json (Settings → Developer → Edit Config)."
            text={setup.claudeDesktop}
            separated
          />
          <SetupBlock
            label="T3 Code and other apps"
            hint={`Add a stdio MCP server named crane with this command${isWindows && commandEnv.length > 0 ? ` and the environment variable${commandEnv.length === 1 ? "" : "s"} ${commandEnv.join(" and ")}` : ""}.`}
            text={commandLine}
            separated
          />
        </Section>
      )}
    </div>
  );
}

function ReleaseRow({ release, separated }: { release: ChangelogRelease; separated: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const date = releaseDateLabel(release.date);
  const id = `whats-new-${release.version.replaceAll(".", "-")}`;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className={cn(
          "focus-visible:ring-ring/55 relative flex min-h-10 w-full items-center gap-3 px-3 py-2 text-left outline-none hover:bg-[var(--fill-hover)] focus-visible:ring-2 focus-visible:ring-inset",
          separated && "before:absolute before:inset-x-3 before:top-0 before:h-[0.5px] before:bg-[var(--hairline)]",
        )}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="text-foreground min-w-0 flex-1 text-[13px] leading-[18px] tabular-nums">
          Version {release.version}
        </span>
        {date && <span className="text-text-secondary shrink-0 text-[12px]">{date}</span>}
        <ChevronRight
          aria-hidden="true"
          className={cn("text-text-tertiary size-3 shrink-0 transition-transform duration-[120ms]", open && "rotate-90")}
          strokeWidth={1.75}
        />
      </button>
      {open && (
        <div id={id}>
          <ReleaseSections
            sections={release.sections}
            className="px-3 pt-1 pb-3"
          />
        </div>
      )}
    </div>
  );
}

function WhatsNewPanel({
  appInfo,
  updateInfo,
  updateNote,
  updateAction,
  progress,
  updateTone,
  updateDisabled,
  onActivate,
}: {
  appInfo: AppInfo | null;
  updateInfo: UpdateInfo | null;
  updateNote: string;
  updateAction: string;
  progress: number | null;
  updateTone: "default" | "accent" | "danger";
  updateDisabled: boolean;
  onActivate: () => void;
}): React.JSX.Element {
  const current = appInfo ? findRelease(CHANGELOG, appInfo.version) : null;
  const earlier = appInfo
    ? CHANGELOG.filter((release) => compareVersions(release.version, appInfo.version) < 0)
    : CHANGELOG.slice(1);
  const updateSections = updateInfo ? parseReleaseNotes(updateInfo.notes) : [];
  const installedDate = releaseDateLabel(current?.date ?? null);

  return (
    <div className="flex flex-col">
      {updateInfo && (
        <Section title="Available Update">
          <div className="relative flex items-center gap-3 px-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-foreground text-[13px] leading-[18px] font-semibold">Crane {versionLabel(updateInfo)}</p>
              <p
                id="note-whats-new-update"
                className={cn(
                  "mt-0.5 text-[12px] leading-4",
                  updateTone === "danger" ? "text-danger-text" : "text-text-secondary",
                )}
              >
                {updateNote}
              </p>
            </div>
            <Button
              size="sm"
              variant={updateTone === "accent" ? "default" : "outline"}
              className="h-7 shrink-0 rounded-[8px] px-3"
              aria-describedby="note-whats-new-update"
              disabled={updateDisabled}
              onClick={onActivate}
            >
              {updateAction}
            </Button>
            {progress !== null && (
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                className="absolute right-3 bottom-1.5 left-3 h-[3px] overflow-hidden rounded-full bg-[var(--fill-selected-inactive)]"
              >
                <span
                  className="bg-primary block h-full rounded-full transition-[width] duration-300 dark:bg-[var(--accent-text)]"
                  style={{ width: `${progress}%` }}
                />
              </div>
            )}
          </div>
          {updateSections.length > 0 ? (
            <div className="relative px-3 pt-3 pb-3 before:absolute before:inset-x-3 before:top-0 before:h-[0.5px] before:bg-[var(--hairline)]">
              <ReleaseSections sections={updateSections} />
            </div>
          ) : (
            <LinkRow
              label="Release Notes"
              description="This release’s notes are on GitHub."
              href={updateInfo.url}
              separated
            />
          )}
        </Section>
      )}

      <Section
        title={appInfo ? `Version ${appInfo.version}` : "This Version"}
        action={
          <span className="flex items-center gap-2 pr-1">
            {installedDate && <span className="text-text-secondary text-[12px]">{installedDate}</span>}
            <span className="rounded-full bg-[var(--fill)] px-2 py-px text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
              Installed
            </span>
          </span>
        }
      >
        {current ? (
          <ReleaseSections
            sections={current.sections}
            className="px-3 py-3"
          />
        ) : (
          <Row label="No notes for this build." />
        )}
      </Section>

      {earlier.length > 0 && (
        <Section title="Earlier Versions">
          {earlier.map((release, index) => (
            <ReleaseRow
              key={release.version}
              release={release}
              separated={index > 0}
            />
          ))}
        </Section>
      )}

      <Section footnote="Versions before 0.10.0 shipped under the name Pallet.">
        <LinkRow
          label="All Releases on GitHub"
          description="Downloads and notes for every version."
          href={RELEASES_URL}
        />
        <LinkRow
          label="Roadmap"
          description="Features planned for upcoming versions."
          href={ROADMAP_URL}
          separated
        />
      </Section>
    </div>
  );
}

function AboutPanel({
  appInfo,
  copiedInfo,
  copyVersionInfo,
}: {
  appInfo: AppInfo | null;
  copiedInfo: boolean;
  copyVersionInfo: () => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col">
      <div className="flex flex-col items-center pb-6 text-center">
        <img
          src={appIcon}
          alt=""
          className="size-16 rounded-[15px] shadow-[0_4px_12px_rgba(0,0,0,0.18)]"
        />
        <p className="text-foreground mt-2.5 text-[15px] leading-5 font-semibold">Crane</p>
        {appInfo && <p className="text-text-secondary mt-0.5 text-[12px] tabular-nums">Version {appInfo.version}</p>}
        <p className="text-text-secondary mt-1 max-w-[300px] text-[12px] leading-4 text-balance">
          A free and open-source {platform.os} SFTP, FTP, and FTPS file manager.
        </p>
      </div>

      <Section title="Links">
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
      </Section>

      <Section
        title="Privacy"
        footnote="Crane has no accounts and collects no telemetry. The only outbound request is the GitHub Releases update check."
      >
        <Row label="Data collection">
          <span className="text-text-secondary text-[13px]">None</span>
        </Row>
      </Section>

      <Section title="Diagnostics">
        <Row
          label="Log file"
          description="Reveal the app log; it is scrubbed of credentials."
          descriptionId="note-log-file-desc"
        >
          <Button
            size="xs"
            variant="outline"
            className="h-7 rounded-[8px] px-3"
            aria-describedby="note-log-file-desc"
            onClick={() => void invokeOrToast(window.crane.app.revealLog(), "Couldn't open log folder")}
          >
            {platform.reveal}
          </Button>
        </Row>
        <Row
          label="Version info"
          description={`Copies Crane, Electron, ${platform.os}, and architecture for a bug report.`}
          separated
          descriptionId="note-version-info-desc"
        >
          <Button
            size="xs"
            variant="outline"
            className="h-7 rounded-[8px] px-3"
            aria-describedby="note-version-info-desc"
            disabled={appInfo === null}
            onClick={copyVersionInfo}
          >
            {copiedInfo ? "Copied" : "Copy"}
          </Button>
        </Row>
      </Section>

      <Section title="License">
        <Row label="License">
          <Button
            size="xs"
            variant="outline"
            className="h-7 rounded-[8px] px-3"
            onClick={() => void invokeOrToast(window.crane.app.openExternal(LICENSE_URL), "Couldn't open link")}
          >
            Apache 2.0
          </Button>
        </Row>
        <Row
          label="Copyright"
          separated
        >
          <span className="text-text-secondary text-[13px]">© 2026 Framwrk.</span>
        </Row>
        <Row
          label="Built with"
          separated
        >
          <span className="text-text-secondary max-w-[260px] text-right text-[12px] leading-4">
            Electron · React · Base UI · ssh2 · basic-ftp
          </span>
        </Row>
        <LinkRow
          label="Framwrk on GitHub"
          description="The developer behind Crane."
          href={AUTHOR_URL}
          separated
        />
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
  if (usesPcKeys) {
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    return parts.length > 0 ? `${parts.join("+")}+` : null;
  }
  if (event.ctrlKey) parts.push("⌃");
  if (event.altKey) parts.push("⌥");
  if (event.shiftKey) parts.push("⇧");
  if (event.metaKey) parts.push("⌘");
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

  useSettingsEscape(confirmResetAll, () => {
    setConfirmResetAll(false);
    requestAnimationFrame(() => {
      const button = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(
        (candidate) => candidate.innerText.trim() === "Reset All to Defaults…",
      );
      button?.focus();
    });
    return true;
  });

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
        requestAnimationFrame(() => {
          document.querySelector<HTMLInputElement>('[role=dialog] input[aria-label="Search keybindings"]')?.focus();
        });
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
        setError(`${formatKey(key)} is already used by ${title}`);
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
      (key !== null && (formatKey(key).toLowerCase().includes(term) || key.toLowerCase().includes(term)))
    );
  };
  const lockedMatches = (title: string, group: string, key: string): boolean => {
    if (!term) return true;
    return (
      title.toLowerCase().includes(term) ||
      group.toLowerCase().includes(term) ||
      formatKey(key).toLowerCase().includes(term) ||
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
    <div className="flex flex-col">
      <div className="mb-3 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="text-text-tertiary pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search keybindings"
            aria-label="Search keybindings"
            spellCheck={false}
            className="h-7 rounded-full bg-[var(--fill)] pl-8 text-[13px] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]"
          />
        </div>
        <button
          type="button"
          aria-label="Open keybindings.json"
          title="Open keybindings.json"
          onClick={openFile}
          className="text-text-secondary hover:text-foreground focus-visible:ring-ring/55 grid size-7 shrink-0 place-items-center rounded-[8px] bg-[var(--fill)] shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] outline-none focus-visible:ring-2"
        >
          <FileBraces className="size-4" />
        </button>
      </div>

      {(bindings.syntaxError !== null || bindings.issues.length > 0) && (
        <div className="bg-destructive/8 mb-3 flex flex-col gap-2 rounded-[10px] px-3 py-2.5">
          <p className="text-danger-text text-[13px] font-semibold">keybindings.json has problems</p>
          <div className="text-text-secondary space-y-1 font-mono text-[11px] leading-4">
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
                  className="group/row relative flex min-h-10 items-center gap-4 px-3 py-2"
                >
                  {rowIndex > 0 && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-3 top-0 h-[0.5px] bg-[var(--hairline)]"
                    />
                  )}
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
                className="relative flex min-h-10 items-center gap-4 px-3 py-2"
              >
                {commands.length + index > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-3 top-0 h-[0.5px] bg-[var(--hairline)]"
                  />
                )}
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

      <Section title="Reset">
        <div className="px-3 py-2.5">
          {confirmResetAll ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-foreground min-w-0 flex-1 text-sm font-medium">Reset all keybindings to defaults?</p>
              <div className="ms-auto flex shrink-0 items-center gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  autoFocus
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
      </Section>
    </div>
  );
}

function SettingsSidebarNav({
  tab,
  onSelect,
  appInfo,
  updateAvailable,
  query,
  onQueryChange,
  searchInputRef,
}: {
  tab: TabId;
  onSelect: (tab: TabId) => void;
  appInfo: AppInfo | null;
  updateAvailable: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  const [activeResultIndex, setActiveResultIndex] = useState(0);

  const trimmed = query.trim().toLowerCase();
  const searching = trimmed.length > 0;
  const results = searching ? TABS.filter((t) => matchesSettingsSearch(t.label, t.keywords, trimmed)) : [];
  const maxResultIndex = Math.max(results.length - 1, 0);
  if (activeResultIndex > maxResultIndex) {
    setActiveResultIndex(maxResultIndex);
  }

  function clearSearch(): void {
    onQueryChange("");
    setActiveResultIndex(0);
  }

  function chooseResult(result: { id: TabId }): void {
    onSelect(result.id);
    clearSearch();
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.isComposing) return;
      const isFind = event.key.toLowerCase() === "f" && hasPrimaryModifier(event) && !event.altKey && !event.shiftKey;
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
  }, [searchInputRef]);

  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && searching) {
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
      aria-label="Settings"
      className="flex w-[220px] shrink-0 flex-col bg-[var(--settings-sidebar)] p-[10px] shadow-[inset_-0.5px_0_0_var(--hairline)]"
    >
      <div className="flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[var(--fill)] pr-1 pl-2.5 shadow-[inset_0_0_0_0.5px_var(--hairline-strong)]">
        <Search
          className="text-text-tertiary size-3.5 shrink-0"
          strokeWidth={1.75}
        />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => {
            onQueryChange(e.target.value);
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
          className="text-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[color:color-mix(in_srgb,var(--text-secondary)_75%,var(--text))]"
        />
        {searching ? (
          <button
            type="button"
            aria-label="Clear settings search"
            className="text-text-secondary hover:text-foreground focus-visible:ring-ring/55 grid size-[22px] shrink-0 place-items-center rounded-full outline-none hover:bg-[var(--fill-hover)] focus-visible:ring-2"
            onClick={() => {
              clearSearch();
              searchInputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </button>
        ) : (
          <kbd
            aria-hidden="true"
            className="text-text-secondary inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--fill)] px-1 text-[11px] select-none"
          >
            /
          </kbd>
        )}
      </div>

      {!searching && (
        <button
          type="button"
          aria-label="About Crane"
          aria-current={tab === "about" ? "page" : undefined}
          onClick={() => onSelect("about")}
          className={cn(
            "focus-visible:ring-ring/55 mt-3 flex h-11 w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left transition-colors duration-[120ms] outline-none focus-visible:ring-2",
            tab === "about" ? "bg-[var(--fill-selected-inactive)]" : "hover:bg-[var(--fill-hover)]",
          )}
        >
          <img
            src={appIcon}
            alt=""
            className="size-7 shrink-0 rounded-[7px]"
          />
          <span className="min-w-0">
            <span className="text-foreground block truncate text-[13px] leading-[18px] font-semibold">Crane</span>
            <span
              className={cn(
                "block truncate text-[12px] leading-4",
                updateAvailable ? "text-primary dark:text-[var(--accent-text)]" : "text-text-secondary",
              )}
            >
              {updateAvailable ? "Update available" : `Version ${appInfo?.version ?? ""}`}
            </span>
          </span>
        </button>
      )}

      <div className="mt-3 flex flex-col gap-3 overflow-y-auto">
        {searching && results.length === 0 ? (
          <p
            role="status"
            className="text-text-secondary px-2 pt-6 text-center text-[12px] leading-4"
          >
            No settings found
          </p>
        ) : searching ? (
          <div
            id="settings-search-results"
            role="listbox"
            aria-label="Settings search results"
            className="flex flex-col gap-px"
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
                {t.id === "about" ? (
                  <img
                    src={appIcon}
                    alt=""
                    className="size-5 shrink-0 rounded-[5px]"
                  />
                ) : (
                  <NavTile
                    id={t.id}
                    icon={t.icon}
                  />
                )}
                {t.id === "about" ? "About Crane" : t.label}
              </button>
            ))}
          </div>
        ) : (
          SETTINGS_NAV_GROUPS.map((group, index) => (
            <div
              key={index}
              role="group"
              aria-label={group.label}
              className="flex flex-col gap-px"
            >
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
                    <NavTile
                      id={id}
                      icon={entry.icon}
                    />
                    {entry.label}
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </nav>
  );
}

/**
 * Settings as an in-app modal over the file browser (no separate window): the
 * app behind is dimmed, and its shortcuts idle while a dialog owns the
 * interaction.
 */
export function SettingsDialog(): React.JSX.Element {
  const { settingsOpen, settingsRequestedTab, editingFavorite, addingFavorite } = useAppState();
  const [tab, setTab] = useState<TabId>("general");
  const [searchQuery, setSearchQuery] = useState("");
  const [history, setHistory] = useState<TabId[]>(["general"]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const prefs = useLoadedPreferences();
  const [dbPath, setDbPath] = useState<string | null>(null);
  const [dbPathFailed, setDbPathFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const update = useUpdateState();
  const [copiedInfo, setCopiedInfo] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const backdropPressRef = useRef(false);
  const escapeLayers = useRef<EscapeHandler[]>([]);

  useEffect(() => {
    void invokeOrToast(loadPreferences(), "Couldn't load settings");
    void window.crane.app
      .databasePath()
      .then(setDbPath)
      .catch(() => setDbPathFailed(true));
    void window.crane.app
      .info()
      .then(setAppInfo)
      .catch(() => setAppInfo(null));
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    scrollRef.current?.scrollTo({ top: 0 });
  }, [settingsOpen, tab]);

  // Another surface (the post-update sheet) asked for a specific tab: adopt it
  // while rendering, then clear the one-shot request.
  const [adoptedRequest, setAdoptedRequest] = useState<SettingsTabRequest | null>(null);
  if (settingsRequestedTab !== adoptedRequest) {
    setAdoptedRequest(settingsRequestedTab);
    if (settingsRequestedTab !== null) {
      setTab(settingsRequestedTab);
      setHistory([settingsRequestedTab]);
      setHistoryIndex(0);
    }
  }
  useEffect(() => {
    if (settingsRequestedTab !== null) clearSettingsTabRequest();
  }, [settingsRequestedTab]);

  function selectTab(next: TabId): void {
    if (next === tab) return;
    setTab(next);
    setHistory((current) => {
      const trimmedHistory = current.slice(0, historyIndex + 1);
      if (trimmedHistory[trimmedHistory.length - 1] === next) return current;
      const updated = [...trimmedHistory, next];
      setHistoryIndex(updated.length - 1);
      return updated;
    });
  }

  useEffect(() => {
    if (!settingsOpen) return;
    function onHistoryKey(event: KeyboardEvent): void {
      if (!hasPrimaryModifier(event) || event.altKey || event.shiftKey) return;
      if (event.key !== "[" && event.key !== "]") return;
      event.preventDefault();
      if (event.key === "[") {
        if (historyIndex <= 0) return;
        const next = historyIndex - 1;
        setHistoryIndex(next);
        setTab(history[next]);
      } else {
        if (historyIndex >= history.length - 1) return;
        const next = historyIndex + 1;
        setHistoryIndex(next);
        setTab(history[next]);
      }
    }
    window.addEventListener("keydown", onHistoryKey);
    return () => window.removeEventListener("keydown", onHistoryKey);
  }, [history, historyIndex, settingsOpen]);

  function requestSettingsClose(): void {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && popupRef.current?.contains(focused)) focused.blur();
    setHistory([tab]);
    setHistoryIndex(0);
    setSearchQuery("");
    setSettingsOpen(false);
    restoreSettingsOpener();
  }

  /**
   * Escape clears one layer at a time. Nested dialogs and the shortcut
   * recorder handle their own layer; inline confirms register below search.
   */
  function handleEscapeCapture(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (editingFavorite !== null || addingFavorite) return;
    if (isKeybindingRecorderOpen()) return;
    for (let index = escapeLayers.current.length - 1; index >= 0; index--) {
      const handler = escapeLayers.current[index];
      if (handler?.()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    if (searchQuery.trim().length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setSearchQuery("");
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }

  function save(patch: Partial<Preferences>): Promise<Preferences | null> {
    return invokeOrToast(savePreferences(patch), "Couldn't save setting");
  }

  function copyDbPath(): void {
    if (dbPath === null) return;
    void navigator.clipboard.writeText(dbPath).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  function copyVersionInfo(): void {
    if (appInfo === null) return;
    const text = `Crane ${appInfo.version} · Electron ${appInfo.electron} · ${platform.os} ${appInfo.systemVersion} · ${appInfo.arch}`;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedInfo(true);
      setTimeout(() => setCopiedInfo(false), 1500);
    });
  }

  const updateError = update.status === "available" || update.status === "ready" ? update.error : undefined;
  const progress =
    update.status === "downloading" && update.total > 0
      ? Math.min(100, Math.max(0, Math.round((update.received / update.total) * 100)))
      : null;

  const updateNote =
    update.status === "checking"
      ? "Checking GitHub Releases…"
      : update.status === "idle" && update.result === "current"
        ? "You’re running the latest version."
        : update.status === "idle" && update.result === "failed"
          ? update.error
            ? `Couldn’t reach GitHub Releases: ${update.error}`
            : "Couldn’t reach GitHub Releases. Try again."
          : update.status === "idle"
            ? "Checks GitHub Releases now instead of waiting for the scheduled check."
            : update.status === "available"
              ? updateError
                ? `Download failed: ${updateError}. Try again.`
                : `Crane ${versionLabel(update.info)} is available.`
              : update.status === "downloading"
                ? update.total > 0
                  ? `Downloading ${formatBytes(update.received)} of ${formatBytes(update.total)}…`
                  : `Downloading ${formatBytes(update.received)}…`
                : update.status === "ready"
                  ? updateError
                    ? `${updateApplyText(update.info).failed}: ${updateError}. Try again.`
                    : `Crane ${versionLabel(update.info)} is downloaded. Click Install Update to ${updateApplyText(update.info).action}.`
                  : update.status === "countdown"
                    ? `Closing Crane in ${update.secondsLeft}s. Click Cancel to stop.`
                    : updateApplyText(update.info).busy;

  const updateAction =
    update.status === "checking"
      ? "Checking…"
      : update.status === "idle"
        ? update.result === "current"
          ? "Check Again"
          : update.result === "failed"
            ? "Try Again"
            : "Check Now"
        : update.status === "available"
          ? updateError
            ? "Try Again"
            : update.info.downloadUrl
              ? "Update"
              : "View Release"
          : update.status === "downloading"
            ? "Downloading…"
            : update.status === "ready"
              ? updateError
                ? "Try Again"
                : "Install Update"
              : update.status === "countdown"
                ? `Cancel (${update.secondsLeft}s)`
                : "Installing…";

  const updateTone =
    update.status === "idle" && update.result === "failed"
      ? "danger"
      : update.status === "available" && updateError
        ? "danger"
        : update.status === "ready" && updateError
          ? "danger"
          : update.status === "available" ||
              update.status === "downloading" ||
              update.status === "ready" ||
              update.status === "countdown" ||
              update.status === "installing"
            ? "accent"
            : "default";

  const updateDisabled = update.status === "checking" || update.status === "downloading" || update.status === "installing";

  return (
    <ModalDialog
      dialog={settingsDialog}
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) requestSettingsClose();
      }}
    >
      <FavoriteDialog />
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="ease-entrance fixed inset-0 z-50 bg-[var(--backdrop)] transition-opacity duration-200 data-ending-style:opacity-0 data-ending-style:duration-[160ms] data-starting-style:opacity-0" />
        <DialogPrimitive.Viewport
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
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
            onKeyDownCapture={handleEscapeCapture}
            className="text-foreground ease-entrance relative flex h-[min(620px,calc(100vh-48px))] min-h-0 w-[min(860px,calc(100vw-48px))] min-w-0 flex-col overflow-hidden rounded-[18px] bg-[var(--settings-page)] shadow-[var(--shadow-dialog)] transition-[opacity,scale] duration-200 outline-none [-webkit-app-region:no-drag] data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-ending-style:duration-[160ms] data-starting-style:scale-[0.985] data-starting-style:opacity-0"
          >
            <SettingsEscapeContext.Provider value={escapeLayers}>
              <div className="flex min-h-0 flex-1">
                <SettingsSidebarNav
                  tab={tab}
                  onSelect={selectTab}
                  appInfo={appInfo}
                  updateAvailable={
                    update.status === "available" ||
                    update.status === "downloading" ||
                    update.status === "ready" ||
                    update.status === "countdown" ||
                    update.status === "installing"
                  }
                  query={searchQuery}
                  onQueryChange={setSearchQuery}
                  searchInputRef={searchInputRef}
                />
                <div className="flex min-w-0 flex-1 flex-col">
                  <div
                    className={cn(
                      "flex h-[52px] shrink-0 items-center gap-3 px-4",
                      scrolled && "shadow-[inset_0_-0.5px_0_var(--hairline-strong)]",
                    )}
                  >
                    <div className="flex h-7 items-center rounded-full bg-[var(--fill)] shadow-[inset_0_0_0_0.5px_var(--hairline)]">
                      <button
                        type="button"
                        aria-label="Back"
                        disabled={historyIndex <= 0}
                        onClick={() => {
                          if (historyIndex <= 0) return;
                          const next = historyIndex - 1;
                          setHistoryIndex(next);
                          setTab(history[next]);
                        }}
                        className="text-text-secondary hover:text-foreground focus-visible:ring-ring/55 flex h-6 w-7 items-center justify-center rounded-l-full outline-none focus-visible:ring-2 disabled:opacity-35"
                      >
                        <ChevronLeft
                          className="size-4"
                          strokeWidth={1.5}
                        />
                      </button>
                      <span className="h-3.5 w-[0.5px] bg-[var(--hairline-strong)]" />
                      <button
                        type="button"
                        aria-label="Forward"
                        disabled={historyIndex >= history.length - 1}
                        onClick={() => {
                          if (historyIndex >= history.length - 1) return;
                          const next = historyIndex + 1;
                          setHistoryIndex(next);
                          setTab(history[next]);
                        }}
                        className="text-text-secondary hover:text-foreground focus-visible:ring-ring/55 flex h-6 w-7 items-center justify-center rounded-r-full outline-none focus-visible:ring-2 disabled:opacity-35"
                      >
                        <ChevronRight
                          className="size-4"
                          strokeWidth={1.5}
                        />
                      </button>
                    </div>
                    <span className="text-foreground text-[15px] font-semibold">{TABS.find((t) => t.id === tab)!.label}</span>
                  </div>
                  <div
                    ref={scrollRef}
                    className="min-h-0 flex-1 overflow-y-auto"
                    onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
                  >
                    <div className="mx-auto w-full max-w-[640px] px-10 pb-6">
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
                          systemVersion={appInfo?.systemVersion ?? null}
                        />
                      ) : tab === "favorites" ? (
                        <FavoritesPanel onClose={requestSettingsClose} />
                      ) : tab === "transfers" ? (
                        <TransfersPanel
                          prefs={prefs}
                          save={save}
                        />
                      ) : tab === "agents" ? (
                        <AgentsPanel
                          prefs={prefs}
                          save={save}
                        />
                      ) : tab === "updates" ? (
                        <UpdatesPanel
                          prefs={prefs}
                          save={save}
                          appInfo={appInfo}
                          updateNote={updateNote}
                          updateAction={updateAction}
                          progress={progress}
                          updateTone={updateTone}
                          updateDisabled={updateDisabled}
                          onActivate={activateUpdateButton}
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
                      ) : tab === "whats-new" ? (
                        <WhatsNewPanel
                          appInfo={appInfo}
                          updateInfo={"info" in update ? update.info : null}
                          updateNote={updateNote}
                          updateAction={updateAction}
                          progress={progress}
                          updateTone={updateTone}
                          updateDisabled={updateDisabled}
                          onActivate={activateUpdateButton}
                        />
                      ) : tab === "about" ? (
                        <AboutPanel
                          appInfo={appInfo}
                          copiedInfo={copiedInfo}
                          copyVersionInfo={copyVersionInfo}
                        />
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            </SettingsEscapeContext.Provider>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </ModalDialog>
  );
}
