import {
  Capability,
  Dialect,
  HeaderFlag,
  NTStatus,
  SecurityMode,
  SmbCommand,
} from "../node_modules/smb3-client/dist/wire/commands.js";
import { Client, type SmbFileHandle } from "smb3-client";
import { SMB2_HEADER_SIZE, decodeHeader, encodeHeader } from "../node_modules/smb3-client/dist/wire/smb2-header.js";
import { SmbConnection, type SmbLike } from "../src/main/services/smb/smb-client";
import { createPipelinedSmbReadStream, createPipelinedSmbWriteStream } from "../src/main/services/smb/pipelined-streams";
import { describe, expect, test } from "bun:test";
import { Connection } from "../node_modules/smb3-client/dist/connection/connection.js";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { SmbEndpoint } from "../src/main/services/smb/smb-endpoint";
import type { Tree } from "../node_modules/smb3-client/dist/tree/tree.js";
import { pipeline } from "node:stream/promises";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MockHandle implements SmbFileHandle {
  size: number;
  maxReadSize: number;
  maxWriteSize: number;
  supportsMultiCredit: boolean;
  credits: number;
  closed = false;
  closeCalls = 0;
  closeError: Error | null = null;
  maxInFlight = 0;
  private inFlight = 0;
  private waiters: Array<() => void> = [];
  readonly written = new Map<number, Buffer>();
  readonly pendingWrites: Array<{
    offset: number;
    data: Buffer;
    reservedCredits: number;
    targetCredits: number;
    done: Deferred<number>;
  }> = [];
  readonly pendingReads: Array<{
    offset: number;
    length: number;
    reservedCredits: number;
    targetCredits: number;
    done: Deferred<Buffer>;
  }> = [];

  constructor(
    opts: {
      size?: number;
      maxReadSize?: number;
      maxWriteSize?: number;
      supportsMultiCredit?: boolean;
      credits?: number;
      autoComplete?: boolean;
      data?: Buffer;
    } = {},
  ) {
    this.size = opts.size ?? opts.data?.length ?? 0;
    this.maxReadSize = opts.maxReadSize ?? 1024 * 1024;
    this.maxWriteSize = opts.maxWriteSize ?? 1024 * 1024;
    this.supportsMultiCredit = opts.supportsMultiCredit ?? true;
    this.credits = opts.credits ?? 128;
    this.autoComplete = opts.autoComplete ?? false;
    this.sourceData = opts.data ?? Buffer.alloc(0);
  }

  private autoComplete: boolean;
  private sourceData: Buffer;

  availableCredits(): number {
    return this.credits;
  }

  tryTakeCredits(max: number): number {
    if (this.credits <= 0 || max <= 0) return 0;
    const n = Math.min(this.credits, max);
    this.credits -= n;
    return n;
  }

  async reserveCredits(max: number): Promise<number> {
    const immediate = this.tryTakeCredits(max);
    if (immediate > 0) return immediate;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    return this.reserveCredits(max);
  }

  releaseCredits(count: number): void {
    if (count <= 0) return;
    this.credits += count;
    while (this.waiters.length > 0 && this.credits > 0) {
      this.waiters.shift()!();
    }
  }

  readChunk(offset: number, length: number, reservedCredits: number, targetCredits: number): Promise<Buffer> {
    this.inFlight++;
    if (this.inFlight > this.maxInFlight) this.maxInFlight = this.inFlight;
    if (this.autoComplete) {
      return new Promise((resolve) => {
        setTimeout(() => {
          this.inFlight--;
          this.releaseCredits(reservedCredits);
          if (offset >= this.sourceData.length) resolve(Buffer.alloc(0));
          else resolve(Buffer.from(this.sourceData.subarray(offset, Math.min(this.sourceData.length, offset + length))));
        }, 2);
      });
    }
    const done = deferred<Buffer>();
    this.pendingReads.push({ offset, length, reservedCredits, targetCredits, done });
    return done.promise.finally(() => {
      this.inFlight--;
      this.releaseCredits(reservedCredits);
    });
  }

  writeChunk(offset: number, data: Buffer, reservedCredits: number, targetCredits: number): Promise<number> {
    this.inFlight++;
    if (this.inFlight > this.maxInFlight) this.maxInFlight = this.inFlight;
    if (this.autoComplete) {
      return new Promise((resolve) => {
        setTimeout(() => {
          this.inFlight--;
          this.written.set(offset, Buffer.from(data));
          this.releaseCredits(reservedCredits);
          resolve(data.length);
        }, 2);
      });
    }
    const done = deferred<number>();
    this.pendingWrites.push({ offset, data: Buffer.from(data), reservedCredits, targetCredits, done });
    return done.promise.finally(() => {
      this.inFlight--;
      this.releaseCredits(reservedCredits);
    });
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.closed = true;
    if (this.closeError) throw this.closeError;
  }

  assembledWrite(): Buffer {
    let total = 0;
    for (const [offset, buf] of this.written) total = Math.max(total, offset + buf.length);
    const out = Buffer.alloc(total);
    for (const [offset, buf] of this.written) buf.copy(out, offset);
    return out;
  }
}

