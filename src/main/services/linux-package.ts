import { join, sep } from "node:path";
import { readFileSync } from "node:fs";

/** AppImage sets these for the app it starts, and every program that app starts gets them too. */
const APPIMAGE_VARIABLES = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];

/** Lists that AppImage puts its own folders in front of. */
const APPIMAGE_LISTS = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"];

/**
 * The AppImage file Crane runs from, or null. A Crane started by another
 * AppImage app gets that app's variables, so they only count when Crane's own
 * binary is inside the folder they name.
 */
export function appImagePath(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): string | null {
  const { APPDIR, APPIMAGE } = env;
  return APPDIR && APPIMAGE && execPath.startsWith(APPDIR + sep) ? APPIMAGE : null;
}

/** The environment without what AppImage added, for programs that are not part of Crane. */
export function systemEnv(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): NodeJS.ProcessEnv {
  const clean = { ...env };
  if (appImagePath(env, execPath) === null) return clean;
  const appDir = env.APPDIR as string;
  for (const name of APPIMAGE_VARIABLES) delete clean[name];
  for (const name of APPIMAGE_LISTS) {
    const kept = (env[name] ?? "").split(":").filter((entry) => entry && entry !== appDir && !entry.startsWith(appDir + sep));
    if (kept.length > 0) clean[name] = kept.join(":");
    else delete clean[name];
  }
  return clean;
}

/** How this copy of Crane was packaged, or null when a release has no file to replace it with. */
export function linuxPackage(resources = process.resourcesPath): "AppImage" | "deb" | null {
  if (appImagePath()) return "AppImage";
  try {
    // electron-builder writes this file into packages that a package manager installs.
    return readFileSync(join(resources, "package-type"), "utf8").trim() === "deb" ? "deb" : null;
  } catch {
    return null;
  }
}
