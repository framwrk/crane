export interface PathSegment {
  name: string;
  path: string;
}

/**
 * Path rules for one side of Crane. Every path the app holds, local or remote,
 * uses forward slashes; `fromNative` and `toNative` convert at the edges, where
 * a path comes from or goes to the operating system.
 */
export interface PathLib {
  join(...parts: string[]): string;
  normalize(p: string): string;
  dirname(p: string): string;
  basename(p: string): string;
  /** The folders from the root down to `p`, root first; empty for a relative path. */
  segments(p: string): PathSegment[];
  extname(p: string): string;
  isAbsolute(p: string): boolean;
  /** True for a folder with no parent: `/`, and on Windows `C:/` or `//server/share/`. */
  isRoot(p: string): boolean;
  /** The parts of `p` between slashes as written, for callers that refuse `.` or `..` instead of resolving it. */
  parts(p: string): string[];
  fromNative(p: string): string;
  toNative(p: string): string;
  /** True when joining `name` to a folder can only reach an entry directly inside it. */
  isChildName(name: string): boolean;
  /** Why this computer cannot store a file under `name`, or null when it can. */
  nameProblem(name: string): string | null;
  /** `name` with whatever `nameProblem` refuses replaced by `_`. */
  safeName(name: string): string;
}

function normalizeSegments(input: string): { abs: boolean; segs: string[] } {
  const abs = input.startsWith("/");
  const segs: string[] = [];
  for (const part of input.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segs.length > 0 && segs[segs.length - 1] !== "..") segs.pop();
      else if (!abs) segs.push("..");
      continue;
    }
    segs.push(part);
  }
  return { abs, segs };
}

function posixNormalize(p: string): string {
  const { abs, segs } = normalizeSegments(p);
  if (segs.length === 0) return abs ? "/" : ".";
  return (abs ? "/" : "") + segs.join("/");
}

function posixJoin(...parts: string[]): string {
  const joined = parts.filter((p) => p !== "").join("/");
  return joined === "" ? "." : posixNormalize(joined);
}

function posixDirname(p: string): string {
  const n = posixNormalize(p);
  if (n === "/") return "/";
  const idx = n.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  return n.slice(0, idx);
}

function posixBasename(p: string): string {
  const n = posixNormalize(p);
  if (n === "/") return "/";
  const idx = n.lastIndexOf("/");
  return idx === -1 ? n : n.slice(idx + 1);
}

function posixSegments(p: string): PathSegment[] {
  const n = posixNormalize(p);
  const out: PathSegment[] = [{ name: "/", path: "/" }];
  if (n === "/" || !n.startsWith("/")) return n.startsWith("/") ? out : [];
  let acc = "";
  for (const part of n.split("/").slice(1)) {
    acc += "/" + part;
    out.push({ name: part, path: acc });
  }
  return out;
}

function posixIsChildName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\0]/.test(name);
}

function extensionOf(base: string): string {
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(idx) : "";
}

function createPosixPath(): PathLib {
  return {
    join: posixJoin,
    normalize: posixNormalize,
    dirname: posixDirname,
    basename: posixBasename,
    segments: posixSegments,
    extname: (p) => extensionOf(posixBasename(p)),
    isAbsolute: (p) => p.startsWith("/"),
    isRoot: (p) => posixNormalize(p) === "/",
    parts: (p) => p.split("/"),
    fromNative: (p) => p,
    toNative: (p) => p,
    isChildName: posixIsChildName,
    nameProblem: () => null,
    safeName: (name) => name,
  };
}

/** Characters Windows does not allow in a name. `:` would also open an alternate data stream. */
function isWindowsBadChar(char: string): boolean {
  return char < " " || '<>:"/\\|?*'.includes(char);
}

/** Device names, which Windows reserves with or without an extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

/** Split off the root of a Windows path: `C:/`, `//server/share/`, `/`, or "" when it is relative. */
function splitWindowsRoot(p: string): { root: string; rest: string } {
  const path = p.replaceAll("\\", "/");
  const drive = /^([a-z]):(?:\/|$)/i.exec(path);
  if (drive) return { root: `${drive[1].toUpperCase()}:/`, rest: path.slice(drive[0].length) };
  const share = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(path);
  if (share) return { root: `//${share[1]}/${share[2]}/`, rest: path.slice(share[0].length) };
  return path.startsWith("/") ? { root: "/", rest: path } : { root: "", rest: path };
}

