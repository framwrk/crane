import {
  type LocalPaneBackend,
  type PaneLayout,
  canOpenLocalPane,
  closeLocalPaneTarget,
  localPaneCount,
  localPanePlacement,
  showOpenLocalPaneButton,
  sidebarClickTarget,
  sidebarHighlightPane,
} from "../src/renderer/src/lib/local-pane.utils";
import { describe, expect, test } from "bun:test";

const local: LocalPaneBackend = { kind: "local" };
const none: LocalPaneBackend = { kind: "none" };
const server = (overrides: Partial<LocalPaneBackend> = {}): LocalPaneBackend => ({
  kind: "sftp",
  sessionId: "session-1",
  host: "files.example.test",
  ...overrides,
});

function layout(
  left: LocalPaneBackend,
  right: LocalPaneBackend,
  active: "left" | "right" = "left",
  connecting = false,
): PaneLayout {
  return { panes: { left: { backend: left }, right: { backend: right } }, active, connecting };
}

describe("localPaneCount / availability", () => {
  test("counts 0, 1 and 2 Local panes", () => {
    expect(localPaneCount(layout(none, none).panes)).toBe(0);
    expect(localPaneCount(layout(local, none).panes)).toBe(1);
    expect(localPaneCount(layout(local, local).panes)).toBe(2);
  });

  test("the button hides with two Local panes but keeps its slot while connecting", () => {
    expect(showOpenLocalPaneButton(layout(local, local).panes)).toBe(false);
    expect(showOpenLocalPaneButton(layout(local, none).panes)).toBe(true);
    expect(showOpenLocalPaneButton(layout(none, none).panes)).toBe(true);
    expect(showOpenLocalPaneButton(layout(local, none, "left", true).panes)).toBe(true);
  });

  test("opening is unavailable with two Local panes or while connecting", () => {
    expect(canOpenLocalPane(layout(local, local))).toBe(false);
    expect(canOpenLocalPane(layout(local, none, "left", true))).toBe(false);
    expect(canOpenLocalPane(layout(none, none, "left", true))).toBe(false);
    expect(canOpenLocalPane(layout(local, none))).toBe(true);
    expect(canOpenLocalPane(layout(none, none))).toBe(true);
  });
});

describe("localPanePlacement", () => {
  test("takes the empty slot with no confirm", () => {
    expect(localPanePlacement(layout(local, none))).toEqual({ kind: "open", paneId: "right" });
    expect(localPanePlacement(layout(server(), none))).toEqual({ kind: "open", paneId: "right" });
    expect(localPanePlacement(layout(none, none))).toEqual({ kind: "open", paneId: "left" });
  });

  test("asks before replacing the only server", () => {
    expect(localPanePlacement(layout(local, server()))).toEqual({
      kind: "confirm",
      paneId: "right",
      sessionId: "session-1",
      server: "files.example.test",
    });
    expect(localPanePlacement(layout(server(), local))).toEqual({
      kind: "confirm",
      paneId: "left",
      sessionId: "session-1",
      server: "files.example.test",
    });
  });

  test("asks before replacing the active pane when both are servers", () => {
    expect(localPanePlacement(layout(server(), server({ sessionId: "right-session" }), "left"))).toEqual({
      kind: "confirm",
      paneId: "left",
      sessionId: "session-1",
      server: "files.example.test",
    });
    expect(localPanePlacement(layout(server(), server({ sessionId: "right-session" }), "right"))).toEqual({
      kind: "confirm",
      paneId: "right",
      sessionId: "right-session",
      server: "files.example.test",
    });
  });

  test("names the server the way the pane header does", () => {
    expect(localPanePlacement(layout(local, server({ smbShare: "media", host: "nas.example.test" })))).toMatchObject({
      kind: "confirm",
      server: "nas.example.test/media",
    });
    expect(localPanePlacement(layout(server({ s3: { bucket: "team-archive" }, host: "ignored" }), local))).toMatchObject({
      kind: "confirm",
      server: "team-archive",
    });
  });

  test("is unavailable with two Local panes or while connecting", () => {
    expect(localPanePlacement(layout(local, local))).toEqual({ kind: "unavailable" });
    expect(localPanePlacement(layout(local, none, "left", true))).toEqual({ kind: "unavailable" });
  });

  test("treats a disconnected server pane as a server to confirm", () => {
    expect(localPanePlacement(layout(local, server({ status: "disconnected" })))).toMatchObject({ kind: "confirm" });
  });

  test("never replaces a server pane whose identity is incomplete", () => {
    // No session id: the confirm cannot name the session it would drop, so
    // opening a Local pane must not silently replace the server.
    const nameless: LocalPaneBackend = { kind: "sftp", host: "files.example.test" };
    expect(localPanePlacement(layout(local, nameless))).toEqual({ kind: "unavailable" });
    expect(localPanePlacement(layout(nameless, local))).toEqual({ kind: "unavailable" });
    expect(localPanePlacement(layout(server(), nameless, "right"))).toEqual({ kind: "unavailable" });
    expect(sidebarClickTarget(layout(server(), nameless, "right"))).toEqual({ kind: "wait" });
  });
});

