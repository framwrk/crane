import {
  KEYBINDING_COMMANDS,
  RESERVED_KEYS,
  WINDOWS_RESERVED_KEYS,
  defaultBindings,
} from "../src/shared/keybindings/keybinding.constants";
import { describe, expect, test } from "bun:test";
import {
  displayParts,
  eventToKey,
  findConflict,
  formatKey,
  parseKey,
  resolveBindings,
  serializeOverrides,
  toAccelerator,
  validateKey,
} from "../src/shared/keybindings/keybinding.utils";

describe("parseKey", () => {
  test("normalizes aliases, modifier order, and case", () => {
    expect(parseKey("Meta+Control+Shift+Alt+a", false)).toBe("cmd+ctrl+alt+shift+a");
    expect(parseKey("Command+Z", false)).toBe("cmd+z");
    expect(parseKey("option+cmd+ArrowUp", false)).toBe("cmd+alt+up");
    expect(parseKey(" Return ", false)).toBe("enter");
    expect(parseKey("shift+esc", false)).toBe("shift+escape");
    expect(parseKey("A", false)).toBe("a");
  });

  test("rejects unparseable input", () => {
    expect(parseKey("numpad1", false)).toBeNull();
    expect(parseKey("cmd", false)).toBeNull();
    expect(parseKey("cmd+cmd+a", false)).toBeNull();
    expect(parseKey("hyper+a", false)).toBeNull();
    expect(parseKey("cmd+", false)).toBeNull();
  });
});

describe("validateKey", () => {
  test("bare letters, digits, and symbols need a command modifier", () => {
    expect(validateKey("j", { allowEscape: true }, false)?.code).toBe("needsModifier");
    expect(validateKey("5", { allowEscape: true }, false)?.code).toBe("needsModifier");
    expect(validateKey(".", { allowEscape: true }, false)?.code).toBe("needsModifier");
    expect(validateKey("shift+j", { allowEscape: true }, false)?.code).toBe("needsModifier");
  });

  test("special keys and modified keys are valid", () => {
    for (const key of ["f5", "shift+enter", "ctrl+j", "cmd+shift+.", "shift+space", "left"]) {
      expect(validateKey(key, { allowEscape: true }, false)).toBeNull();
    }
  });

  test("reserved, locked, unsupported, and UI-Escape keys are rejected", () => {
    for (const key of RESERVED_KEYS) {
      expect(validateKey(key, { allowEscape: true }, false)?.code).toBe("reserved");
    }
    expect(validateKey("up", { allowEscape: true }, false)?.code).toBe("locked");
    expect(validateKey("shift+up", { allowEscape: true }, false)?.code).toBe("locked");
    expect(validateKey("numpad1", { allowEscape: true }, false)?.code).toBe("unsupported");
    expect(validateKey("escape", { allowEscape: false }, false)?.code).toBe("escapeReserved");
    expect(validateKey("escape", { allowEscape: true }, false)).toBeNull();
  });

  test("every registry default is valid", () => {
    for (const command of KEYBINDING_COMMANDS) {
      expect(validateKey(command.defaultKey, { allowEscape: true }, false)).toBeNull();
    }
  });
});

describe("resolveBindings", () => {
  test("reports unknown commands and keeps defaults", () => {
    const result = resolveBindings({ "foo.bar": "cmd+x" }, false);
    expect(result.issues.map((issue) => issue.code)).toEqual(["unknownCommand"]);
    expect(result.effective["navigation.refresh"]).toBe("cmd+r");
  });

  test("reports a non-string value and keeps defaults", () => {
    const result = resolveBindings({ "files.newFolder": ["cmd+n"] }, false);
    expect(result.issues.map((issue) => issue.code)).toEqual(["notKey"]);
    expect(result.effective["files.newFolder"]).toBe("cmd+shift+n");
  });

  test("reports an invalid key and keeps defaults", () => {
    const result = resolveBindings({ "files.newFolder": "j" }, false);
    expect(result.issues.map((issue) => issue.code)).toEqual(["invalidKey"]);
    expect(result.effective["files.newFolder"]).toBe("cmd+shift+n");
  });

  test("the earlier command keeps a cross-command conflict", () => {
    const result = resolveBindings(
      {
        "navigation.refresh": "cmd+d",
        "transfers.copyToOther": "cmd+d",
      },
      false,
    );
    expect(result.effective["navigation.refresh"]).toBe("cmd+d");
    expect(result.effective["transfers.copyToOther"]).toBeNull();
    expect(result.issues.find((issue) => issue.code === "conflict")?.message).toBe("cmd+d is already used by Refresh");
  });

  test("a JSON swap applies both overrides before claims are checked", () => {
    const result = resolveBindings(
      {
        "navigation.refresh": "cmd+shift+g",
        "navigation.goToFolder": "cmd+r",
      },
      false,
    );
    expect(result.effective["navigation.refresh"]).toBe("cmd+shift+g");
    expect(result.effective["navigation.goToFolder"]).toBe("cmd+r");
    expect(result.issues).toEqual([]);
  });

  test("null means unbound", () => {
    const result = resolveBindings({ "panels.connect": null }, false);
    expect(result.effective["panels.connect"]).toBeNull();
    expect(result.issues).toEqual([]);
  });

  test("rejects a non-object file shape", () => {
    const result = resolveBindings([1, 2], false);
    expect(result.issues[0]?.code).toBe("shape");
    expect(result.effective).toEqual(defaultBindings(false));
  });

  test("findConflict ignores the command itself", () => {
    const { effective } = resolveBindings({}, false);
    expect(findConflict(effective, "transfers.copyToOther", "f5")).toBeNull();
    expect(findConflict(effective, "navigation.refresh", "f5")).toBe("transfers.copyToOther");
  });
});

