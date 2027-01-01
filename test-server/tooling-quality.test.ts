import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import type { Configuration } from "electron-builder";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

async function readText(relPath: string): Promise<string> {
  return Bun.file(join(root, relPath)).text();
}

async function readJson<T = Record<string, unknown>>(relPath: string): Promise<T> {
  return Bun.file(join(root, relPath)).json() as Promise<T>;
}

async function readYaml<T = Record<string, unknown>>(relPath: string): Promise<T> {
  return Bun.YAML.parse(await readText(relPath)) as T;
}

describe("Q26: CI workflow and aggregate scripts", () => {
  test("package.json defines format:check and aggregate test script", async () => {
    const pkg = await readJson<{ scripts: Record<string, string> }>("package.json");
    expect(pkg.scripts["format:check"]).toBe("prettier --check .");
    expect(pkg.scripts.test).toBe("bun run test:offline");
  });

  test("ci.yml has concurrency cancellation, timeout-minutes, format check, lint, typecheck, tests, and build", async () => {
    const ci = await readYaml<{
      concurrency?: { group?: string; "cancel-in-progress"?: boolean };
      jobs?: {
        checks?: {
          "timeout-minutes"?: number;
          steps?: Array<{ name?: string; run?: string }>;
        };
      };
    }>(".github/workflows/ci.yml");

    expect(ci.concurrency?.group).toBeTruthy();
    expect(ci.concurrency?.["cancel-in-progress"]).toBe(true);
    expect(ci.jobs?.checks?.["timeout-minutes"]).toBeGreaterThan(0);
    expect(ci.jobs?.checks?.["timeout-minutes"]).toBeLessThanOrEqual(30);

    const commands = (ci.jobs?.checks?.steps ?? []).map((step) => step.run ?? "").join("\n");
    expect(commands).toContain("bun run format:check");
    expect(commands).toContain("bun run lint");
    expect(commands).toContain("bun run typecheck");
    expect(commands).toContain("bun run test:offline");
    expect(commands).toContain("bun run build");
  });
});

describe("Q27: Consistent release artifacts and verification script", () => {
  test("electron-builder.yml builds only the published DMG target (no unpublished zip)", async () => {
    const config = await readYaml<Configuration>("electron-builder.yml");
    const targets = config.mac?.target;
    expect(Array.isArray(targets)).toBe(true);
    const targetNames = (targets as Array<{ target: string } | string>).map((entry) =>
      typeof entry === "string" ? entry : entry.target,
    );
    expect(targetNames).toEqual(["dmg"]);
  });

  test("release.yml verifies every build, then publishes them with their checksums", async () => {
    interface Job {
      needs?: string[];
      permissions?: Record<string, string>;
      steps: { run?: string }[];
    }
    const release = await readYaml<{ permissions: Record<string, string>; jobs: Record<string, Job> }>(
      ".github/workflows/release.yml",
    );
    const commands = (job: string): string => release.jobs[job].steps.map((step) => step.run ?? "").join("\n");
    expect(commands("macos")).toContain("bash scripts/verify-release.sh");
    expect(commands("windows")).toContain("bash scripts/verify-windows-release.sh");
    expect(commands("linux")).toContain("bash scripts/verify-linux-release.sh");
    for (const job of ["macos", "windows", "linux"]) expect(commands(job)).toContain("bun run test:offline");

    expect(release.jobs.publish.needs).toEqual(["macos", "windows", "linux"]);
    for (const file of [
      "release/crane-${version}.dmg",
      "release/crane-${version}-setup.exe",
      "release/crane-${version}.AppImage",
      "release/crane-${version}.deb",
      "release/checksums.txt",
    ]) {
      expect(commands("publish")).toContain(`"${file}"`);
    }
    expect(commands("publish")).toContain("sha256sum --check");

    // Only the job that publishes may write to the repository.
    expect(release.permissions).toEqual({ contents: "read" });
    expect(release.jobs.publish.permissions).toEqual({ contents: "write" });
    for (const job of ["macos", "windows", "linux"]) expect(release.jobs[job].permissions).toBeUndefined();
  });

  test("verify-release.sh locates Crane.app dynamically and checks version, Info.plist usage descriptions, and the asar", async () => {
    const script = await readText("scripts/verify-release.sh");
    expect(script).not.toContain('dist/mac-arm64/Crane.app"');
    expect(script).not.toContain("dist/mac-arm64/Crane.app/Contents/Info.plist");
    expect(script).toContain("CFBundleShortVersionString");
    for (const key of [
      "NSDocumentsFolderUsageDescription",
      "NSDownloadsFolderUsageDescription",
      "NSMoviesFolderUsageDescription",
      "NSMusicFolderUsageDescription",
      "NSPicturesFolderUsageDescription",
      "NSLocalNetworkUsageDescription",
    ]) {
      expect(script).toContain(key);
    }
    expect(script).toContain('scripts/verify-asar.sh" "$asar_path"');
  });

  test("verify-asar.sh refuses project files, and every release check runs it", async () => {
    for (const platform of ["windows", "linux"]) {
      expect(await readText(`scripts/verify-${platform}-release.sh`)).toContain("scripts/verify-asar.sh");
    }
    const script = await readText("scripts/verify-asar.sh");
    for (const forbidden of [".agents", "test-server", "scripts", "docs", "src", "docker-compose.yml"]) {
      expect(script).toContain(`"${forbidden}"`);
    }
    // Forbidden paths are matched at the archive root only, so dependencies'
    // own scripts/ and src/ folders under node_modules do not fail a release.
    expect(script).toContain('index($0, p "/") == 1');
  });
});

