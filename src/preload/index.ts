import { type CraneApi, ipcContract } from "@shared/ipc/ipc-contract";
import type { IpcCall, IpcDefinition, IpcEnvelopeCall } from "@shared/ipc/ipc-definition";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { IpcResult } from "@shared/ipc/ipc.types";

/** Error surfaced to the renderer with a stable machine-readable code. */
export class CraneError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CraneError";
    this.code = code;
  }
}

/**
 * Pass the IPC envelope through untouched. contextBridge rebuilds rejected
 * Errors from their message, so update errors must not rely on a thrown
 * custom Error carrying a code.
 */
function invokeResult(definition: IpcCall | IpcEnvelopeCall, args: unknown[]): Promise<IpcResult<unknown>> {
  return ipcRenderer.invoke(definition.channel, ...args.slice(0, definition.argCount));
}

async function invoke(definition: IpcCall, args: unknown[]): Promise<unknown> {
  const result = await invokeResult(definition, args);
  if (!result.ok) {
    throw new CraneError(result.error.code, result.error.message);
  }
  return result.value;
}

function subscribe(channel: string, cb: (...payload: unknown[]) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, ...payload: unknown[]): void => cb(...payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

/** The one function the renderer gets for a definition. Its channel is fixed here; the renderer never supplies one. */
function expose(definition: IpcDefinition): unknown {
  switch (definition.kind) {
    case "call":
      return (...args: unknown[]): Promise<unknown> => invoke(definition, args);
    case "envelopeCall":
      return (...args: unknown[]): Promise<IpcResult<unknown>> => invokeResult(definition, args);
    case "send":
      return (...args: unknown[]): void => ipcRenderer.send(definition.channel, ...args.slice(0, definition.argCount));
    case "event":
      return (cb: (...payload: unknown[]) => void): (() => void) => subscribe(definition.channel, cb);
  }
}

/** Exactly the calls and events in the contract, plus the one lookup that needs no IPC. */
function craneApi(): CraneApi {
  const contract: Record<string, Record<string, IpcDefinition>> = ipcContract;
  const api: Record<string, Record<string, unknown>> = {};
  for (const [group, definitions] of Object.entries(contract)) {
    api[group] = {};
    for (const [name, definition] of Object.entries(definitions)) {
      api[group][name] = expose(definition);
    }
  }
  api.transfer.pathForFile = (file: File): string => webUtils.getPathForFile(file);
  return api as unknown as CraneApi;
}

const crane = craneApi();

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld("crane", crane);
  } catch (error) {
    console.error(error);
  }
} else {
  // @ts-expect-error tsc skips index.d.ts beside index.ts here; only tsconfig.web.json loads it.
  window.crane = crane;
}
