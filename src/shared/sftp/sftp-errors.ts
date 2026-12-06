/** Stable failure from SSH when every configured credential was rejected. */
export const SSH_AUTH_EXHAUSTED_CODE = "EAUTH";

/**
 * App-owned fallback for exhausted SSH credentials. The renderer adds the
 * authentication method, but this exact text also survives contexts where
 * Electron's bridge drops custom error properties.
 */
export const SSH_AUTH_EXHAUSTED_MESSAGE = "The server rejected the username or credentials.";
