import { type PaneBackend, sizeTarget } from "@/store/pane.store";
import { useEffect, useState } from "react";
import type { Entry } from "@shared/fs/fs.types";
import { usePreferences } from "@/store/preferences.store";

const SETTLE_MS = 150;

const EMPTY: ReadonlyMap<string, number> = new Map();

/** Symlinks are excluded on purpose: sizing one would mean following it. */
export function isSizeable(entry: Entry): boolean {
  return entry.kind === "dir";
}

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}

/**
 * Totals for the folders at `paths`, keyed by path. A path is absent from the
 * map until its total is known, which is what keeps the column showing "--".
 * Requests stop when the preference is off, and anything still queued is
 * cancelled when the paths change or the component unmounts.
 */
export function useFolderSizes(paths: readonly string[], backend: PaneBackend): ReadonlyMap<string, number> {
  const prefs = usePreferences();
  const enabled = prefs.calculateFolderSizes && (backend.kind === "local" || prefs.calculateRemoteFolderSizes);
  const [sizes, setSizes] = useState<{ backendKey: string; map: ReadonlyMap<string, number> }>({
    backendKey: "",
    map: EMPTY,
  });
  const key = useDebounced(enabled ? paths.join("\n") : "", SETTLE_MS);
  const backendKey = backend.kind === "sftp" ? backend.sessionId : "local";

  useEffect(() => {
    if (key === "") return;
    const wanted = key.split("\n");
    const target = sizeTarget(backend);
    let stale = false;
    for (const path of wanted) {
      window.crane.folderSize.get(target, path).then(
        (total) => {
          if (stale || total === null) return;
          setSizes((prev) => {
            const map = prev.backendKey === backendKey ? prev.map : EMPTY;
            if (map.get(path) === total) return prev;
            return { backendKey, map: new Map(map).set(path, total) };
          });
        },
        () => {
          // Disconnected mid-walk, or the folder went away: leave it at "--".
        },
      );
    }
    return () => {
      stale = true;
      for (const path of wanted) void window.crane.folderSize.cancel(target, path);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- backendKey stands in for backend
  }, [key, backendKey]);

  return enabled && sizes.backendKey === backendKey ? sizes.map : EMPTY;
}
