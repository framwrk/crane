import { type BaseAgent, type ConnectConfig, Client as SshClient, createAgent } from "ssh2";
import {
  type ConnectionAdapter,
  type ConnectionContext,
  type ConnectionEnding,
  type VerifyHostKey,
  endingError,
} from "../sftp/connection-adapter";
import { ConnectionCancelledError, SSH_AUTH_EXHAUSTED_CODE, SSH_AUTH_EXHAUSTED_MESSAGE } from "@shared/sftp/sftp-errors";
import type { ConnectProfile } from "@shared/sftp/sftp.types";
import { createHash } from "crypto";
import { expandHome } from "@shared/path/path.utils";
import { promises as fs } from "fs";
import { homedir } from "os";

function parseKeyType(keyBlob: Buffer): string {
  try {
    const len = keyBlob.readUInt32BE(0);
    return keyBlob.subarray(4, 4 + len).toString("ascii");
  } catch {
    return "unknown";
  }
}

function fingerprintOf(keyBlob: Buffer): string {
  return "SHA256:" + createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
}

/**
 * ssh2 reports exhausted credentials as "All configured authentication
 * methods failed", which reads like an internal fault rather than a failed
 * connection attempt. Replace it with a stable app-owned code and wording.
 */
export function connectionError(err: Error): Error {
  if (!/All configured authentication methods failed/i.test(err.message)) return err;
  return Object.assign(new Error(SSH_AUTH_EXHAUSTED_MESSAGE), { code: SSH_AUTH_EXHAUSTED_CODE });
}

async function resolveSshAgent(): Promise<BaseAgent> {
  const socketPath = process.env.SSH_AUTH_SOCK;
  if (!socketPath?.trim()) {
    const err: NodeJS.ErrnoException = new Error("SSH agent authentication is unavailable: SSH_AUTH_SOCK is not set");
    err.code = "ENOAGENT";
    throw err;
  }
  const agent = createAgent(socketPath);
  const keys = await new Promise<unknown[]>((resolve, reject) => {
    agent.getIdentities((error, identities) => {
      if (error) {
        const err: NodeJS.ErrnoException = new Error(`Unable to connect to the SSH agent at ${socketPath}: ${error.message}`);
        err.code = "ENOAGENT";
        reject(err);
        return;
      }
      resolve(identities ?? []);
    });
  });
  if (keys.length === 0) {
    const err: NodeJS.ErrnoException = new Error(
      `The SSH agent at ${socketPath} has no usable keys. Add a key to the agent and try again.`,
    );
    err.code = "ENOAGENT";
    throw err;
  }
  return agent;
}

async function buildConnectConfig(profile: ConnectProfile, verifyHostKey: VerifyHostKey): Promise<ConnectConfig> {
  const base: ConnectConfig = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    keepaliveInterval: profile.keepaliveIntervalMs ?? 15000,
    keepaliveCountMax: 3,
    readyTimeout: 20000,
    // ssh2 offers compression only when asked; 'none' stays in the list so a
    // server that refuses zlib can still complete the handshake.
    ...(profile.compression ? { algorithms: { compress: ["zlib@openssh.com", "zlib", "none"] } } : {}),
    hostVerifier: (key: Buffer, verify: (valid: boolean) => void): void => {
      verifyHostKey({
        host: profile.host,
        port: profile.port,
        keyType: parseKeyType(key),
        fingerprint: fingerprintOf(key),
      }).then(verify, () => verify(false));
    },
  };
  if (profile.auth.method === "password") {
    return { ...base, password: profile.auth.password };
  }
  if (profile.auth.method === "agent") {
    return { ...base, agent: await resolveSshAgent() };
  }
  if (profile.auth.method !== "key") {
    throw new Error("S3 sessions do not use SSH authentication");
  }
  const privateKey = await fs.readFile(expandHome(profile.auth.keyPath.trim(), homedir()));
  return {
    ...base,
    privateKey,
    ...(profile.auth.passphrase ? { passphrase: profile.auth.passphrase } : {}),
  };
}

function handshake(client: SshClient, config: ConnectConfig): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      cleanup();
      reject(connectionError(err));
    };
    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const cleanup = (): void => {
      client.removeListener("ready", onReady);
      client.removeListener("error", onError);
    };
    client.once("ready", onReady);
    client.once("error", onError);
    client.connect(config);
  });
}

/** Dial an SSH connection that belongs to the caller, not to a Session. */
export async function openSshClient(profile: ConnectProfile, verifyHostKey: VerifyHostKey): Promise<SshClient> {
  const config = await buildConnectConfig(profile, verifyHostKey);
  const client = new SshClient();
  await handshake(client, config);
  // Post-handshake errors must not become uncaught exceptions.
  client.on("error", () => {});
  return client;
}

/** The SSH half of an SFTP or SCP connection: dialling, sign-in, and noticing drops. */
export abstract class SshConnectionAdapter implements ConnectionAdapter {
  protected closed = false;

  constructor(
    protected profile: ConnectProfile,
    private context: ConnectionContext,
    protected client = new SshClient(),
  ) {}

  /** Open what the protocol keeps on the connection. */
  protected abstract openChannels(): Promise<void>;
  protected abstract closeChannels(reason: Error): void;
  abstract initialPath(): Promise<string>;

  async open(): Promise<void> {
    const config = await buildConnectConfig(this.profile, this.context.verifyHostKey);
    if (this.closed) throw new ConnectionCancelledError();
    try {
      await handshake(this.client, config);
    } catch (err) {
      this.client.destroy();
      throw err;
    }
    if (this.closed) throw new ConnectionCancelledError();
    try {
      await this.openChannels();
    } catch (err) {
      this.client.end();
      throw err;
    }
    // Post-handshake errors must not become uncaught exceptions.
    this.client.on("error", () => {});
    this.client.on("close", () => this.context.onDrop());
  }

  close(ending: ConnectionEnding): void {
    this.closed = true;
    if (ending === "disconnected") this.client.end();
    else this.client.destroy();
    this.closeChannels(endingError(ending));
  }
}
