import { type ConnectionAdapter, notConnected } from "../sftp/connection-adapter";
import { type WebDavConnection, isConnectivityError, normalizePath, openWebDavConnection } from "./webdav-client";
import type { ConnectProfile } from "@shared/sftp/sftp.types";

/** WebDAV: separate HTTP requests, so only a failed one can show that the server is gone. */
export class WebDavConnectionAdapter implements ConnectionAdapter {
  private webdav: WebDavConnection | null = null;

  constructor(private profile: ConnectProfile) {}

  async open(): Promise<void> {
    this.webdav = await openWebDavConnection(this.profile);
  }

  close(): void {
    this.webdav?.close();
    this.webdav = null;
  }

  async initialPath(): Promise<string> {
    const webdav = this.webdav;
    if (!webdav) throw new Error("No WebDAV connection");
    const want = this.profile.remotePath?.trim();
    if (!want) return "/";
    const path = normalizePath(want);
    const [resource] = await webdav.propfind(path, 0, true).catch(() => []);
    return resource?.isDir ? path : "/";
  }

  isDrop(err: unknown): boolean {
    return isConnectivityError(err);
  }

  current(): WebDavConnection {
    if (!this.webdav || this.webdav.closed) throw notConnected();
    return this.webdav;
  }
}
