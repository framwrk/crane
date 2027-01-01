import {
  CODE_KEYS,
  COMMAND_BY_ID,
  COMMAND_TITLES,
  KEYBINDING_COMMANDS,
  KEY_ALIASES,
  KEY_LABELS,
  LOCKED_KEYS,
  MODIFIER_ALIASES,
  MODIFIER_LABELS,
  RESERVED_KEYS,
  SPECIAL_KEYS,
  SUPPORTED_KEYS,
  WINDOWS_LABELS,
  WINDOWS_RESERVED_KEYS,
  defaultBindings,
  defaultKeyOf,
} from "./keybinding.constants";
import type { CommandBindings, CommandId, KeyIssue, KeybindingIssue } from "./keybinding.types";
import { isWindows } from "../platform/platform.utils";

const MODIFIER_ORDER = ["cmd", "ctrl", "alt", "shift"] as const;
/** Display order follows macOS menus; stored keys keep the canonical order above. */
const DISPLAY_MODIFIER_ORDER = ["ctrl", "alt", "shift", "cmd"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function titleOf(id: CommandId): string {
  return COMMAND_TITLES.get(id) ?? id;
}

/**
 * Normalize aliases, modifier order, and case. Null when unparseable. Windows
 * has one main modifier, so `ctrl` reads as `cmd` there.
 */
export function parseKey(input: string, windows = isWindows): string | null {
  if (typeof input !== "string") return null;
  const tokens = input
    .trim()
    .toLowerCase()
    .split("+")
    .map((token) => token.trim());
  if (tokens.length === 0 || tokens[tokens.length - 1] === "") return null;

  const modifiers = new Set<string>();
  for (const token of tokens.slice(0, -1)) {
    const alias = MODIFIER_ALIASES[token];
    const modifier = windows && alias === "ctrl" ? "cmd" : alias;
    if (!modifier || modifiers.has(modifier)) return null;
    modifiers.add(modifier);
  }

  const rawKey = tokens[tokens.length - 1];
  const key = KEY_ALIASES[rawKey] ?? rawKey;
  if (!SUPPORTED_KEYS.has(key)) return null;

  return [...MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)), key].join("+");
}

export function displayParts(key: string, windows = isWindows): string[] {
  const parts = key.split("+");
  const base = parts[parts.length - 1];
  const modifiers = parts.slice(0, -1);
  if (windows) {
    return [...MODIFIER_ORDER.filter((modifier) => modifiers.includes(modifier)), base].map(
      (part) => WINDOWS_LABELS[part] ?? KEY_LABELS[part] ?? part.toUpperCase(),
    );
  }
  const ordered = [
    ...DISPLAY_MODIFIER_ORDER.filter((modifier) => modifiers.includes(modifier)),
    ...modifiers.filter((modifier) => !DISPLAY_MODIFIER_ORDER.includes(modifier as (typeof DISPLAY_MODIFIER_ORDER)[number])),
  ];
  return [...ordered, base].map((part) => MODIFIER_LABELS[part] ?? KEY_LABELS[part] ?? part.toUpperCase());
}

export function formatKey(key: string, windows = isWindows): string {
  return displayParts(key, windows).join(windows ? "+" : "");
}

/** Why one key cannot be used, or null when it can. */
export function validateKey(key: string, options: { allowEscape: boolean }, windows = isWindows): KeyIssue | null {
  const canonical = parseKey(key, windows);
  if (canonical === null) {
    return { code: "unsupported", message: "That key isn’t supported" };
  }
  const parts = canonical.split("+");
  const base = parts[parts.length - 1];
  const modifiers = parts.slice(0, -1);

  if (base === "escape" && !options.allowEscape) {
    return { code: "escapeReserved", message: "Escape cancels recording; set it in keybindings.json" };
  }
  if (LOCKED_KEYS.has(canonical)) {
    return { code: "locked", message: "This key is fixed by Crane" };
  }
  if ((windows ? WINDOWS_RESERVED_KEYS : RESERVED_KEYS).has(canonical)) {
    return { code: "reserved", message: `${formatKey(canonical, windows)} is reserved` };
  }
  if (
    !SPECIAL_KEYS.has(base) &&
    !modifiers.some((modifier) => modifier === "cmd" || modifier === "ctrl" || modifier === "alt")
  ) {
    return { code: "needsModifier", message: windows ? "Add Ctrl or Alt to letter keys" : "Add ⌘, ⌃, or ⌥ to letter keys" };
  }
  return null;
}

/**
 * Turn the JSON file's overrides into the effective bindings. Bad entries are
 * skipped and reported; each key belongs to the first command that claims it
 * in registry order.
 */
