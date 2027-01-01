import type { InterruptedTransferDetails, JournalEndpoint } from "@shared/transfer/transfer-recovery.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { formatBytes } from "@/lib/format.utils";
import { platform } from "@shared/platform/platform.utils";

const PROTOCOL_LABELS: Record<string, string> = {
  sftp: "SFTP",
  scp: "SCP",
  ftp: "FTP",
  ftps: "FTPS",
  "ftps-implicit": "FTPS",
};

/** "This Mac", or the favorite's name with the identity the job was saved against. */
export function endpointLabel(endpoint: JournalEndpoint, favorites: readonly Favorite[]): string {
  if (endpoint.kind === "local") return platform.computerLabel;
  const favorite = favorites.find((f) => f.id === endpoint.favoriteId);
  const identity = `${endpoint.username}@${endpoint.host}${endpoint.port ? `:${endpoint.port}` : ""}`;
  const protocol = PROTOCOL_LABELS[endpoint.protocol] ?? endpoint.protocol.toUpperCase();
  return favorite ? `${favorite.name} (${protocol} ${identity})` : `${protocol} ${identity}`;
}

/** Recorded progress, which nothing has checked since the earlier run ended. */
export function recordedProgressText(job: InterruptedTransferDetails): string {
  const { completedFiles, totalFiles, completedBytes, totalBytes } = job.progress;
  if (job.state === "enumerating") return "Stopped while listing files · unverified";
  return `${completedFiles} of ${totalFiles} ${totalFiles === 1 ? "file" : "files"} · ${formatBytes(completedBytes)} of ${formatBytes(
    totalBytes,
  )} · unverified`;
}