class WireMockSmbTransport extends EventEmitter {
  readonly files = new Map<string, Buffer>();
  private handles = new Map<string, { name: string; chunks: Map<number, Buffer>; size: number }>();
  private nextHandleId = 1;
  private grantedCredits = 1;
  private maxCredits: number;
  private delayMs: number;
  private seenMessageIds = new Set<bigint>();
  maxInFlight = 0;
  private inFlight = 0;
  maxWriteChunkSeen = 0;
  maxReadChunkSeen = 0;
  protocolError: Error | null = null;

  constructor(opts: { maxCredits: number; delayMs?: number }) {
    super();
    this.maxCredits = opts.maxCredits;
    this.delayMs = opts.delayMs ?? 2;
  }

  send(framed: Buffer): void {
    const payload = framed.subarray(4);
    const { header } = decodeHeader(payload);
    const body = payload.subarray(SMB2_HEADER_SIZE);
    const charge = Math.max(1, header.creditCharge);

    // Enforce MS-SMB2 §3.2.4.1.6: MessageId sequence range [messageId, messageId + charge - 1] must never overlap.
    for (let i = 0; i < charge; i++) {
      const id = header.messageId + BigInt(i);
      if (this.seenMessageIds.has(id)) {
        this.protocolError = new Error(`Overlapping MessageId ${id} (charge=${charge})`);
      }
      this.seenMessageIds.add(id);
    }

    this.inFlight++;
    if (this.inFlight > this.maxInFlight) this.maxInFlight = this.inFlight;
    this.grantedCredits = Math.max(0, this.grantedCredits - charge);
    const reqCredits = Math.max(1, header.creditRequestResponse);
    const grant = Math.min(reqCredits, Math.max(1, this.maxCredits - this.grantedCredits));
    this.grantedCredits += grant;

    setTimeout(() => {
      this.inFlight--;
      const resp = this.handleCommand(header, body, grant);
      this.emit("message", resp);
    }, this.delayMs);
  }

