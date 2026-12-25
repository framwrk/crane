import type { SFTPWrapper, Client as SshClient } from "ssh2";
import { EventEmitter } from "node:events";
import { SessionManager } from "../../src/main/services/sftp/session-manager";
import { SftpConnectionAdapter } from "../../src/main/services/sftp/sftp-connection";

type Callback<T> = (err: Error | null, value: T) => void;

export interface FakeSftpSession {
  manager: SessionManager;
  sessionId: string;
  /** Every channel opened after the first browse channel. */
  opened: SFTPWrapper[];
}

/** A connected SFTP Session over an ssh2 client that signs in at once and opens channels from `openChannel`. */
export async function connectFakeSftp(options: {
  concurrency?: number;
  browse?: SFTPWrapper;
  openChannel(): SFTPWrapper;
}): Promise<FakeSftpSession> {
  const opened: SFTPWrapper[] = [];
  const browse = Object.assign(options.browse ?? (new EventEmitter() as unknown as SFTPWrapper), {
    realpath: (_path: string, callback: Callback<string>) => callback(null, "/home/crane"),
  });
  let first = true;
  const client = Object.assign(new EventEmitter(), {
    connect: () => {
      queueMicrotask(() => {
        client.emit("ready");
      });
    },
    end: () => {},
    destroy: () => {},
    sftp: (callback: Callback<SFTPWrapper>) => {
      if (first) {
        first = false;
        callback(null, browse);
        return;
      }
      const channel = options.openChannel();
      opened.push(channel);
      callback(null, channel);
    },
  });
  const manager = new SessionManager(
    { verifyHostKey: async () => true, onStatus: () => {} },
    undefined,
    (profile, context) => new SftpConnectionAdapter(profile, context, client as unknown as SshClient),
  );
  const { sessionId } = await manager.connect({
    protocol: "sftp",
    host: "example.test",
    port: 22,
    username: "crane",
    auth: { method: "password", password: "secret" },
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
  });
  return { manager, sessionId, opened };
}
