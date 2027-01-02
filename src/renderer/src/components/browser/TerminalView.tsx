import "@xterm/xterm/css/xterm.css";
import { type ITheme, Terminal } from "@xterm/xterm";
import { consumeTerminalHandoff, parkTerminal, takeParkedTerminal } from "@/lib/terminal-handoff.utils";
import { isLinux, isMac, isWindows } from "@shared/platform/platform.utils";
import { openTerminal, registerTerminalSink, unregisterTerminalSink } from "@/store/terminal.store";
import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";

/**
 * Terminal ids whose shell main already has. React StrictMode re-runs mount
 * effects in development; without this, the extra cleanup would kill the
 * shell its replacement is about to reuse.
 */
const liveShells = new Set<string>();

interface ParkedTerminal {
  term: Terminal;
  fit: FitAddon;
  input: { dispose: () => void };
}

/**
 * Ctrl belongs to the shell on Windows and Linux, so only copy and paste are
 * taken, as in each system's own terminal. On Windows, Ctrl+C copies while text
 * is selected and interrupts otherwise. On Linux both need Shift. Returning
 * false leaves a key to the browser, which pastes.
 */
function handlePcKey(event: KeyboardEvent, term: Terminal): boolean {
  if (event.type !== "keydown" || !event.ctrlKey || event.altKey || event.metaKey) return true;
  if (isLinux && !event.shiftKey) return true;
  if (event.code === "KeyV") return false;
  if (event.code !== "KeyC" || (!event.shiftKey && !term.hasSelection())) return true;
  event.preventDefault();
  if (term.hasSelection()) {
    void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
    term.clearSelection();
  }
  return false;
}

function tokenColor(name: string, fallback: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context || !raw) return fallback;
  context.fillStyle = fallback;
  context.fillStyle = raw;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

function withAlpha(hex: string, alpha: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function themeFromTokens(): ITheme {
  const background = tokenColor("--background", "#101116");
  const foreground = tokenColor("--foreground", "#f5f5f7");
  const accent = tokenColor("--accent", "#0a84ff");
  return {
    background,
    foreground,
    cursor: accent,
    cursorAccent: background,
    selectionBackground: withAlpha(accent, 0.35),
  };
}

function sameTheme(a: ITheme, b: ITheme): boolean {
  return (
    a.background === b.background &&
    a.foreground === b.foreground &&
    a.cursor === b.cursor &&
    a.cursorAccent === b.cursorAccent &&
    a.selectionBackground === b.selectionBackground
  );
}

function terminalFontFamily(): string {
  return getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace";
}

export function TerminalView({
  paneId,
  terminalId,
  sessionId,
  visible,
}: {
  paneId: "left" | "right";
  terminalId: string;
  /** Only SSH shells have a file session; local shells pass nothing. */
  sessionId?: string;
  visible: boolean;
}): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const visibleRef = useRef(visible);
  const mountedRef = useRef(false);
  const [opening, setOpening] = useState(!liveShells.has(terminalId));

  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const parked = takeParkedTerminal(terminalId) as ParkedTerminal | undefined;
    const initialTheme = themeFromTokens();
    const term =
      parked?.term ??
      new Terminal({
        fontFamily: terminalFontFamily(),
        fontSize: 12,
        lineHeight: 1.4,
        cursorBlink: false,
        scrollback: 5000,
        theme: initialTheme,
        // Only local shells run in the Windows console; a server's shell does not.
        ...(isWindows && !sessionId ? { windowsPty: { backend: "conpty" as const } } : {}),
      });
    const fit = parked?.fit ?? new FitAddon();
    if (!parked) {
      term.loadAddon(fit);
      term.loadAddon(
        new WebLinksAddon((_event, uri) => {
          void window.crane.app.openExternal(uri);
        }),
      );
      term.open(container);

      // Menu roles own ⌘C/⌘V/⌘A, so xterm must not consume meta combos. ⌘K
      // clears the screen, the macOS Terminal convention; Shift+⌘K belongs to
      // Open New Local Pane, so it must reach the menu instead of clearing.
      term.attachCustomKeyEventHandler((event) => {
        if (!isMac) return handlePcKey(event, term);
        if (
          event.type === "keydown" &&
          event.metaKey &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          event.key.toLowerCase() === "k"
        ) {
          event.preventDefault();
          term.clear();
          return false;
        }
        return !event.metaKey;
      });
    } else if (term.element) {
      container.appendChild(term.element);
    } else {
      term.open(container);
    }
    termRef.current = term;
    fitRef.current = fit;

    const input = parked?.input ?? term.onData((data) => window.crane.terminal.write(terminalId, data));
    const sink = (data: Uint8Array): void => term.write(data);
    registerTerminalSink(terminalId, sink);

    let appliedTheme = initialTheme;
    term.options.theme = appliedTheme;
    const themeObserver = new MutationObserver(() => {
      const next = themeFromTokens();
      if (sameTheme(appliedTheme, next)) return;
      appliedTheme = next;
      term.options.theme = next;
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });

    let sent = { cols: 0, rows: 0 };
    const measure = (): void => {
      // A hidden container measures 0×0, which would shrink the PTY.
      if (!visibleRef.current) return;
      fit.fit();
      if (term.cols === sent.cols && term.rows === sent.rows) return;
      sent = { cols: term.cols, rows: term.rows };
      window.crane.terminal.resize(terminalId, term.cols, term.rows);
    };
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(container);
    fit.fit();
    sent = { cols: term.cols, rows: term.rows };

    const reuse = liveShells.has(terminalId);
    liveShells.add(terminalId);
    mountedRef.current = true;
    if (!reuse) {
      void openTerminal(paneId, terminalId, term.cols, term.rows).finally(() => {
        if (mountedRef.current) setOpening(false);
      });
    }

    return () => {
      mountedRef.current = false;
      resizeObserver.disconnect();
      themeObserver.disconnect();
      unregisterTerminalSink(terminalId);
      if (consumeTerminalHandoff(terminalId)) {
        // Close Local Pane is moving this shell to the other slot: keep the
        // shell, the Terminal and its scrollback parked for the next mount.
        term.element?.remove();
        parkTerminal(terminalId, { term, fit, input } satisfies ParkedTerminal);
        if (termRef.current === term) termRef.current = null;
        if (fitRef.current === fit) fitRef.current = null;
        return;
      }
      input.dispose();
      term.dispose();
      if (termRef.current === term) termRef.current = null;
      if (fitRef.current === fit) fitRef.current = null;
      // Deferred so a StrictMode remount reuses the shell instead of racing it.
      liveShells.delete(terminalId);
      window.setTimeout(() => {
        if (liveShells.has(terminalId)) return;
        void window.crane.terminal.close(terminalId).catch(() => {});
      }, 0);
    };
  }, [paneId, terminalId]);

  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      fitRef.current?.fit();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      data-terminal-id={terminalId}
      data-session-id={sessionId}
    >
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-hidden px-3 py-2.5"
      />
      {opening && (
        <div className="bg-background/60 text-muted-foreground pointer-events-none absolute inset-0 flex items-center justify-center text-xs">
          Opening terminal…
        </div>
      )}
    </div>
  );
}
