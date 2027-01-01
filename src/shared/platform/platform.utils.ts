/** The sandboxed renderer has no `process`, so it asks the browser instead. */
function detectWindows(): boolean {
  if (typeof process !== "undefined" && process.platform) return process.platform === "win32";
  return typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
}

export const isWindows: boolean = detectWindows();

/** What the operating system calls things, for text the user reads. */
export interface PlatformNames {
  os: string;
  /** In a sentence, as in "a folder on this Mac". */
  computer: string;
  /** On its own, as a label. */
  computerLabel: string;
  fileManager: string;
  reveal: string;
  trash: string;
  moveToTrash: string;
  moviesFolder: string;
}

export function platformNames(windows: boolean): PlatformNames {
  return windows
    ? {
        os: "Windows",
        computer: "this PC",
        computerLabel: "This PC",
        fileManager: "File Explorer",
        reveal: "Show in File Explorer",
        trash: "Recycle Bin",
        moveToTrash: "Move to Recycle Bin",
        moviesFolder: "Videos",
      }
    : {
        os: "macOS",
        computer: "this Mac",
        computerLabel: "This Mac",
        fileManager: "Finder",
        reveal: "Reveal in Finder",
        trash: "Trash",
        moveToTrash: "Move to Trash",
        moviesFolder: "Movies",
      };
}

export const platform: PlatformNames = platformNames(isWindows);

/** Whether ⌘ is held on macOS, or Ctrl on Windows. */
export function hasPrimaryModifier(event: { metaKey: boolean; ctrlKey: boolean }, windows = isWindows): boolean {
  return windows ? event.ctrlKey : event.metaKey;
}
