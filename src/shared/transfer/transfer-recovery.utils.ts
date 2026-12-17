import type { RecoveryBlock, TransferNotRecoverableReason } from "./transfer-recovery.types";

const PROTOCOL_LABELS: Record<string, string> = {
  s3: "S3",
  smb: "SMB",
  webdav: "WebDAV",
  webdavs: "WebDAVS",
};

/** App-owned text for why a job will not be kept for the next launch. */
export function notRecoverableMessage(reason: TransferNotRecoverableReason): string {
  switch (reason.code) {
    case "unsupportedProtocol":
      return `${PROTOCOL_LABELS[reason.protocol] ?? reason.protocol.toUpperCase()} transfers can't be recovered after Crane quits.`;
    case "unsavedSession":
      return "This connection isn't saved as a favorite, so the transfer can't be recovered after Crane quits. Save the connection to keep future transfers.";
    case "securityDiffers":
      return "This connection's certificate setting differs from its favorite, so the transfer can't be recovered after Crane quits.";
    case "sessionUnavailable":
      return "The connection closed before the transfer could be saved for recovery.";
    case "comparisonCopy":
      return "Copies from Compare Folders can't be recovered after Crane quits. Compare the folders again instead.";
    case "unsupportedOperation":
      if (reason.operation === "move") return "Moves can't be recovered after Crane quits.";
      if (reason.operation === "delete") return "Deletes can't be recovered after Crane quits.";
      return "Uploads from an external editor can't be recovered after Crane quits.";
  }
}

/** App-owned text for why a saved job cannot run as recorded. */
export function recoveryBlockMessage(block: RecoveryBlock): string {
  const side = block.side === "source" ? "source" : "destination";
  switch (block.code) {
    case "favoriteMissing":
      return `The ${side} favorite was removed.`;
    case "identityChanged":
      return `The ${side} favorite now points at a different server or account.`;
    case "securityChanged":
      return `The ${side} favorite's certificate setting changed.`;
  }
}
