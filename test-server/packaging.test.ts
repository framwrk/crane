import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import type { Configuration } from "electron-builder";
import { FileMatcher } from "app-builder-lib/out/fileMatcher";
import { join } from "node:path";
import { updateAssetName } from "../src/main/services/update-download.utils";

const root = join(import.meta.dir, "..");
const config = Bun.YAML.parse(await Bun.file(join(root, "electron-builder.yml")).text()) as Configuration;

test("package and macOS bundle use the Crane release identity", async () => {
  const pkg = (await Bun.file(join(root, "package.json")).json()) as {
    name: string;
    repository: { url: string };
    scripts: Record<string, string>;
    trustedDependencies: string[];
  };
  expect(pkg.name).toBe("crane");
  expect(config.productName).toBe("Crane");
  expect(config.appId).toBe("com.framwrk.crane");
  expect(config.publish).toMatchObject({ provider: "github", owner: "framwrk", repo: "crane" });
  expect(pkg.repository.url).toBe("git+https://github.com/framwrk/crane.git");
});

test("macOS folder usage descriptions are top-level plist strings", () => {
  const info = config.mac?.extendInfo;
  expect(info).toBeDefined();
  expect(Array.isArray(info)).toBe(false);
  for (const folder of ["Documents", "Downloads", "Movies", "Music", "Pictures"]) {
    expect(info?.[`NS${folder}FolderUsageDescription`]).toBe(`Crane browses and transfers files in your ${folder} folder.`);
  }
});

test("macOS local network usage description is a top-level plist string", () => {
  expect(config.mac?.extendInfo?.NSLocalNetworkUsageDescription).toBe("Crane connects to file servers on your local network.");
});

test("macOS app icon ships the compiled icon catalog", () => {
  expect(config.mac?.extendInfo?.CFBundleIconName).toBe("Icon");
  expect(config.mac?.extraResources).toContainEqual({ from: "build/Assets.car", to: "Assets.car" });
  expect(statSync(join(root, "build/Assets.car")).size).toBeGreaterThan(0);
});

test("macOS app is ad-hoc signed with library validation disabled", async () => {
  expect(config.mac?.identity).toBe("-");
  const entitlements = await Bun.file(join(root, "build/entitlements.mac.plist")).text();
  expect(entitlements).toContain("<key>com.apple.security.cs.disable-library-validation</key>");
});

test("node-pty unpacks from the asar so its spawn-helper can execute", async () => {
  const pkg = (await Bun.file(join(root, "package.json")).json()) as {
    name: string;
    repository: { url: string };
    scripts: Record<string, string>;
    trustedDependencies: string[];
  };
  expect(config.asarUnpack).toContain("node_modules/node-pty/**");
  expect(String(pkg.scripts.rebuild)).toContain("node-pty");
  expect(pkg.trustedDependencies).toContain("node-pty");
});

test("node-pty ships only its runtime pieces, not its build-time weight", () => {
  const patterns = config.files as string[];
  const ignorePatterns = [
    "!node_modules/node-pty/prebuilds/**",
    "!node_modules/node-pty/deps/**",
    "!node_modules/node-pty/third_party/**",
    "!node_modules/node-pty/src/**",
  ];
  for (const pattern of ignorePatterns) {
    expect(patterns).toContain(pattern);
  }
  // electron-builder's node_modules matcher carries only the ignore patterns,
  // prepended with **/*; model it the same way.
  const matcher = new FileMatcher(root, root, (pattern) => pattern);
  matcher.prependPattern("**/*");
  for (const pattern of patterns) {
    if (typeof pattern === "string" && pattern.startsWith("!")) matcher.addPattern(pattern);
  }
  const filter = matcher.createFilter();
  const fileStat = statSync(join(root, "package.json"));

  // Runtime pieces stay packable (lib) and unpackable (native binaries).
  for (const file of [
    "node_modules/node-pty/lib/index.js",
    "node_modules/node-pty/build/Release/pty.node",
    "node_modules/node-pty/build/Release/spawn-helper",
  ]) {
    expect(filter(join(root, file), fileStat), file).toBe(true);
  }

  for (const file of [
    "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
    "node_modules/node-pty/deps/winpty/misc/SetFont.cc",
    "node_modules/node-pty/third_party/conpty/1.23.251008001/win10-x64/conpty.dll",
    "node_modules/node-pty/src/unix/pty.cc",
  ]) {
    expect(filter(join(root, file), fileStat), file).toBe(false);
  }
});