  private handleCommand(header: ReturnType<typeof decodeHeader>["header"], body: Buffer, grant: number): Buffer {
    let status: number = NTStatus.STATUS_SUCCESS;
    let respBody = Buffer.alloc(0);

    if (header.command === SmbCommand.CREATE) {
      const nameOffset = body.readUInt16LE(44) - SMB2_HEADER_SIZE;
      const nameLen = body.readUInt16LE(46);
      const name = body.subarray(nameOffset, nameOffset + nameLen).toString("utf16le");
      const fileId = Buffer.alloc(16);
      fileId.writeUInt32LE(this.nextHandleId++, 0);
      const existing = this.files.get(name);
      this.handles.set(fileId.toString("hex"), {
        name,
        chunks: new Map(),
        size: existing ? existing.length : 0,
      });
      respBody = Buffer.alloc(88);
      respBody.writeUInt16LE(89, 0);
      respBody.writeBigUInt64LE(BigInt(existing ? existing.length : 0), 48);
      fileId.copy(respBody, 64);
    } else if (header.command === SmbCommand.WRITE) {
      const dataOffset = body.readUInt16LE(2) - SMB2_HEADER_SIZE;
      const length = body.readUInt32LE(4);
      if (length > this.maxWriteChunkSeen) this.maxWriteChunkSeen = length;
      const offset = Number(body.readBigUInt64LE(8));
      const fileId = body.subarray(16, 32).toString("hex");
      const data = Buffer.from(body.subarray(dataOffset, dataOffset + length));
      const handle = this.handles.get(fileId)!;
      handle.chunks.set(offset, data);
      handle.size = Math.max(handle.size, offset + length);
      respBody = Buffer.alloc(16);
      respBody.writeUInt16LE(17, 0);
      respBody.writeUInt32LE(length, 4);
    } else if (header.command === SmbCommand.READ) {
      const length = body.readUInt32LE(4);
      if (length > this.maxReadChunkSeen) this.maxReadChunkSeen = length;
      const offset = Number(body.readBigUInt64LE(8));
      const fileId = body.subarray(16, 32).toString("hex");
      const handle = this.handles.get(fileId)!;
      const file = this.files.get(handle.name) ?? Buffer.alloc(0);
      if (offset >= file.length) {
        status = NTStatus.STATUS_END_OF_FILE;
        respBody = Buffer.alloc(8);
        respBody.writeUInt16LE(9, 0);
      } else {
        const slice = file.subarray(offset, Math.min(file.length, offset + length));
        respBody = Buffer.alloc(16 + slice.length);
        respBody.writeUInt16LE(17, 0);
        respBody.writeUInt8(SMB2_HEADER_SIZE + 16, 2);
        respBody.writeUInt32LE(slice.length, 4);
        slice.copy(respBody, 16);
      }
    } else if (header.command === SmbCommand.CLOSE) {
      const fileId = body.subarray(8, 24).toString("hex");
      const handle = this.handles.get(fileId);
      if (handle && handle.chunks.size > 0) {
        const out = Buffer.alloc(handle.size);
        for (const [off, buf] of handle.chunks) buf.copy(out, off);
        this.files.set(handle.name, out);
      }
      this.handles.delete(fileId);
      respBody = Buffer.alloc(60);
      respBody.writeUInt16LE(60, 0);
    }

    const respHeader = encodeHeader({
      command: header.command,
      creditCharge: header.creditCharge,
      creditRequestResponse: grant,
      flags: HeaderFlag.SERVER_TO_REDIR,
      messageId: header.messageId,
      sessionId: header.sessionId,
      treeId: header.treeId,
      status,
    });
    return Buffer.concat([respHeader, respBody]);
  }

  close(): void {
    this.emit("close");
  }
}

