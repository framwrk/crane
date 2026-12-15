import {
  type PaneId,
  beginConnection,
  closeQuickConnect,
  dismissConnectionToast,
  endConnection,
  getState,
  isCurrentConnection,
  navigate,
  pushHostKeyPrompt,
  pushToast,
  setActive,
  setBackend,
  setRecoveredEditsNotice,
  updateSessionStatus,
} from "./pane.store";
import { connectionIdentityFromProfile, favoriteMatchesProfile } from "@shared/favorite/favorite.utils";
import type { ConnectProfile } from "@shared/sftp/sftp.types";
import { expandHome } from "@shared/path/path.utils";
import { paneHostLabel } from "../lib/pane-host.utils";

let eventsBound = false;
let leftLocalCwd: string | null = null;

/** Remember the current local directory before replacing the left pane with a server. */
export function rememberLeftLocalPane(): void {
  const pane = getState().panes.left;
  if (pane.backend.kind === "local") leftLocalCwd = pane.cwd || null;
}

/** Bind main-process event streams once, at app startup. */
export function initSftpEvents(): void {
  if (eventsBound) return;
  eventsBound = true;
  window.crane.sftp.onStatus((event) => {
    updateSessionStatus(event.sessionId, event.status, event.detail);
  });
  window.crane.hostKeys.onVerify((prompt) => {
    pushHostKeyPrompt(prompt);
  });
  window.crane.edit.onEvent((event) => {
    const name = event.remotePath.slice(event.remotePath.lastIndexOf("/") + 1);
    if (event.kind === "uploaded") {
      pushToast(`Uploaded ${name}`, "info");
    } else {
      pushToast(`Re-upload failed for ${name}: ${event.message ?? "unknown error"}`);
    }
  });
  window.crane.edit.onRecoveredNotice((notice) => setRecoveredEditsNotice(notice));
  void window.crane.edit
    .recoveredNotice()
    .then((notice) => {
      if (notice && !getState().recoveredEditsNotice) setRecoveredEditsNotice(notice);
    })
    .catch(() => {});
}

/**
 * Connect a pane to a server. The right pane is the default target; the left
 * pane opts in for remote-to-remote work.
 */
export async function connectRemote(profile: ConnectProfile, localPath?: string, paneId: PaneId = "right"): Promise<void> {
  // A favorite opened from the missing-secret fallback stays marked when the
  // submitted identity is unchanged. Capture the seed before the async connect
  // because closing the dialog clears it.
  const seeded = getState().quickConnectPrefill;
  const seededFavoriteId =
    seeded && getState().quickConnectPane === paneId && favoriteMatchesProfile(seeded, profile) ? seeded.id : undefined;
  const label = profile.s3?.bucket ?? `${profile.username}@${profile.host}`;
  const attemptId = beginConnection({
    paneId,
    label,
    host: paneHostLabel(profile.host, { bucket: profile.s3?.bucket, share: profile.smb?.share }),
    protocol: profile.protocol ?? "sftp",
  });
  if (!attemptId) {
    const pending = getState().connecting;
    throw new Error(pending ? `Still connecting to ${pending.label}` : "Another connection is already opening");
  }
  try {
    const previousBackend = getState().panes[paneId].backend;
    if (paneId === "left" && previousBackend.kind === "local") {
      rememberLeftLocalPane();
    }
    const result = await window.crane.sftp.connect(profile, attemptId);
    await dropIfCancelled(attemptId, result.sessionId);

    if (previousBackend.kind === "sftp" && previousBackend.sessionId !== result.sessionId) {
      try {
        await window.crane.sftp.disconnect(previousBackend.sessionId);
      } catch {
        // The new session is healthy; a stale old session must not block it.
      }
    }

    setBackend(paneId, {
      kind: "sftp",
      protocol: profile.protocol ?? "sftp",
      sessionId: result.sessionId,
      host: profile.host,
      username: profile.username,
      ...(seededFavoriteId ? { favoriteId: seededFavoriteId } : {}),
      identity: connectionIdentityFromProfile(profile),
      ...(localPath ? { startLocalPath: localPath } : {}),
      status: "connected",
      ...(profile.s3
        ? {
            s3: {
              bucket: profile.s3.bucket,
              ...(profile.s3.endpoint ? { endpoint: profile.s3.endpoint } : {}),
              region: profile.s3.region,
              ...(profile.remotePath ? { prefix: profile.remotePath } : {}),
            },
          }
        : {}),
      ...(profile.smb ? { smbShare: profile.smb.share } : {}),
    });
    setActive(paneId);
    dismissConnectionToast();
    await navigate(paneId, result.initialPath, "replace");
    await closeIfCancelled(attemptId, paneId);
    closeQuickConnect();
    if (paneId === "right" && localPath && getState().panes.left.backend.kind === "local") {
      await navigate("left", expandHome(localPath, await window.crane.fs.homeDir()));
    }
  } catch (err) {
    // Error codes do not survive the context bridge, so judge by the attempt itself.
    throw isCurrentConnection(attemptId) ? err : cancelledError();
  } finally {
    endConnection(attemptId);
  }
}

