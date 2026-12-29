import type { Preferences, RowDensity } from "./prefs.types";
import type { SortDir, SortKey } from "../fs/fs.types";
import { choice, decimalNumber, toggle, wholeNumber } from "./prefs-definition.utils";

export const DEFAULT_CONCURRENCY = 4;

/**
 * OpenSSH's default MaxSessions is 10. Browsing holds one channel and the
 * transfer pool reserves one for metadata, so capping streams at 7 keeps the
 * worst case at 9 and leaves headroom.
 */
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 7;

export const MIN_KEEPALIVE_SECONDS = 0;
export const MAX_KEEPALIVE_SECONDS = 300;

export const MIN_TRANSFER_TIMEOUT_SECONDS = 10;
export const MAX_TRANSFER_TIMEOUT_SECONDS = 600;

export const MIN_TRANSFER_RETRIES = 0;
export const MAX_TRANSFER_RETRIES = 20;

export const MIN_SPEED_STATS_WINDOW_SECONDS = 5;
export const MAX_SPEED_STATS_WINDOW_SECONDS = 120;
export const SPEED_STATS_WINDOW_OPTIONS = [10, 30, 60, 120] as const;

export const MIN_SPEED_LIMIT_MBPS = 0.1;
export const MAX_SPEED_LIMIT_MBPS = 1000;

export const MIN_EDITOR_SAVE_DEBOUNCE_MS = 0;
export const MAX_EDITOR_SAVE_DEBOUNCE_MS = 10_000;

export const MIN_EDITOR_POLL_INTERVAL_MS = 100;
export const MAX_EDITOR_POLL_INTERVAL_MS = 10_000;

export const MIN_EDITOR_UPLOAD_TIMEOUT_MS = 10_000;
export const MAX_EDITOR_UPLOAD_TIMEOUT_MS = 300_000;

export const MIN_PREVIEW_MAX_BYTES = 64 * 1024;
export const MAX_PREVIEW_MAX_BYTES = 32 * 1024 * 1024;
export const PREVIEW_SIZE_OPTIONS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 8 * 1024 * 1024] as const;

/** File-list row heights per density, in pixels. */
export const ROW_HEIGHTS: Record<RowDensity, number> = {
  compact: 28,
  comfortable: 32,
};

export const MIN_GLASS_STRENGTH = 0;
export const MAX_GLASS_STRENGTH = 100;
export const MIN_GLASS_COLOR = 0;
export const MAX_GLASS_COLOR = 100;

/**
 * Every Preference: its default and the stored values it accepts. The
 * `Preferences` type, `DEFAULT_PREFERENCES`, and the validation of stored rows
 * all come from here, so a new Preference needs an entry and a Settings row.
 * Each key is also the row's key in the database.
 */