export function resolveBindings(
  overrides: unknown,
  windows = isWindows,
): {
  effective: CommandBindings;
  overrides: Partial<CommandBindings>;
  issues: KeybindingIssue[];
} {
  const issues: KeybindingIssue[] = [];
  const source = isPlainObject(overrides) ? overrides : {};
  if (overrides !== undefined && overrides !== null && !isPlainObject(overrides)) {
    issues.push({ code: "shape", message: "keybindings.json must contain a JSON object" });
  }

  for (const id of Object.keys(source)) {
    if (!COMMAND_BY_ID.has(id as CommandId)) {
      issues.push({ code: "unknownCommand", command: id, message: `Unknown command “${id}”` });
    }
  }

  const sanitized: Partial<CommandBindings> = {};
  for (const command of KEYBINDING_COMMANDS) {
    if (!Object.prototype.hasOwnProperty.call(source, command.id)) continue;
    const value = source[command.id];
    if (value === null) {
      sanitized[command.id] = null;
      continue;
    }
    if (typeof value !== "string") {
      issues.push({ code: "notKey", command: command.id, message: `${command.id} must be a key string or null` });
      continue;
    }

    const parsed = parseKey(value, windows);
    if (parsed === null) {
      issues.push({ code: "invalidKey", command: command.id, message: `${value}: that key isn’t supported` });
      continue;
    }
    const issue = validateKey(parsed, { allowEscape: true }, windows);
    if (issue !== null) {
      issues.push({ code: "invalidKey", command: command.id, key: parsed, message: `${value}: ${issue.message}` });
      continue;
    }
    sanitized[command.id] = parsed;
  }

  const effective = defaultBindings(windows);
  for (const command of KEYBINDING_COMMANDS) {
    if (Object.prototype.hasOwnProperty.call(sanitized, command.id)) {
      effective[command.id] = sanitized[command.id]!;
    }
  }

  const claimed = new Map<string, CommandId>();
  for (const command of KEYBINDING_COMMANDS) {
    const key = effective[command.id];
    if (key === null) continue;
    const owner = claimed.get(key);
    if (owner) {
      issues.push({
        code: "conflict",
        command: command.id,
        key,
        message: `${windows ? formatKey(key, windows) : key} is already used by ${titleOf(owner)}`,
      });
      effective[command.id] = null;
      continue;
    }
    claimed.set(key, command.id);
  }

  return { effective, overrides: sanitized, issues };
}

/** The command that already owns `key`, or null. */
export function findConflict(effective: CommandBindings, commandId: CommandId, key: string): CommandId | null {
  for (const command of KEYBINDING_COMMANDS) {
    if (command.id === commandId) continue;
    if (effective[command.id] === key) return command.id;
  }
  return null;
}

/**
 * The fixed Close Window accelerator. It exists only while no registry command
 * owns ⌘W, and never while the Settings recorder is listening: recording must
 * not close the window.
 */
export function closeWindowAccelerator(
  effective: CommandBindings,
  recording: boolean,
  windows = isWindows,
): string | undefined {
  if (recording) return undefined;
  return Object.values(effective).includes("cmd+w") ? undefined : toAccelerator("cmd+w", windows);
}

/**
 * Canonical key for a keyboard event, or null for modifiers/unsupported codes.
 * Combinations with the Windows key belong to Windows, so they are never ours.
 */
export function eventToKey(
  event: { code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  windows = isWindows,
): string | null {
  const key = CODE_KEYS[event.code];
  if (!key || (windows && event.metaKey)) return null;
  const modifiers: string[] = [];
  if (windows ? event.ctrlKey : event.metaKey) modifiers.push("cmd");
  if (!windows && event.ctrlKey) modifiers.push("ctrl");
  if (event.altKey) modifiers.push("alt");
  if (event.shiftKey) modifiers.push("shift");
  return [...modifiers, key].join("+");
}

const ACCELERATOR_KEYS: Record<string, string> = {
  enter: "Return",
  escape: "Escape",
  space: "Space",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
};

const ACCELERATOR_MODIFIERS: Record<string, string> = {
  cmd: "Cmd",
  ctrl: "Ctrl",
  alt: "Alt",
  shift: "Shift",
};

/** Electron accelerator string for a canonical key. */
export function toAccelerator(key: string, windows = isWindows): string {
  return key
    .split("+")
    .map((part) => {
      if (windows && part === "cmd") return "Ctrl";
      if (ACCELERATOR_MODIFIERS[part]) return ACCELERATOR_MODIFIERS[part];
      if (ACCELERATOR_KEYS[part]) return ACCELERATOR_KEYS[part];
      if (part.length === 1) return part.toUpperCase();
      return part.toUpperCase();
    })
    .join("+");
}

/**
 * The whole keybindings.json file: registry order, 2-space JSON, trailing
 * newline. People edit it by hand, so Windows keys are written as `ctrl`.
 */
export function serializeOverrides(overrides: Partial<CommandBindings>, windows = isWindows): string {
  const ordered: Partial<CommandBindings> = {};
  for (const command of KEYBINDING_COMMANDS) {
    const key = overrides[command.id];
    if (key === undefined) continue;
    if (key === defaultKeyOf(command, windows)) continue;
    ordered[command.id] = windows && key !== null ? key.replace(/^cmd\+/, "ctrl+") : key;
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
