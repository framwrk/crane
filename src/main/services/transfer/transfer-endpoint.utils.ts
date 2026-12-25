import type { EndpointStat, TransferWriteStream } from "./transfer-endpoint";
import { isDirMode, isSymlinkMode } from "../../utils/file-mode";
import type { Entry } from "@shared/fs/fs.types";
import type { Readable } from "stream";
import { remoteError } from "../remote-files/remote-files.utils";

/** What a protocol's own listing or stat says about a path, as the transfer queue reads it. */
export function endpointStat({ size, mtimeMs, mode }: Pick<EndpointStat, "size" | "mtimeMs" | "mode">): EndpointStat {
  return { size, mtimeMs, mode, isDir: isDirMode(mode), isSymlink: isSymlinkMode(mode) };
}

/** Create `path` and any missing parents, one request at a time. `path` is already normalized. */
export async function makeFolders(
  path: string,
  statOrNull: (path: string) => Promise<Entry | null>,
  mkdir: (path: string) => Promise<void>,
): Promise<void> {
  if (path === "/") return;
  const existing = await statOrNull(path);
  if (existing?.kind === "dir") return;
  if (existing) throw remoteError("EEXIST", `A file already exists at ${path}`);
  await makeFolders(path.slice(0, path.lastIndexOf("/")) || "/", statOrNull, mkdir);
  try {
    await mkdir(path);
  } catch (err) {
    // Another transfer may have created it meanwhile.
    if ((await statOrNull(path))?.kind !== "dir") throw err;
  }
}

/** The first `limit` bytes, for servers that can't be trusted to stop there. */
export async function* limitBytes(source: Readable, limit: number): AsyncGenerator<Buffer> {
  let left = limit;
  for await (const chunk of source) {
    const buffer = chunk as Buffer;
    if (buffer.length >= left) {
      yield buffer.subarray(0, left);
      source.destroy();
      return;
    }
    left -= buffer.length;
    yield buffer;
  }
}

export function abortWith(stream: Readable | TransferWriteStream, signal: AbortSignal | undefined): void {
  if (!signal) return;
  const abort = (): void => {
    stream.destroy(new Error("Transfer interrupted"));
  };
  signal.addEventListener("abort", abort, { once: true });
  stream.once("close", () => signal.removeEventListener("abort", abort));
  if (signal.aborted) abort();
}
