/** Stable failure from SSH when every configured credential was rejected. */
export const SSH_AUTH_EXHAUSTED_CODE = "EAUTH";

/**
 * App-owned fallback for exhausted SSH credentials. The renderer adds the
 * authentication method, but this exact text also survives contexts where
 * Electron's bridge drops custom error properties.
 */
export const SSH_AUTH_EXHAUSTED_MESSAGE = "The server rejected the username or credentials.";

/**
 * App-owned cancellation marker. Provider errors can also carry code
 * "ECANCELED" and even the same message, so identity is the only reliable
 * way to distinguish a local cancellation from an upstream failure.
 */
export class ConnectionCancelledError extends Error {
  readonly code = "ECANCELED";

  constructor() {
    super("Connection cancelled");
    this.name = "ConnectionCancelledError";
  }
}

export function isConnectionCancelledError(err: unknown): err is ConnectionCancelledError {
  return err instanceof ConnectionCancelledError;
}