test("packaging includes runtime output and excludes project-only files", () => {
  const matcher = new FileMatcher(root, root, (pattern) => pattern, config.files as string[]);
  // Ignore-only patterns cause Electron Builder to implicitly include everything.
  expect(matcher.containsOnlyIgnore()).toBe(false);
  const filter = matcher.createFilter();
  const fileStat = statSync(join(root, "package.json"));

  for (const file of [
    "package.json",
    "out/main/index.js",
    "out/preload/index.js",
    "out/renderer/index.html",
    "out/renderer/assets/index.js",
    "out/renderer/assets/font.woff2",
  ]) {
    expect(filter(join(root, file), fileStat), file).toBe(true);
  }

  for (const file of [
    ".agents/plans/private.md",
    ".env.local",
    "src/main/index.ts",
    "test-server/fixtures/README.txt",
    "docs/ui-regression.md",
    "scripts/verify-release.sh",
    "assets/crane-hero-dark-backdrop.png",
    "docker-compose.yml",
    "bun.lock",
    "electron.vite.config.ts",
    "README.md",
    "future-project-file.txt",
  ]) {
    expect(filter(join(root, file), fileStat), file).toBe(false);
  }
});

test("Windows ships the Agent access relay and an installer the updater can find", () => {
  expect(config.win?.extraResources).toContainEqual({ from: "resources/agent/crane-mcp.cjs", to: "crane-mcp.cjs" });
  const installer = config.nsis?.artifactName
    ?.replace("${name}", "crane")
    .replace("${version}", "1.2.3")
    .replace("${ext}", "exe");
  expect(installer).toBe(updateAssetName("1.2.3", "exe"));
});

test("Linux ships the Agent access command and its relay, and packages the updater can find", () => {
  expect(config.linux?.extraResources).toContainEqual({ from: "resources/agent/crane-mcp", to: "crane-mcp" });
  expect(config.linux?.extraResources).toContainEqual({ from: "resources/agent/crane-mcp.cjs", to: "crane-mcp.cjs" });
  const named = config.linux?.artifactName?.replace("${name}", "crane").replace("${version}", "1.2.3");
  for (const pkg of ["AppImage", "deb"] as const) {
    expect(named?.replace("${ext}", pkg)).toBe(updateAssetName("1.2.3", pkg));
  }
});

test("Linux builds the packages a release publishes, with a menu entry its windows belong to", async () => {
  expect(config.linux?.target).toEqual([
    { target: "AppImage", arch: "x64" },
    { target: "deb", arch: "x64" },
  ]);
  // Without a contact address no .deb is built.
  expect(config.linux?.maintainer).toMatch(/^.+ <.+@.+>$/);
  // The older AppImage runtime needs libfuse2, which current distributions leave out.
  expect(config.toolsets?.appimage).toBe("1.0.3");
  const pkg = (await Bun.file(join(root, "package.json")).json()) as { desktopName: string };
  expect(pkg.desktopName).toBe("crane.desktop");
  expect(config.linux?.syncDesktopName).toBe(true);
});

test("the Linux icon has every size desktops look for", () => {
  expect(config.linux?.icon).toBe("build/icons");
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    // A PNG stores its width and height right after the first chunk's name.
    const icon = readFileSync(join(root, `build/icons/${size}x${size}.png`));
    expect([icon.readUInt32BE(16), icon.readUInt32BE(20)]).toEqual([size, size]);
  }
});

test("the Windows installer needs no administrator rights", () => {
  expect(config.win?.target).toEqual([{ target: "nsis", arch: "x64" }]);
  expect(config.nsis).toMatchObject({ oneClick: true, perMachine: false });
});

test("the Windows icon has every size Windows draws it at", () => {
  const icon = readFileSync(join(root, "build/icon.ico"));
  const count = icon.readUInt16LE(4);
  // Each entry is 16 bytes and starts with the width, where 0 means 256.
  const sizes = Array.from({ length: count }, (_, i) => icon.readUInt8(6 + 16 * i) || 256);
  expect(sizes).toEqual([16, 20, 24, 32, 40, 48, 64, 128, 256]);
});

test("macOS bundle ships the Agent access command and its relay", () => {
  expect(config.mac?.extraResources).toContainEqual({ from: "resources/agent/crane-mcp", to: "crane-mcp" });
  expect(config.mac?.extraResources).toContainEqual({ from: "resources/agent/crane-mcp.cjs", to: "crane-mcp.cjs" });
  // Windows has no execute bit to check.
  if (process.platform !== "win32") expect(statSync(join(root, "resources/agent/crane-mcp")).mode & 0o111).toBe(0o111);
});
