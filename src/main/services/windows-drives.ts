import type { VolumeInfo } from "@shared/fs/fs.types";
import { execFile } from "child_process";
import { win32 } from "path";

/** .NET's DriveType. */
const REMOVABLE = 2;
const NETWORK = 4;
const DISC = 5;

const UNNAMED: Record<number, string> = { [REMOVABLE]: "USB Drive", [NETWORK]: "Network Drive", [DISC]: "CD Drive" };

/**
 * One line per drive: letter, type and label. Slots with nothing in them are
 * left out, as in File Explorer. Network drives are never asked for a label,
 * because one that is offline takes many seconds to answer.
 */
const LIST_DRIVES = `
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
foreach ($d in [IO.DriveInfo]::GetDrives()) {
  $type = [int]$d.DriveType
  $label = ''
  if ($type -ne ${NETWORK}) {
    $ready = $d.IsReady
    if (-not $ready -and ($type -eq ${REMOVABLE} -or $type -eq ${DISC})) { continue }
    if ($ready) { try { $label = $d.VolumeLabel } catch {} }
  }
  $d.Name.Substring(0, 1) + '|' + $type + '|' + $label
}`;

const LIST_TIMEOUT_MS = 10_000;

/** Exported for the unit test. `systemDrive` is the drive Windows runs from, such as `C:`. */
export function parseDrives(output: string, systemDrive: string): VolumeInfo[] {
  const systemLetter = systemDrive.charAt(0).toUpperCase();
  const drives = output.split(/\r?\n/).flatMap((line): VolumeInfo[] => {
    const match = /^([A-Z])\|(\d)\|(.*)$/i.exec(line);
    if (!match) return [];
    const letter = match[1].toUpperCase();
    const type = Number(match[2]);
    return [
      {
        name: `${match[3].trim() || UNNAMED[type] || "Local Disk"} (${letter}:)`,
        path: `${letter}:/`,
        isRoot: letter === systemLetter,
        ...(type === REMOVABLE || type === DISC ? { removable: true } : {}),
      },
    ];
  });
  if (!drives.some((drive) => drive.isRoot)) {
    drives.push({ name: `Local Disk (${systemLetter}:)`, path: `${systemLetter}:/`, isRoot: true });
  }
  return drives.sort((a, b) => a.path.localeCompare(b.path));
}

/** The drives File Explorer shows. If Windows can't list them, only the one it runs from. */
export function windowsDrives(): Promise<VolumeInfo[]> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", LIST_DRIVES],
      { encoding: "utf8", windowsHide: true, timeout: LIST_TIMEOUT_MS },
      (err, stdout) => resolve(parseDrives(err ? "" : stdout, systemRoot)),
    );
  });
}
