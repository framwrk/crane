import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { createReadStream, promises as fs } from "node:fs";
import { join, posix } from "node:path";
import { pipeline } from "node:stream/promises";

export interface FtpTestServer {
  port: number;
  /** Every command received, in order. */
  commands: string[];
  close: () => Promise<void>;
}

const CAUSES: Record<string, string> = {
  ENOENT: "No such file or directory",
  EACCES: "Permission denied",
  EEXIST: "File exists",
  ENOTDIR: "Not a directory",
  ENOTEMPTY: "Directory not empty",
};

function cause(err: unknown): string {
  return CAUSES[(err as NodeJS.ErrnoException).code ?? ""] ?? "Failure";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function listLine(path: string, name: string): Promise<string> {
  const stat = await fs.lstat(path);
  const type = stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "-";
  const bits = [...(stat.mode & 0o777).toString(2).padStart(9, "0")]
    .map((bit, i) => (bit === "1" ? "rwx"[i % 3] : "-"))
    .join("");
  const { mtime } = stat;
  const date = `${MONTHS[mtime.getMonth()]} ${String(mtime.getDate()).padStart(2)}  ${mtime.getFullYear()}`;
  const arrow = stat.isSymbolicLink() ? ` -> ${await fs.readlink(path)}` : "";
  return `${type}${bits}    1 1000       1000       ${String(stat.size).padStart(10)} ${date} ${name}${arrow}\r\n`;
}

/**
 * A plain FTP server over a local folder that answers the way pure-ftpd does:
 * LIST sends an empty listing for a missing or unreadable folder, there is no
 * SITE CHMOD, and it hangs up once the current folder has been deleted. `delay` holds back the reply to a command, in milliseconds.
 */
export async function startFtpServer(home: string, delay: (command: string) => number = () => 0): Promise<FtpTestServer> {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const passives = new Set<Server>();

  const session = (control: Socket): void => {
    let cwd = "/";
    let renameFrom: string | null = null;
    let data: Promise<Socket> | null = null;
    const reply = (text: string): void => void control.write(`${text}\r\n`);
    const resolve = (arg: string): string => posix.resolve(cwd, arg);
    const disk = (arg: string): string => join(home, resolve(arg));

    const passive = async (): Promise<number> => {
      const server = createServer();
      passives.add(server);
      data = new Promise((accept) => {
        server.once("connection", (socket) => {
          sockets.add(socket);
          socket.on("error", () => {});
          socket.once("close", () => sockets.delete(socket));
          server.close();
          passives.delete(server);
          accept(socket);
        });
      });
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      return (server.address() as AddressInfo).port;
    };

    const listing = async (path: string, shown: string): Promise<string> => {
      try {
        if (!(await fs.lstat(path)).isDirectory()) return await listLine(path, shown);
        const names = [".", "..", ...(await fs.readdir(path))];
        return (await Promise.all(names.map((name) => listLine(join(path, name), name)))).join("");
      } catch {
        return "";
      }
    };

    const handlers: Record<string, (arg: string) => Promise<void> | void> = {
      USER: () => reply("331 Password required"),
      PASS: (arg) => reply(arg === "secret" ? "230 OK" : "530 Login authentication failed"),
      TYPE: () => reply("200 TYPE is now 8-bit binary"),
      STRU: () => reply("200 F OK"),
      PWD: () => reply(`257 "${cwd}" is your current location`),
      EPSV: async () => reply(`229 Extended Passive mode OK (|||${await passive()}|)`),
      CWD: async (arg) => {
        try {
          await fs.readdir(disk(arg));
          cwd = resolve(arg);
          reply(`250 OK. Current directory is ${cwd}`);
        } catch (err) {
          reply(`550 Can't change directory to ${arg}: ${cause(err)}`);
        }
      },
      CDUP: () => {
        cwd = posix.dirname(cwd);
        reply("250 OK");
      },
      LIST: async (arg) => {
        try {
          await fs.access(disk("."));
        } catch {
          control.end("421 chdir: No such file or directory\r\n");
          return;
        }
        const target = arg.replace(/^-a ?/, "") || ".";
        const text = await listing(disk(target), target);
        reply("150 Accepted data connection");
        (await data)?.end(text);
        reply("226 Done");
      },
      RETR: async (arg) => {
        const file = await fs.open(disk(arg)).catch((err: unknown) => {
          reply(`550 Can't open ${arg}: ${cause(err)}`);
          return null;
        });
        if (!file) return;
        reply("150 Accepted data connection");
        await pipeline(createReadStream("", { fd: file }), await data!).then(
          () => reply("226 File successfully transferred"),
          () => reply("426 Connection closed"),
        );
      },
      MKD: (arg) =>
        fs.mkdir(disk(arg)).then(
          () => reply(`257 "${arg}" : The directory was successfully created`),
          (err) => reply(`550 Can't create directory: ${cause(err)}`),
        ),
      RMD: (arg) =>
        fs.rmdir(disk(arg)).then(
          () => reply("250 The directory was successfully removed"),
          (err) => reply(`550 Can't remove directory: ${cause(err)}`),
        ),
      DELE: (arg) =>
        fs.unlink(disk(arg)).then(
          () => reply(`250 Deleted ${arg}`),
          (err) => reply(`550 Could not delete ${arg}: ${cause(err)}`),
        ),
      RNFR: (arg) =>
        fs.lstat(disk(arg)).then(
          () => {
            renameFrom = disk(arg);
            reply("350 RNFR accepted - file exists, ready for destination");
          },
          () => reply("550 Sorry, but that file doesn't exist"),
        ),
      RNTO: (arg) =>
        fs.rename(renameFrom ?? "", disk(arg)).then(
          () => reply("250 File successfully renamed or moved"),
          (err) => reply(`451 Rename/move failure: ${cause(err)}`),
        ),
      QUIT: () => void control.end("221 Goodbye\r\n"),
    };

    const run = async (line: string): Promise<void> => {
      commands.push(line);
      const space = line.indexOf(" ");
      const verb = (space === -1 ? line : line.slice(0, space)).toUpperCase();
      const wait = delay(line);
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      const handler = handlers[verb];
      if (handler) await handler(space === -1 ? "" : line.slice(space + 1));
      else reply("500 Unknown command");
    };

    let buffered = "";
    let queue = Promise.resolve();
    control.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      const lines = buffered.split("\r\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) queue = queue.then(() => run(line));
    });
    reply("220 Welcome");
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    session(socket);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    close: async () => {
      for (const passive of passives) passive.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
