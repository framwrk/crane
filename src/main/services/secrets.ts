import { app, safeStorage } from "electron";
import { isLinux, isWindows } from "@shared/platform/platform.utils";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

function secretsDir(): string {
  const dir = join(app.getPath("userData"), "secrets");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const FAVORITE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pathFor(favoriteId: string): string {
  if (!FAVORITE_ID.test(favoriteId)) throw new Error("Invalid favorite id");
  return join(secretsDir(), `${favoriteId}.bin`);
}

export function storeSecret(favoriteId: string, secret: string): void {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(
      isLinux
        ? "No keyring is available, such as GNOME Keyring or KWallet; secret was not saved"
        : `${isWindows ? "Windows" : "Keychain"} encryption is unavailable; secret was not saved`,
    );
  }
  writeFileSync(pathFor(favoriteId), safeStorage.encryptString(secret), { mode: 0o600 });
}

export function readSecret(favoriteId: string): string | null {
  try {
    const blob = readFileSync(pathFor(favoriteId));
    return safeStorage.decryptString(blob);
  } catch {
    return null;
  }
}

export function deleteSecret(favoriteId: string): void {
  rmSync(pathFor(favoriteId), { force: true });
}
