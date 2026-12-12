/**
 * The pane chip's host text: the bucket for S3, host/share for SMB, otherwise
 * the host. The connecting placeholder and the connected header both use it so
 * the chip keeps its text when the connection opens.
 */
export function paneHostLabel(host: string, scope: { bucket?: string; share?: string } = {}): string {
  if (scope.bucket) return scope.bucket;
  return scope.share ? `${host}/${scope.share}` : host;
}