/** Raised by a connect the user cancelled; callers stay quiet about it. */
export function isCancelledConnection(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "ECANCELED";
}

function cancelledError(): Error {
  return Object.assign(new Error("Connection cancelled"), { code: "ECANCELED" });
}

/** Stop the connection that is opening. Its pane keeps whatever it showed before. */
export function cancelConnection(): void {
  const attempt = getState().connecting;
  if (!attempt) return;
  endConnection(attempt.id);
  void window.crane.sftp.cancelConnect(attempt.id).catch(() => {});
}

/** Main finished before the cancel reached it: close the session nobody wants. */
export async function dropIfCancelled(attemptId: string, sessionId: string): Promise<void> {
  if (isCurrentConnection(attemptId)) return;
  await window.crane.sftp.disconnect(sessionId).catch(() => {});
  throw cancelledError();
}

/** Cancelled while the first listing loaded: the pane is live, so close it. */
export async function closeIfCancelled(attemptId: string, paneId: PaneId): Promise<void> {
  if (isCurrentConnection(attemptId)) return;
  await disconnectPane(paneId);
  throw cancelledError();
}

/** Close a remote pane's session; the backend stays until the caller replaces it. */
export async function endPaneSession(paneId: PaneId): Promise<void> {
  const backend = getState().panes[paneId].backend;
  if (backend.kind !== "sftp") return;
  try {
    await window.crane.sftp.disconnect(backend.sessionId);
  } catch {
    // Session may already be gone; the pane closes either way.
  }
}

/** Disconnect a remote pane; the left pane returns to the local disk. */
export async function disconnectPane(paneId: PaneId): Promise<void> {
  const backend = getState().panes[paneId].backend;
  if (backend.kind !== "sftp") return;
  // Close a Connect dialog that was open when the disconnect started, now.
  // The restore below awaits HOME and a listing; closing at the end could shut
  // a dialog the user opened in the meantime.
  if (getState().quickConnectOpen) closeQuickConnect();
  await endPaneSession(paneId);
  if (paneId === "left") {
    const restore = leftLocalCwd;
    setBackend("left", { kind: "local" });
    setActive("left");
    const home = await window.crane.fs.homeDir();
    if (!(await navigate("left", restore ?? home, "replace")) && restore && restore !== home) {
      await navigate("left", home, "replace");
    }
  } else {
    setBackend("right", { kind: "none" });
    setActive("left");
  }
}

export function reconnectPane(paneId: PaneId): void {
  const backend = getState().panes[paneId].backend;
  if (backend.kind !== "sftp") return;
  window.crane.sftp.reconnect(backend.sessionId).catch((err) => pushToast(err.message));
}
