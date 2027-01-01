import type { CommandBindings, CommandGroup, KeybindingCommand, LockedKeybinding } from "./keybinding.types";
import { isWindows, platform } from "../platform/platform.utils";

/**
 * Registry order is the file order and the claim order for conflicts. Inside
 * Crane `cmd` is the main modifier: ⌘ on macOS and Ctrl on Windows.
 */
export const KEYBINDING_COMMANDS: readonly KeybindingCommand[] = [
  {
    id: "navigation.open",
    group: "Navigation",
    title: "Open",
    defaultKey: "cmd+down",
    windowsKey: "enter",
    scope: "files",
  },
  {
    id: "navigation.goUp",
    group: "Navigation",
    title: "Go to Parent Folder",
    defaultKey: "cmd+up",
    windowsKey: "alt+up",
    scope: "files",
  },
  {
    id: "navigation.switchPane",
    group: "Navigation",
    title: "Switch Active Pane",
    defaultKey: "tab",
    scope: "pane-switch",
  },
  {
    id: "navigation.goToFolder",
    group: "Navigation",
    title: "Go to Folder",
    defaultKey: "cmd+shift+g",
    windowsKey: "cmd+l",
    scope: "files",
  },
  {
    id: "navigation.refresh",
    group: "Navigation",
    title: "Refresh",
    defaultKey: "cmd+r",
    scope: "files",
  },
  {
    id: "navigation.selectAll",
    group: "Navigation",
    title: "Select All",
    defaultKey: "cmd+a",
    scope: "files",
  },
  {
    id: "navigation.clearSelection",
    group: "Navigation",
    title: "Clear Selection",
    defaultKey: "escape",
    scope: "files",
  },
  {
    id: "navigation.toggleHidden",
    group: "Navigation",
    title: "Show/Hide Hidden Files",
    defaultKey: "cmd+shift+.",
    scope: "files",
  },
  {
    id: "files.rename",
    group: "Files",
    title: "Rename",
    defaultKey: "enter",
    windowsKey: "f2",
    scope: "files",
  },
  {
    id: "files.newFolder",
    group: "Files",
    title: "New Folder",
    defaultKey: "cmd+shift+n",
    scope: "files",
  },
  {
    id: "files.trash",
    group: "Files",
    title: `${platform.moveToTrash} / Delete`,
    defaultKey: "cmd+backspace",
    windowsKey: "delete",
    scope: "files",
  },
  {
    id: "files.undo",
    group: "Files",
    title: "Undo Rename or Move",
    defaultKey: "cmd+z",
    scope: "files",
  },
  {
    id: "transfers.copyToOther",
    group: "Transfers",
    title: "Copy to Other Pane",
    defaultKey: "f5",
    scope: "files",
  },
  {
    id: "transfers.moveToOther",
    group: "Transfers",
    title: "Move to Other Pane",
    defaultKey: "f6",
    scope: "files",
  },
  {
    id: "transfers.copy",
    group: "Transfers",
    title: "Copy",
    defaultKey: "cmd+c",
    scope: "files",
  },
  {
    id: "transfers.paste",
    group: "Transfers",
    title: "Paste",
    defaultKey: "cmd+v",
    scope: "files",
  },
  {
    id: "panels.toggleInspector",
    group: "Panels",
    title: "Toggle Inspector",
    defaultKey: "cmd+i",
    windowsKey: "alt+enter",
    scope: "files",
  },
  {
    id: "panels.connect",
    group: "Panels",
    title: "Connect to Server",
    defaultKey: "cmd+k",
    scope: "files",
  },
  {
    id: "panels.toggleTerminal",
    group: "Panels",
    title: "Toggle Terminal",
    defaultKey: "ctrl+`",
    windowsKey: "cmd+`",
    scope: "menu",
  },
  {
    id: "panels.closeRemotePane",
    group: "Panels",
    title: "Disconnect from Server",
    defaultKey: "cmd+w",
    scope: "menu",
  },
  {
    id: "panels.settings",
    group: "Panels",
    title: "Settings",
    defaultKey: "cmd+,",
    scope: "menu",
  },
  {
    // Registry-last: an existing user binding keeps its key and this command
    // is reported unbound instead of stealing ⇧⌘K from a later command.
    id: "panels.openLocalPane",
    group: "Panels",
    title: "Open New Local Pane",
    defaultKey: "cmd+shift+k",
    scope: "menu",
  },
];