function makeWireClient(opts: { maxCredits: number; capabilities?: number; delayMs?: number }): {
  client: Client;
  connection: SmbConnection;
  conn: Connection;
  transport: WireMockSmbTransport;
} {
  const transport = new WireMockSmbTransport({ maxCredits: opts.maxCredits, delayMs: opts.delayMs });
  const conn = new Connection(transport as unknown as ConstructorParameters<typeof Connection>[0]);
  (conn as unknown as { negotiated: unknown }).negotiated = {
    dialect: Dialect.SMB_3_1_1,
    serverGuid: Buffer.alloc(16),
    capabilities: opts.capabilities ?? Capability.LARGE_MTU,
    securityMode: SecurityMode.SIGNING_ENABLED,
    maxReadSize: 1024 * 1024,
    maxWriteSize: 1024 * 1024,
    maxTransactSize: 1024 * 1024,
    securityBuffer: Buffer.alloc(0),
  };
  const session = { sessionId: 1n, makeSigning: () => undefined };
  const tree = { conn, session, treeId: 1, sharePath: "\\\\mock\\Public", encryptRequired: false } as unknown as Tree;
  const client = new Client({ host: "mock", username: "u", password: "p" });
  const raw = client as unknown as { conn: Connection; session: unknown; trees: Map<string, Tree>; state: string };
  raw.conn = conn;
  raw.session = session;
  raw.trees.set("Public", tree);
  raw.state = "connected";
  const connection = new SmbConnection(client as unknown as SmbLike, "Public", conn);
  return { client, connection, conn, transport };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Pipelined SMB WriteStream", () => {
  test("pipelines multiple writes and advances confirmedBytes contiguously on out-of-order acks", async () => {
    const handle = new MockHandle({ credits: 64 });
    const stream = createPipelinedSmbWriteStream(handle, { window: 4, chunkSize: 64 * 1024 });

    const c0 = Buffer.alloc(64 * 1024, 0x01);
    const c1 = Buffer.alloc(64 * 1024, 0x02);
    const c2 = Buffer.alloc(64 * 1024, 0x03);
    stream.write(c0);
    stream.write(c1);
    stream.write(c2);
    const ended = new Promise<void>((resolve, reject) => {
      stream.once("error", reject);
      stream.end(() => resolve());
    });

    await flush();
    expect(handle.pendingWrites).toHaveLength(3);
    expect(handle.maxInFlight).toBe(3);
    expect(stream.confirmedBytes()).toBe(0);
    expect(handle.closed).toBe(false);

    // Ack out of order: chunk 2, then chunk 1, then chunk 0.
    handle.written.set(handle.pendingWrites[2].offset, handle.pendingWrites[2].data);
    handle.pendingWrites[2].done.resolve(c2.length);
    await flush();
    expect(stream.confirmedBytes()).toBe(0);
    expect(handle.closed).toBe(false);

    handle.written.set(handle.pendingWrites[1].offset, handle.pendingWrites[1].data);
    handle.pendingWrites[1].done.resolve(c1.length);
    await flush();
    expect(stream.confirmedBytes()).toBe(0);
    expect(handle.closed).toBe(false);

    handle.written.set(handle.pendingWrites[0].offset, handle.pendingWrites[0].data);
    handle.pendingWrites[0].done.resolve(c0.length);
    await ended;

    expect(stream.confirmedBytes()).toBe(3 * 64 * 1024);
    expect(stream.committed).toBe(true);
    expect(handle.closed).toBe(true);
    expect(handle.assembledWrite().equals(Buffer.concat([c0, c1, c2]))).toBe(true);
  });

  test("handles short writes by retrying the remainder", async () => {
    const handle = new MockHandle({ credits: 16 });
    const stream = createPipelinedSmbWriteStream(handle, { window: 2, chunkSize: 64 * 1024 });
    const payload = Buffer.from("hello-pipelined-smb-world");
    const ended = new Promise<void>((resolve, reject) => {
      stream.once("error", reject);
      stream.end(payload, () => resolve());
    });

    await flush();
    expect(handle.pendingWrites).toHaveLength(1);
    // Server only accepts the first 5 bytes.
    const first = handle.pendingWrites[0];
    handle.written.set(first.offset, first.data.subarray(0, 5));
    first.done.resolve(5);

    await flush();
    expect(handle.pendingWrites).toHaveLength(2);
    const second = handle.pendingWrites[1];
    expect(second.offset).toBe(5);
    expect(second.data.toString()).toBe("-pipelined-smb-world");
    handle.written.set(second.offset, second.data);
    second.done.resolve(second.data.length);

    await ended;
    expect(handle.assembledWrite().toString()).toBe("hello-pipelined-smb-world");
    expect(stream.committed).toBe(true);
  });

  test("propagates mid-flight write errors once and closes handle", async () => {
    const handle = new MockHandle({ credits: 16 });
    const stream = createPipelinedSmbWriteStream(handle, { window: 4, chunkSize: 64 * 1024 });
    const errors: Error[] = [];
    stream.on("error", (err) => errors.push(err));

    stream.write(Buffer.alloc(64 * 1024, 1));
    stream.write(Buffer.alloc(64 * 1024, 2));
    stream.end();

    await flush();
    expect(handle.pendingWrites).toHaveLength(2);
    handle.pendingWrites[0].done.reject(new Error("disk full"));
    handle.pendingWrites[1].done.reject(new Error("secondary failure"));

    await new Promise<void>((resolve) => stream.once("close", resolve));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("disk full");
    expect(stream.committed).toBe(false);
    expect(handle.closed).toBe(true);
  });

  test("propagates close errors from _final", async () => {
    const handle = new MockHandle({ credits: 16, autoComplete: true });
    handle.closeError = new Error("close failed");
    const stream = createPipelinedSmbWriteStream(handle, { window: 4, chunkSize: 64 * 1024 });
    const errPromise = new Promise<Error>((resolve) => stream.once("error", resolve));
    stream.end(Buffer.from("abc"));
    expect((await errPromise).message).toBe("close failed");
    expect(stream.committed).toBe(false);
  });

  test("destroy mid-flight closes the SMB handle cleanly", async () => {
    const handle = new MockHandle({ credits: 16 });
    const stream = createPipelinedSmbWriteStream(handle, { window: 4, chunkSize: 64 * 1024 });
    const errPromise = new Promise<Error>((resolve) => stream.once("error", resolve));
    stream.write(Buffer.alloc(64 * 1024, 1));
    await flush();
    stream.destroy(new Error("Transfer interrupted"));
    expect((await errPromise).message).toBe("Transfer interrupted");
    expect(handle.closed).toBe(true);
    expect(handle.closeCalls).toBe(1);
  });
});

