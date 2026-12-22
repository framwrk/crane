import type { S3Like } from "../../src/main/services/s3/s3-ops";

interface FakeObject {
  size: number;
  body?: Buffer;
  etag: string;
  lastModified: Date;
}

export type CommandInput = Record<string, unknown>;

interface Call {
  name: string;
  input: CommandInput;
}

/** One in-memory bucket. */
export class FakeS3 implements S3Like {
  readonly objects = new Map<string, FakeObject>();
  readonly calls: Call[] = [];
  deleteErrors: { Key?: string; Code?: string; Message?: string }[] = [];
  truncatedWithoutToken = false;
  failWhen?: (name: string, input: CommandInput) => Error | undefined;

  private uploadId = "upload-1";
  private nextEtag = 1;

  put(key: string, body: string | Buffer): void {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    this.objects.set(key, {
      size: buffer.length,
      body: buffer,
      etag: `etag-${this.nextEtag++}`,
      lastModified: new Date(1_700_000_000_000 + this.nextEtag * 1000),
    });
  }

  putSize(key: string, size: number): void {
    this.objects.set(key, {
      size,
      etag: `etag-${this.nextEtag++}`,
      lastModified: new Date(1_700_000_000_000 + this.nextEtag * 1000),
    });
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  names(): string[] {
    return this.calls.map((call) => call.name);
  }

  callsNamed(name: string): CommandInput[] {
    return this.calls.filter((call) => call.name === name).map((call) => call.input);
  }

  async send<T>(command: object): Promise<T> {
    const name = (command as { constructor: { name: string } }).constructor.name;
    const input = (command as { input: CommandInput }).input;
    this.calls.push({ name, input });
    const failure = this.failWhen?.(name, input);
    if (failure) throw failure;
    return (await this.handle(name, input)) as T;
  }

  private notFound(): Error {
    return Object.assign(new Error("The specified key does not exist."), {
      name: "NoSuchKey",
      $metadata: { httpStatusCode: 404 },
    });
  }

  private async handle(name: string, input: CommandInput): Promise<unknown> {
    switch (name) {
      case "HeadObjectCommand": {
        const object = this.objects.get(String(input.Key));
        if (!object) throw this.notFound();
        return {
          ContentLength: object.size,
          LastModified: object.lastModified,
          ETag: `"${object.etag}"`,
        };
      }
      case "ListObjectsV2Command":
        return this.list(input);
      case "GetObjectCommand": {
        const object = this.objects.get(String(input.Key));
        if (!object) throw this.notFound();
        const body = object.body ?? Buffer.alloc(object.size);
        const range = typeof input.Range === "string" ? /^bytes=(\d+)-(\d+)$/.exec(input.Range) : null;
        const data = range ? body.subarray(Number(range[1]), Number(range[2]) + 1) : body;
        return { Body: { transformToByteArray: async () => new Uint8Array(data) } };
      }
      case "PutObjectCommand": {
        const body = input.Body;
        const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""));
        this.put(String(input.Key), buffer);
        return {};
      }
      case "DeleteObjectsCommand": {
        const objects = (input.Delete as { Objects?: { Key?: string }[] } | undefined)?.Objects ?? [];
        for (const { Key } of objects) {
          if (!this.deleteErrors.some((error) => error.Key === Key)) this.objects.delete(String(Key));
        }
        return this.deleteErrors.length > 0 ? { Errors: this.deleteErrors } : {};
      }
      case "CopyObjectCommand": {
        const source = this.decodeCopySource(String(input.CopySource));
        const object = this.objects.get(source);
        if (!object) throw this.notFound();
        const copied: FakeObject = { ...object, etag: `etag-${this.nextEtag++}` };
        this.objects.set(String(input.Key), copied);
        return { CopyObjectResult: { ETag: `"${copied.etag}"` } };
      }
      case "CreateMultipartUploadCommand":
        return { UploadId: this.uploadId };
      case "UploadPartCopyCommand": {
        const part = Number(input.PartNumber);
        return { CopyPartResult: { ETag: `"etag-part-${part}"` } };
      }
      case "CompleteMultipartUploadCommand": {
        this.putSize(String(input.Key), 0);
        return {};
      }
      case "AbortMultipartUploadCommand":
        return {};
      default:
        throw new Error(`FakeS3 does not implement ${name}`);
    }
  }

  private list(input: CommandInput): unknown {
    const prefix = typeof input.Prefix === "string" ? input.Prefix : "";
    const delimiter = typeof input.Delimiter === "string" ? input.Delimiter : undefined;
    const maxKeys = typeof input.MaxKeys === "number" ? input.MaxKeys : 1000;
    const offset = Number(input.ContinuationToken ?? 0);

    const entries = new Map<string, boolean>();
    for (const key of this.keys()) {
      if (!key.startsWith(prefix)) continue;
      if (delimiter) {
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf(delimiter);
        if (slash >= 0) entries.set(`${prefix}${rest.slice(0, slash + 1)}`, true);
        else entries.set(key, false);
      } else {
        entries.set(key, false);
      }
    }

    const all = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const page = all.slice(offset, offset + maxKeys);
    const truncated = this.truncatedWithoutToken || offset + page.length < all.length;
    return {
      Contents: page
        .filter(([, common]) => !common)
        .map(([key]) => {
          const object = this.objects.get(key);
          return { Key: key, Size: object?.size ?? 0, LastModified: object?.lastModified };
        }),
      CommonPrefixes: page.filter(([, common]) => common).map(([key]) => ({ Prefix: key })),
      KeyCount: page.length,
      IsTruncated: truncated,
      ...(truncated && !this.truncatedWithoutToken ? { NextContinuationToken: String(offset + page.length) } : {}),
    };
  }

  private decodeCopySource(source: string): string {
    const slash = source.indexOf("/");
    return source
      .slice(slash + 1)
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  }
}