describe("eventToKey", () => {
  test("matches physical keys, so Option and Shift do not change the result", () => {
    expect(eventToKey({ code: "KeyA", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }, false)).toBe("alt+a");
    expect(eventToKey({ code: "Period", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, false)).toBe(
      "cmd+shift+.",
    );
  });

  test("returns null for modifier-only and unsupported keys", () => {
    expect(eventToKey({ code: "MetaLeft", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, false)).toBeNull();
    expect(eventToKey({ code: "Numpad1", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, false)).toBeNull();
  });
});

describe("toAccelerator", () => {
  test("maps canonical keys to Electron accelerators", () => {
    expect(toAccelerator("cmd+shift+.", false)).toBe("Cmd+Shift+.");
    expect(toAccelerator("enter", false)).toBe("Return");
    expect(toAccelerator("cmd+up", false)).toBe("Cmd+Up");
    expect(toAccelerator("ctrl+`", false)).toBe("Ctrl+`");
    expect(toAccelerator("alt+f5", false)).toBe("Alt+F5");
    expect(toAccelerator("space", false)).toBe("Space");
    expect(toAccelerator("escape", false)).toBe("Escape");
    expect(toAccelerator("cmd+shift+g", false)).toBe("Cmd+Shift+G");
  });
});

describe("display helpers", () => {
  test("puts modifiers first and uses key symbols", () => {
    expect(displayParts("cmd+shift+g", false)).toEqual(["⇧", "⌘", "G"]);
    expect(displayParts("ctrl+backspace", false)).toEqual(["⌃", "⌫"]);
    expect(displayParts("shift+up", false)).toEqual(["⇧", "↑"]);
    expect(formatKey("cmd+up", false)).toBe("⌘↑");
  });

  test("orders every modifier combination the way macOS menus do", () => {
    const appleOrder = [
      ["ctrl", "⌃"],
      ["alt", "⌥"],
      ["shift", "⇧"],
      ["cmd", "⌘"],
    ] as const;
    const storageOrder = ["cmd", "ctrl", "alt", "shift"] as const;

    for (let mask = 1; mask < 1 << appleOrder.length; mask += 1) {
      const present = appleOrder.filter((_, index) => (mask & (1 << index)) !== 0);
      const stored = storageOrder.filter((modifier) => present.some(([name]) => name === modifier));
      expect(displayParts([...stored, "k"].join("+"), false)).toEqual([...present.map(([, label]) => label), "K"]);
    }

    expect(displayParts("k", false)).toEqual(["K"]);
    expect(displayParts("cmd+ctrl+alt+shift+k", false)).toEqual(["⌃", "⌥", "⇧", "⌘", "K"]);
    expect(formatKey("cmd+shift+k", false)).toBe("⇧⌘K");
  });
});

describe("serializeOverrides", () => {
  test("writes an empty object with a trailing newline", () => {
    expect(serializeOverrides({}, false)).toBe("{}\n");
  });

  test("drops an entry equal to its default", () => {
    expect(serializeOverrides({ "navigation.refresh": "cmd+r" }, false)).toBe("{}\n");
    expect(serializeOverrides({ "transfers.copyToOther": "f5" }, false)).toBe("{}\n");
  });

  test("keeps registry order and unbound entries", () => {
    const text = serializeOverrides(
      {
        "panels.settings": "cmd+alt+,",
        "files.newFolder": "cmd+alt+n",
        "panels.connect": null,
      },
      false,
    );
    const parsed = JSON.parse(text) as Record<string, string | null>;
    expect(Object.keys(parsed)).toEqual(["files.newFolder", "panels.connect", "panels.settings"]);
    expect(parsed["panels.connect"]).toBeNull();
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain('  "files.newFolder"');
  });
});

describe("panels.openLocalPane", () => {
  test("defaults to ⇧⌘K and is handled by the menu", () => {
    const command = KEYBINDING_COMMANDS.find((entry) => entry.id === "panels.openLocalPane");
    expect(command).toMatchObject({
      group: "Panels",
      title: "Open New Local Pane",
      defaultKey: "cmd+shift+k",
      scope: "menu",
    });
    expect(toAccelerator("cmd+shift+k", false)).toBe("Cmd+Shift+K");
    expect(defaultBindings(false)["panels.openLocalPane"]).toBe("cmd+shift+k");
  });

  test("registry-last keeps a user's existing ⇧⌘K binding and leaves this command unbound", () => {
    const result = resolveBindings({ "panels.settings": "cmd+shift+k" }, false);
    expect(result.effective["panels.settings"]).toBe("cmd+shift+k");
    expect(result.effective["panels.openLocalPane"]).toBeNull();
    expect(result.issues.find((issue) => issue.command === "panels.openLocalPane")?.code).toBe("conflict");
  });
});

describe("on Windows", () => {
  const press = (code: string, held: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>>): string | null =>
    eventToKey({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held }, true);

  test("Ctrl takes the place of ⌘, and the Windows key is never ours", () => {
    expect(press("KeyK", { ctrlKey: true, shiftKey: true })).toBe("cmd+shift+k");
    expect(press("KeyK", { metaKey: true })).toBeNull();
    expect(press("F2", {})).toBe("f2");
    expect(parseKey("Ctrl+Shift+K", true)).toBe("cmd+shift+k");
    expect(parseKey("cmd+ctrl+k", true)).toBeNull();
    expect(toAccelerator("cmd+shift+k", true)).toBe("Ctrl+Shift+K");
  });

  test("keys are spelled out", () => {
    expect(formatKey("cmd+alt+shift+k", true)).toBe("Ctrl+Alt+Shift+K");
    expect(formatKey("alt+up", true)).toBe("Alt+↑");
    expect(formatKey("cmd+backspace", true)).toBe("Ctrl+Backspace");
  });

  test("every default is valid and used once", () => {
    const { effective, issues } = resolveBindings({}, true);
    expect(issues).toEqual([]);
    for (const key of Object.values(effective)) expect(validateKey(key ?? "", { allowEscape: true }, true)).toBeNull();
    expect(new Set(Object.values(effective)).size).toBe(KEYBINDING_COMMANDS.length);
    expect(effective).toMatchObject({
      "files.rename": "f2",
      "files.trash": "delete",
      "navigation.goUp": "alt+up",
      "navigation.refresh": "cmd+r",
      "panels.toggleTerminal": "cmd+`",
    });
  });

  test("keys Windows owns are refused, and ones only macOS owns are not", () => {
    for (const key of WINDOWS_RESERVED_KEYS) {
      expect(parseKey(key, true)).toBe(key);
      expect(validateKey(key, { allowEscape: true }, true)?.code).toBe("reserved");
    }
    expect(validateKey("cmd+h", { allowEscape: true }, true)).toBeNull();
    expect(validateKey("j", { allowEscape: true }, true)?.message).toBe("Add Ctrl or Alt to letter keys");
  });

  test("the file says ctrl and reads back the same", () => {
    const text = serializeOverrides({ "files.newFolder": "cmd+alt+n", "files.rename": "f2", "panels.connect": null }, true);
    expect(JSON.parse(text)).toEqual({ "files.newFolder": "ctrl+alt+n", "panels.connect": null });
    const { effective, issues } = resolveBindings(JSON.parse(text), true);
    expect(issues).toEqual([]);
    expect(effective["files.newFolder"]).toBe("cmd+alt+n");
  });

  test("a conflict names the key the way Windows does", () => {
    const { issues } = resolveBindings({ "navigation.refresh": "ctrl+d", "transfers.copyToOther": "ctrl+d" }, true);
    expect(issues.find((issue) => issue.code === "conflict")?.message).toBe("Ctrl+D is already used by Refresh");
  });
});
