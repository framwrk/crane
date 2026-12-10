/// <reference types="vite/client" />

/** Chromium 142 ships the EyeDropper API; TS's DOM lib does not declare it yet. */
interface EyeDropperResult {
  sRGBHex: string;
}

declare class EyeDropper {
  open(options?: { signal?: AbortSignal }): Promise<EyeDropperResult>;
}
