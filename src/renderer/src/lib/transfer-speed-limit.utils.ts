/** Tooltip copy for the transfer panel's speed-limit gauge. */
export function speedLimitTooltip(mbps: number, remoteActive: boolean): string {
  const value = Math.round(mbps * 10) / 10;
  return `Speed limited to ${value} MB/s${remoteActive ? ". Server-to-server copies run at about half this speed." : ""}`;
}
