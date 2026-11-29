import type { CraneApi } from "@shared/ipc/ipc-api.types";

declare global {
  interface Window {
    crane: CraneApi;
  }
}

export {};
