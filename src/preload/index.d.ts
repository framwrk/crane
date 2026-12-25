import type { CraneApi } from "@shared/ipc/ipc-contract";

declare global {
  interface Window {
    crane: CraneApi;
  }
}

export {};
