import type { IpcResult } from "./ipc.types";

/**
 * How many arguments a call takes, optional ones included. The preload forwards
 * exactly this many, so an extra argument (a click event from a handler passed
 * by reference, say) never crosses to main.
 */
type ArgCount<Args extends unknown[]> = Required<Args>["length"];

/** The renderer asks and main answers; a failure rejects with its code and message. */
export interface IpcCall<Args extends unknown[] = unknown[], Result = unknown> {
  kind: "call";
  channel: string;
  argCount: number;
  /** Type only: never set at runtime. */
  args: Args;
  /** Type only: never set at runtime. */
  result: Result;
}

/** A call that resolves with the IpcResult envelope, for renderer code that needs the error code. */
export interface IpcEnvelopeCall<Args extends unknown[] = unknown[], Result = unknown> {
  kind: "envelopeCall";
  channel: string;
  argCount: number;
  /** Type only: never set at runtime. */
  args: Args;
  /** Type only: never set at runtime. */
  result: Result;
}

/** The renderer tells main something and expects no answer. */
export interface IpcSend<Args extends unknown[] = unknown[]> {
  kind: "send";
  channel: string;
  argCount: number;
  /** Type only: never set at runtime. */
  args: Args;
}

/** Main tells the renderer something. */
export interface IpcEvent<Payload extends unknown[] = unknown[]> {
  kind: "event";
  channel: string;
  /** Type only: never set at runtime. Empty, or the one value listeners receive. */
  payload: Payload;
}

export type IpcDefinition = IpcCall | IpcEnvelopeCall | IpcSend | IpcEvent;

export function call<Args extends unknown[], Result>(channel: string, argCount: ArgCount<Args>): IpcCall<Args, Result> {
  return { kind: "call", channel, argCount } as unknown as IpcCall<Args, Result>;
}

export function envelopeCall<Args extends unknown[], Result>(
  channel: string,
  argCount: ArgCount<Args>,
): IpcEnvelopeCall<Args, Result> {
  return { kind: "envelopeCall", channel, argCount } as unknown as IpcEnvelopeCall<Args, Result>;
}

export function send<Args extends unknown[]>(channel: string, argCount: ArgCount<Args>): IpcSend<Args> {
  return { kind: "send", channel, argCount } as unknown as IpcSend<Args>;
}

export function event<Payload extends [] | [unknown]>(channel: string): IpcEvent<Payload> {
  return { kind: "event", channel } as IpcEvent<Payload>;
}

/** The function `window.crane` exposes for one definition. */
type IpcApiFunction<D> = D extends IpcCall
  ? (...args: D["args"]) => Promise<D["result"]>
  : D extends IpcEnvelopeCall
    ? (...args: D["args"]) => Promise<IpcResult<D["result"]>>
    : D extends IpcSend
      ? (...args: D["args"]) => void
      : D extends IpcEvent
        ? (listener: (...payload: D["payload"]) => void) => () => void
        : never;

/** The functions `window.crane` exposes for a table of definitions, under the same names. */
export type IpcApi<Contract> = {
  [Group in keyof Contract]: { [Name in keyof Contract[Group]]: IpcApiFunction<Contract[Group][Name]> };
};
