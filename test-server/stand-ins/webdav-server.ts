import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConnectProfile } from "../../src/shared/sftp/sftp.types";

/** Server path the test profile connects to. */
export const DAV_ROOT = "/dav/files/alice";
const AUTH = `Basic ${Buffer.from("alice:secret").toString("base64")}`;

/** Minimal in-memory WebDAV server, closer to Apache mod_dav than to a mock. */
export class FakeDav {
  readonly dirs = new Set<string>([DAV_ROOT]);
  readonly files = new Map<string, { body: Buffer; mtime: number }>();
  /** Folders that exist but refuse to be listed. */
  readonly locked = new Set<string>();
  readonly methods: string[] = [];
  putStatus: number | null = null;
  server: Server;
  port = 0;

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private key(url: string): string {
    const path = decodeURIComponent(new URL(url, "http://x").pathname);
    return path.length > 1 ? path.replace(/\/$/, "") : path;
  }

  private parent(path: string): string {
    return path.slice(0, path.lastIndexOf("/"));
  }

  private children(path: string): string[] {
    return [...this.dirs, ...this.files.keys()].filter((p) => p !== path && this.parent(p) === path);
  }

  private href(path: string): string {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return this.dirs.has(path) ? `${encoded}/` : encoded;
  }

  private propXml(path: string, absolute: boolean): string {
    const file = this.files.get(path);
    const href = absolute ? `http://127.0.0.1:${this.port}${this.href(path)}` : this.href(path);
    const props = file
      ? `<lp1:resourcetype/><lp1:getcontentlength>${file.body.length}</lp1:getcontentlength>` +
        `<lp1:getlastmodified>${new Date(file.mtime).toUTCString()}</lp1:getlastmodified>`
      : "<lp1:resourcetype><D:collection/></lp1:resourcetype>";
    return (
      `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${props}</D:prop>` +
      "<D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
      "<D:propstat><D:prop><D:quota-used-bytes/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>" +
      "</D:response>"
    );
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const method = req.method ?? "";
    this.methods.push(method);
    const send = (status: number, text = ""): void => {
      res.writeHead(status, { "Content-Length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.headers.authorization !== AUTH) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="dav"', "Content-Length": 0 });
      res.end();
      return;
    }
    const path = this.key(req.url ?? "/");
    const exists = this.dirs.has(path) || this.files.has(path);
    if (method === "PROPFIND") {
      if (!exists) return send(404);
      if (this.locked.has(path) && req.headers.depth !== "0") return send(403);
      const depth = req.headers.depth === "0" ? [] : this.dirs.has(path) ? this.children(path) : [];
      const xml =
        '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:lp1="DAV:">' +
        [path, ...depth].map((p, i) => this.propXml(p, i % 2 === 1)).join("") +
        "</D:multistatus>";
      res.writeHead(207, { "Content-Type": 'application/xml; charset="utf-8"' });
      res.end(xml);
      return;
    }
    if (method === "GET") {
      const file = this.files.get(path);
      if (!file) return send(404);
      const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
      if (range) {
        const slice = file.body.subarray(Number(range[1]), Number(range[2]) + 1);
        res.writeHead(206, { "Content-Length": slice.length });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Length": file.body.length });
      res.end(file.body);
      return;
    }
    if (method === "PUT") {
      if (this.putStatus) return send(this.putStatus);
      if (!this.dirs.has(this.parent(path))) return send(409);
      this.files.set(path, { body, mtime: 1_700_000_000_000 });
      return send(201);
    }
    if (method === "MKCOL") {
      if (exists) return send(405);
      if (!this.dirs.has(this.parent(path))) return send(409);
      this.dirs.add(path);
      return send(201);
    }
    if (method === "DELETE") {
      if (!exists) return send(404);
      for (const p of [...this.dirs, ...this.files.keys()]) {
        if (p === path || p.startsWith(`${path}/`)) {
          this.dirs.delete(p);
          this.files.delete(p);
        }
      }
      return send(204);
    }
    if (method === "MOVE") {
      if (!exists) return send(404);
      const to = this.key(String(req.headers.destination));
      const replacing = this.dirs.has(to) || this.files.has(to);
      if (replacing && req.headers.overwrite === "F") return send(412);
      for (const p of [...this.dirs]) {
        if (p === path || p.startsWith(`${path}/`)) {
          this.dirs.delete(p);
          this.dirs.add(to + p.slice(path.length));
        }
      }
      for (const [p, file] of [...this.files]) {
        if (p === path || p.startsWith(`${path}/`)) {
          this.files.delete(p);
          this.files.set(to + p.slice(path.length), file);
        }
      }
      return send(replacing ? 204 : 201);
    }
    send(405);
  }
}

export function davProfile(port: number, overrides: Partial<ConnectProfile> = {}): ConnectProfile {
  return {
    protocol: "webdav",
    host: "127.0.0.1",
    port,
    username: "alice",
    auth: { method: "password", password: "secret" },
    webdav: { root: DAV_ROOT },
    ...overrides,
  };
}
