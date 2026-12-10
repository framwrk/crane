import { MAX_SPEED_LIMIT_MBPS, MIN_SPEED_LIMIT_MBPS } from "@shared/prefs/prefs.constants";
import type { SpeedUnit } from "@shared/prefs/prefs.types";
import type { TransferJobSnapshot } from "@shared/transfer/transfer.types";

/** Convert the stored decimal MB/s limit into the active display unit. */
export function speedLimitDisplayValue(mbps: number, unit: SpeedUnit): number {
  return unit === "bits" ? Math.round(mbps * 8 * 10) / 10 : Math.round(mbps * 100) / 100;
}

/** Convert an edited display value back to the stored decimal MB/s limit. */
export function speedLimitFromDisplayValue(display: number, unit: SpeedUnit): number {
  return unit === "bits" ? Math.round((display / 8) * 10_000) / 10_000 : Math.round(display * 10) / 10;
}

/** Bounds and labels for the Settings speed-limit field in the active unit. */
export function speedLimitBounds(unit: SpeedUnit): { min: number; max: number; unitLabel: string; ariaLabel: string } {
  if (unit === "bits") {
    return {
      min: Math.round(MIN_SPEED_LIMIT_MBPS * 8 * 10) / 10,
      max: Math.round(MAX_SPEED_LIMIT_MBPS * 8 * 10) / 10,
      unitLabel: "Mbps",
      ariaLabel: "Speed limit in Mbps",
    };
  }
  return {
    min: MIN_SPEED_LIMIT_MBPS,
    max: MAX_SPEED_LIMIT_MBPS,
    unitLabel: "MB/s",
    ariaLabel: "Speed limit in MB per second",
  };
}

/** Tooltip copy for the transfer panel's speed-limit gauge. */
export function speedLimitTooltip(mbps: number, remoteActive: boolean, unit: SpeedUnit = "bits"): string {
  const value = speedLimitDisplayValue(mbps, unit);
  const { unitLabel } = speedLimitBounds(unit);
  return `Speed limited to ${value} ${unitLabel}${remoteActive ? ". Server-to-server copies run at about half this speed." : ""}`;
}

/** Stepper size: 0.1 below 1, 1 from 1 up. A step down from 1 lands on 0.9. */
export function speedLimitStep(value: number, delta: 1 | -1): number {
  if (delta < 0) return value <= 1 ? 0.1 : 1;
  return value < 1 ? 0.1 : 1;
}

/** The half-speed note belongs to a server-to-server copy that is actually running. */
export function showsHalfSpeedNote(jobs: Pick<TransferJobSnapshot, "state" | "direction">[]): boolean {
  return jobs.some((job) => job.state === "running" && job.direction === "remote");
}
