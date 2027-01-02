export type PlatformId = "mac" | "windows" | "linux";

/** Reads Node's `process.platform` or a browser's user agent. Note that `darwin` contains `win`. */
export function platformIdOf(name: string): PlatformId {
  if (/^win32$|windows/i.test(name)) return "windows";
  return /linux/i.test(name) ? "linux" : "mac";
}

/** The sandboxed renderer has no `process`, so it asks the browser instead. */
function detectPlatform(): PlatformId {
  if (typeof process !== "undefined" && process.platform) return platformIdOf(process.platform);
  return platformIdOf(typeof navigator !== "undefined" ? navigator.userAgent : "");
}

const platformId = detectPlatform();

export const isMac: boolean = platformId === "mac";
export const isWindows: boolean = platformId === "windows";
export const isLinux: boolean = platformId === "linux";

/** Windows and Linux use Ctrl where macOS uses ⌘, and share the other usual PC keys, such as F2 to rename. */
export const usesPcKeys: boolean = !isMac;

/** What the operating system calls things, for text the user reads. */
export interface PlatformNames {
  os: string;
  /** In a sentence, as in "a folder on this Mac". */
  computer: string;
  /** On its own, as a label. */
  computerLabel: string;
  /** The drive the system runs from, when it has no name of its own. */
  systemDrive: string;
  /** In a sentence, as in "files from Finder". */
  fileManager: string;
  reveal: string;
  revealLog: string;
  trash: string;
  moveToTrash: string;
  moviesFolder: string;
}

const PLATFORM_NAMES: Record<PlatformId, PlatformNames> = {
  mac: {
    os: "macOS",
    computer: "this Mac",
    computerLabel: "This Mac",
    systemDrive: "Macintosh HD",
    fileManager: "Finder",
    reveal: "Reveal in Finder",
    revealLog: "Reveal Log in Finder",
    trash: "Trash",
    moveToTrash: "Move to Trash",
    moviesFolder: "Movies",
  },
  windows: {
    os: "Windows",
    computer: "this PC",
    computerLabel: "This PC",
    systemDrive: "Local Disk (C:)",
    fileManager: "File Explorer",
    reveal: "Show in File Explorer",
    revealLog: "Show Log in File Explorer",
    trash: "Recycle Bin",
    moveToTrash: "Move to Recycle Bin",
    moviesFolder: "Videos",
  },
  linux: {
    os: "Linux",
    computer: "this computer",
    computerLabel: "This Computer",
    systemDrive: "File System",
    fileManager: "your file manager",
    reveal: "Show in File Manager",
    revealLog: "Show Log in File Manager",
    trash: "Trash",
    moveToTrash: "Move to Trash",
    moviesFolder: "Videos",
  },
};

export const platform: PlatformNames = PLATFORM_NAMES[platformId];

/** Whether ⌘ is held on macOS, or Ctrl on Windows and Linux. */
export function hasPrimaryModifier(event: { metaKey: boolean; ctrlKey: boolean }, pcKeys = usesPcKeys): boolean {
  return pcKeys ? event.ctrlKey : event.metaKey;
}
