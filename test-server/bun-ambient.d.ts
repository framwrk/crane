// Lightweight ambient declarations for Bun runtime and `bun:test` APIs used by
// `test-server/**`, avoiding an unapproved `@types/bun` dependency.

interface ImportMeta {
  readonly dir: string;
  readonly path: string;
}

interface BunFile {
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  exists(): Promise<boolean>;
  readonly size: number;
}

interface BunSpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: "inherit" | "pipe" | "ignore" | Blob | null;
  stdout?: "inherit" | "pipe" | "ignore" | null;
  stderr?: "inherit" | "pipe" | "ignore" | null;
  timeout?: number;
}

interface BunFileSink {
  write(data: string | Uint8Array): number;
  flush(): number | Promise<number>;
  end(): number | Promise<number>;
}

interface BunSubprocess {
  readonly pid: number;
  /** Present when spawned with `stdin: "pipe"`. */
  readonly stdin: BunFileSink | null;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: number | NodeJS.Signals): void;
}

interface BunSyncSubprocess {
  readonly exitCode: number;
  readonly success: boolean;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

// eslint-disable-next-line no-var
declare var Bun: {
  file(path: string | URL): BunFile;
  write(path: string | URL, data: string | Uint8Array | ArrayBuffer | Blob): Promise<number>;
  spawn(cmd: string[], options?: BunSpawnOptions): BunSubprocess;
  spawnSync(cmd: string[], options?: BunSpawnOptions): BunSyncSubprocess;
  sleep(ms: number): Promise<void>;
  readonly YAML: {
    parse(text: string): unknown;
  };
};

declare module "bun:test" {
  export interface TestOptions {
    timeout?: number;
    retry?: number;
    repeats?: number;
  }

  export type TestFn = () => unknown | Promise<unknown>;

  export interface TestCallable {
    (label: string, fn: TestFn, options?: number | TestOptions): void;
    skip(label: string, fn?: TestFn, options?: number | TestOptions): void;
    skipIf(condition: boolean): TestCallable;
    if(condition: boolean): TestCallable;
    only(label: string, fn: TestFn, options?: number | TestOptions): void;
    todo(label: string, fn?: TestFn, options?: number | TestOptions): void;
    each<T>(cases: readonly T[]): (label: string, fn: (arg: T) => unknown | Promise<unknown>) => void;
  }

  export interface DescribeCallable {
    (label: string, fn: () => void): void;
    skip(label: string, fn: () => void): void;
    skipIf(condition: boolean): DescribeCallable;
    only(label: string, fn: () => void): void;
  }

  export const test: TestCallable;
  export const it: TestCallable;
  export const describe: DescribeCallable;
  export function beforeAll(fn: TestFn, timeout?: number): void;
  export function afterAll(fn: TestFn, timeout?: number): void;
  export function beforeEach(fn: TestFn, timeout?: number): void;
  export function afterEach(fn: TestFn, timeout?: number): void;
  export function setSystemTime(date?: Date | number): void;

  export interface MockFn<T extends (...args: never[]) => unknown = (...args: unknown[]) => unknown> {
    (...args: Parameters<T>): ReturnType<T>;
    mock: {
      calls: Array<Parameters<T>>;
      results: Array<{ type: "return" | "throw"; value: unknown }>;
    };
    mockClear(): void;
    mockReset(): void;
    mockRestore(): void;
    mockImplementation(fn: T): this;
    mockImplementationOnce(fn: T): this;
    mockReturnValue(value: ReturnType<T>): this;
    mockReturnValueOnce(value: ReturnType<T>): this;
    mockResolvedValue(value: Awaited<ReturnType<T>>): this;
    mockResolvedValueOnce(value: Awaited<ReturnType<T>>): this;
    mockRejectedValue(value: unknown): this;
    mockRejectedValueOnce(value: unknown): this;
  }

  export interface MockNamespace {
    <T extends (...args: never[]) => unknown = (...args: unknown[]) => unknown>(fn?: T): MockFn<T>;
    module(specifier: string, factory: () => Record<string, unknown>): Promise<void> | void;
    restore(): void;
  }

  export const mock: MockNamespace;
  export function spyOn<T extends object, K extends keyof T>(
    target: T,
    method: K,
  ): MockFn<T[K] extends (...args: never[]) => unknown ? T[K] : (...args: unknown[]) => unknown>;

  export const jest: {
    useFakeTimers(): void;
    useRealTimers(): void;
    setSystemTime(date?: Date | number): void;
    advanceTimersByTime(ms: number): void;
    runAllTimers(): void;
    runOnlyPendingTimers(): void;
    clearAllTimers(): void;
    fn: MockNamespace;
    spyOn: typeof spyOn;
    restoreAllMocks(): void;
    clearAllMocks(): void;
  };

  export interface Matchers<T = unknown> {
    readonly not: Matchers<T>;
    readonly resolves: Matchers<Awaited<T>>;
    readonly rejects: Matchers<unknown>;
    toBe(expected: unknown, message?: string): void;
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
    toMatchObject(expected: object): void;
    toBeDefined(): void;
    toBeUndefined(): void;
    toBeNull(): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNaN(): void;
    toBeString(): void;
    toStartWith(expected: string): void;
    toEndWith(expected: string): void;
    toBeGreaterThan(n: number | bigint): void;
    toBeGreaterThanOrEqual(n: number | bigint): void;
    toBeLessThan(n: number | bigint): void;
    toBeLessThanOrEqual(n: number | bigint): void;
    toBeCloseTo(n: number, numDigits?: number): void;
    toBeInstanceOf(ctor: abstract new (...args: never[]) => unknown): void;
    toContain(expected: unknown): void;
    toContainEqual(expected: unknown): void;
    toHaveLength(expected: number): void;
    toHaveProperty(keyPath: string | string[], value?: unknown): void;
    toMatch(expected: string | RegExp): void;
    toThrow(expected?: string | RegExp | Error | (new (...args: never[]) => Error)): void;
    toHaveBeenCalled(): void;
    toHaveBeenCalledTimes(expected: number): void;
    toHaveBeenCalledWith(...args: unknown[]): void;
    toHaveBeenLastCalledWith(...args: unknown[]): void;
    toHaveBeenNthCalledWith(nth: number, ...args: unknown[]): void;
  }

  export interface ExpectFn {
    <T>(actual: T, message?: string): Matchers<T>;
    any(ctor: unknown): unknown;
    anything(): unknown;
    arrayContaining(expected: unknown[]): unknown;
    objectContaining(expected: Record<string, unknown>): unknown;
    stringContaining(expected: string): unknown;
    stringMatching(expected: string | RegExp): unknown;
  }

  export const expect: ExpectFn;
}