export const KEYBINDING_GROUPS: readonly CommandGroup[] = ["Navigation", "Files", "Transfers", "Panels"];

/** Listed beside the registry but fixed in place: selection movement. */
export const LOCKED_KEYBINDINGS: readonly LockedKeybinding[] = [
  { group: "Navigation", title: "Move Selection Up", key: "up" },
  { group: "Navigation", title: "Move Selection Down", key: "down" },
  { group: "Navigation", title: "Extend Selection Up", key: "shift+up" },
  { group: "Navigation", title: "Extend Selection Down", key: "shift+down" },
];

export const COMMAND_BY_ID = new Map(KEYBINDING_COMMANDS.map((command) => [command.id, command]));

export const COMMAND_TITLES = new Map(KEYBINDING_COMMANDS.map((command) => [command.id, command.title]));

export function defaultKeyOf(command: KeybindingCommand, windows = isWindows): string {
  return windows ? (command.windowsKey ?? command.defaultKey) : command.defaultKey;
}

export function defaultBindings(windows = isWindows): CommandBindings {
  return Object.fromEntries(
    KEYBINDING_COMMANDS.map((command) => [command.id, defaultKeyOf(command, windows)]),
  ) as CommandBindings;
}

/** Keys the grammar can represent, without modifiers. */
export const SUPPORTED_KEYS = new Set([
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)),
  ...Array.from({ length: 10 }, (_, i) => String(i)),
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
  "enter",
  "escape",
  "space",
  "tab",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  ".",
  ",",
  "/",
  ";",
  "'",
  "[",
  "]",
  "\\",
  "-",
  "=",
  "`",
]);

/** Special keys may be bare; every other key needs a modifier besides Shift. */
export const SPECIAL_KEYS = new Set([
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
  "enter",
  "escape",
  "space",
  "tab",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
]);

/** Selection movement stays fixed; the UI shows these rows with a lock. */
export const LOCKED_KEYS = new Set(["up", "down", "shift+up", "shift+down"]);

/** Combinations macOS or a retained menu item owns, so Crane must not bind them. */
export const RESERVED_KEYS = new Set([
  "cmd+q",
  "cmd+h",
  "cmd+alt+h",
  "cmd+m",
  "cmd+tab",
  "cmd+space",
  "cmd+`",
  "cmd+ctrl+q",
  "cmd+shift+3",
  "cmd+shift+4",
  "cmd+shift+5",
  "cmd+x",
  "cmd+shift+z",
  "cmd+ctrl+space",
  "cmd+ctrl+f",
  "cmd+shift+r",
  "cmd+alt+i",
]);

/** Combinations Windows, a retained menu item, or text editing owns. */
export const WINDOWS_RESERVED_KEYS = new Set([
  "alt+f4",
  "alt+tab",
  "alt+shift+tab",
  "alt+escape",
  "alt+space",
  "cmd+escape",
  "cmd+shift+escape",
  "cmd+alt+delete",
  "f10",
  "f11",
  "cmd+m",
  "cmd+x",
  "cmd+y",
  "cmd+shift+r",
  "cmd+shift+i",
]);

export const MODIFIER_LABELS: Record<string, string> = {
  cmd: "⌘",
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
};

export const KEY_LABELS: Record<string, string> = {
  enter: "↵",
  escape: "Esc",
  space: "Space",
  tab: "⇥",
  backspace: "⌫",
  delete: "⌦",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
};

/** Windows spells keys out where macOS uses symbols. */
export const WINDOWS_LABELS: Record<string, string> = {
  cmd: "Ctrl",
  alt: "Alt",
  shift: "Shift",
  enter: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
};

/** Physical `KeyboardEvent.code` to the canonical key token. */
export const CODE_KEYS: Record<string, string> = {
  ...Object.fromEntries(
    Array.from({ length: 26 }, (_, i) => [`Key${String.fromCharCode(65 + i)}`, String.fromCharCode(97 + i)]),
  ),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Digit${i}`, String(i)])),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `f${i + 1}`])),
  Enter: "enter",
  NumpadEnter: "enter",
  Escape: "escape",
  Space: "space",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Period: ".",
  Comma: ",",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

/** Read aliases normalized away; never written back. */
export const MODIFIER_ALIASES: Record<string, string> = {
  cmd: "cmd",
  command: "cmd",
  meta: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
};

export const KEY_ALIASES: Record<string, string> = {
  return: "enter",
  esc: "escape",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};