function createWindowsPath(): PathLib {
  // `..` stops at the root, so a path can never climb out of its drive or share.
  const resolve = (...parts: string[]): { root: string; segs: string[] } => {
    const [first = "", ...others] = parts.filter((p) => p !== "");
    const { root, rest } = splitWindowsRoot(first);
    const tail = [rest, ...others.map((p) => p.replaceAll("\\", "/"))].join("/");
    return { root, segs: normalizeSegments(root ? `/${tail}` : tail.replace(/^\/+/, "")).segs };
  };
  const format = (root: string, segs: readonly string[]): string => root + segs.join("/") || ".";
  const normalize = (p: string): string => {
    const { root, segs } = resolve(p);
    return format(root, segs);
  };
  const basename = (p: string): string => {
    const { root, segs } = resolve(p);
    return segs.at(-1) ?? format(root, segs);
  };
  const toNative = (p: string): string => p.replaceAll("/", "\\");

  return {
    join: (...parts) => {
      const { root, segs } = resolve(...parts);
      return format(root, segs);
    },
    normalize,
    dirname: (p) => {
      const { root, segs } = resolve(p);
      return format(root, segs.slice(0, -1));
    },
    basename,
    segments: (p) => {
      const { root, segs } = resolve(p);
      if (!root) return [];
      const rootName = root === "/" ? root : toNative(root.slice(0, -1));
      return [{ name: rootName, path: root }, ...segs.map((name, i) => ({ name, path: format(root, segs.slice(0, i + 1)) }))];
    },
    extname: (p) => extensionOf(basename(p)),
    isAbsolute: (p) => splitWindowsRoot(p).root !== "",
    isRoot: (p) => {
      const { root, segs } = resolve(p);
      return root !== "" && segs.length === 0;
    },
    parts: (p) => p.split(/[/\\]/),
    fromNative: (p) => (p === "" ? p : normalize(p)),
    toNative,
    // Windows drops trailing dots and spaces, so a name made only of them can mean a parent.
    isChildName: (name) => !/[/\\:\0]/.test(name) && !/^[. ]*$/.test(name),
    nameProblem: (name) => {
      const bad = [...name].find(isWindowsBadChar);
      if (bad) return `Windows can’t store this name because it contains ${bad < " " ? "a control character" : `“${bad}”`}`;
      if (name === "" || /[. ]$/.test(name)) return "Windows can’t store a name that is empty or ends with a dot or space";
      if (WINDOWS_DEVICE.test(name)) return "Windows reserves this name for a device";
      return null;
    },
    safeName: (name) => {
      const safe = [...name]
        .map((char) => (isWindowsBadChar(char) ? "_" : char))
        .join("")
        .replace(/[. ]+$/, (end) => "_".repeat(end.length));
      return WINDOWS_DEVICE.test(safe) ? `_${safe}` : safe || "_";
    },
  };
}

/** Local path rules for the given platform; the app uses `localPath`, tests can build either. */
export function createLocalPath(windows: boolean): PathLib {
  return windows ? createWindowsPath() : createPosixPath();
}

/** The sandboxed renderer has no `process`, so it asks the browser instead. */
function isWindows(): boolean {
  if (typeof process !== "undefined" && process.platform) return process.platform === "win32";
  return typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
}

/** Paths on a server: always POSIX, whatever Crane runs on. */
export const remotePath: PathLib = createPosixPath();

/** Paths on this computer. */
export const localPath: PathLib = createLocalPath(isWindows());

/**
 * Expand a leading `~` to the user's home directory. Local paths only: the
 * caller supplies `home` because the renderer cannot read the environment.
 */
export function expandHome(p: string, home: string, lib: PathLib = localPath): string {
  if (p === "~") return home;
  return lib.parts(p)[0] === "~" ? lib.join(home, p.slice(2)) : p;
}
