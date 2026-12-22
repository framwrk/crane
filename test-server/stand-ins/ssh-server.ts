import type { AddressInfo } from "node:net";
import { Server as SshServer } from "ssh2";
import { existsSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { spawn } from "node:child_process";

const HOST_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

/** OpenSSH's own SFTP server, where macOS and common Linux systems keep it. */
export const LOCAL_SFTP_SERVER = ["/usr/libexec/sftp-server", "/usr/lib/openssh/sftp-server", "/usr/lib/ssh/sftp-server"].find(
  (path) => existsSync(path),
);

export interface SshTestServer {
  port: number;
  /** Most exec channels open at once. */
  maxOpen: () => number;
  close: () => Promise<void>;
}

/** An SSH server whose exec runs the local /bin/sh, like a real host. SFTP is refused unless `sftpServer` is given. */
export async function startSshServer(home: string, options: { sftpServer?: string } = {}): Promise<SshTestServer> {
  let open = 0;
  let maxOpen = 0;
  const server = new SshServer({ hostKeys: [HOST_KEY] }, (client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "crane" && ctx.password === "secret") ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("error", () => {});
    client.on("ready", () => {
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        const { sftpServer } = options;
        if (sftpServer) {
          session.on("subsystem", (accept) => {
            const channel = accept();
            const child = spawn(sftpServer, [], { cwd: home, stdio: ["pipe", "pipe", "ignore"] });
            child.stdin.on("error", () => {});
            channel.on("error", () => {});
            channel.pipe(child.stdin);
            child.stdout.pipe(channel);
            channel.on("close", () => child.kill());
          });
        } else {
          session.on("sftp", (_accept, reject) => reject());
        }
        session.on("exec", (accept, _reject, info) => {
          const channel = accept();
          open++;
          maxOpen = Math.max(maxOpen, open);
          const child = spawn("/bin/sh", ["-c", info.command], { cwd: home });
          child.stdin.on("error", () => {});
          channel.on("data", (chunk: Buffer) => child.stdin.write(chunk));
          channel.on("end", () => child.stdin.end());
          child.stdout.on("data", (chunk: Buffer) => channel.write(chunk));
          child.stderr.on("data", (chunk: Buffer) => channel.stderr.write(chunk));
          child.on("close", (code) => {
            open--;
            channel.exit(code ?? 1);
            channel.end();
          });
          channel.on("close", () => child.kill());
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    maxOpen: () => maxOpen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
