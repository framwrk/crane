// Dev-only: capture the native material plates used by the Liquid Glass preview.
// Run with `bun run capture:glass-plates` on a Retina macOS Mac with Screen Recording
// permission. The script is not part of the app bundle and adds no dependency.
//
// Each plate is the visible 380x138 pt material region at @2x: the real native material
// (dark/light x sidebar/menu) over the bundled backdrop. Captures are cropped to the
// mini window, converted to sRGB, and used with tint, mute, sidebar, text and pane as
// CSS from the same glassMapping() call as the real window.
const { app, BrowserWindow, nativeImage, nativeTheme } = require("electron");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const BACKDROP = path.join(ROOT, "src/renderer/src/assets/preview-backdrop@2x.png");
const MACOS_MAJOR = Number.parseInt(process.getSystemVersion().split(".")[0], 10);
const OUT = path.join(ROOT, "src/renderer/src/assets/glass-plates", `macos-${MACOS_MAJOR}`);
const SRGB_PROFILE = "/System/Library/ColorSync/Profiles/sRGB Profile.icc";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "crane-glass-plates-"));
const STAGE = path.join(TMP, "stage");
const CW = 536;
const CH = 156;
const MX = 78;
const MY = 18;
const MW = 380;
const MH = 138;
const X0 = 100;
const Y0 = 200;
const TINTS = { dark: "rgba(14,15,18,0.66)", light: "rgba(236,236,239,0.62)" };
const EXPECTED_GRAY = { dark: { sidebar: 58, menu: 66 }, light: { sidebar: 227, menu: 213 } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

fs.mkdirSync(STAGE, { recursive: true });

let pageId = 0;
function page(body) {
  const file = path.join(TMP, `page-${pageId++}.html`);
  fs.writeFileSync(
    file,
    `<!doctype html><html><body style="margin:0;overflow:hidden;background:transparent">${body}</body></html>`,
  );
  return file;
}

const BACKDROP_DATA = nativeImage.createFromPath(BACKDROP).toDataURL();

function backdrop() {
  return `<div style="position:fixed;inset:0;background:url('${BACKDROP_DATA}') center / 536px 156px no-repeat"></div>`;
}

function layer(background) {
  return `<div style="position:absolute;inset:0;background:${background}"></div>`;
}

function previewCard(plate, tint) {
  const image = nativeImage.createFromPath(plate).toDataURL();
  return `${backdrop()}<div style="position:absolute;left:${MX}px;top:${MY}px;width:${MW}px;height:160px;overflow:hidden;border-radius:9px"><img src="${image}" style="position:absolute;left:0;top:0;width:${MW}px;height:${MH}px">${layer(tint)}</div>`;
}

async function show(opts, html, wait) {
  const win = new BrowserWindow({ frame: false, show: false, hasShadow: false, focusable: false, ...opts });
  await win.loadFile(page(html));
  win.setAlwaysOnTop(true, "screen-saver");
  win.showInactive();
  await sleep(wait);
  return win;
}

async function makeCard(html, background = "#000") {
  return show({ x: X0, y: Y0, width: CW, height: CH, backgroundColor: background }, html, 500);
}

async function makeMaterial(card, theme, material, html = "") {
  nativeTheme.themeSource = theme;
  await sleep(200);
  return show(
    {
      parent: card,
      x: X0 + MX,
      y: Y0 + MY,
      width: MW,
      height: MH,
      transparent: true,
      backgroundColor: "#00000000",
      vibrancy: material,
      visualEffectState: "active",
      roundedCorners: false,
    },
    html || `<div style="position:fixed;inset:0;background:transparent"></div>`,
    900,
  );
}

function grab(name) {
  const file = path.join(TMP, `${name}.png`);
  execFileSync("screencapture", ["-x", `-R${X0},${Y0},${CW},${CH}`, file]);
  const size = nativeImage.createFromPath(file).getSize();
  if (size.width !== CW * 2 || size.height !== CH * 2) {
    throw new Error(`capture is ${size.width}x${size.height}; the plates need a Retina @2x capture (${CW * 2}x${CH * 2})`);
  }
  return file;
}

function load(file) {
  const image = nativeImage.createFromPath(file);
  const { width, height } = image.getSize();
  return { width, height, bitmap: image.toBitmap() };
}

function mae(candidate, reference, inset) {
  const scale = candidate.width / CW;
  let total = 0;
  let count = 0;
  let worst = 0;
  for (let y = Math.round((MY + inset) * scale); y < Math.round((MY + MH - inset) * scale); y++) {
    for (let x = Math.round((MX + inset) * scale); x < Math.round((MX + MW - inset) * scale); x++) {
      const offset = (y * candidate.width + x) * 4;
      const error =
        (Math.abs(candidate.bitmap[offset] - reference.bitmap[offset]) +
          Math.abs(candidate.bitmap[offset + 1] - reference.bitmap[offset + 1]) +
          Math.abs(candidate.bitmap[offset + 2] - reference.bitmap[offset + 2])) /
        3;
      total += error;
      count += 1;
      if (error > worst) worst = error;
    }
  }
  return { mae: Number((total / count).toFixed(2)), worst: Number(worst.toFixed(1)) };
}

function averageGray(file, inset) {
  const image = load(file);
  const scale = image.width / CW;
  let total = 0;
  let count = 0;
  for (let y = Math.round((MY + inset) * scale); y < Math.round((MY + MH - inset) * scale); y++) {
    for (let x = Math.round((MX + inset) * scale); x < Math.round((MX + MW - inset) * scale); x++) {
      const offset = (y * image.width + x) * 4;
      total += (image.bitmap[offset] + image.bitmap[offset + 1] + image.bitmap[offset + 2]) / 3;
      count += 1;
    }
  }
  return Math.round(total / count);
}

async function measureGray(theme, material) {
  const flat = "#808080";
  const card = await makeCard(`<div style="position:fixed;inset:0;background:${flat}"></div>`, flat);
  const native = await makeMaterial(card, theme, material);
  const file = grab(`flat-${theme}-${material}`);
  native.destroy();
  card.destroy();
  await sleep(250);
  return averageGray(file, 24);
}

async function capture(theme, material) {
  const tint = TINTS[theme];
  const card = await makeCard(backdrop());
  const native = await makeMaterial(card, theme, material);
  const nativeFile = grab(`native-${theme}-${material}`);
  const cropped = nativeImage.createFromPath(nativeFile).crop({
    x: MX * 2,
    y: MY * 2,
    width: MW * 2,
    height: MH * 2,
  });
  const croppedFile = path.join(TMP, `plate-${theme}-${material}.png`);
  fs.writeFileSync(croppedFile, cropped.toPNG());
  const sourceProfile = execFileSync("sips", ["-g", "profile", croppedFile], { encoding: "utf8" });
  const sourceName = sourceProfile.match(/profile:\s*(.+)/)?.[1]?.trim() ?? "unknown";
  const plate = path.join(STAGE, `${theme}-${material}.png`);
  // A real P3 screen capture needs a colour conversion. If the pixels were
  // already sRGB and only the tag is wrong, keep the values and re-tag instead.
  const sourceIsSrgb = /^sRGB/i.test(sourceName);
  const conversion = sourceIsSrgb ? [] : ["-m", SRGB_PROFILE];
  execFileSync("sips", [...conversion, "--optimizeColorForSharing", croppedFile, "--out", plate]);
  const profile = execFileSync("sips", ["-g", "profile", plate], { encoding: "utf8" });
  if (!/profile:\s*sRGB/i.test(profile)) throw new Error(`${plate} is not sRGB`);
  native.destroy();
  await sleep(250);

  await card.loadFile(page(previewCard(plate, "transparent")));
  await sleep(500);
  const previewFile = grab(`preview-${theme}-${material}`);
  const untinted = mae(load(previewFile), load(nativeFile), 24);

  await card.loadFile(page(backdrop()));
  await sleep(300);
  const tintedNative = await makeMaterial(card, theme, material, layer(tint));
  const tintedNativeFile = grab(`native-tint-${theme}-${material}`);
  tintedNative.destroy();
  await sleep(250);

  await card.loadFile(page(previewCard(plate, tint)));
  await sleep(500);
  const tintedPreviewFile = grab(`preview-tint-${theme}-${material}`);
  const tinted = mae(load(tintedPreviewFile), load(tintedNativeFile), 24);

  card.destroy();
  await sleep(250);

  const gray = await measureGray(theme, material);
  return {
    plate: path.relative(ROOT, path.join(OUT, `${theme}-${material}.png`)),
    sourceProfile: sourceName,
    profile: profile.match(/profile:\s*(.+)/)?.[1]?.trim() ?? "unknown",
    gray,
    grayExpected: EXPECTED_GRAY[theme][material],
    grayDelta: gray - EXPECTED_GRAY[theme][material],
    untinted,
    tinted,
  };
}

process.on("unhandledRejection", (error) => {
  console.error("capture failed:", error);
  app.exit(1);
});
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  const meta = {
    macOS: process.getSystemVersion(),
    capturedAt: new Date().toISOString(),
    imageSize: [MW * 2, MH * 2],
    plates: {},
  };
  let failed = false;
  for (const theme of ["dark", "light"]) {
    meta.plates[theme] = {};
    for (const material of ["sidebar", "menu"]) {
      const result = await capture(theme, material);
      meta.plates[theme][material] = result;
      const label = `${theme}/${material}`;
      console.log(
        `${label.padEnd(14)} untinted ${String(result.untinted.mae).padStart(5)}  tinted ${String(result.tinted.mae).padStart(5)}  worst ${String(result.tinted.worst).padStart(4)}  gray ${result.gray} (delta ${result.grayDelta >= 0 ? "+" : ""}${result.grayDelta})`,
      );
      if (result.tinted.mae > 1 || result.tinted.worst > 1) failed = true;
    }
  }
  fs.writeFileSync(path.join(STAGE, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  if (failed) {
    console.error("plate fidelity is outside the ~1/255 acceptance target; existing plates were left untouched");
    app.exit(1);
    return;
  }
  fs.mkdirSync(OUT, { recursive: true });
  for (const file of ["dark-sidebar.png", "dark-menu.png", "light-sidebar.png", "light-menu.png", "meta.json"]) {
    fs.copyFileSync(path.join(STAGE, file), path.join(OUT, file));
  }
  console.log(`plates promoted to ${path.relative(ROOT, OUT)}`);
  app.exit(0);
});
