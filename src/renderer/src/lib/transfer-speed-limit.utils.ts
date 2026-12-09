import type { TransferJobSnapshot } from "@shared/transfer/transfer.types";

/** Tooltip copy for the transfer panel's speed-limit gauge. */
export function speedLimitTooltip(mbps: number, remoteActive: boolean): string {
  const value = Math.round(mbps * 10) / 10;
  return `Speed limited to ${value} MB/s${remoteActive ? ". Server-to-server copies run at about half this speed." : ""}`;
}

/** Stepper size: 0.1 below 1 MB/s, 1 from 1 MB/s up. A step down from 1 lands on 0.9. */
export function speedLimitStep(mbps: number, delta: 1 | -1): number {
  if (delta < 0) return mbps <= 1 ? 0.1 : 1;
  return mbps < 1 ? 0.1 : 1;
}

/** The half-speed note belongs to a server-to-server copy that is actually running. */
export function showsHalfSpeedNote(jobs: Pick<TransferJobSnapshot, "state" | "direction">[]): boolean {
  return jobs.some((job) => job.state === "running" && job.direction === "remote");
}
