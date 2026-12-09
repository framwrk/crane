import type { Preferences } from "@shared/prefs/prefs.types";
import { speedLimitBytesPerSecond } from "@shared/prefs/prefs.utils";

export interface SpeedLimitSink {
  setRate(bytesPerSecond: number | null): void;
}

/** Apply a saved preference change to the shared limiter only when it matters. */
export function syncSpeedLimit(
  before: Pick<Preferences, "speedLimitEnabled" | "speedLimitMBps">,
  next: Pick<Preferences, "speedLimitEnabled" | "speedLimitMBps">,
  limiter: SpeedLimitSink,
): void {
  if (before.speedLimitEnabled !== next.speedLimitEnabled || before.speedLimitMBps !== next.speedLimitMBps) {
    limiter.setRate(speedLimitBytesPerSecond(next));
  }
}