export const PREFERENCE_DEFINITIONS = {
  /** Show dotfiles in both panes (also toggled with ⇧⌘.). */
  showHidden: toggle(false),
  appearance: choice(["system", "light", "dark"], "system"),
  /** Seeds the connect dialog's parallel transfer channels field. */
  defaultConcurrency: wholeNumber(DEFAULT_CONCURRENCY, MIN_CONCURRENCY, MAX_CONCURRENCY),
  /**
   * Walk folders to total their contents instead of showing "--". Local panes
   * only; a local walk is cheap enough to be the safe default for the switch.
   */
  calculateFolderSizes: toggle(false),
  /**
   * Extend folder sizing to remote panes. Gated behind its own switch because
   * sizing a remote tree is the most expensive thing the app asks of a server,
   * and it is inert while calculateFolderSizes is off.
   */
  calculateRemoteFolderSizes: toggle(false),

  /** Sort applied to new listings and new windows. */
  defaultSortKey: choice<SortKey>(["name", "size", "mtime"], "name"),
  defaultSortDir: choice<SortDir>(["asc", "desc"], "asc"),
  /** Keep folders above files regardless of the sort key. */
  foldersFirst: toggle(true),
  /** Draw folder glyphs and chevrons in the pane path row instead of slashes. */
  showFolderIconsInPath: toggle(false),
  /** Native glass material behind the sidebar and toolbar. */
  glassEnabled: toggle(true),
  /** 0 = most solid, 50 = the original glass, 100 = most transparent (floored for contrast). */
  glassStrength: wholeNumber(50, MIN_GLASS_STRENGTH, MAX_GLASS_STRENGTH),
  /** 0 = sidebar material; 1-100 = menu material with a shrinking neutral mute. */
  glassColor: wholeNumber(0, MIN_GLASS_COLOR, MAX_GLASS_COLOR),
  rowDensity: choice(["compact", "comfortable"], "compact"),
  /**
   * Largest file the inspector will preview inline. Bigger files still show
   * their metadata; only the text/image body is skipped.
   */
  previewMaxBytes: wholeNumber(1024 * 1024, MIN_PREVIEW_MAX_BYTES, MAX_PREVIEW_MAX_BYTES),

  /** Seeds the connect dialog's keepalive field; 0 disables keepalive. */
  defaultKeepaliveSeconds: wholeNumber(15, MIN_KEEPALIVE_SECONDS, MAX_KEEPALIVE_SECONDS),
  /** Reconnect dropped sessions with backoff instead of disconnecting. */
  autoReconnect: toggle(true),

  /** Abort a file transfer after this long without progress. */
  transferTimeoutSeconds: wholeNumber(60, MIN_TRANSFER_TIMEOUT_SECONDS, MAX_TRANSFER_TIMEOUT_SECONDS),
  /** Reread source and staged destination with SHA-256 before replacement. */
  verifyCopiedFiles: toggle(false),
  /**
   * Save eligible copies so quitting keeps them for review on the next
   * launch. Read when a transfer is queued.
   */
  keepUnfinishedTransfers: toggle(true),
  /** Per-file retries after a dead channel before the file is reported failed. */
  transferMaxRetries: wholeNumber(5, MIN_TRANSFER_RETRIES, MAX_TRANSFER_RETRIES),
  /** Display transfer speeds and the speed limit in bits/s or bytes/s. */
  speedUnit: choice(["bits", "bytes"], "bits"),
  /** Trailing window for the transfer panel's recent average and median speed. */
  speedStatsWindowSeconds: wholeNumber(30, MIN_SPEED_STATS_WINDOW_SECONDS, MAX_SPEED_STATS_WINDOW_SECONDS),
  /** Cap the combined network rate of all running transfers. */
  speedLimitEnabled: toggle(false),
  /**
   * Decimal MB/s budget while speedLimitEnabled is on. Four decimals let
   * 0.1 Mbps steps (0.0125 MB/s) round-trip cleanly.
   */
  speedLimitMBps: decimalNumber(12.5, MIN_SPEED_LIMIT_MBPS, MAX_SPEED_LIMIT_MBPS),
  /** Bottom corner of the workspace the floating transfer panel sits in. */
  transferPanelSide: choice(["left", "right"], "right"),

  /** Wait for the external editor to settle before uploading. */
  editorSaveDebounceMs: wholeNumber(800, MIN_EDITOR_SAVE_DEBOUNCE_MS, MAX_EDITOR_SAVE_DEBOUNCE_MS),
  /** How often the external editor's local copy is polled for changes. */
  editorPollIntervalMs: wholeNumber(1000, MIN_EDITOR_POLL_INTERVAL_MS, MAX_EDITOR_POLL_INTERVAL_MS),
  /** Abort a stalled re-upload from the external editor. */
  editorUploadTimeoutMs: wholeNumber(60_000, MIN_EDITOR_UPLOAD_TIMEOUT_MS, MAX_EDITOR_UPLOAD_TIMEOUT_MS),

  /** Check GitHub Releases on launch and daily. */
  automaticallyCheckForUpdates: toggle(true),
  /** Include GitHub releases flagged as prereleases. */
  receivePrereleaseUpdates: toggle(true),

  /** Let agents use Crane through its built-in MCP server while Crane is open. */
  agentAccessEnabled: toggle(false),
  /** What agents may do; read on every agent request. */
  agentAccessLevel: choice(["readOnly", "ask", "full"], "readOnly"),
};

export const DEFAULT_PREFERENCES = Object.fromEntries(
  Object.entries(PREFERENCE_DEFINITIONS).map(([key, definition]) => [key, definition.default]),
) as Preferences;
