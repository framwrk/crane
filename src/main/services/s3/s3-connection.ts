import { type ConnectionAdapter, notConnected } from "../sftp/connection-adapter";
import { ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import type { S3Like, S3Target } from "./s3-ops";
import {
  createS3Client,
  credentialsFromProfile,
  isConnectivityError,
  normalizeS3Error,
  s3ConfigFromProfile,
} from "./s3-client";
import { locationFor, prefixForPath } from "./s3-path";
import type { ConnectProfile } from "@shared/sftp/sftp.types";

/** S3: a stateless HTTP client, so only a failed request can show that the endpoint is gone. */
export class S3ConnectionAdapter implements ConnectionAdapter {
  private live: { client: S3Client; target: S3Target } | null = null;

  constructor(private profile: ConnectProfile) {}

  async open(): Promise<void> {
    const config = s3ConfigFromProfile(this.profile);
    const credentials = credentialsFromProfile(this.profile);
    const client = createS3Client(config, credentials);
    const target: S3Target = {
      bucket: config.bucket,
      location: locationFor(this.profile.remotePath),
      ...(config.preset ? { preset: config.preset } : {}),
    };
    try {
      await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefixForPath(target.location, "/"),
          MaxKeys: 1,
        }),
      );
    } catch (err) {
      client.destroy();
      throw normalizeS3Error(err);
    }
    this.live = { client, target };
  }

  close(): void {
    this.live?.client.destroy();
    this.live = null;
  }

  async initialPath(): Promise<string> {
    return "/";
  }

  isDrop(err: unknown): boolean {
    return isConnectivityError(err);
  }

  current(): { client: S3Like; target: S3Target } {
    if (!this.live) throw notConnected();
    return { client: this.live.client as unknown as S3Like, target: this.live.target };
  }
}