describe("Pipelined SMB ReadStream", () => {
  test("pipelines multiple reads and emits chunks in strict order despite out-of-order responses", async () => {
    const c0 = Buffer.alloc(64 * 1024, 0x11);
    const c1 = Buffer.alloc(64 * 1024, 0x22);
    const c2 = Buffer.alloc(64 * 1024, 0x33);
    const handle = new MockHandle({ size: 3 * 64 * 1024, credits: 64 });
    const stream = createPipelinedSmbReadStream(handle, { window: 4, chunkSize: 64 * 1024 });

    const chunks: Buffer[] = [];
    const finished = new Promise<void>((resolve, reject) => {
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.once("end", resolve);
      stream.once("error", reject);
    });

    await flush();
    expect(handle.pendingReads).toHaveLength(3);
    expect(handle.maxInFlight).toBe(3);

    // Respond out of order: 2, 1, 0.
    handle.pendingReads[2].done.resolve(c2);
    await flush();
    expect(chunks).toHaveLength(0);

    handle.pendingReads[1].done.resolve(c1);
    await flush();
    expect(chunks).toHaveLength(0);

    handle.pendingReads[0].done.resolve(c0);
    await finished;

    expect(Buffer.concat(chunks).equals(Buffer.concat([c0, c1, c2]))).toBe(true);
    expect(stream.completed).toBe(true);
    expect(handle.closed).toBe(true);
  });

  test("handles bounded end, empty files, and early EOF", async () => {
    const data = Buffer.from("0123456789abcdef");
    const boundedHandle = new MockHandle({ data, autoComplete: true, credits: 16 });
    const bounded = createPipelinedSmbReadStream(boundedHandle, { start: 2, end: 5 });
    const boundedOut: Buffer[] = [];
    for await (const chunk of bounded) boundedOut.push(chunk as Buffer);
    expect(Buffer.concat(boundedOut).toString()).toBe("2345");
    expect(bounded.completed).toBe(true);
    expect(boundedHandle.closed).toBe(true);

    const emptyHandle = new MockHandle({ size: 0, credits: 16 });
    const empty = createPipelinedSmbReadStream(emptyHandle);
    const emptyOut: Buffer[] = [];
    for await (const chunk of empty) emptyOut.push(chunk as Buffer);
    expect(emptyOut).toHaveLength(0);
    expect(empty.completed).toBe(true);

    // Early EOF (server reports file shorter than CREATE's endOfFile)
    const truncHandle = new MockHandle({ size: 128 * 1024, credits: 16 });
    const trunc = createPipelinedSmbReadStream(truncHandle, { window: 4, chunkSize: 64 * 1024 });
    const truncOut: Buffer[] = [];
    const done = new Promise<void>((resolve, reject) => {
      trunc.on("data", (chunk: Buffer) => truncOut.push(chunk as Buffer));
      trunc.once("end", resolve);
      trunc.once("error", reject);
    });
    await flush();
    expect(truncHandle.pendingReads).toHaveLength(2);
    truncHandle.pendingReads[1].done.resolve(Buffer.alloc(0)); // EOF at 64 KiB
    truncHandle.pendingReads[0].done.resolve(Buffer.alloc(1024, 0x55)); // Short read at 0
    await flush();
    // Re-queued remainder hits EOF
    if (truncHandle.pendingReads.length > 2) {
      truncHandle.pendingReads[2].done.resolve(Buffer.alloc(0));
    }
    await done;
    expect(Buffer.concat(truncOut).length).toBe(1024);
  });

  test("respects backpressure and cleans up on mid-flight error or destroy", async () => {
    const data = Buffer.alloc(1024 * 1024, 0x77);
    const handle = new MockHandle({ data, credits: 64 });
    const stream = createPipelinedSmbReadStream(handle, { window: 2, chunkSize: 64 * 1024 });

    // Trigger first _read then pause before draining further.
    stream.pause();
    await flush();
    const initialCount = handle.pendingReads.length;
    expect(initialCount).toBeLessThanOrEqual(2);

    // Destroy mid-flight
    const errPromise = new Promise<Error>((resolve) => stream.once("error", resolve));
    stream.destroy(new Error("aborted"));
    expect((await errPromise).message).toBe("aborted");
    expect(handle.closed).toBe(true);
  });
});