describe("sidebarClickTarget", () => {
  test("with two Local panes, clicks stay in the active pane", () => {
    expect(sidebarClickTarget(layout(local, local, "left"))).toEqual({ kind: "navigate", paneId: "left" });
    expect(sidebarClickTarget(layout(local, local, "right"))).toEqual({ kind: "navigate", paneId: "right" });
  });

  test("with one Local pane, clicks always land there and it becomes active", () => {
    expect(sidebarClickTarget(layout(local, server(), "left"))).toEqual({ kind: "navigate", paneId: "left" });
    expect(sidebarClickTarget(layout(local, server(), "right"))).toEqual({ kind: "navigate", paneId: "left" });
    expect(sidebarClickTarget(layout(server(), local, "left"))).toEqual({ kind: "navigate", paneId: "right" });
  });

  test("local + empty navigates the local pane; server + empty opens the slot", () => {
    expect(sidebarClickTarget(layout(local, none, "left"))).toEqual({ kind: "navigate", paneId: "left" });
    expect(sidebarClickTarget(layout(server(), none, "left"))).toEqual({ kind: "open", paneId: "right" });
  });

  test("two servers confirm the active pane", () => {
    expect(sidebarClickTarget(layout(server(), server(), "left"))).toEqual({
      kind: "confirm",
      paneId: "left",
      sessionId: "session-1",
      server: "files.example.test",
    });
    expect(sidebarClickTarget(layout(server(), server(), "right"))).toMatchObject({ kind: "confirm", paneId: "right" });
  });

  test("waits while connecting only when a slot would change", () => {
    expect(sidebarClickTarget(layout(local, none, "left", true))).toEqual({ kind: "navigate", paneId: "left" });
    expect(sidebarClickTarget(layout(server(), none, "left", true))).toEqual({ kind: "wait" });
    expect(sidebarClickTarget(layout(server(), server(), "left", true))).toEqual({ kind: "wait" });
    expect(sidebarClickTarget(layout(local, server(), "left", true))).toEqual({ kind: "navigate", paneId: "left" });
  });
});

describe("sidebarHighlightPane", () => {
  test("follows the pane a click would use", () => {
    expect(sidebarHighlightPane(layout(local, server(), "left"))).toBe("left");
    expect(sidebarHighlightPane(layout(server(), local, "left"))).toBe("right");
    expect(sidebarHighlightPane(layout(local, local, "right"))).toBe("right");
    expect(sidebarHighlightPane(layout(server(), none, "left"))).toBeNull();
  });
});

describe("closeLocalPaneTarget", () => {
  test("closes either pane only with two Local panes and no connection opening", () => {
    expect(closeLocalPaneTarget(layout(local, local, "left"), "left")).toEqual({ kind: "close", paneId: "left" });
    expect(closeLocalPaneTarget(layout(local, local, "right"), "right")).toEqual({ kind: "close", paneId: "right" });
    expect(closeLocalPaneTarget(layout(local, server()), "left")).toEqual({ kind: "none" });
    expect(closeLocalPaneTarget(layout(local, local, "left", true), "left")).toEqual({ kind: "none" });
    expect(closeLocalPaneTarget(layout(local, none), "left")).toEqual({ kind: "none" });
  });
});
