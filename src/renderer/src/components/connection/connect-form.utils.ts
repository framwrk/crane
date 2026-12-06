import type { ConnectionProtocol } from "@shared/sftp/sftp.types";
import type { Favorite } from "@shared/favorite/favorite.types";

/** Only an S3 edit can invalidate the provider that stored the secret. */
export function s3ProviderChanged(
  protocol: ConnectionProtocol,
  editing: Favorite | null,
  savedPreset: string | undefined,
  currentPreset: string,
): boolean {
  return protocol === "s3" && editing !== null && (savedPreset ?? "") !== currentPreset;
}