describe("SMB wire & credit window safety", () => {
  test("never deadlocks when server grants only 1 credit", async () => {
    const { connection, transport } = makeWireClient({ maxCredits: 1, delayMs: 1 });
    const payload = Buffer.alloc(300 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;

    const writer = await connection.openWriteStream("/tiny-credit.bin");
    await pipeline(Readable.from([payload]), writer);
    expect(transport.protocolError).toBeNull();
    expect(transport.files.get("tiny-credit.bin")?.equals(payload)).toBe(true);
    expect(transport.maxWriteChunkSeen).toBe(65_536);

    const reader = await connection.openReadStream("/tiny-credit.bin");
    const chunks: Buffer[] = [];
    for await (const chunk of reader) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).equals(payload)).toBe(true);
    expect(transport.protocolError).toBeNull();
    expect(transport.maxReadChunkSeen).toBe(65_536);
  });

  test("dynamically scales credits and pipelines with valid multi-credit MessageIds", async () => {
    const { connection, transport } = makeWireClient({ maxCredits: 256, delayMs: 4 });
    const payload = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

    const writer = await connection.openWriteStream("/large.bin");
    await pipeline(Readable.from([payload]), writer);
    expect(transport.protocolError).toBeNull();
    expect(transport.files.get("large.bin")?.equals(payload)).toBe(true);
    expect(transport.maxInFlight).toBeGreaterThanOrEqual(8);
    expect(transport.maxWriteChunkSeen).toBe(256 * 1024);

    transport.maxInFlight = 0;
    const reader = await connection.openReadStream("/large.bin");
    const chunks: Buffer[] = [];
    for await (const chunk of reader) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).equals(payload)).toBe(true);
    expect(transport.protocolError).toBeNull();
    expect(transport.maxInFlight).toBeGreaterThanOrEqual(8);
    expect(transport.maxReadChunkSeen).toBe(256 * 1024);
  });

  test("caps chunks at 64 KiB when server does not advertise LARGE_MTU", async () => {
    const { connection, transport } = makeWireClient({ maxCredits: 32, capabilities: 0, delayMs: 1 });
    const payload = Buffer.alloc(512 * 1024, 0x42);

    const writer = await connection.openWriteStream("/no-large-mtu.bin");
    await pipeline(Readable.from([payload]), writer);
    expect(transport.protocolError).toBeNull();
    expect(transport.maxWriteChunkSeen).toBe(65_536);
    expect(transport.maxInFlight).toBeGreaterThan(1);
    expect(transport.files.get("no-large-mtu.bin")?.equals(payload)).toBe(true);
  });

  test("connection drop while waiting for credits fails cleanly without hanging", async () => {
    const { connection, conn, transport } = makeWireClient({ maxCredits: 1, delayMs: 50 });
    const writer = await connection.openWriteStream("/drop.bin");
    const errPromise = new Promise<Error>((resolve) => writer.once("error", resolve));
    writer.write(Buffer.alloc(256 * 1024, 0xaa));
    await flush();
    transport.close();
    const err = await errPromise;
    expect(err.message).toContain("SMB connection lost");
    expect((conn as unknown as { closed: boolean }).closed).toBe(true);
  });

  test("SmbEndpoint uses pipelined streams and honors bounded end and AbortSignal", async () => {
    const { connection, transport } = makeWireClient({ maxCredits: 128, delayMs: 1 });
    const sessions = {
      smbConnection: () => connection,
      noteSmbFailure: () => {},
    } as unknown as SessionManager;
    const endpoint = new SmbEndpoint(sessions, "s1");

    const data = Buffer.from("abcdefghijklmnopqrstuvwxyz");
    const writer = await endpoint.createWriteStream("/ep.txt");
    await pipeline(Readable.from([data]), writer);
    expect(transport.files.get("ep.txt")?.toString()).toBe("abcdefghijklmnopqrstuvwxyz");

    const bounded = await endpoint.createReadStream("/ep.txt", { start: 0, end: 4 });
    const out: Buffer[] = [];
    for await (const chunk of bounded) out.push(chunk as Buffer);
    expect(Buffer.concat(out).toString()).toBe("abcde");

    const controller = new AbortController();
    const aborted = await endpoint.createReadStream("/ep.txt", { signal: controller.signal });
    const failed = new Promise<Error>((resolve) => aborted.once("error", resolve));
    controller.abort();
    expect((await failed).message).toBe("Transfer interrupted");
  });
});