describe("Q32: Standardized bun:test, typechecked tests, and benchmark password escaping", () => {
  test("all test-server test files use bun:test rather than node:test", async () => {
    const testDir = join(root, "test-server");
    const entries = readdirSync(testDir).filter((name) => name.endsWith(".test.ts") || name.endsWith(".test.tsx"));
    const nodeTestUsers: string[] = [];
    for (const name of entries) {
      const text = await readText(join("test-server", name));
      if (/from\s+["']node:test["']/.test(text)) {
        nodeTestUsers.push(name);
      }
    }
    expect(nodeTestUsers).toEqual([]);
  });

  test("tsconfig.test.json covers test-server and is wired into package.json typecheck", async () => {
    expect(existsSync(join(root, "tsconfig.test.json"))).toBe(true);
    const tsconfig = await readJson<{ include?: string[] }>("tsconfig.test.json");
    expect(tsconfig.include).toEqual(expect.arrayContaining(["test-server/**/*.ts"]));

    const pkg = await readJson<{ scripts: Record<string, string> }>("package.json");
    expect(pkg.scripts["typecheck:test"]).toContain("tsconfig.test.json");
    expect(pkg.scripts.typecheck).toContain("typecheck:test");
  });

  test("bench-transfers.ts uses PASSWORD with Tcl escaping instead of hardcoding crane", async () => {
    const bench = await readText("test-server/bench-transfers.ts");
    expect(bench).not.toContain('send "crane\\r"');
    expect(bench).toContain("tclEscape");
    expect(bench).toContain("PASSWORD");
  });
});

describe("Q34: Action SHA pinning, no Dependabot, package metadata, SECURITY.md, and issue template", () => {
  test("all GitHub Actions in .github/workflows/*.yml are pinned to full 40-char commit SHAs with version comments", async () => {
    const workflowsDir = join(root, ".github/workflows");
    const workflowFiles = readdirSync(workflowsDir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
    expect(workflowFiles.length).toBeGreaterThan(0);

    const unpinned: string[] = [];
    for (const file of workflowFiles) {
      const text = await readText(join(".github/workflows", file));
      for (const line of text.split("\n")) {
        const match = line.match(/^\s*-?\s*uses:\s*([^\s#]+)(.*)$/);
        if (!match) continue;
        const ref = match[1];
        const rest = match[2] ?? "";
        // Local actions (./...) are allowed; external actions must be pinned to a 40-char SHA + # v... comment.
        if (ref.startsWith("./")) continue;
        if (!/@[0-9a-f]{40}$/.test(ref) || !/#\s*v\d+/.test(rest)) {
          unpinned.push(`${file}: ${line.trim()}`);
        }
      }
    }
    expect(unpinned).toEqual([]);
  });

  test("Dependabot is not configured (the project does not use it)", () => {
    expect(existsSync(join(root, ".github/dependabot.yml"))).toBe(false);
    expect(existsSync(join(root, ".github/dependabot.yaml"))).toBe(false);
  });

  test("package.json declares packageManager, engines.bun, and @electron/rebuild", async () => {
    const pkg = await readJson<{
      packageManager?: string;
      engines?: { bun?: string };
      devDependencies?: Record<string, string>;
    }>("package.json");
    expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/);
    expect(pkg.engines?.bun).toBeTruthy();
    expect(pkg.devDependencies?.["@electron/rebuild"]).toBeTruthy();
  });

  test("SECURITY.md exists with disclosure path and threat model", async () => {
    expect(existsSync(join(root, "SECURITY.md"))).toBe(true);
    const security = await readText("SECURITY.md");
    expect(security.toLowerCase()).toContain("report");
    expect(security.toLowerCase()).toContain("credential");
    expect(security.toLowerCase()).toContain("host key");
    expect(security.toLowerCase()).toContain("update");
  });

  test(".github/ISSUE_TEMPLATE/bug_report.yml exists with version, Reveal Log, and reproduction fields", async () => {
    const templatePath = ".github/ISSUE_TEMPLATE/bug_report.yml";
    expect(existsSync(join(root, templatePath))).toBe(true);
    const template = await readText(templatePath);
    expect(template).toContain("Reveal Log");
    expect(template.toLowerCase()).toContain("version");
    expect(template.toLowerCase()).toContain("reproduce");
  });
});
