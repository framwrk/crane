const UNITS = ["bytes", "KB", "MB", "GB", "TB", "PB"] as const;
const DECIMALS = [0, 0, 1, 2, 2, 2] as const;

/** Byte formatting following macOS Finder: whole bytes/KB, 1 decimal for MB, 2 for GB+, no trailing zeros. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "--";
  if (bytes === 0) return "Zero bytes";
  let value = bytes < 1000 ? Math.round(bytes) : bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  if (unit === 0) return `${value} ${UNITS[0]}`;
  let rounded = value.toFixed(DECIMALS[unit]);
  if (Number(rounded) >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
    rounded = value.toFixed(DECIMALS[unit]);
  }
  const trimmed = DECIMALS[unit] > 0 ? rounded.replace(/\.0+$|(\.\d*[1-9])0+$/, "$1") : rounded;
  return `${trimmed} ${UNITS[unit]}`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
});

/** Finder-style modified date: "Today at 3:42 PM", "Yesterday at …", else date. */
export function formatModified(mtimeMs: number): string {
  if (!mtimeMs) return "--";
  const d = new Date(mtimeMs);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (d.getTime() >= startOfToday) return `Today at ${timeFmt.format(d)}`;
  if (d.getTime() >= startOfYesterday) return `Yesterday at ${timeFmt.format(d)}`;
  return `${dateFmt.format(d)} at ${timeFmt.format(d)}`;
}
